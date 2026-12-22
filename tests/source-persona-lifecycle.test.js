import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { inspectSourcePersonaLifecycle, applySourcePersonaLifecycle, readSourcePersonaLifecycleAvatar } from '../dist/src/headless/source-persona-lifecycle.js';
import { readPersonaContext, selectSourcePersona } from '../dist/src/headless/persona-management.js';
import { readSettings, writeSettings } from '../dist/src/headless/session.js';
import { clearGenerations, createGeneration } from '../dist/src/headless/generation-store.js';
import { write as writeCard } from '../dist/src/character-card-parser.js';
import { USER_DIRECTORY_TEMPLATE } from '../dist/src/constants.js';
import { setConfigFilePath } from '../dist/src/util.js';

const image = fs.readFileSync(new URL('../default/content/companion-user.png', import.meta.url));
const character = { characterId: 'hero', chatId: 'room' }, group = { groupId: 'team', chatId: 'shared' };
let root, directories, session, chatFile, groupFile, groupChat;
function update(edit) { const settings = readSettings(directories); edit(settings, settings.power_user); writeSettings(directories, settings); }
function rows(file = chatFile) { return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)); }
function saveRows(file, values) { fs.writeFileSync(file, values.map(row => JSON.stringify(row)).join('\n')); }
function inspect(selection = character) { return inspectSourcePersonaLifecycle(session, selection); }
function apply(document, decision = {}, selection = character, options = {}) {
    return applySourcePersonaLifecycle(session, selection, document, decision, { assertActive() {}, ...options });
}
function connect(id, connectionId = 'hero.png', type = 'character') {
    update((_settings, p) => { p.persona_descriptions[id].connections = [{ type, id: connectionId, privateConnection: ['keep'] }]; });
}
function lock(id, file = chatFile) { const values = rows(file); values[0].chat_metadata.persona = id; saveRows(file, values); }
function bytes() { return fs.readFileSync(path.join(root, 'settings.json')); }

beforeEach(() => {
    setConfigFilePath(path.resolve('default/config.yaml'));
    clearGenerations();
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-source-persona-lifecycle-'));
    directories = Object.fromEntries(Object.entries(USER_DIRECTORY_TEMPLATE).map(([key, value]) => [key, path.join(root, value)]));
    for (const directory of Object.values(directories)) fs.mkdirSync(directory, { recursive: true });
    writeSettings(directories, {
        username: 'Current alias', user_avatar: 'current.png', privateTop: { keep: true },
        extension_settings: { privateExtension: { token: 'never-publish' }, variables: { global: { retained: 1 } } },
        power_user: {
            personas: { 'current.png': 'Current', 'first.png': 'First', 'second.png': 'Second', 'default.png': 'Default', 'locked.png': 'Locked' },
            persona_descriptions: {
                'second.png': { description: 'Second text', vendor: { keep: true } },
                'first.png': { description: 'First text', position: 4, depth: 6, role: 2, lorebook: '', title: 'First title', vendor: ['keep'] },
                'current.png': { description: 'Current text' }, 'default.png': { description: 'Default text' }, 'locked.png': { description: 'Locked text' },
            },
            persona_auto_lock: false, persona_allow_multi_connections: false, default_persona: null,
            persona_description: 'Active text', persona_description_position: 9, persona_description_depth: 3, persona_description_role: 0,
            persona_description_lorebook: 'Active book', privatePower: { keep: true },
        },
    });
    session = { handle: 'source-persona-lifecycle', directories, settings: readSettings(directories), extensionSettings: {}, userName: 'Current alias', characterAvatar: '' };
    for (const id of Object.keys(readSettings(directories).power_user.personas)) fs.writeFileSync(path.join(directories.avatars, id), image);
    fs.writeFileSync(path.join(directories.characters, 'hero.png'), writeCard(image, JSON.stringify({ name: 'Hero', first_mes: 'Hello {{user}}', data: { name: 'Hero', first_mes: 'Hello {{user}}', extensions: {} } })));
    fs.mkdirSync(path.join(directories.chats, 'hero'), { recursive: true });
    chatFile = path.join(directories.chats, 'hero', 'room.jsonl');
    const history = [{ user_name: 'Historical alias', character_name: 'Hero', privateHeader: ['keep'], chat_metadata: { variables: { local: 1 }, privateMetadata: { keep: true } } },
        { name: 'Historical user', is_user: true, mes: 'Old user text', extra: { private: true } },
        { name: 'Hero', is_user: false, mes: 'Reply', swipes: ['First', 'Reply'], swipe_id: 1 }];
    saveRows(chatFile, history);
    groupFile = path.join(directories.groups, 'team.json');
    fs.writeFileSync(groupFile, JSON.stringify({ name: 'Team', members: ['hero.png'], chats: ['shared', 'descriptor-current'], chat_id: 'descriptor-current', privateGroup: ['keep'] }));
    groupChat = path.join(directories.groupChats, 'shared.jsonl'); saveRows(groupChat, history);
});
afterEach(() => { jest.restoreAllMocks(); clearGenerations(); fs.rmSync(root, { recursive: true, force: true }); });

