import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { USER_DIRECTORY_TEMPLATE } from '../dist/src/constants.js';
import { serverDirectory } from '../dist/src/server-directory.js';
import { createChat, readSettings, resolveChatPath, writeChat, writeSettings } from '../dist/src/headless/session.js';
import { saveCharacter } from '../dist/src/headless/character-management.js';
import { executePersonaLock, executePersonaSet, listPersonas, selectSourcePersona } from '../dist/src/headless/persona-management.js';
import { createNativeChatApi, syncNativeSlashPersonaMessages } from '../dist/src/headless/tavern-helper-chat-api.js';
import { createNativeVariableApi } from '../dist/src/headless/tavern-helper-variables.js';
import { createNativeResourceApi } from '../dist/src/headless/tavern-helper-resource-api.js';
import { registerNativeSlashCommands } from '../dist/src/headless/slash-native-commands.js';
import { SlashCommandRegistry, executeNativeSlash } from '../dist/src/headless/slash-runtime/index.js';
import { clearGenerations, createGeneration, fail } from '../dist/src/headless/generation-store.js';

let root, session, selection, active, host, registry, variables, emitted, diagnostics;
const rows = () => fs.readFileSync(resolveChatPath(session, 'Aria', 'main'), 'utf8').trim().split('\n').map(JSON.parse);
const settingsBytes = () => fs.readFileSync(path.join(session.directories.root, 'settings.json'));
const chatBytes = () => fs.readFileSync(resolveChatPath(session, 'Aria', 'main'));
const execute = text => executeNativeSlash(text, { registry, assertActive: host.assertActive, substitute: text => text });

beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'slash-persona-'));
    const directories = Object.fromEntries(Object.entries(USER_DIRECTORY_TEMPLATE).map(([key, value]) => [key, path.join(root, value)]));
    for (const directory of Object.values(directories)) fs.mkdirSync(directory, { recursive: true });
    session = { handle: 'slash-persona', directories, settings: {}, extensionSettings: {}, userName: 'Old Reader', characterAvatar: '' };
    writeSettings(directories, {
        username: 'Old Reader', user_avatar: 'old.png', main_api: 'openai',
        oai_settings: { chat_completion_source: 'openai', openai_model: 'test', api_key: 'persona-private-provider' },
        power_user: {
            personas: { 'old.png': 'Old Reader', 'new.png': 'Élodie', 'duplicate.png': 'Elodie' },
            persona_descriptions: {
                'old.png': { description: 'Old description', position: 0, depth: 2, role: 0, connections: [], opaque: { keep: 1 } },
                'new.png': { description: 'New description', position: 1, depth: 4, role: 1, connections: [], title: 'Retained title' },
                'duplicate.png': { description: 'Other description', position: 0, depth: 2, role: 0, connections: [] },
            },
            persona_description: 'Old description', persona_description_position: 0, persona_description_depth: 2, persona_description_role: 0,
            default_persona: 'old.png', persona_auto_lock: true,
        },
        extension_settings: { future: { keep: true } }, future: { keep: true },
    });
    for (const id of ['old.png', 'new.png', 'duplicate.png']) fs.copyFileSync(path.join(serverDirectory, 'default/content/companion-user.png'), path.join(directories.avatars, id));
    await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria', description: '', first_mes: 'Hello {{user}} {{setvar::persona_selected::yes}}' } });
    createChat(session, 'Aria', 'main', 'Stored greeting', 'Aria');
    writeChat(resolveChatPath(session, 'Aria', 'main'), [
        { user_name: 'Old Reader', character_name: 'Aria', chat_metadata: { persona: 'old.png', tainted: true, keep: { value: 7 } }, opaque: { keep: true } },
        { name: 'Aria', is_user: false, is_system: false, mes: 'Stored greeting', extra: { retained: true } },
    ]);
    selection = { characterId: 'Aria', chatId: 'main' };
    active = true; emitted = []; diagnostics = [];
    host = {
        session: () => session, selection: () => ({ ...selection }),
        assertActive: () => { if (!active) throw Error('owner lost'); },
        emit: async (event, args) => { emitted.push({ event, args, message: rows()[1]?.mes }); },
        diagnostic: message => diagnostics.push(message), applyMacroLike: text => text,
    };
    registry = new SlashCommandRegistry();
    variables = createNativeVariableApi({
        ...host, script: () => ({ data: {} }),
        persistScript: () => { throw Error('This test has no script-variable persistence scope.'); },
        scope: () => { throw Error('This test has no preset or character variable scope.'); },
    });
    registerNativeSlashCommands(registry, host, {
        ...createNativeResourceApi(host), ...createNativeChatApi(host), getVariables: variables.get, replaceVariables: variables.replace,
        substitudeMacros: text => text.replaceAll('{{char}}', selection.characterId ?? ''),
    });
});
afterEach(() => { clearGenerations(); fs.rmSync(root, { recursive: true, force: true }); });

