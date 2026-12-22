import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { USER_DIRECTORY_TEMPLATE } from '../dist/src/constants.js';
import { executePersonaLock, readPersonaContext } from '../dist/src/headless/persona-management.js';
import { clearGenerations, createGeneration } from '../dist/src/headless/generation-store.js';
import { readSettings, writeSettings } from '../dist/src/headless/session.js';
import { write as writeCard } from '../dist/src/character-card-parser.js';
import { setConfigFilePath } from '../dist/src/util.js';
import { serverDirectory } from '../dist/src/server-directory.js';

let selection;
const image = fs.readFileSync(new URL('../default/content/companion-user.png', import.meta.url));
const messages = [{ name: 'Aria', is_user: false, mes: 'Kept reply', swipes: ['Kept reply', 'Alternative'], vendorMessage: true }];
let root, directories, session, file;
const stored = () => fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(row => JSON.parse(row));
const saveRows = rows => fs.writeFileSync(file, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
const call = (type = 'chat', state, guard) => executePersonaLock(session, selection, type, state, guard);
const settingsBytes = () => fs.readFileSync(path.join(root, 'settings.json'));

beforeAll(() => setConfigFilePath(path.join(serverDirectory, 'default/config.yaml')));
beforeEach(() => {
    selection = { characterId: 'Aria', chatId: 'main' };
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-persona-lock-'));
    directories = Object.fromEntries(Object.entries(USER_DIRECTORY_TEMPLATE).map(([key, value]) => [key, path.join(root, value)]));
    for (const directory of Object.values(directories)) fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(path.join(directories.characters, 'Aria.png'), writeCard(image, JSON.stringify({ name: 'Aria' })));
    for (const id of ['reader.png', 'other.png']) fs.writeFileSync(path.join(directories.avatars, id), image);
    fs.mkdirSync(path.join(directories.chats, 'Aria'), { recursive: true });
    file = path.join(directories.chats, 'Aria', 'main.jsonl');
    saveRows([{ user_name: 'Historical alias', vendorHeader: { keep: true }, chat_metadata: { vendorMetadata: true } }, ...messages]);
    writeSettings(directories, {
        main_api: 'openai', username: 'Held alias', user_avatar: 'reader.png',
        oai_settings: { chat_completion_source: 'custom', custom_model: 'kept-model', custom_url: 'https://held.invalid/v1', custom_include_headers: 'X-Api-Key: private-held-key' },
        power_user: {
            personas: { 'reader.png': 'Reader', 'other.png': 'Other' },
            persona_descriptions: {
                'reader.png': { description: 'Kept description', title: 'Kept title', vendor: { keep: true }, connections: [{ type: 'group', id: 'team', vendorConnection: true }, { type: 'character', id: 'Elsewhere.png' }] },
                'other.png': { description: 'Other description', vendor: 'held', connections: [{ type: 'character', id: 'Aria.png', vendorConnection: 'removed only when exclusive' }, { type: 'character', id: 'Other.png', vendorConnection: 'kept' }] },
            },
        },
        extension_settings: { unrelated: { keep: true } },
    });
    session = { handle: 'persona-lock-test', directories };
});
afterEach(() => { jest.restoreAllMocks(); clearGenerations(); fs.rmSync(root, { recursive: true, force: true }); });

describe('source Persona lock effects over native state', () => {
    test.each([false, true])('locks and unlocks the actual chat without losing rows or metadata (headerless=%s)', async headerless => {
        if (headerless) saveRows(messages);
        const initialRows = stored(), bytes = fs.readFileSync(file), settings = settingsBytes();
        expect(call()).toBe(false);
        expect(fs.readFileSync(file)).toEqual(bytes);
        expect(call('chat', true)).toBe(true);
        expect(call()).toBe(true);
        expect(stored()).toEqual([{ ...(headerless ? {} : initialRows[0]), chat_metadata: { ...(headerless ? {} : initialRows[0].chat_metadata), persona: 'reader.png' } }, ...messages]);
        const context = await readPersonaContext(session, { selection: { kind: 'character', id: 'Aria', chatId: 'main' } });
        expect(context).toMatchObject({ reason: 'chat', proposedId: 'reader.png' });
        expect(call('chat', 'toggle')).toBe(false);
        expect(call()).toBe(false);
        expect(stored().slice(1)).toEqual(messages);
        expect(stored()[0].chat_metadata).toEqual(headerless ? {} : initialRows[0].chat_metadata);
        expect(settingsBytes()).toEqual(settings);
    });

    test.each([false, true])('retains source exclusive/multiple character binding behavior (multiple=%s)', async multiple => {
        const settings = readSettings(directories);
        settings.power_user.persona_allow_multi_connections = multiple;
        writeSettings(directories, settings);
        const chat = fs.readFileSync(file), original = readSettings(directories);
        expect(call('character')).toBe(false);
        expect(call('character', true)).toBe(true);
        const saved = readSettings(directories), descriptions = saved.power_user.persona_descriptions;
        expect(descriptions['reader.png'].connections).toEqual([...original.power_user.persona_descriptions['reader.png'].connections, { type: 'character', id: 'Aria.png' }]);
        expect(descriptions['other.png'].connections).toEqual(multiple ? original.power_user.persona_descriptions['other.png'].connections : [{ type: 'character', id: 'Other.png', vendorConnection: 'kept' }]);
        expect(descriptions['reader.png'].vendor).toEqual({ keep: true });
        expect(descriptions['other.png'].vendor).toBe('held');
        expect(saved.oai_settings).toEqual(original.oai_settings);
        expect(saved.extension_settings).toEqual(original.extension_settings);
        expect(saved.username).toBe('Held alias');
        if (!multiple) expect(await readPersonaContext(session, { selection: { kind: 'character', id: 'Aria', chatId: 'main' } })).toMatchObject({ reason: 'connection', proposedId: 'reader.png' });
        expect(call('character', false)).toBe(false);
        expect(readSettings(directories).power_user.persona_descriptions['reader.png'].connections).toEqual(original.power_user.persona_descriptions['reader.png'].connections);
        expect(fs.readFileSync(file)).toEqual(chat);
    });

    test.each([{}, { characterId: 'Aria' }, { groupId: 'team' }, { characterId: 'Aria', chatId: 'main' }])('retains global default on/off toggling without requiring a conversation (selection=%j)', context => {
        selection = context;
        const before = readSettings(directories), chat = fs.readFileSync(file);
        expect(call('default')).toBe(false);
        expect(call('default', true)).toBe(true);
        expect(call('default')).toBe(true);
        expect(call('default', true)).toBe(true);
        expect(call('default')).toBe(false);
        expect(call('default', false)).toBe(false);
        expect(call('default')).toBe(true);
        expect(call('default', 'toggle')).toBe(false);
        expect(call('default')).toBe(false);
        const after = readSettings(directories);
        expect(after.oai_settings).toEqual(before.oai_settings);
        expect(after.power_user.persona_descriptions).toEqual(before.power_user.persona_descriptions);
        expect(after.username).toBe(before.username);
        expect(fs.readFileSync(file)).toEqual(chat);
    });

    test('compares a chat lock with the selected Persona and explicit off clears another lock', () => {
        const rows = stored(); rows[0].chat_metadata.persona = 'other.png'; saveRows(rows);
        expect(call()).toBe(false);
        expect(call('chat', false)).toBe(false);
        expect(stored()[0].chat_metadata).toEqual({ vendorMetadata: true });
        expect(stored().slice(1)).toEqual(messages);
    });

    test('rejects a stale transcript before publishing instead of overwriting the intervening message', () => {
        let guards = 0;
        const changed = [...stored(), { name: 'Reader', is_user: true, mes: 'Concurrent message' }];
        expect(() => call('chat', true, () => { if (++guards === 2) saveRows(changed); })).toThrow('The chat changed since inspection');
        expect(stored()).toEqual(changed);
    });

    test('retains fresh provider-only changes while fencing a changed Persona during preparation', () => {
        let guards = 0;
        expect(call('default', true, () => {
            if (++guards !== 2) return;
            const settings = readSettings(directories); settings.oai_settings.custom_model = 'new-provider-model'; writeSettings(directories, settings);
        })).toBe(true);
        expect(readSettings(directories).oai_settings.custom_model).toBe('new-provider-model');
        guards = 0;
        const before = readSettings(directories);
        expect(() => call('default', true, () => {
            if (++guards !== 2) return;
            const settings = readSettings(directories); settings.username = 'New alias'; writeSettings(directories, settings);
        })).toThrow('Persona settings changed');
        expect(readSettings(directories)).toEqual({ ...before, username: 'New alias' });
    });

    test('rejects an active generation before any chat or settings write but permits observation', () => {
        const chat = fs.readFileSync(file), settings = settingsBytes();
        createGeneration({ handle: session.handle, ...selection, clientRequestId: 'blocks-lock', type: 'normal', directories });
        expect(call()).toBe(false);
        expect(() => call('chat', true)).toThrow(/generation/i);
        expect(fs.readFileSync(file)).toEqual(chat);
        expect(settingsBytes()).toEqual(settings);
    });

    test('does not auto-import an unregistered selected avatar or accept invalid lock inputs', () => {
        const settings = readSettings(directories); settings.user_avatar = 'unregistered.png'; writeSettings(directories, settings);
        const bytes = settingsBytes(), chat = fs.readFileSync(file);
        expect(call()).toBe(false);
        expect(() => call('chat', true)).toThrow('registered native Persona');
        expect(() => call('unsupported', true)).toThrow('lock type');
        expect(() => call('chat', 'invalid')).toThrow('lock state');
        expect(fs.existsSync(path.join(directories.avatars, 'unregistered.png'))).toBe(false);
        expect(settingsBytes()).toEqual(bytes);
        expect(fs.readFileSync(file)).toEqual(chat);
    });

    test('rejects an oversized planned connection list before writing any Persona', () => {
        const settings = readSettings(directories);
        settings.power_user.persona_descriptions['reader.png'].connections = Array.from({ length: 512 }, (_, i) => ({ type: 'character', id: `Other-${i}.png` }));
        writeSettings(directories, settings);
        const bytes = settingsBytes();
        expect(() => call('character', true)).toThrow('catalog limits');
        expect(settingsBytes()).toEqual(bytes);
    });

    test('reports uncertain publication when the actual chat rename succeeds before an error', () => {
        const rename = fs.renameSync;
        let writes = 0;
        jest.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
            const result = rename(from, to);
            if (path.resolve(String(to)) === path.resolve(file)) { writes++; throw Error('Lost acknowledgement after publication'); }
            return result;
        });
        let failure;
        try { call('chat', true); } catch (error) { failure = error; }
        expect(failure).toMatchObject({ code: 'unknown', retryable: false });
        expect(failure.message).toContain('Do not automatically retry');
        expect(writes).toBe(1);
        expect(stored()[0].chat_metadata.persona).toBe('reader.png');
        expect(stored().slice(1)).toEqual(messages);
    });
});