describe('source automatic Persona inventory and two-phase repair', () => {
    test('repairs the current avatar in source filename order, independently of catalog registration', async () => {
        fs.unlinkSync(path.join(directories.avatars, 'current.png'));
        for (const id of ['Zebra.png', 'apple.png']) fs.writeFileSync(path.join(directories.avatars, id), image);
        const document = inspect();
        expect(document.proposalId).toBe('apple.png');
        expect((await apply(document)).inspection.selectedId).toBe('apple.png');
        expect(readSettings(directories).power_user.personas).not.toHaveProperty(['apple.png']);
    });

    test('inspects actual unregistered image files without selecting or importing them; native context remains registered-only', async () => {
        fs.writeFileSync(path.join(directories.avatars, '000-owned.png'), image);
        fs.writeFileSync(path.join(directories.avatars, 'notes.txt'), 'not an image');
        fs.mkdirSync(path.join(directories.avatars, 'subdirectory'));
        fs.unlinkSync(path.join(directories.avatars, 'current.png'));
        const before = bytes(), transcript = fs.readFileSync(chatFile), document = inspect();
        expect(document).toMatchObject({ phase: 'repair', selectedId: 'current.png', proposalId: '000-owned.png', reason: 'repair', choiceIds: [], target: { type: 'character', id: 'hero.png' } });
        expect(document.avatarIds).toContain('000-owned.png'); expect(document.avatarIds).not.toContain('notes.txt');
        expect(bytes()).toEqual(before); expect(fs.readFileSync(chatFile)).toEqual(transcript);
        expect((await readPersonaContext(session, { selection: { kind: 'character', id: 'hero', chatId: 'room' } })).proposedId).not.toBe('000-owned.png');
        expect(readSourcePersonaLifecycleAvatar(session, '000-owned.png')).toMatchObject({ id: '000-owned.png', mimeType: 'image/png', bytes: image });
        await expect(selectSourcePersona(session, character, '000-owned.png', 'invalid', { assertActive() {} })).rejects.toMatchObject({ status: 409 });
    });

    test('repair to an unregistered owned image preserves active fields, never imports or auto-locks, then resolves connections', async () => {
        fs.writeFileSync(path.join(directories.avatars, '000-owned.png'), image); fs.unlinkSync(path.join(directories.avatars, 'current.png'));
        connect('first.png'); update((_settings, p) => { p.persona_auto_lock = true; });
        const result = await apply(inspect()), settings = readSettings(directories);
        expect(result).toMatchObject({ changed: true, autoLocked: false, reason: 'repair', inspection: { phase: 'resolve', proposalId: 'first.png', reason: 'character' } });
        expect(settings).toMatchObject({ user_avatar: '000-owned.png', username: 'Current alias', power_user: { persona_description: 'Active text', persona_description_position: 9, persona_description_depth: 3, persona_description_lorebook: 'Active book' } });
        expect(settings.power_user.personas['000-owned.png']).toBeUndefined(); expect(settings.power_user.persona_descriptions['000-owned.png']).toBeUndefined();
        expect(rows()[0].chat_metadata.persona).toBeUndefined();
        const resolved = await apply(result.inspection);
        expect(resolved).toMatchObject({ autoLocked: true, inspection: { selectedId: 'first.png', reason: 'chat' } });
    });

    test('registered repair occurs before a preexisting chat lock and its auto-lock changes next-phase priority', async () => {
        fs.unlinkSync(path.join(directories.avatars, 'current.png')); lock('locked.png'); connect('first.png');
        update((_settings, p) => { p.persona_auto_lock = true; p.default_persona = 'second.png'; });
        const initial = inspect(); expect(initial).toMatchObject({ phase: 'repair', proposalId: 'default.png' });
        const repaired = await apply(initial);
        expect(repaired).toMatchObject({ autoLocked: true, inspection: { phase: 'resolve', proposalId: 'default.png', reason: 'chat' } });
        expect(rows()[0].chat_metadata.persona).toBe('default.png');
        await expect(apply(initial)).rejects.toMatchObject({ status: 409, code: 'conflict' });
    });

    test('empty or invalid-only inventory clears missing references without inventing an avatar', async () => {
        for (const name of fs.readdirSync(directories.avatars)) fs.unlinkSync(path.join(directories.avatars, name));
        fs.writeFileSync(path.join(directories.avatars, 'broken.png'), image.subarray(0, 33));
        lock('locked.png'); update((_settings, p) => { p.persona_auto_lock = true; });
        const document = inspect(); expect(document).toMatchObject({ phase: 'resolve', avatarIds: [], proposalId: null });
        const result = await apply(document);
        expect(result).toMatchObject({ changed: true, autoLocked: false, inspection: { avatarIds: [], selectedId: 'current.png', proposalId: null } });
        expect(readSettings(directories).power_user.default_persona).toBeNull(); expect(rows()[0].chat_metadata.persona).toBeUndefined();
        expect(() => readSourcePersonaLifecycleAvatar(session, 'broken.png')).toThrow();
    });

    test('supported unregistered BMP returns its actual bytes rather than PNG fallback pixels', () => {
        const bmp = Buffer.alloc(58); bmp.write('BM'); bmp.writeUInt32LE(58, 2); bmp.writeUInt32LE(54, 10); bmp.writeUInt32LE(40, 14);
        bmp.writeInt32LE(1, 18); bmp.writeInt32LE(1, 22); bmp.writeUInt16LE(1, 26); bmp.writeUInt16LE(24, 28); bmp.writeUInt32LE(4, 34); bmp[54] = 255;
        fs.writeFileSync(path.join(directories.avatars, 'owned.bmp'), bmp);
        expect(inspect().avatarIds).toContain('owned.bmp');
        expect(readSourcePersonaLifecycleAvatar(session, 'owned.bmp')).toMatchObject({ mimeType: 'image/bmp', bytes: bmp });
    });
});