describe('native Persona management commands', () => {
    test('resolves accented duplicates, exact keys and the current Persona without publishing opaque fields', async () => {
        expect((await execute('/persona-data persona=ELODIE field=avatar')).pipe).toBe('new.png');
        expect(diagnostics).toContain('Multiple personas found for given conditions.');
        expect((await execute('/persona-get persona=new.png field=position')).pipe).toBe('1');
        expect((await execute('/persona-get field=default')).pipe).toBe('true');
        expect((await execute('/persona-get field=constructor')).pipe).toBe('');
        expect((await execute('/persona-get field=opaque')).pipe).toBe('');
        expect((await execute('/persona-get persona=missing')).pipe).toBe('');
        await execute('/persona-set duplicate.png');
        const result = JSON.parse((await execute('/persona-get persona=Élodie')).pipe);
        expect(result).toMatchObject({ avatar: 'duplicate.png', name: 'Elodie', default: false, connections: [], description: 'Other description' });
    });

    test('creates, selects, and partially edits the descriptor without replacing unrelated settings', async () => {
        const id = (await execute('/persona-create name="New Name" description="A reader" descriptionPosition=AtDepth descriptionDepth=7 descriptionRole=assistant')).pipe;
        expect(id).toMatch(/^\d+-NewName\.png$/);
        expect(rows()[0].chat_metadata.persona).toBe(id);
        expect(emitted.map(entry => entry.event)).toEqual(['persona_created', 'persona_changed']);
        expect((await execute('/persona-update name=Renamed title=Reader descriptionRole=user descriptionPosition=unknown')).pipe).toBe(id);
        expect(emitted.slice(-2)).toMatchObject([{ event: 'persona_renamed', args: [{ avatarId: id, oldName: 'New Name', newName: 'Renamed' }] }, { event: 'persona_updated', args: [id] }]);
        expect(readSettings(session.directories)).toMatchObject({ username: 'Renamed', user_avatar: id, future: { keep: true },
            power_user: { persona_description: 'A reader', persona_description_position: 4, persona_description_depth: 7, persona_description_role: 1 } });
        expect((await execute('/persona-update persona=old.png title=kept')).pipe).toBe('old.png');
        expect(readSettings(session.directories).power_user.persona_descriptions['old.png']).toMatchObject({ title: 'kept', opaque: { keep: 1 } });
        const unchanged = settingsBytes();
        expect((await execute('/persona-update persona=missing name=Lost')).pipe).toBe('');
        expect((await execute('/persona-update descriptionRole=wrong')).pipe).toBe(id);
        await expect(execute('/persona-update descriptionDepth=-1')).rejects.toThrow(/depth/);
        expect(settingsBytes()).toEqual(unchanged);
    });

    test('copies an owned PNG and description but not default or connection locks, without implicit selection', async () => {
        await execute('/persona-lock type=character on');
        const copy = (await execute('/persona-duplicate')).pipe;
        const avatar = id => fs.readFileSync(path.join(session.directories.avatars, id));
        expect(avatar(copy)).toEqual(avatar('old.png'));
        expect(JSON.parse((await execute(`/persona-get persona=${copy}`)).pipe)).toMatchObject({ description: 'Old description', connections: [], default: false });
        expect((await execute('/persona-get field=avatar')).pipe).toBe('old.png');
        expect(emitted.at(-1)).toMatchObject({ event: 'persona_created', args: [{ avatarId: copy, duplicatedFromAvatarId: 'old.png' }] });
        const second = (await execute('/persona-create name=Other select=false avatar="User Avatars/new.png" avatarPromptResize=false')).pipe;
        expect(avatar(second)).toEqual(avatar('new.png'));
        expect((await execute('/persona-get field=avatar')).pipe).toBe('old.png');
    });

    test('persona-update accepts a base64 PNG while retaining the selected identity', async () => {
        const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
        expect((await execute('/persona-update avatar="data:image/png;base64,' + png + '" avatarPromptResize=false')).pipe).toBe('old.png');
        expect(fs.readFileSync(path.join(session.directories.avatars, 'old.png')).toString('base64')).toBe(png);
        expect(readSettings(session.directories).user_avatar).toBe('old.png');
    });

    test('rejects picker, crop and remote avatars before any Persona save', async () => {
        const before = settingsBytes();
        await expect(execute('/persona-create name=Unused avatar=prompt')).rejects.toThrow(/file picker/);
        await expect(execute('/persona-update title=Unused avatar="User Avatars/new.png"')).rejects.toThrow(/crop dialog/);
        await expect(execute('/persona-update title=Unused avatar=https://example.invalid/a.png avatarPromptResize=false')).rejects.toThrow(/owned/);
        expect(settingsBytes()).toEqual(before);
        expect(emitted).toEqual([]);
    });

    test('requires display consent unless silent and notifies deletion before successor selection', async () => {
        await expect(execute('/persona-delete')).rejects.toThrow(/connected native display/);
        expect((await execute('/persona-delete persona=missing')).pipe).toBe('false');
        expect((await execute('/persona-delete silent=true')).pipe).toBe('true');
        expect(emitted.map(entry => entry.event)).toEqual(['persona_deleted', 'persona_changed']);
        expect(emitted[0].args).toEqual([{ avatarId: 'old.png', name: 'Old Reader' }]);
        expect(rows()[0].chat_metadata.persona).toBe('new.png');
        expect(fs.existsSync(path.join(session.directories.avatars, 'old.png'))).toBe(false);
        expect((await execute('/persona-delete silent=true persona=old.png')).pipe).toBe('false');
    });
});