describe('source Persona locks on attached groups', () => {
    function groupChat(headerless = false) {
        selection = { groupId: 'team', chatId: 'shared' };
        const group = { name: 'Team', members: ['Aria.png'], chats: ['shared'], chat_id: 'shared' };
        const descriptor = path.join(directories.groups, 'team.json');
        fs.writeFileSync(descriptor, JSON.stringify(group));
        fs.writeFileSync(path.join(directories.groups, 'alias.json'), JSON.stringify({ ...group, name: 'Alias' }));
        file = path.join(directories.groupChats, 'shared.jsonl');
        saveRows(headerless ? messages : [{ vendorHeader: { keep: true }, chat_metadata: { vendorMetadata: true, variables: { keep: 7 } } }, ...messages]);
        return { descriptor, group };
    }

    test.each([false, true])('locks attached group metadata without rewriting historical rows (headerless=%s)', async headerless => {
        groupChat(headerless);
        const original = stored(), settings = settingsBytes();
        expect(call()).toBe(false);
        expect(call('chat', true)).toBe(true);
        expect(stored()).toEqual([{ ...(headerless ? {} : original[0]), chat_metadata: { ...(headerless ? {} : original[0].chat_metadata), persona: 'reader.png' } }, ...messages]);
        expect(await readPersonaContext(session, { selection: { kind: 'group', id: 'team', chatId: 'shared' } })).toMatchObject({ reason: 'chat', proposedId: 'reader.png' });
        expect(call('chat', false)).toBe(false);
        expect(stored().slice(1)).toEqual(messages);
        expect(stored()[0].chat_metadata).toEqual(headerless ? {} : original[0].chat_metadata);
        expect(settingsBytes()).toEqual(settings);
    });

    test.each([false, true])('uses group connection identity and exact exclusive matching (multiple=%s)', async multiple => {
        groupChat();
        const settings = readSettings(directories);
        settings.power_user.persona_allow_multi_connections = multiple;
        settings.power_user.persona_descriptions['reader.png'].connections = [{ type: 'group', id: 'elsewhere', vendor: { keep: true } }];
        settings.power_user.persona_descriptions['other.png'].connections = [{ type: 'group', id: 'team', vendor: 'matched' }, { type: 'character', id: 'team', vendor: 'different type' }, { type: 'group', id: 'unrelated', vendor: { keep: 9 } }];
        writeSettings(directories, settings);
        const before = readSettings(directories), chat = fs.readFileSync(file);
        expect(call('character')).toBe(false);
        expect(call('character', true)).toBe(true);
        const saved = readSettings(directories);
        expect(saved.power_user.persona_descriptions['reader.png']).toEqual({ ...before.power_user.persona_descriptions['reader.png'], connections: [...before.power_user.persona_descriptions['reader.png'].connections, { type: 'group', id: 'team' }] });
        expect(saved.power_user.persona_descriptions['other.png']).toEqual({ ...before.power_user.persona_descriptions['other.png'], connections: before.power_user.persona_descriptions['other.png'].connections.slice(multiple ? 0 : 1) });
        expect(saved.username).toBe(before.username);
        expect(saved.oai_settings).toEqual(before.oai_settings);
        expect(call('character', false)).toBe(false);
        expect(readSettings(directories).power_user.persona_descriptions['reader.png'].connections).toEqual(before.power_user.persona_descriptions['reader.png'].connections);
        expect(fs.readFileSync(file)).toEqual(chat);
    });

    test.each(['chat', 'character'])('permits group %s observation but fences shared-chat generation before mutation', type => {
        groupChat(true);
        const bytes = fs.readFileSync(file), settings = settingsBytes();
        createGeneration({ handle: session.handle, characterId: 'alias', chatId: 'shared', clientRequestId: `shared-persona-${type}`, type: 'normal', targetKind: 'group', directories });
        expect(typeof call(type)).toBe('boolean');
        expect(() => call(type, true)).toThrow(/generation/i);
        expect(fs.readFileSync(file)).toEqual(bytes);
        expect(settingsBytes()).toEqual(settings);
    });

    test('changes only the global default marker during a shared group generation', () => {
        groupChat(true);
        const bytes = fs.readFileSync(file), settings = readSettings(directories);
        createGeneration({ handle: session.handle, characterId: 'alias', chatId: 'shared', clientRequestId: 'shared-persona-default', type: 'normal', targetKind: 'group', directories });
        expect(call('default')).toBe(false);
        expect(call('default', true)).toBe(true);
        expect(call('default')).toBe(true);
        expect(readSettings(directories)).toEqual({ ...settings, power_user: { ...settings.power_user, default_persona: 'reader.png' } });
        expect(fs.readFileSync(file)).toEqual(bytes);
    });

    test.each(['descriptor', 'transcript', 'owner'])('rejects a stale group %s before publishing a lock', change => {
        const { descriptor, group } = groupChat();
        const settings = settingsBytes();
        let guards = 0;
        expect(() => call('chat', true, () => {
            if (++guards !== 2) return;
            if (change === 'descriptor') fs.writeFileSync(descriptor, JSON.stringify({ ...group, name: 'Changed descriptor' }));
            else if (change === 'transcript') saveRows([...stored(), { name: 'Reader', is_user: true, mes: 'Concurrent group message' }]);
            else throw Error('owner lost');
        })).toThrow(change === 'owner' ? 'owner lost' : /changed/i);
        expect(stored()[0].chat_metadata).not.toHaveProperty('persona');
        if (change === 'transcript') expect(stored().at(-1).mes).toBe('Concurrent group message');
        expect(settingsBytes()).toEqual(settings);
    });

    test('reports unknown after group lock publication loses acknowledgement', () => {
        groupChat(true);
        const rename = fs.renameSync;
        let attempts = 0;
        jest.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
            const result = rename(from, to);
            if (to === file) { attempts++; throw Error('Lost group lock acknowledgement'); }
            return result;
        });
        expect(() => call('chat', true)).toThrow(expect.objectContaining({ code: 'unknown', retryable: false }));
        expect(attempts).toBe(1);
        expect(stored()).toEqual([{ chat_metadata: { persona: 'reader.png' } }, ...messages]);
    });
});