describe('source priority, choices, activation and automatic locks', () => {
    test('chat wins, connection matching ignores type and uses descriptor order, then default/current', async () => {
        connect('first.png', 'hero.png', 'group'); connect('second.png'); update((_settings, p) => { p.default_persona = 'default.png'; });
        expect(inspect()).toMatchObject({ reason: 'character', proposalId: 'second.png' });
        lock('locked.png'); expect(inspect()).toMatchObject({ reason: 'chat', proposalId: 'locked.png' });
        lock('missing.png'); const result = await apply(inspect());
        expect(result.inspection.selectedId).toBe('second.png'); expect(rows()[0].chat_metadata.persona).toBeUndefined();
        update((_settings, p) => { p.persona_descriptions['first.png'].connections = []; p.persona_descriptions['second.png'].connections = []; });
        expect(inspect()).toMatchObject({ reason: 'default', proposalId: 'default.png' });
        update((_settings, p) => { p.default_persona = null; }); expect(inspect()).toMatchObject({ reason: 'current', proposalId: 'second.png' });
    });

    test.each([character, group])('keeps an unavailable first connection ahead of usable avatars for %j', async selection => {
        const target = selection.groupId ?? 'hero.png';
        connect('first.png', target); connect('second.png', target);
        fs.unlinkSync(path.join(directories.avatars, 'second.png'));
        update((_settings, p) => { p.persona_auto_lock = true; p.default_persona = 'default.png'; });
        const document = inspect(selection);
        expect(document).toMatchObject({ phase: 'resolve', reason: 'character', proposalId: 'second.png', choiceIds: [] });
        expect(document.avatarIds).not.toContain('second.png');
        await expect(apply(document, {}, selection, { explicitId: 'second.png' })).rejects.toMatchObject({ code: 'not_found' });
        const saved = await apply(document, {}, selection);
        expect(saved).toMatchObject({ reason: 'character', identityChanged: true, autoLocked: true, inspection: { selectedId: 'second.png', phase: 'repair' } });
        expect(readSettings(directories)).toMatchObject({ username: 'Second', power_user: { persona_description: 'Second text' } });
        expect(rows(selection.groupId ? groupChat : chatFile)[0].chat_metadata.persona).toBe('second.png');
    });

    test('a descriptor-only connection without pixels switches without importing or locking an identity', async () => {
        fs.unlinkSync(path.join(directories.avatars, 'first.png'));
        update((_settings, p) => { delete p.personas['first.png']; p.persona_auto_lock = true; });
        connect('first.png');
        const saved = await apply(inspect());
        expect(saved).toMatchObject({ identityChanged: true, autoLocked: false, inspection: { selectedId: 'first.png' } });
        expect(readSettings(directories)).toMatchObject({ username: 'Current alias', power_user: { persona_description: 'Active text' } });
        expect(readSettings(directories).power_user.personas['first.png']).toBeUndefined();
        expect(rows()[0].chat_metadata.persona).toBeUndefined();
    });

    test('switch activates registered fields and preserves opaque data and historical transcript', async () => {
        connect('first.png'); const history = rows();
        await apply(inspect());
        expect(readSettings(directories)).toMatchObject({ username: 'First', user_avatar: 'first.png', privateTop: { keep: true },
            extension_settings: { privateExtension: { token: 'never-publish' } }, power_user: { persona_description: 'First text', persona_description_position: 4,
                persona_description_depth: 6, persona_description_role: 2, persona_description_lorebook: '', persona_descriptions: { 'first.png': { title: 'First title', vendor: ['keep'] } }, privatePower: { keep: true } } });
        expect(rows()).toEqual(history);
    });

    test.each(['chat', 'character', 'default'])('same-ID %s resolution auto-locks without replacing an alias or active fields', async reason => {
        update((_settings, p) => { p.persona_auto_lock = true; if (reason === 'default') p.default_persona = 'current.png'; });
        if (reason === 'chat') lock('current.png');
        if (reason === 'character') connect('current.png');
        const document = inspect(); expect(document.reason).toBe(reason);
        await apply(document);
        expect(readSettings(directories)).toMatchObject({ username: 'Current alias', power_user: { persona_description: 'Active text', persona_description_position: 9 } });
        expect(rows()[0].chat_metadata.persona).toBe('current.png');
    });

    test('mere current fallback does not auto-lock and clears a missing lock', async () => {
        update((_settings, p) => { p.persona_auto_lock = true; }); lock('missing.png');
        const result = await apply(inspect());
        expect(result.autoLocked).toBe(false); expect(readSettings(directories).user_avatar).toBe('current.png');
        expect(readSettings(directories).power_user.default_persona).toBeNull(); expect(rows()[0].chat_metadata.persona).toBeUndefined();
    });

    test.each(['default', 'None', 'empty inventory'])('uses the registered missing default for this decision before clearing it: %s', async mode => {
        if (mode === 'None') { connect('first.png'); connect('second.png'); }
        if (mode === 'empty inventory') {
            for (const id of fs.readdirSync(directories.avatars)) fs.unlinkSync(path.join(directories.avatars, id));
        } else fs.unlinkSync(path.join(directories.avatars, 'default.png'));
        update((_settings, p) => { p.persona_auto_lock = true; p.default_persona = 'default.png'; p.persona_allow_multi_connections = true; });
        lock('gone.png');
        const document = inspect();
        expect(document.avatarIds).not.toContain('default.png');
        expect(document.proposalId).toBe(mode === 'None' ? null : 'default.png');
        const saved = await apply(document, mode === 'None' ? { choiceId: null } : {});
        expect(saved).toMatchObject({ identityChanged: true, reason: 'default', autoLocked: true });
        expect(readSettings(directories)).toMatchObject({ user_avatar: 'default.png', username: 'Default', power_user: { default_persona: null, persona_description: 'Default text' } });
        expect(rows()[0].chat_metadata.persona).toBe('default.png');
        expect(fs.existsSync(path.join(directories.avatars, 'default.png'))).toBe(false);
    });

    test('a missing unregistered default changes only the avatar and does not invent a name or lock', async () => {
        update((_settings, p) => { p.persona_auto_lock = true; p.default_persona = 'gone.png'; });
        expect(await apply(inspect())).toMatchObject({ identityChanged: true, reason: 'default', autoLocked: false });
        const settings = readSettings(directories);
        expect(settings).toMatchObject({ username: 'Current alias', user_avatar: 'gone.png', power_user: { default_persona: null, persona_description: 'Active text' } });
        expect(settings.power_user.personas).not.toHaveProperty(['gone.png']);
        expect(rows()[0].chat_metadata.persona).toBeUndefined();
    });

    test('multiple connections never choose an implicit first, None uses valid default/current, and invalid choices do not write', async () => {
        connect('first.png'); connect('second.png'); update((_settings, p) => { p.persona_allow_multi_connections = true; p.default_persona = 'default.png'; });
        const document = inspect(), before = bytes(); expect(document).toMatchObject({ proposalId: null, choiceIds: ['second.png', 'first.png'] });
        await expect(apply(document)).rejects.toMatchObject({ code: 'confirmation_required' });
        await expect(apply(document, { choiceId: 'locked.png' })).rejects.toMatchObject({ code: 'validation' }); expect(bytes()).toEqual(before);
        expect((await apply(document, { choiceId: null })).inspection.selectedId).toBe('default.png');
        update((_settings, p) => { p.default_persona = null; });
        expect((await apply(inspect(), { choiceId: null })).inspection.selectedId).toBe('default.png');
        expect((await apply(inspect(), { choiceId: 'first.png' })).inspection.selectedId).toBe('first.png');
    });

    test('removeConnections removes only matching type+id across all descriptors including unavailable ones', async () => {
        connect('first.png'); connect('second.png');
        update((_settings, p) => {
            p.persona_allow_multi_connections = true;
            p.persona_descriptions['second.png'].connections.push({ type: 'group', id: 'hero.png', private: 'keep' }, { type: 'character', id: 'other.png', private: 'keep' });
            p.persona_descriptions['orphan.png'] = { private: ['preserve'], connections: [{ type: 'character', id: 'hero.png', private: 'remove' }] };
        });
        await apply(inspect(), { choiceId: null, removeConnections: true });
        const p = readSettings(directories).power_user;
        expect(p.persona_descriptions['first.png'].connections).toEqual([]);
        expect(p.persona_descriptions['second.png']).toMatchObject({ vendor: { keep: true }, connections: [{ type: 'group', id: 'hero.png', private: 'keep' }, { type: 'character', id: 'other.png', private: 'keep' }] });
        expect(p.persona_descriptions['orphan.png']).toEqual({ private: ['preserve'], connections: [] });
    });
});