describe('source Persona selection commands', () => {
    test.each(['persona-set', 'persona', 'name'])('/%s temp changes only the display name, even when it matches a registered Persona', async command => {
        const before = readSettings(session.directories), transcript = chatBytes();
        expect((await execute(`/${command} mode=temp Élodie`)).pipe).toBe('');
        const saved = readSettings(session.directories);
        expect(saved).toEqual({ ...before, username: 'Élodie' });
        expect(chatBytes()).toEqual(transcript);
        expect(emitted).toEqual([]);
        expect(JSON.stringify(await execute('/pass retained'))).not.toContain('persona-private-provider');
    });

    test.each(['persona-sync', 'sync'])('/%s syncs only matching user rows in the inclusive range and notifies after preserving every other field', async command => {
        const original = [rows()[0],
            { name: 'Élodie', is_user: true, mes: 'Raw {{user}}', force_avatar: 'old-avatar', extra: { variables: { keep: 3 } }, swipes: ['Original', 'Alternative'], swipe_id: 1 },
            { name: 'Élodie', is_user: false, mes: 'Assistant retained', original_avatar: 'Aria.png' },
            { name: 'elodie', is_user: true, is_system: true, mes: 'Hidden user retained', opaque: { keep: true } },
            { name: 'Someone else', is_user: true, mes: 'Other speaker' },
            { name: 'Élodie', is_user: true, mes: 'Outside range' },
        ];
        writeChat(resolveChatPath(session, 'Aria', 'main'), original);
        await execute('/name mode=temp Temporary Author');
        const settings = settingsBytes();
        expect((await execute(`/${command} from=ELODIE 0tail-3tail-extra`)).pipe).toBe('');
        const expected = structuredClone(original);
        for (const index of [1, 3]) Object.assign(expected[index], { name: 'Temporary Author', force_avatar: '/thumbnail?type=persona&file=old.png' });
        expect(rows()).toEqual(expected);
        expect(settingsBytes()).toEqual(settings);
        expect(emitted).toEqual([{ event: 'chat_id_changed', args: ['main'], message: 'Raw {{user}}' }]);
    });

    test('syncs all user rows by default, including a blank name and a hidden row', async () => {
        const original = [rows()[0], rows()[1],
            { name: '', is_user: true, mes: 'Blank name' },
            { name: 'Another name', is_user: true, is_system: true, mes: 'Hidden' },
        ];
        writeChat(resolveChatPath(session, 'Aria', 'main'), original);
        await execute('/sync');
        const expected = structuredClone(original);
        for (const index of [2, 3]) Object.assign(expected[index], { name: 'Old Reader', force_avatar: '/thumbnail?type=persona&file=old.png' });
        expect(rows()).toEqual(expected);
    });

    test.each(['-1', '3', '1-0', '0-3', '0-', 'nope'])('leaves the complete transcript unchanged for invalid range %s, before requesting confirmation', async range => {
        const before = chatBytes(), settings = settingsBytes();
        expect((await execute(`/sync quiet=false ${range}`)).pipe).toBe('');
        expect(chatBytes()).toEqual(before); expect(settingsBytes()).toEqual(settings); expect(emitted).toEqual([]);
        expect(diagnostics).toContain(`Invalid range provided for /persona-sync command: ${range}`);
    });

    test.each(['false', 'off', '0'])('rejects quiet=%s without a connected native display rather than pretending confirmation', async quiet => {
        const before = chatBytes(), settings = settingsBytes();
        await expect(execute(`/sync quiet=${quiet}`)).rejects.toThrow('connected native display');
        expect(chatBytes()).toEqual(before); expect(settingsBytes()).toEqual(settings); expect(emitted).toEqual([]);
    });

    test('rejects a transcript edit across confirmation even when the confirmation callback returns true', async () => {
        writeChat(resolveChatPath(session, 'Aria', 'main'), [rows()[0], { name: 'Past', is_user: true, mes: 'Before' }]);
        let newer;
        await expect(syncNativeSlashPersonaMessages(host, '', undefined, 'false', async () => {
            writeChat(resolveChatPath(session, 'Aria', 'main'), [rows()[0], { name: 'Newer author', is_user: true, mes: 'Newer edit' }]);
            newer = chatBytes();
            return true;
        })).rejects.toThrow(/changed/);
        expect(chatBytes()).toEqual(newer);
        expect(emitted).toEqual([]);
    });

    test('rejects history synchronization while a generation owns the selected chat', async () => {
        const before = chatBytes();
        const { record } = createGeneration({ handle: session.handle, directories: session.directories, clientRequestId: 'persona-sync-generation', characterId: 'Aria', chatId: 'main', type: 'normal' });
        try {
            await expect(execute('/sync')).rejects.toThrow('active generation');
            expect(chatBytes()).toEqual(before); expect(emitted).toEqual([]);
        } finally { fail(record, 'validation', 'Fixture finished without provider dispatch.'); }
    });

    test('does not overwrite a newer transcript edit made by the committed chat-changed listener', async () => {
        writeChat(resolveChatPath(session, 'Aria', 'main'), [rows()[0], { name: 'Past', is_user: true, mes: 'Before' }]);
        host.emit = async () => {
            const stored = rows();
            expect(stored[1]).toMatchObject({ name: 'Old Reader', force_avatar: '/thumbnail?type=persona&file=old.png' });
            stored[1].mes = 'Listener edit';
            writeChat(resolveChatPath(session, 'Aria', 'main'), stored);
            active = false;
        };
        await expect(execute('/sync')).rejects.toThrow('owner lost');
        expect(rows()[1]).toMatchObject({ name: 'Old Reader', mes: 'Listener edit', force_avatar: '/thumbnail?type=persona&file=old.png' });
    });

    test('the next actual /send uses a temporary alias without renaming the registered Persona', async () => {
        const originalRows = rows();
        await execute('/name mode=temp Temporary Author | /send Fresh {{user}}');
        const stored = rows();
        expect(stored.slice(0, originalRows.length)).toEqual(originalRows);
        expect(stored.at(-1)).toMatchObject({ name: 'Temporary Author', is_user: true, mes: 'Fresh Temporary Author' });
        expect(readSettings(session.directories).power_user.personas['old.png']).toBe('Old Reader');
    });

    test('selects the source-ordered accent-insensitive match, auto-locks only this chat and retains every stored message', async () => {
        const before = readSettings(session.directories), originalRows = rows();
        expect((await execute('/persona mode=lookup ELODIE')).pipe).toBe('');
        const saved = readSettings(session.directories);
        expect(saved).toMatchObject({ user_avatar: 'new.png', username: 'Élodie', power_user: { persona_description: 'New description', persona_description_position: 0, persona_description_depth: 4, persona_description_role: 1 } });
        expect(saved.power_user.personas).toEqual(before.power_user.personas);
        expect(saved.power_user.persona_descriptions).toEqual(before.power_user.persona_descriptions);
        expect(saved.oai_settings).toEqual(before.oai_settings);
        expect(saved.extension_settings).toEqual(before.extension_settings);
        expect(rows()).toEqual([{ ...originalRows[0], chat_metadata: { ...originalRows[0].chat_metadata, persona: 'new.png' } }, originalRows[1]]);
        expect(diagnostics).toContain('Multiple personas found for given conditions.');
        expect(emitted).toEqual([{ event: 'persona_changed', args: ['new.png'], message: 'Stored greeting' }]);
    });

    test('prefers the current matching Persona and retains a temporary alias without events or writes', async () => {
        const settings = readSettings(session.directories);
        settings.user_avatar = 'duplicate.png'; settings.username = 'Temporary alias';
        writeSettings(session.directories, settings);
        const before = settingsBytes(), transcript = chatBytes();
        await execute('/name elodie');
        expect(settingsBytes()).toEqual(before); expect(chatBytes()).toEqual(transcript); expect(emitted).toEqual([]);
    });

    test('matches avatar IDs exactly and preserves source current-name precedence over another avatar ID', async () => {
        const settings = readSettings(session.directories);
        settings.power_user.personas['old.png'] = 'new.png';
        writeSettings(session.directories, settings);
        const before = settingsBytes();
        await execute('/persona new.png');
        expect(settingsBytes()).toEqual(before);
        settings.power_user.personas['old.png'] = 'Old Reader';
        writeSettings(session.directories, settings);
        const reset = settingsBytes();
        await execute('/persona mode=lookup NEW.PNG');
        expect(settingsBytes()).toEqual(reset);
        expect(diagnostics).toContain('Persona NEW.PNG not found.');
        await execute('/persona duplicate.png');
        expect(readSettings(session.directories).user_avatar).toBe('duplicate.png');
    });

    test('re-resolves a matched avatar against the current registered name before switching or auto-locking', async () => {
        const settings = readSettings(session.directories);
        settings.power_user.personas['old.png'] = 'NEW.PNG'; settings.username = 'Custom alias';
        writeSettings(session.directories, settings);
        const before = settingsBytes(), transcript = chatBytes();
        await execute('/persona-set mode=lookup ELODIE');
        expect(diagnostics).toEqual(['Multiple personas found for given conditions.']);
        expect(settingsBytes()).toEqual(before); expect(chatBytes()).toEqual(transcript); expect(emitted).toEqual([]);
    });

    test('trims before lookup and limits only the alias, not an expanded spelling of a registered name', async () => {
        const settings = readSettings(session.directories), name = 'É'.repeat(101);
        settings.power_user.personas['new.png'] = name;
        writeSettings(session.directories, settings);
        await executePersonaSet(session, selection, 'lookup', ` ${name.normalize('NFD')} `, host);
        expect(readSettings(session.directories)).toMatchObject({ user_avatar: 'new.png', username: name });
        expect(rows()[0].chat_metadata.persona).toBe('new.png');
        const alias = 'a'.repeat(200);
        await executePersonaSet(session, selection, 'temp', ` ${alias} `, host);
        await expect(executePersonaSet(session, selection, 'all', `${alias}x`, host)).rejects.toMatchObject({ status: 400 });
        expect(readSettings(session.directories).username).toBe(alias);
        expect(emitted.map(item => item.args)).toEqual([['new.png']]);
    });

    test('explicit avatar lookup bypasses chat-change repair and does not clear the missing default', async () => {
        fs.unlinkSync(path.join(session.directories.avatars, 'old.png'));
        await execute('/persona new.png');
        expect(readSettings(session.directories)).toMatchObject({ user_avatar: 'new.png', power_user: { default_persona: 'old.png' } });
        expect(rows()[0].chat_metadata.persona).toBe('new.png');
        expect(emitted.map(item => item.args)).toEqual([['new.png']]);
    });

    test('keeps all and temp fallback names independent of descriptors, while lookup misses and invalid modes are no-ops', async () => {
        const before = readSettings(session.directories);
        await execute('/persona mode=lookup Missing');
        await execute('/persona mode=LOOKUP Élodie');
        expect(readSettings(session.directories)).toEqual(before);
        expect(diagnostics).toEqual(['Persona Missing not found.', 'Mode must be one of "lookup", "temp" or "all".']);
        await execute('/name Unknown Reader');
        expect(readSettings(session.directories)).toEqual({ ...before, username: 'Unknown Reader' });
        await executePersonaSet(session, selection, 'temp', '   ', host);
        expect(readSettings(session.directories)).toEqual({ ...before, username: 'User' });
        expect(emitted).toEqual([]);
    });

    test('reconstructs a pristine greeting and local variables before publishing the changed event', async () => {
        const originalRows = rows(); originalRows[0].chat_metadata.tainted = false;
        writeChat(resolveChatPath(session, 'Aria', 'main'), originalRows);
        await execute('/persona new.png');
        const stored = rows();
        expect(stored[0]).toMatchObject({ opaque: { keep: true }, chat_metadata: { persona: 'new.png', keep: { value: 7 }, variables: { persona_selected: 'yes' } } });
        expect(stored[1].mes).toContain('Hello Élodie');
        expect(stored[1].extra).not.toHaveProperty('retained');
        expect(emitted.at(-1)).toEqual({ event: 'persona_changed', args: ['new.png'], message: stored[1].mes });
    });

    test.each([{}, { characterId: 'Aria' }])('selects without a conversation but never imports or creates an unavailable avatar (selection=%j)', async context => {
        const transcript = chatBytes();
        await executePersonaSet(session, context, 'lookup', 'new.png', host);
        expect(readSettings(session.directories).user_avatar).toBe('new.png');
        expect(chatBytes()).toEqual(transcript);
        await executePersonaSet(session, context, 'temp', 'Temporary reader', host);
        expect(readSettings(session.directories).username).toBe('Temporary reader');
        expect(chatBytes()).toEqual(transcript);
        const before = settingsBytes();
        fs.unlinkSync(path.join(session.directories.avatars, 'duplicate.png'));
        await expect(executePersonaSet(session, context, 'lookup', 'duplicate.png', host)).rejects.toMatchObject({ status: 404 });
        expect(settingsBytes()).toEqual(before); expect(chatBytes()).toEqual(transcript);
    });

    test('selects a source Persona with a card but no chat without auto-locking its stored conversation', async () => {
        selection = { characterId: 'Aria' };
        const transcript = chatBytes();
        const result = await selectSourcePersona(session, selection, 'new.png', listPersonas(session).revision, host);
        expect(readSettings(session.directories)).toMatchObject({ user_avatar: 'new.png', username: 'Élodie' });
        expect(result).toMatchObject({ catalog: { selectedId: 'new.png' }, context: undefined, greeting: undefined });
        expect(chatBytes()).toEqual(transcript);
    });

    test.each([{ groupId: 'team' }, { chatId: 'main' }, { characterId: 'Aria', groupId: 'team' }, { characterId: '../unsafe' }])('rejects incomplete or unsafe Persona contexts without publication (selection=%j)', async context => {
        const before = settingsBytes(), transcript = chatBytes();
        await expect(executePersonaSet(session, context, 'lookup', 'new.png', host)).rejects.toMatchObject({ status: 400 });
        await expect(executePersonaSet(session, context, 'temp', 'Temporary reader', host)).rejects.toMatchObject({ status: 400 });
        expect(settingsBytes()).toEqual(before); expect(chatBytes()).toEqual(transcript);
    });

    test.each(['', null])('leaves a legacy falsey chat lock %j byte-identical on explicit off', async persona => {
        const original = rows(); original[0].chat_metadata.persona = persona;
        writeChat(resolveChatPath(session, 'Aria', 'main'), original);
        const transcript = chatBytes(), before = settingsBytes();
        expect((await execute('/lock off')).pipe).toBe('false');
        expect(chatBytes()).toEqual(transcript); expect(settingsBytes()).toEqual(before);
    });

    test.each([false, true])('binds a selected card without a chat and preserves nonmatching typed connections (multi=%s)', async multi => {
        selection = { characterId: 'Aria' };
        registry = new SlashCommandRegistry();
        registerNativeSlashCommands(registry, host, { ...createNativeResourceApi(host), ...createNativeChatApi(host), getVariables: variables.get, replaceVariables: variables.replace });
        const settings = readSettings(session.directories), transcript = chatBytes();
        const match = { type: 'character', id: 'Aria.png' }, other = { type: 'group', id: 'Aria.png', vendor: true };
        settings.power_user.persona_allow_multi_connections = multi;
        settings.power_user.persona_descriptions['old.png'].connections = [match, other, match];
        settings.power_user.persona_descriptions['new.png'].connections = [other, match];
        writeSettings(session.directories, settings);
        expect((await execute('/bind type=character on | /lock type=character')).pipe).toBe('true');
        const descriptors = readSettings(session.directories).power_user.persona_descriptions;
        expect(descriptors['old.png'].connections).toEqual([other, match]);
        expect(descriptors['new.png'].connections).toEqual(multi ? [other, match] : [other]);
        expect((await execute('/lock type=character toggle | /lock type=character')).pipe).toBe('false');
        expect(readSettings(session.directories).power_user.persona_descriptions['old.png'].connections).toEqual([other]);
        await expect(execute('/lock on')).rejects.toThrow(/select a character or group chat/i);
        expect(chatBytes()).toEqual(transcript); expect(emitted).toEqual([]);
    });

    function unbindSelected() {
        const settings = readSettings(session.directories);
        delete settings.power_user.personas['old.png'];
        settings.power_user.default_persona = null;
        settings.username = 'Current alias';
        writeSettings(session.directories, settings);
    }

    test.each(['chat', 'character', 'default'])('registers an owned avatar before the first %s lock and awaits its listeners', async type => {
        unbindSelected();
        const image = path.join(session.directories.avatars, 'old.png'), before = fs.readFileSync(image);
        const query = '/persona-lock type=' + type;
        await execute(query + ' off');
        expect((await execute(query)).pipe).toBe('false');
        expect(readSettings(session.directories).power_user.personas['old.png']).toBeUndefined();
        const seen = [];
        host.emit = async (event, args) => {
            await Promise.resolve();
            const p = readSettings(session.directories).power_user;
            seen.push({ event, args, name: p.personas['old.png'], descriptor: p.persona_descriptions['old.png'],
                current: p.persona_description, chat: rows()[0].chat_metadata.persona, marker: p.default_persona });
        };
        expect((await execute(query + ' toggle | ' + query)).pipe).toBe('true');
        await execute(query + ' on');
        expect(seen).toEqual([{ event: 'persona_created', args: [{ avatarId: 'old.png', name: 'Current alias', description: '', title: '' }],
            name: 'Current alias', current: 'Old description', descriptor: { description: '', title: '', position: 0, depth: 2, role: 0, lorebook: '', connections: [] },
            chat: type === 'chat' ? undefined : 'old.png', marker: null }]);
        expect(fs.readFileSync(image)).toEqual(before);
    });

    test.each(['owner', 'avatar', 'chat', 'catalog', 'listener'])('does not publish a stale lock after %s changes during registration', async mode => {
        unbindSelected();
        await execute('/lock off');
        const before = chatBytes();
        host.emit = async () => {
            if (mode === 'owner') active = false;
            if (mode === 'avatar') fs.unlinkSync(path.join(session.directories.avatars, 'old.png'));
            if (mode === 'chat') writeChat(resolveChatPath(session, 'Aria', 'main'), [...rows(), { name: 'Aria', mes: 'Concurrent' }]);
            if (mode === 'catalog') writeSettings(session.directories, { ...readSettings(session.directories), username: 'Changed' });
            if (mode === 'listener') throw Error('Listener stopped');
        };
        await expect(execute('/lock on')).rejects.toThrow(mode === 'owner' ? 'owner lost' : /Do not automatically retry/);
        expect(readSettings(session.directories).power_user.personas['old.png']).toBe('Current alias');
        if (mode === 'chat') expect(rows().at(-1).mes).toBe('Concurrent');
        else expect(chatBytes()).toEqual(before);
        expect(rows()[0].chat_metadata.persona).toBeUndefined();
    });

    test.each(['missing', 'invalid', 'busy'])('does not register a Persona on %s lock admission', async mode => {
        unbindSelected();
        const image = path.join(session.directories.avatars, 'old.png'), settings = settingsBytes(), chat = chatBytes();
        if (mode === 'missing') fs.unlinkSync(image);
        if (mode === 'invalid') fs.writeFileSync(image, 'not pixels');
        if (mode === 'busy') createGeneration({ handle: session.handle, ...selection, directories: session.directories, clientRequestId: 'lock-registration', type: 'normal' });
        await expect(execute('/lock on')).rejects.toThrow(/not found|image|generation/i);
        expect(settingsBytes()).toEqual(settings); expect(chatBytes()).toEqual(chat); expect(emitted).toEqual([]);
    });

    test('fences card-only connection writes against a changed card and generation on another chat', async () => {
        const card = { characterId: 'Aria' }, before = settingsBytes(), transcript = chatBytes();
        await saveCharacter(session, { characterId: 'Other', card: { name: 'Other' } });
        let guards = 0;
        expect(() => executePersonaLock(session, card, 'character', true, () => {
            if (++guards === 2) fs.copyFileSync(path.join(session.directories.characters, 'Other.png'), path.join(session.directories.characters, 'Aria.png'));
        })).toThrow(/character changed/i);
        createGeneration({ handle: session.handle, characterId: 'Aria', chatId: 'another', clientRequestId: 'persona-card-lock', type: 'normal', directories: session.directories });
        expect(() => executePersonaLock(session, card, 'character', true)).toThrow(/generation/i);
        expect(settingsBytes()).toEqual(before); expect(chatBytes()).toEqual(transcript);
    });

    test.each([{}, { characterId: 'Aria' }, { groupId: 'team' }])('executes global default locks without a loaded chat through the actual Slash registry (selection=%j)', async context => {
        selection = context;
        registry = new SlashCommandRegistry();
        registerNativeSlashCommands(registry, host, {
            ...createNativeResourceApi(host), ...createNativeChatApi(host), getVariables: variables.get, replaceVariables: variables.replace,
        });
        const expected = readSettings(session.directories), transcript = chatBytes();
        expected.power_user.default_persona = null;
        expect((await execute('/persona-lock type=default')).pipe).toBe('true');
        expect((await execute('/lock type=default on')).pipe).toBe('true');
        expect((await execute('/persona-lock type=default')).pipe).toBe('false');
        expect((await execute('/bind type=default off')).pipe).toBe('false');
        expect((await execute('/persona-lock type=default')).pipe).toBe('true');
        expect((await execute('/persona-lock type=default toggle')).pipe).toBe('false');
        expect(readSettings(session.directories)).toEqual(expected);
        expect(chatBytes()).toEqual(transcript);
        expect(emitted).toEqual([]);
    });

    test.each(['owner', 'selection'])('rejects a late %s change behind a real settings flush before any identity write', async change => {
        let release, entered;
        const started = new Promise(resolve => { entered = resolve; });
        host.flushSettings = () => { entered(); return new Promise(resolve => { release = resolve; }); };
        const before = settingsBytes(), transcript = chatBytes(), pending = execute('/persona new.png');
        await started;
        if (change === 'owner') active = false;
        else selection.chatId = 'different';
        release();
        await expect(pending).rejects.toThrow(change === 'owner' ? 'owner lost' : 'selection changed');
        expect(settingsBytes()).toEqual(before); expect(chatBytes()).toEqual(transcript); expect(emitted).toEqual([]);
    });

    test('does not overwrite a Persona change while the selected context is being inspected', async () => {
        const transcript = chatBytes();
        const pending = executePersonaSet(session, selection, 'lookup', 'new.png', host);
        const newer = readSettings(session.directories); newer.username = 'Newer identity'; writeSettings(session.directories, newer);
        const before = settingsBytes();
        await expect(pending).rejects.toMatchObject({ status: 409 });
        expect(settingsBytes()).toEqual(before); expect(chatBytes()).toEqual(transcript); expect(emitted).toEqual([]);
    });
});

