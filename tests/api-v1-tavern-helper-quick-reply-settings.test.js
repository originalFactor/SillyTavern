import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, jest, test } from '@jest/globals';
import { SETTINGS_FILE, USER_DIRECTORY_TEMPLATE } from '../dist/src/constants.js';
import { updateNativeQuickReplyGlobalSet } from '../dist/src/headless/tavern-helper-quick-replies.js';
import { readTavernHelperScope, saveTavernHelperScope } from '../dist/src/headless/tavern-helper.js';

const roots = [];
const maxSettingsBytes = 16 * 1024 * 1024;
const link = (set, isVisible = true, extra = {}) => ({ set, isVisible, ...extra });
const edit = (action = 'on', name = 'Target', isVisible = true) => ({ action, name, isVisible });
const emptySettings = () => ({ extension_settings: { quickReplyV2: { config: { setList: [] } } } });
const sourceSet = (name = 'Target') => ({
    version: 2, name, disableSend: false,
    qrList: [{ label: 'must not run', message: '/setglobalvar forbidden yes | /run nested', executeOnStartup: true, executeOnUser: true, executeOnAi: true }],
});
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
function fixture(settings = emptySettings()) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'native-qr-global-'));
    roots.push(root);
    const directories = Object.fromEntries(Object.entries(USER_DIRECTORY_TEMPLATE).map(([key, value]) => [key, path.join(root, value)]));
    for (const directory of Object.values(directories)) fs.mkdirSync(directory, { recursive: true });
    const settingsFile = path.join(root, SETTINGS_FILE);
    if (settings !== null) fs.writeFileSync(settingsFile, JSON.stringify(settings));
    const session = { handle: 'qr-global-test', directories, settings: structuredClone(settings ?? {}), extensionSettings: structuredClone(settings?.extension_settings ?? {}), userName: 'User', characterAvatar: '' };
    let currentSession = session, selection = { characterId: 'card', chatId: 'room', presetName: 'Preset' }, active = true;
    const host = {
        session: () => currentSession,
        selection: () => ({ ...selection }),
        request: { user: { profile: { handle: session.handle }, directories: { ...directories } } },
        assertActive() { if (!active) throw new Error('Quick Reply owner lost'); },
        emit: jest.fn(async () => { throw new Error('Quick Reply must not emit automatic execution events'); }),
        applyMacroLike: jest.fn(() => { throw new Error('Quick Reply must not evaluate its messages'); }),
        diagnostic: jest.fn(),
        publishNativeEffect: jest.fn(publish => publish()),
    };
    const f = {
        root, directories, settingsFile, session, host,
        read: () => JSON.parse(fs.readFileSync(settingsFile, 'utf8')),
        write: value => fs.writeFileSync(settingsFile, JSON.stringify(value)),
        add(file = 'Target', value = sourceSet()) {
            const filename = path.join(directories.quickreplies, `${file}.json`);
            fs.writeFileSync(filename, JSON.stringify(value));
            return filename;
        },
        select(value) { selection = value; },
        switchSession(value) { currentSession = value; },
        loseOwner() { active = false; },
    };
    f.add();
    return f;
}
function symlink(target, destination, type) {
    try { fs.symlinkSync(target, destination, type); return true; }
    catch (error) { if (['EPERM', 'EACCES', 'ENOTSUP'].includes(error.code)) return false; throw error; }
}
function deferred() {
    let resolve;
    const promise = new Promise(done => { resolve = done; });
    return { promise, resolve };
}
afterEach(() => {
    jest.restoreAllMocks();
    for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('native global Quick Reply source-shaped set links', () => {
    test('on, off and toggle persist source links without executing replies or editing other scopes', async () => {
        const settings = {
            main_api: 'openai', oai_settings: { custom_api_key: 'private-provider', opaque: ['retained'] },
            headless_oai_settings_deleted: ['still-present', 'absent'],
            vendor: { private: { preserved: true } },
            extension_settings: {
                unrelated: { private: ['opaque'] }, tavern_helper: { variables: { untouched: true } },
                quickReply: { selectedPreset: 'Legacy', private: true },
                quickReplyV2: {
                    isEnabled: false, isCombined: true, isPopout: true, showPopoutButton: false, private: { keep: true },
                    config: { opaque: ['config'], setList: [link('dangling', false, { vendor: 1 }), link('Existing', true)] },
                    characterConfigs: { 'card.png': { setList: [link('Character')], private: true } },
                },
            },
        };
        const f = fixture(settings);
        const chat = path.join(f.directories.groupChats, 'unrelated.jsonl');
        fs.writeFileSync(chat, '{"chat_metadata":{"quickReply":{"setList":[{"set":"Chat"}]}}}\n');
        const vault = path.join(f.root, 'secrets.json'); fs.writeFileSync(vault, '{ "api_key": "vault-private" }\n');
        const vaultBefore = fs.readFileSync(vault), chatBefore = fs.readFileSync(chat), setBefore = fs.readFileSync(path.join(f.directories.quickreplies, 'Target.json'));
        const original = structuredClone(settings);
        const cacheSettings = f.session.settings, cacheExtensions = f.session.extensionSettings, cacheSettingsExtensions = f.session.settings.extension_settings;
        const expectLinks = expected => {
            const actual = f.read();
            expect(actual.extension_settings.quickReplyV2.config.setList).toEqual(expected);
            actual.extension_settings.quickReplyV2.config.setList = original.extension_settings.quickReplyV2.config.setList;
            expect(actual).toEqual(original);
            expect(fs.readFileSync(vault)).toEqual(vaultBefore);
            expect(fs.readFileSync(chat)).toEqual(chatBefore);
            expect(fs.readFileSync(path.join(f.directories.quickreplies, 'Target.json'))).toEqual(setBefore);
        };
        const initial = original.extension_settings.quickReplyV2.config.setList;
        expect(await updateNativeQuickReplyGlobalSet(f.host, edit('on', 'Target', false))).toBe(true);
        expectLinks([...initial, link('Target', false)]);
        expect(f.session.settings.extension_settings.quickReplyV2.config.setList).toEqual([...initial, link('Target', false)]);
        expect(f.session.extensionSettings.quickReplyV2.config.setList).toEqual([...initial, link('Target', false)]);
        expect(f.session.settings).toBe(cacheSettings); expect(f.session.extensionSettings).toBe(cacheExtensions);
        expect(f.session.settings.extension_settings).toBe(cacheSettingsExtensions);
        if (process.platform !== 'win32') expect(fs.statSync(f.settingsFile).mode & 0o777).toBe(0o600);
        expect(await updateNativeQuickReplyGlobalSet(f.host, edit('off'))).toBe(true); expectLinks(initial);
        expect(await updateNativeQuickReplyGlobalSet(f.host, edit('toggle'))).toBe(true); expectLinks([...initial, link('Target')]);
        expect(await updateNativeQuickReplyGlobalSet(f.host, edit('toggle'))).toBe(true); expectLinks(initial);
        expect(f.host.emit).not.toHaveBeenCalled(); expect(f.host.applyMacroLike).not.toHaveBeenCalled(); expect(f.host.diagnostic).not.toHaveBeenCalled();
    });

    test.each(['off', 'toggle'])('%s removes only the first duplicate and retains order, visibility and opaque fields', async action => {
        const first = link('Target', false, { private: { first: true } });
        const second = link('Target', true, { private: { second: true } });
        const list = [link('dangling', false, { vendor: ['keep'] }), first, link('Middle', false), second];
        const f = fixture({ extension_settings: { quickReplyV2: { config: { setList: list, private: { keep: true } } } } });
        f.add('00-first', sourceSet()); f.add('99-duplicate', { ...sourceSet(), qrList: [{ label: 'different', message: '/echo not selected' }] });
        expect(await updateNativeQuickReplyGlobalSet(f.host, edit(action))).toBe(true);
        expect(f.read().extension_settings.quickReplyV2.config).toEqual({ setList: [list[0], list[2], second], private: { keep: true } });
    });

    test.each([
        ['on existing', { quickReplyV2: { config: { setList: [link('Target', false, { vendor: 1 }), link('Target', true)] } } }, edit('on')],
        ['off absent', { quickReplyV2: { config: { setList: [link('dangling')] } } }, edit('off')],
        ['legacy on existing', { quickReply: { selectedPreset: 'Target', quickReplyEnabled: true, private: 'keep' } }, edit('on', 'Target', false)],
        ['legacy off absent', { quickReply: { name: 'Legacy' } }, edit('off')],
        ['default on existing', {}, edit('on', 'Default', false)],
        ['default off absent', {}, edit('off')],
    ])('%s is an exact byte-preserving no-op, not a migration or visibility update', async (_name, extensions, requested) => {
        const f = fixture({ extension_settings: extensions }); f.add('Default', sourceSet('Default'));
        fs.writeFileSync(f.settingsFile, ` \n${JSON.stringify({ extension_settings: extensions }, null, 2)}\n`);
        const before = tree(f.root), cache = structuredClone(f.session);
        expect(await updateNativeQuickReplyGlobalSet(f.host, requested)).toBe(true);
        expect(tree(f.root)).toEqual(before);
        expect(f.session).toEqual(cache);
        expect(f.host.publishNativeEffect).not.toHaveBeenCalled();
    });

    test('missing settings remain missing on no-op and source defaults materialize only on a real mutation', async () => {
        const f = fixture(null); f.add('Default', sourceSet('Default'));
        const before = tree(f.root);
        expect(await updateNativeQuickReplyGlobalSet(f.host, edit('on', 'Default', false))).toBe(true);
        expect(await updateNativeQuickReplyGlobalSet(f.host, edit('off'))).toBe(true);
        expect(tree(f.root)).toEqual(before); expect(f.host.publishNativeEffect).not.toHaveBeenCalled();
        expect(await updateNativeQuickReplyGlobalSet(f.host, edit('on', 'Target', false))).toBe(true);
        expect(f.read()).toEqual({ extension_settings: { quickReplyV2: {
            isEnabled: false, isCombined: false, isPopout: false, showPopoutButton: true, characterConfigs: {},
            config: { setList: [link('Default'), link('Target', false)] },
        } } });
    });

    test.each([
        [{ selectedPreset: 'Legacy', name: 'ignored', quickReplyEnabled: true, private: ['retained'] }, 'Legacy', true],
        [{ name: 'Named', quickReplyEnabled: false }, 'Named', false],
        [{}, 'Default', false],
    ])('legacy migration uses the source selectedPreset/name/default fallback and keeps legacy state', async (legacy, selected, enabled) => {
        const f = fixture({ future: { keep: true }, extension_settings: { quickReply: legacy, quickReplyV2: null, sibling: ['keep'] } });
        f.add('migration-selected', sourceSet(selected));
        expect(await updateNativeQuickReplyGlobalSet(f.host, edit('toggle', 'Target', false))).toBe(true);
        expect(f.read()).toEqual({ future: { keep: true }, extension_settings: {
            quickReply: legacy, sibling: ['keep'], quickReplyV2: {
                isEnabled: enabled, isCombined: false, isPopout: false, showPopoutButton: true, characterConfigs: {},
                config: { setList: [link(selected), link('Target', false)] },
            },
        } });
    });

    test.each(['default', 'legacy'])('%s migration does not introduce a dangling implicit link that source loading would omit', async kind => {
        const legacy = { selectedPreset: 'Unavailable', private: 'retained' };
        const f = fixture({ extension_settings: kind === 'legacy' ? { quickReply: legacy } : {} });
        expect(await updateNativeQuickReplyGlobalSet(f.host, edit())).toBe(true);
        expect(f.read().extension_settings.quickReplyV2.config.setList).toEqual([link('Target')]);
        if (kind === 'legacy') expect(f.read().extension_settings.quickReply).toEqual(legacy);
    });

    test('removing the implicit default is a real mutation with an empty persisted source config', async () => {
        const f = fixture({ private: ['keep'] }); f.add('Default', sourceSet('Default'));
        expect(await updateNativeQuickReplyGlobalSet(f.host, edit('off', 'Default'))).toBe(true);
        expect(f.read().extension_settings.quickReplyV2.config.setList).toEqual([]);
        expect(f.read().private).toEqual(['keep']);
    });

    test.each(['target', 'TARGET', 'missing', '../Target'])('unknown exact set %s returns false without storage writes or state creation', async name => {
        const f = fixture(null), before = tree(f.root);
        expect(await updateNativeQuickReplyGlobalSet(f.host, edit('toggle', name))).toBe(false);
        expect(tree(f.root)).toEqual(before); expect(f.host.publishNativeEffect).not.toHaveBeenCalled();
    });

    test('absent bounded library returns false without recreating it', async () => {
        const f = fixture(); fs.rmSync(f.directories.quickreplies, { recursive: true }); const before = tree(f.root);
        expect(await updateNativeQuickReplyGlobalSet(f.host, edit())).toBe(false);
        expect(tree(f.root)).toEqual(before); expect(f.host.publishNativeEffect).not.toHaveBeenCalled();
    });
});

describe('global Quick Reply strict snapshots and failed persistence', () => {
    test.each([
        ['invalid UTF-8', Buffer.from([0xff])], ['invalid JSON', '{'], ['non-object settings', '[]'],
        ['invalid extension container', JSON.stringify({ extension_settings: [] })],
        ['invalid V2 settings', JSON.stringify({ extension_settings: { quickReplyV2: 1 } })],
        ['invalid config', JSON.stringify({ extension_settings: { quickReplyV2: { config: [] } } })],
        ['invalid list', JSON.stringify({ extension_settings: { quickReplyV2: { config: { setList: {} } } } })],
        ['invalid set name', JSON.stringify({ extension_settings: { quickReplyV2: { config: { setList: [{ set: 1 }] } } } })],
        ['invalid visibility', JSON.stringify({ extension_settings: { quickReplyV2: { config: { setList: [{ set: 'Other', isVisible: 'false' }] } } } })],
        ['invalid legacy settings', JSON.stringify({ extension_settings: { quickReply: [] } })],
        ['invalid legacy selected set', JSON.stringify({ extension_settings: { quickReply: { selectedPreset: 1 } } })],
    ])('%s is reported without repairing or overwriting the original', async (_name, bytes) => {
        const f = fixture(); fs.writeFileSync(f.settingsFile, bytes); const before = tree(f.root);
        await expect(updateNativeQuickReplyGlobalSet(f.host, edit())).rejects.toMatchObject({ status: 422, code: 'storage' });
        expect(tree(f.root)).toEqual(before); expect(f.host.publishNativeEffect).not.toHaveBeenCalled();
    });

    test.each(['stored', 'serialized'])('the %s settings size is bounded at 16 MiB without writes', async kind => {
        const f = fixture();
        if (kind === 'stored') fs.writeFileSync(f.settingsFile, Buffer.alloc(maxSettingsBytes + 1, 0x20));
        else {
            const value = { ...emptySettings(), payload: 'x'.repeat(maxSettingsBytes - 100) };
            expect(Buffer.byteLength(JSON.stringify(value))).toBeLessThan(maxSettingsBytes);
            f.write(value);
        }
        const before = tree(f.root);
        await expect(updateNativeQuickReplyGlobalSet(f.host, edit())).rejects.toMatchObject({ status: 413 });
        expect(tree(f.root)).toEqual(before); expect(f.host.publishNativeEffect).not.toHaveBeenCalled();
    });

    test.each(['directory settings', 'symlink settings', 'dangling settings', 'symlink set', 'directory set', 'symlink library', 'outside library', 'symlink root'])('%s is rejected without touching account or external files', async kind => {
        const f = fixture(), external = fixture();
        if (kind === 'directory settings') { fs.unlinkSync(f.settingsFile); fs.mkdirSync(f.settingsFile); }
        if (kind === 'symlink settings' || kind === 'dangling settings') {
            fs.unlinkSync(f.settingsFile);
            if (!symlink(kind === 'symlink settings' ? external.settingsFile : path.join(external.root, 'absent'), f.settingsFile, 'file')) return;
        }
        if (kind === 'symlink set' || kind === 'directory set') {
            const file = path.join(f.directories.quickreplies, 'Target.json'); fs.unlinkSync(file);
            if (kind === 'directory set') fs.mkdirSync(file);
            else if (!symlink(path.join(external.directories.quickreplies, 'Target.json'), file, 'file')) return;
        }
        if (kind === 'symlink library') {
            fs.rmSync(f.directories.quickreplies, { recursive: true });
            if (!symlink(external.directories.quickreplies, f.directories.quickreplies, process.platform === 'win32' ? 'junction' : 'dir')) return;
        }
        if (kind === 'outside library') f.directories.quickreplies = external.directories.quickreplies;
        if (kind === 'symlink root') {
            const alias = path.join(external.root, 'account-alias');
            if (!symlink(f.root, alias, process.platform === 'win32' ? 'junction' : 'dir')) return;
            f.directories.root = alias;
        }
        const before = tree(f.root), outside = tree(external.root);
        await expect(updateNativeQuickReplyGlobalSet(f.host, edit())).rejects.toMatchObject({ status: 422, code: 'storage' });
        expect(tree(f.root)).toEqual(before); expect(tree(external.root)).toEqual(outside);
        expect(f.host.publishNativeEffect).not.toHaveBeenCalled();
    });

    test.each(['corrupt JSON', 'corrupt UTF-8', 'oversized set'])('bounded library rejects %s instead of silently skipping a source error', async kind => {
        const f = fixture(), file = path.join(f.directories.quickreplies, 'Target.json');
        fs.writeFileSync(file, kind === 'corrupt JSON' ? '{' : kind === 'corrupt UTF-8' ? Buffer.from([0xff]) : Buffer.alloc(1024 * 1024 + 1, 0x20));
        const before = tree(f.root);
        await expect(updateNativeQuickReplyGlobalSet(f.host, edit())).rejects.toMatchObject({ status: kind === 'oversized set' ? 413 : 422 });
        expect(tree(f.root)).toEqual(before); expect(f.host.publishNativeEffect).not.toHaveBeenCalled();
    });

    test('a concurrent settings rewrite during the bounded read is rejected without clobbering that rewrite', async () => {
        const f = fixture(), read = fs.readSync;
        const external = JSON.stringify({ private: 'external writer', ...emptySettings() });
        let changed = false;
        jest.spyOn(fs, 'readSync').mockImplementation((fd, bytes, offset, length, position) => {
            const result = read(fd, bytes, offset, length, position);
            if (!changed && bytes.length > 2 && bytes.subarray(0, result).includes(Buffer.from('quickReplyV2'))) {
                changed = true; fs.writeFileSync(f.settingsFile, external);
            }
            return result;
        });
        await expect(updateNativeQuickReplyGlobalSet(f.host, edit())).rejects.toMatchObject({ status: 409 });
        expect(changed).toBe(true); expect(fs.readFileSync(f.settingsFile, 'utf8')).toBe(external);
        expect(f.host.publishNativeEffect).not.toHaveBeenCalled();
        expect(fs.readdirSync(f.root).filter(name => name.startsWith(`${SETTINGS_FILE}.`))).toEqual([]);
    });

    test('atomic write failure remains visible and leaves original files and session cache unchanged', async () => {
        const f = fixture(), before = tree(f.root), cache = structuredClone(f.session), failure = new Error('atomic rename denied');
        const rename = fs.renameSync;
        jest.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
            if (path.resolve(String(to)) === f.settingsFile) throw failure;
            return rename(from, to);
        });
        await expect(updateNativeQuickReplyGlobalSet(f.host, edit())).rejects.toBe(failure);
        expect(tree(f.root)).toEqual(before); expect(f.session).toEqual(cache);
    });
});