describe('source implicit same-ID Persona creation before locking', () => {
    function unregistered(reason = 'default') {
        update((_settings, p) => {
            delete p.personas['current.png'];
            delete p.persona_descriptions['current.png'];
            p.persona_auto_lock = true;
            p.default_persona = reason === 'default' ? 'current.png' : null;
            if (reason === 'character') p.persona_descriptions['current.png'] = { description: 'Stale text', title: 'Stale title', vendor: 'discard',
                connections: [{ type: 'character', id: 'hero.png' }] };
        });
    }

    test.each(['default', 'character'])('awaits PERSONA_CREATED for same-ID unregistered %s before locking without activating its new descriptor', async reason => {
        unregistered(reason);
        const original = readSettings(directories), history = rows();
        let release, reached;
        const pending = new Promise(resolve => { reached = resolve; }), gate = new Promise(resolve => { release = resolve; });
        const events = [];
        const applying = apply(inspect(), {}, character, { async emit(event, args) {
            events.push(event);
            expect(event).toBe('persona_created');
            expect(args).toEqual([{ avatarId: 'current.png', name: 'Current alias', description: '', title: '' }]);
            expect(readSettings(directories).power_user.persona_descriptions['current.png']).toEqual({ description: '', position: 0, depth: 2, role: 0, lorebook: '', connections: [], title: '' });
            expect(rows()).toEqual(history);
            reached(); await gate;
            const before = { metadata: rows()[0].chat_metadata, globals: readSettings(directories).extension_settings.variables.global };
            const after = { metadata: { ...before.metadata, variables: { ...before.metadata.variables, created: 'local' } }, globals: { ...before.globals, created: 'global' } };
            const values = rows(); values[0].chat_metadata = after.metadata; saveRows(chatFile, values);
            update(settings => { settings.extension_settings.variables.global = after.globals; });
            return { before, after, metadataSaved: true };
        } });
        await pending; expect(rows()[0].chat_metadata.persona).toBeUndefined(); release();
        const result = await applying, settings = readSettings(directories);
        expect(events).toEqual(['persona_created']);
        expect(result).toMatchObject({ changed: true, identityChanged: false, autoLocked: true, reason, groupReloadNeeded: false });
        expect(result).not.toHaveProperty('greeting');
        expect(settings.power_user.personas['current.png']).toBe('Current alias');
        for (const key of ['persona_description', 'persona_description_position', 'persona_description_depth', 'persona_description_role', 'persona_description_lorebook']) expect(settings.power_user[key]).toEqual(original.power_user[key]);
        expect(settings.username).toBe(original.username); expect(settings.user_avatar).toBe(original.user_avatar);
        expect(settings.extension_settings.variables.global).toEqual({ retained: 1, created: 'global' });
        expect(rows()[0].chat_metadata).toMatchObject({ persona: 'current.png', variables: { local: 1, created: 'local' } });
        expect(rows().slice(1)).toEqual(history.slice(1));
    });

    test.each(['autolock off', 'no context', 'no chosen chatPersona', 'None without default', 'repair', 'other unregistered selection'])('does not import an unregistered avatar for %s', async mode => {
        unregistered();
        let selection = character, decision = {};
        if (mode === 'autolock off') update((_settings, p) => { p.persona_auto_lock = false; });
        if (mode === 'no context') selection = {};
        if (mode === 'no chosen chatPersona') update((_settings, p) => { p.default_persona = null; });
        if (mode === 'None without default') {
            connect('first.png'); connect('second.png');
            update((_settings, p) => { p.default_persona = null; p.persona_allow_multi_connections = true; });
            decision = { choiceId: null };
        }
        if (mode === 'repair') { fs.unlinkSync(path.join(directories.avatars, 'current.png')); fs.writeFileSync(path.join(directories.avatars, '000-owned.png'), image); }
        if (mode === 'other unregistered selection') { fs.writeFileSync(path.join(directories.avatars, 'owned.png'), image); update((_settings, p) => { p.default_persona = 'owned.png'; }); }
        const emit = jest.fn(), result = await apply(inspect(selection), decision, selection, { emit });
        expect(result.autoLocked).toBe(false); expect(emit).not.toHaveBeenCalled();
        const p = readSettings(directories).power_user;
        for (const id of ['current.png', '000-owned.png', 'owned.png']) { expect(p.personas[id]).toBeUndefined(); expect(p.persona_descriptions[id]).toBeUndefined(); }
        expect(rows()[0].chat_metadata.persona).toBeUndefined();
    });

    test.each(['owner loss', 'hook failure', 'settings', 'avatar', 'chat', 'unacknowledged variables', 'non-variable metadata', 'forged before'])('stops before the later lock after PERSONA_CREATED %s without rollback or replay', async mode => {
        unregistered(); let active = true, calls = 0;
        await expect(apply(inspect(), {}, character, { assertActive() { if (!active) throw Error('Owner lost'); }, async emit() {
            calls++; await Promise.resolve();
            const before = { metadata: rows()[0].chat_metadata, globals: readSettings(directories).extension_settings.variables.global }, after = structuredClone(before);
            if (mode === 'owner loss') active = false;
            if (mode === 'hook failure') throw Error('Creation hook failed');
            if (mode === 'settings') update((_settings, p) => { p.persona_auto_lock = false; });
            if (mode === 'avatar') fs.unlinkSync(path.join(directories.avatars, 'current.png'));
            if (mode === 'chat') { const values = rows(); values[1].mes = 'Concurrent history'; saveRows(chatFile, values); }
            if (mode === 'unacknowledged variables') { const values = rows(); values[0].chat_metadata.variables.injected = true; saveRows(chatFile, values); return; }
            if (mode === 'non-variable metadata') { after.metadata.persona = 'locked.png'; const values = rows(); values[0].chat_metadata = after.metadata; saveRows(chatFile, values); }
            if (mode === 'forged before') before.globals.retained = 99;
            return { before, after, metadataSaved: mode === 'non-variable metadata' };
        } })).rejects.toMatchObject({ status: 409, code: 'unknown', retryable: false });
        expect(calls).toBe(1); expect(readSettings(directories).power_user.personas['current.png']).toBe('Current alias');
        expect(rows()[0].chat_metadata.persona).toBe(mode === 'non-variable metadata' ? 'locked.png' : undefined);
    });

    test('keeps explicit source selection registered-only before any implicit creation', async () => {
        unregistered(); const settings = bytes(), transcript = fs.readFileSync(chatFile), emit = jest.fn();
        await expect(apply(inspect(), {}, character, { explicitId: 'current.png', emit })).rejects.toMatchObject({ status: 404, code: 'not_found' });
        expect(bytes()).toEqual(settings); expect(fs.readFileSync(chatFile)).toEqual(transcript); expect(emit).not.toHaveBeenCalled();
    });
});