describe('actual native Slash Persona commands in attached groups', () => {
    function selectedGroup(headerless = false) {
        selection = { groupId: 'team', chatId: 'shared' };
        const group = { name: 'Team', members: ['Aria.png'], chats: ['shared'], chat_id: 'shared' };
        const descriptor = path.join(session.directories.groups, 'team.json');
        fs.writeFileSync(descriptor, JSON.stringify(group));
        fs.writeFileSync(path.join(session.directories.groups, 'alias.json'), JSON.stringify({ ...group, name: 'Alias' }));
        const file = path.join(session.directories.groupChats, 'shared.jsonl');
        const messages = [{ name: 'Historical speaker', original_avatar: 'Aria.png', is_user: false, mes: 'Historical {{user}} greeting', swipes: ['Historical {{user}} greeting', 'Kept alternative'], extra: { keep: true } }];
        const original = headerless ? messages : [{ vendorHeader: { keep: true }, chat_metadata: { persona: 'old.png', tainted: false, variables: { keep: 9 }, vendor: { keep: true } } }, ...messages];
        writeChat(file, original);
        const read = () => fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
        host.emit = async (event, args) => { emitted.push({ event, args, rows: read() }); };
        registry = new SlashCommandRegistry();
        registerNativeSlashCommands(registry, host, { ...createNativeResourceApi(host), ...createNativeChatApi(host), getVariables: variables.get, replaceVariables: variables.replace });
        return { file, descriptor, group, original, messages, read };
    }

    test.each([false, true])('selects and auto-locks a group Persona before its real changed event without refreshing history (headerless=%s)', async headerless => {
        const chat = selectedGroup(headerless), before = readSettings(session.directories);
        expect((await execute('/persona-set mode=lookup ELODIE')).pipe).toBe('');
        const metadata = { ...(headerless ? {} : chat.original[0].chat_metadata), persona: 'new.png' };
        expect(chat.read()).toEqual([{ ...(headerless ? {} : chat.original[0]), chat_metadata: metadata }, ...chat.messages]);
        expect(emitted).toEqual([{ event: 'chat_id_changed', args: ['shared'], rows: chat.read() },
            { event: 'persona_changed', args: ['new.png'], rows: chat.read() }]);
        const saved = readSettings(session.directories);
        expect(saved).toMatchObject({ user_avatar: 'new.png', username: 'Élodie', power_user: { persona_description: 'New description', persona_description_position: 0 } });
        expect(saved.power_user.persona_descriptions).toEqual(before.power_user.persona_descriptions);
        expect(saved.oai_settings).toEqual(before.oai_settings);
        expect(saved.future).toEqual(before.future);
    });

    test('awaits each fresh group member before selecting another and publishes the transcript before chat change', async () => {
        const chat = selectedGroup(), settings = readSettings(session.directories);
        settings.power_user.persona_auto_lock = false;
        writeSettings(session.directories, settings);
        fs.writeFileSync(chat.file, '');
        fs.writeFileSync(chat.descriptor, JSON.stringify({ ...chat.group, members: ['Aria.png', 'Aria.png'] }));
        await execute('/persona new.png');
        const member = ['character_first_message_selected', 'message_received', 'character_message_rendered'];
        expect(emitted.map(item => item.event)).toEqual([...member, ...member, 'chat_id_changed', 'group_chat_created', 'persona_changed']);
        for (const item of emitted.slice(0, 6)) expect(item.rows).toEqual([]);
        expect(chat.read().slice(1).map(row => row.mes)).toEqual([expect.stringContaining('Hello Élodie'), expect.stringContaining('Hello Élodie')]);
        for (const item of emitted.slice(6)) expect(item.rows).toEqual(chat.read());
    });

    test('retains a selected group Persona alias without lock writes or duplicate changed events', async () => {
        const chat = selectedGroup(true), settings = readSettings(session.directories);
        settings.username = 'Group temporary alias'; writeSettings(session.directories, settings);
        const bytes = fs.readFileSync(chat.file), before = settingsBytes();
        await execute('/persona old.png');
        expect(settingsBytes()).toEqual(before);
        expect(fs.readFileSync(chat.file)).toEqual(bytes);
        expect(emitted).toEqual([]);
    });

    test('retains provider edits made during the group guard and reports lost acknowledgement after alias publication', async () => {
        const chat = selectedGroup(), transcript = fs.readFileSync(chat.file);
        let guards = 0;
        await expect(executePersonaSet(session, selection, 'temp', 'Group alias', { ...host, assertActive() {
            const current = readSettings(session.directories);
            if (current.username === 'Group alias') throw Error('owner lost');
            if (++guards === 3) {
                current.oai_settings.openai_model = 'newer-model';
                writeSettings(session.directories, current);
            }
        } })).rejects.toMatchObject({ code: 'unknown', retryable: false });
        expect(readSettings(session.directories)).toMatchObject({ username: 'Group alias', oai_settings: { openai_model: 'newer-model' } });
        expect(fs.readFileSync(chat.file)).toEqual(transcript); expect(emitted).toEqual([]);
    });

    test('runs group chat, character and default locks through the actual native Slash registry', async () => {
        const chat = selectedGroup(true), initial = readSettings(session.directories);
        expect((await execute('/persona-lock on | /persona-lock')).pipe).toBe('true');
        expect(chat.read()[0].chat_metadata.persona).toBe('old.png');
        expect((await execute('/persona-lock type=character on | /persona-lock type=character')).pipe).toBe('true');
        expect(readSettings(session.directories).power_user.persona_descriptions['old.png'].connections).toEqual([{ type: 'group', id: 'team' }]);
        expect((await execute('/persona-lock type=default on')).pipe).toBe('true');
        expect((await execute('/persona-lock type=default')).pipe).toBe('false');
        expect(readSettings(session.directories).power_user.default_persona).toBeNull();
        expect(readSettings(session.directories).oai_settings).toEqual(initial.oai_settings);
        expect(chat.read().slice(1)).toEqual(chat.messages);
        expect(emitted).toEqual([]);
    });

    test.each(['/persona new.png', '/persona mode=temp Temporary group alias', '/persona-lock on', '/persona-lock type=character on'])('fences %s behind another group sharing its active generation', async command => {
        const chat = selectedGroup(true), settings = settingsBytes(), transcript = fs.readFileSync(chat.file);
        createGeneration({ handle: session.handle, characterId: 'alias', chatId: 'shared', clientRequestId: 'shared-native-persona', type: 'normal', targetKind: 'group', directories: session.directories });
        expect((await execute('/persona-lock')).pipe).toBe('false');
        await expect(execute(command)).rejects.toThrow(/generation/i);
        expect(settingsBytes()).toEqual(settings);
        expect(fs.readFileSync(chat.file)).toEqual(transcript);
        expect(emitted).toEqual([]);
    });

    test('keeps default locks global during another group sharing its active generation', async () => {
        const chat = selectedGroup(true), settings = readSettings(session.directories), transcript = fs.readFileSync(chat.file);
        createGeneration({ handle: session.handle, characterId: 'alias', chatId: 'shared', clientRequestId: 'shared-native-persona-default', type: 'normal', targetKind: 'group', directories: session.directories });
        expect((await execute('/persona-lock type=default on')).pipe).toBe('true');
        expect((await execute('/persona-lock type=default')).pipe).toBe('false');
        expect(readSettings(session.directories)).toEqual({ ...settings, power_user: { ...settings.power_user, default_persona: null } });
        expect(fs.readFileSync(chat.file)).toEqual(transcript);
        expect(emitted).toEqual([]);
    });

    test.each(['descriptor', 'transcript', 'owner'])('rejects a changed group %s during actual Persona context inspection', async change => {
        const chat = selectedGroup(), settings = settingsBytes();
        const pending = executePersonaSet(session, selection, 'lookup', 'new.png', host);
        await Promise.resolve();
        if (change === 'descriptor') fs.writeFileSync(chat.descriptor, JSON.stringify({ ...chat.group, name: 'Changed team' }));
        else if (change === 'transcript') writeChat(chat.file, [...chat.original, { name: 'Reader', is_user: true, mes: 'Concurrent row' }]);
        else active = false;
        await expect(pending).rejects.toThrow(change === 'owner' ? 'owner lost' : /changed/i);
        expect(settingsBytes()).toEqual(settings);
        expect(chat.read()[0].chat_metadata.persona).toBe('old.png');
        expect(emitted).toEqual([]);
    });

    test('reports unknown when a committed group Persona changed listener fails instead of fabricating success', async () => {
        const chat = selectedGroup(true);
        host.emit = async () => { throw Error('Listener failed after commit'); };
        await expect(execute('/persona new.png')).rejects.toMatchObject({ cause: { code: 'unknown', retryable: false } });
        expect(readSettings(session.directories).user_avatar).toBe('new.png');
        expect(chat.read()).toEqual([{ chat_metadata: { persona: 'new.png' } }, ...chat.messages]);
    });
});