const contextLosses = [
    ['owner', f => f.loseOwner()],
    ['account', f => f.switchSession({ ...f.session, handle: 'different-account' })],
    ['session directory', f => { f.session.directories = { ...f.directories, root: path.join(f.root, 'different-root') }; }],
    ['request user', f => { delete f.host.request.user; }],
    ['request account', f => { f.host.request.user.profile.handle = 'different-account'; }],
    ['request directory', f => { f.host.request.user.directories.quickreplies = path.join(f.root, 'different-library'); }],
    ['character selection', f => f.select({ characterId: 'different', chatId: 'room', presetName: 'Preset' })],
    ['group selection', f => f.select({ characterId: 'card', groupId: 'group', chatId: 'room', presetName: 'Preset' })],
    ['chat selection', f => f.select({ characterId: 'card', chatId: 'different', presetName: 'Preset' })],
    ['preset selection', f => f.select({ characterId: 'card', chatId: 'room', presetName: 'different' })],
    ['root directory identity', f => {
        const moved = `${f.root}-original`; roots.push(moved); fs.renameSync(f.root, moved); fs.mkdirSync(f.root);
        fs.writeFileSync(path.join(f.root, SETTINGS_FILE), '{"external":"replacement-root"}');
    }],
    ['library directory identity', f => {
        fs.renameSync(f.directories.quickreplies, `${f.directories.quickreplies}-original`);
        fs.mkdirSync(f.directories.quickreplies); f.add();
    }],
];