describe('attached conversations and nonretryable publication fences', () => {
    test('group selection uses the attached chat, not descriptor current, and returns reload only for untainted switches', async () => {
        connect('first.png', 'team', 'group'); update((_settings, p) => { p.persona_auto_lock = true; });
        const descriptor = fs.readFileSync(groupFile), messages = rows(groupChat).slice(1);
        const result = await apply(inspect(group), {}, group);
        expect(result).toMatchObject({ groupReloadNeeded: true, autoLocked: true });
        expect(rows(groupChat)[0].chat_metadata.persona).toBe('first.png'); expect(rows(groupChat).slice(1)).toEqual(messages);
        expect(fs.readFileSync(groupFile)).toEqual(descriptor); expect(fs.existsSync(path.join(directories.groupChats, 'descriptor-current.jsonl'))).toBe(false);
        update((_settings, p) => { p.persona_auto_lock = false; });
        const values = rows(groupChat); delete values[0].chat_metadata.persona; values[0].chat_metadata.tainted = true; saveRows(groupChat, values); connect('second.png', 'team', 'group');
        expect((await apply(inspect(group), {}, group)).groupReloadNeeded).toBe(false);
    });

    test.each(['settings', 'unregistered inventory', 'avatar identity', 'character', 'transcript', 'group membership', 'group attachment'])('rejects pre-apply %s drift without publication', async kind => {
        const selection = kind.startsWith('group') ? group : character, document = inspect(selection);
        if (kind === 'settings') update(settings => { settings.username = 'Concurrent alias'; });
        if (kind === 'unregistered inventory') fs.writeFileSync(path.join(directories.avatars, 'new-owned.png'), image);
        if (kind === 'avatar identity') { const target = path.join(directories.avatars, 'first.png'); fs.renameSync(target, `${target}.old`); fs.writeFileSync(target, image); fs.unlinkSync(`${target}.old`); }
        if (kind === 'character') fs.writeFileSync(path.join(directories.characters, 'hero.png'), writeCard(image, JSON.stringify({ name: 'Changed' })));
        if (kind === 'transcript') { const values = rows(); values[1].mes = 'Concurrent history'; saveRows(chatFile, values); }
        if (kind.startsWith('group')) { const descriptor = JSON.parse(fs.readFileSync(groupFile)); if (kind === 'group membership') descriptor.members = []; else descriptor.chats = ['descriptor-current']; fs.writeFileSync(groupFile, JSON.stringify(descriptor)); }
        const before = bytes(), transcript = fs.readFileSync(selection === group ? groupChat : chatFile);
        await expect(apply(document, {}, selection)).rejects.toMatchObject({ status: kind === 'group attachment' ? 404 : 409 });
        expect(bytes()).toEqual(before); expect(fs.readFileSync(selection === group ? groupChat : chatFile)).toEqual(transcript);
    });

    test.each(['same character another chat', 'same group another chat', 'another group shared chat'])('blocks active and unresolved %s admissions', async mode => {
        const grouped = mode !== 'same character another chat', selection = grouped ? group : character;
        connect('first.png', grouped ? 'team' : 'hero.png', grouped ? 'group' : 'character');
        const document = inspect(selection), before = bytes();
        createGeneration({ handle: session.handle, characterId: mode === 'another group shared chat' ? 'other-team' : grouped ? 'team' : 'hero',
            targetKind: grouped ? 'group' : 'character', chatId: mode === 'another group shared chat' ? 'shared' : 'another-chat', clientRequestId: `lifecycle-${mode}`, type: 'normal', directories });
        for (const state of ['active', 'unresolved']) {
            await expect(apply(document, {}, selection)).rejects.toMatchObject({ status: 409, code: 'conflict', message: expect.stringContaining(state) });
            expect(bytes()).toEqual(before); clearGenerations();
        }
    });

    test('cancel before publication writes nothing; post-settings cancellation is unknown and does not write the chat lock', async () => {
        connect('first.png'); update((_settings, p) => { p.persona_auto_lock = true; });
        const document = inspect(), before = bytes(), transcript = fs.readFileSync(chatFile);
        await expect(apply(document, {}, character, { assertActive() { throw new Error('cancelled'); } })).rejects.toThrow('cancelled');
        expect(bytes()).toEqual(before);
        await expect(apply(document, {}, character, { assertActive() { if (readSettings(directories).user_avatar === 'first.png') throw new Error('cancelled after settings'); } })).rejects.toMatchObject({ code: 'unknown', retryable: false });
        expect(readSettings(directories).user_avatar).toBe('first.png'); expect(fs.readFileSync(chatFile)).toEqual(transcript);
    });

    test('publication failure is unknown, has no retry or rollback, and preserves historical rows', async () => {
        connect('first.png'); update((_settings, p) => { p.persona_auto_lock = true; });
        const document = inspect(), transcript = fs.readFileSync(chatFile), rename = fs.renameSync; let attempts = 0;
        jest.spyOn(fs, 'renameSync').mockImplementation((source, destination) => {
            if (destination === chatFile) { attempts++; throw Object.assign(new Error('write failed'), { code: 'EIO' }); }
            return rename(source, destination);
        });
        await expect(apply(document)).rejects.toMatchObject({ status: 409, code: 'unknown', retryable: false });
        expect(attempts).toBe(1); expect(readSettings(directories).user_avatar).toBe('first.png'); expect(fs.readFileSync(chatFile)).toEqual(transcript);
    });

    test.each(['registered avatar', 'unregistered avatar', 'avatar directory'])('never follows a symlink %s', kind => {
        const target = kind === 'avatar directory' ? directories.avatars : path.join(directories.avatars, kind === 'registered avatar' ? 'first.png' : 'unregistered.png');
        if (kind === 'unregistered avatar') fs.writeFileSync(target, image);
        const original = `${target}.original`; fs.renameSync(target, original); fs.symlinkSync(original, target, kind === 'avatar directory' ? 'junction' : 'file');
        const before = bytes(); expect(() => inspect()).toThrow(); expect(bytes()).toEqual(before);
    });
});

describe('pristine automatic greetings and owner-acknowledged hook maps', () => {
    function pristine(first = 'Hello {{user}} {{getvar::hook}} {{getglobalvar::hook}} {{setvar::native::kept}}') {
        fs.writeFileSync(path.join(directories.characters, 'hero.png'), writeCard(image, JSON.stringify({ name: 'Hero', first_mes: first,
            data: { name: 'Hero', first_mes: first, extensions: { api_key: 'card-private-key', vendor: 'retained' } } })));
        saveRows(chatFile, [rows()[0], { name: 'Hero', is_user: false, mes: 'Original greeting', extra: {} }]);
        connect('first.png');
    }

    test('awaits one sanitized CHARACTER_EDITED before the worker, retaining exact acknowledged local/global writes and native effects', async () => {
        pristine();
        const events = [];
        const result = await apply(inspect(), {}, character, { async emit(event, args) {
            events.push([event, args]);
            expect(rows()[1].mes).toBe('Original greeting');
            expect(JSON.stringify(args)).not.toContain('card-private-key');
            const before = { metadata: rows()[0].chat_metadata, globals: readSettings(directories).extension_settings.variables.global };
            const after = { metadata: { ...before.metadata, variables: { ...before.metadata.variables, hook: 'local-hook' } },
                globals: { ...before.globals, hook: 'global-hook' } };
            const values = rows(); values[0].chat_metadata = after.metadata; saveRows(chatFile, values);
            update(settings => { settings.extension_settings.variables.global = after.globals; });
            return { before, after, metadataSaved: true };
        } });
        expect(events.map(([event]) => event)).toEqual(['character_edited']);
        expect(result.greeting.refreshed).toBe(true);
        expect(rows()[1].mes).toContain('Hello First local-hook global-hook');
        expect(rows()[0].chat_metadata.variables).toMatchObject({ local: 1, hook: 'local-hook', native: 'kept' });
        expect(readSettings(directories).extension_settings.variables.global).toEqual({ retained: 1, hook: 'global-hook' });
        expect(rows()[0]).toMatchObject({ privateHeader: ['keep'], chat_metadata: { privateMetadata: { keep: true } } });
    });

    test('acknowledges an equal-map successful local save that only normalizes JSONL encoding', async () => {
        pristine('Hello {{user}}');
        const values = rows(); fs.writeFileSync(chatFile, values.map(value => JSON.stringify(value, null, 0)).join('\n') + '\n\n');
        const result = await apply(inspect(), {}, character, { async emit() {
            const metadata = rows()[0].chat_metadata, globals = readSettings(directories).extension_settings.variables.global;
            saveRows(chatFile, rows());
            return { before: { metadata, globals }, after: { metadata, globals }, metadataSaved: true };
        } });
        expect(result.greeting.refreshed).toBe(true); expect(rows()[1].mes).toBe('Hello First');
    });

    test('rebuilds the greeting from the shared public CHARACTER_EDITED card, including nested alternates', async () => {
        pristine('Before {{user}}');
        const cardFile = path.join(directories.characters, 'hero.png'), cardBytes = fs.readFileSync(cardFile);
        const result = await apply(inspect(), {}, character, { async emit(event, args) {
            expect(event).toBe('character_edited');
            const edited = args[0].detail.character;
            expect(JSON.stringify(edited)).not.toContain('card-private-key');
            edited.name = 'Edited Hero';
            edited.first_mes = 'Edited {{char}}/{{user}}';
            edited.data.alternate_greetings = ['Alternate {{char}}/{{user}}'];
        } });
        expect(result.greeting.refreshed).toBe(true);
        expect(rows()[1]).toMatchObject({ name: 'Edited Hero', mes: 'Edited Edited Hero/First',
            swipes: ['Edited Edited Hero/First', 'Alternate Edited Hero/First'], swipe_id: 0 });
        expect(fs.readFileSync(cardFile)).toEqual(cardBytes);
    });

    test.each(['unacknowledged variables', 'non-variable metadata', 'message rewrite', 'unrelated settings', 'forged before'])('does not bless %s during the hook', async mode => {
        pristine('Hello {{user}}'); let calls = 0;
        await expect(apply(inspect(), {}, character, { async emit() {
            calls++;
            const before = { metadata: rows()[0].chat_metadata, globals: readSettings(directories).extension_settings.variables.global };
            const after = structuredClone(before), values = rows();
            if (mode === 'unacknowledged variables') { values[0].chat_metadata.variables.injected = 'bad'; saveRows(chatFile, values); return; }
            if (mode === 'non-variable metadata') { after.metadata.persona = 'locked.png'; values[0].chat_metadata = after.metadata; }
            if (mode === 'message rewrite') values[1].mes = 'Unapproved replacement';
            if (mode === 'unrelated settings') update(settings => { settings.privateTop = { replaced: true }; });
            if (mode === 'forged before') before.metadata.variables.local = 'not the inspected value';
            saveRows(chatFile, values);
            return { before, after, metadataSaved: true };
        } })).rejects.toMatchObject({ code: 'unknown', retryable: false });
        expect(calls).toBe(1);
        expect(rows()[1].mes).toBe(mode === 'message rewrite' ? 'Unapproved replacement' : 'Original greeting');
    });

    test('hook cancellation after identity publication is unknown and is never retried or swallowed', async () => {
        pristine(); let calls = 0;
        await expect(apply(inspect(), {}, character, { async emit() { calls++; throw new Error('hook failed'); } })).rejects.toMatchObject({ code: 'unknown', retryable: false });
        expect(calls).toBe(1); expect(rows()[1].mes).toBe('Original greeting'); expect(readSettings(directories).user_avatar).toBe('first.png');
    });

    test.each(['tainted', 'multirow'])('does not emit greeting hooks for a %s transcript', async mode => {
        pristine(); const values = rows();
        if (mode === 'tainted') values[0].chat_metadata.tainted = true;
        if (mode === 'multirow') values.push({ name: 'Hero', mes: 'Existing history' });
        saveRows(chatFile, values); const emit = jest.fn();
        expect((await apply(inspect(), {}, character, { emit })).greeting.refreshed).toBe(false);
        expect(emit).not.toHaveBeenCalled(); expect(rows()).toEqual(values);
    });

    test.each(['user', 'system'])('awaits CHARACTER_EDITED for a single %s row but never replaces its history', async role => {
        pristine('{{incvar::unpublishedGreeting}}{{incglobalvar::unpublishedGreeting}}');
        const values = rows(); values[1][role === 'user' ? 'is_user' : 'is_system'] = true; saveRows(chatFile, values);
        const transcript = fs.readFileSync(chatFile), events = [], card = fs.readFileSync(path.join(directories.characters, 'hero.png'));
        const result = await apply(inspect(), {}, character, { async emit(event, args) {
            await Promise.resolve(); events.push(event);
            expect(readSettings(directories).user_avatar).toBe('first.png');
            args[0].detail.character.first_mes = 'Must not replace history';
        } });
        expect(events).toEqual(['character_edited']); expect(result.greeting.refreshed).toBe(false);
        expect(fs.readFileSync(chatFile)).toEqual(transcript);
        expect(fs.readFileSync(path.join(directories.characters, 'hero.png'))).toEqual(card);
        expect(readSettings(directories).extension_settings.variables.global).not.toHaveProperty('unpublishedGreeting');
        expect(rows()[0].chat_metadata.variables).not.toHaveProperty('unpublishedGreeting');
    });

    test.each(['user', 'system'])('keeps a failed %s-row edit hook uncertain without retry or history replacement', async role => {
        pristine(); const values = rows(); values[1][role === 'user' ? 'is_user' : 'is_system'] = true; saveRows(chatFile, values);
        const transcript = fs.readFileSync(chatFile); let calls = 0;
        await expect(apply(inspect(), {}, character, { async emit() { calls++; throw Error('Cancelled hook'); } }))
            .rejects.toMatchObject({ code: 'unknown', retryable: false });
        expect(calls).toBe(1); expect(fs.readFileSync(chatFile)).toEqual(transcript);
        expect(readSettings(directories).user_avatar).toBe('first.png');
    });

    test('inventory enumeration stops at its bounded entry budget without writes', () => {
        for (let index = 0; index < 513; index++) fs.writeFileSync(path.join(directories.avatars, `irrelevant-${index}.txt`), '');
        const before = bytes(); expect(() => inspect()).toThrow(expect.objectContaining({ status: 413 })); expect(bytes()).toEqual(before);
    });
});