describe('global Quick Reply queued save, owner and publication fences', () => {
    test('capture waits for prior Helper saves, refreshes QR session state, and later Helper saves retain it', async () => {
        const f = fixture({ extension_settings: { quickReplyV2: { config: { setList: [] } }, tavern_helper: { variables: { count: 1 } } } });
        const gate = deferred(), before = tree(f.root);
        f.host.flushSettings = jest.fn(async () => {
            await gate.promise;
            const current = await readTavernHelperScope(f.session, { scope: 'global' });
            await saveTavernHelperScope(f.session, { scope: 'global', data: { ...current.data, variables: { count: 2 } }, expectedRevision: current.revision });
        });
        const pending = updateNativeQuickReplyGlobalSet(f.host, edit('on', 'Target', false));
        expect(tree(f.root)).toEqual(before); expect(f.host.publishNativeEffect).not.toHaveBeenCalled();
        gate.resolve(); expect(await pending).toBe(true);
        expect(f.read().extension_settings.tavern_helper.variables).toEqual({ count: 2 });
        expect(f.session.extensionSettings.quickReplyV2.config.setList).toEqual([link('Target', false)]);
        const current = await readTavernHelperScope(f.session, { scope: 'global' });
        await saveTavernHelperScope(f.session, { scope: 'global', data: { ...current.data, variables: { count: 3 } }, expectedRevision: current.revision });
        expect(f.read().extension_settings.tavern_helper.variables).toEqual({ count: 3 });
        expect(f.read().extension_settings.quickReplyV2.config.setList).toEqual([link('Target', false)]);
    });

    test('a failed prior save is propagated, not swallowed or followed by a native write', async () => {
        const f = fixture(), before = tree(f.root), failure = new Error('prior Helper save failed');
        f.host.flushSettings = jest.fn(async () => { throw failure; });
        await expect(updateNativeQuickReplyGlobalSet(f.host, edit())).rejects.toBe(failure);
        expect(tree(f.root)).toEqual(before); expect(f.host.publishNativeEffect).not.toHaveBeenCalled();
    });

    test.each(contextLosses)('%s loss during the save await cannot publish into the old or new context', async (_kind, lose) => {
        const f = fixture(), gate = deferred(); f.host.flushSettings = () => gate.promise;
        const originalSettings = fs.readFileSync(f.settingsFile);
        const pending = updateNativeQuickReplyGlobalSet(f.host, edit());
        lose(f); const expected = tree(f.root); gate.resolve();
        await expect(pending).rejects.toThrow();
        expect(tree(f.root)).toEqual(expected); expect(f.host.publishNativeEffect).not.toHaveBeenCalled();
        if (_kind === 'root directory identity') expect(fs.readFileSync(path.join(`${f.root}-original`, SETTINGS_FILE))).toEqual(originalSettings);
        else expect(fs.readFileSync(f.settingsFile)).toEqual(originalSettings);
    });

    test.each(contextLosses)('%s loss immediately before native publication is fenced inside the managed hook', async (_kind, lose) => {
        const f = fixture(), originalSettings = fs.readFileSync(f.settingsFile);
        let expected;
        f.host.publishNativeEffect = jest.fn(publish => { lose(f); expected = tree(f.root); publish(); });
        await expect(updateNativeQuickReplyGlobalSet(f.host, edit())).rejects.toThrow();
        expect(tree(f.root)).toEqual(expected);
        if (_kind === 'root directory identity') expect(fs.readFileSync(path.join(`${f.root}-original`, SETTINGS_FILE))).toEqual(originalSettings);
        else expect(fs.readFileSync(f.settingsFile)).toEqual(originalSettings);
    });

    test.each(['settings changed', 'settings removed', 'settings appeared', 'settings became directory', 'library entry changed', 'library inventory changed'])('%s at publication cannot be overwritten', async kind => {
        const f = fixture(kind === 'settings appeared' ? null : emptySettings());
        let expected;
        f.host.publishNativeEffect = jest.fn(publish => {
            if (kind === 'settings changed' || kind === 'settings appeared') f.write({ private: 'concurrent-writer', ...emptySettings() });
            if (kind === 'settings removed') fs.unlinkSync(f.settingsFile);
            if (kind === 'settings became directory') { fs.unlinkSync(f.settingsFile); fs.mkdirSync(f.settingsFile); }
            if (kind === 'library entry changed') f.add('Target', { ...sourceSet(), name: 'Renamed' });
            if (kind === 'library inventory changed') f.add('Other', sourceSet('Other'));
            expected = tree(f.root); publish();
        });
        await expect(updateNativeQuickReplyGlobalSet(f.host, edit())).rejects.toMatchObject({ status: 409 });
        expect(tree(f.root)).toEqual(expected);
    });

    test('a settings symlink introduced at publication cannot redirect a write into another account', async () => {
        const f = fixture(), other = fixture(), marker = path.join(f.root, 'symlink-capability');
        if (!symlink(other.settingsFile, marker, 'file')) return;
        fs.unlinkSync(marker);
        const outside = tree(other.root); let expected;
        f.host.publishNativeEffect = jest.fn(publish => {
            fs.unlinkSync(f.settingsFile); fs.symlinkSync(other.settingsFile, f.settingsFile, 'file'); expected = tree(f.root); publish();
        });
        await expect(updateNativeQuickReplyGlobalSet(f.host, edit())).rejects.toMatchObject({ status: 409 });
        expect(tree(f.root)).toEqual(expected); expect(tree(other.root)).toEqual(outside);
    });
});
