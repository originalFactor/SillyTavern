import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { USER_DIRECTORY_TEMPLATE } from '../dist/src/constants.js';
import { createChat, readSettings, resolveChatPath, writeChat, writeSettings } from '../dist/src/headless/session.js';
import { saveCharacter } from '../dist/src/headless/character-management.js';
import { createGeneration, fail } from '../dist/src/headless/generation-store.js';
import { createNativeChatApi } from '../dist/src/headless/tavern-helper-chat-api.js';
import { createNativeResourceApi } from '../dist/src/headless/tavern-helper-resource-api.js';
import { createNativeVariableApi } from '../dist/src/headless/tavern-helper-variables.js';
import { registerNativeSlashCommands } from '../dist/src/headless/slash-native-commands.js';
import { SlashCommandRegistry, executeNativeSlash } from '../dist/src/headless/slash-runtime/index.js';

let root, session, selection, active, host, registry, emitted, diagnostics;
const stored = () => fs.readFileSync(resolveChatPath(session, 'Aria', 'main'), 'utf8').trim().split('\n').map(JSON.parse);
const bytes = () => fs.readFileSync(resolveChatPath(session, 'Aria', 'main'));
const execute = command => executeNativeSlash(command, { registry, assertActive: host.assertActive, substitute: text => text });
const header = () => ({ user_name: 'Reader', character_name: 'Aria', chat_metadata: { tainted: false, variables: { keep: 7 } }, opaque: { retained: true } });

beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'slash-history-cut-'));
    const directories = Object.fromEntries(Object.entries(USER_DIRECTORY_TEMPLATE).map(([key, value]) => [key, path.join(root, value)]));
    for (const directory of Object.values(directories)) fs.mkdirSync(directory, { recursive: true });
    writeSettings(directories, { username: 'Reader', main_api: 'openai', oai_settings: { chat_completion_source: 'openai', openai_model: 'test' } });
    session = { handle: 'slash-history-cut', directories, settings: {}, extensionSettings: {}, userName: 'Reader', characterAvatar: '' };
    await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria', description: '' } });
    createChat(session, 'Aria', 'main', 'Greeting', 'Aria');
    writeChat(resolveChatPath(session, 'Aria', 'main'), [header(),
        { name: 'Reader', is_user: true, mes: 'First {{user}}', extra: { kept: true } },
        { name: 'Aria', is_user: false, mes: 'Second', swipes: ['Second', 'Alternative'], swipe_id: 0 },
        { name: 'Aria', is_user: false, mes: 'Third', opaque: { kept: 3 } },
    ]);
    selection = { characterId: 'Aria', chatId: 'main' };
    active = true; emitted = []; diagnostics = [];
    host = {
        session: () => session, selection: () => ({ ...selection }),
        assertActive: () => { if (!active) throw Error('owner lost'); },
        emit: async (event, args) => emitted.push({ event, args, snapshot: stored() }),
        diagnostic: message => diagnostics.push(message), applyMacroLike: text => text,
    };
    registry = new SlashCommandRegistry();
    const variables = createNativeVariableApi({
        ...host, script: () => ({ data: {} }),
        persistScript: () => { throw Error('No script variable scope.'); },
        scope: () => { throw Error('No preset or character variable scope.'); },
    });
    registerNativeSlashCommands(registry, host, { ...createNativeResourceApi(host), ...createNativeChatApi(host), getVariables: variables.get, replaceVariables: variables.replace });
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

describe('source cut and numeric del commands', () => {
    test('cuts an inclusive range with raw trailing newlines and commits each source event before the next deletion', async () => {
        const original = stored(), settings = readSettings(session.directories);
        expect((await execute('/cut 0tail-1tail-extra')).pipe).toBe('First {{user}}\nSecond\n');
        const retainedHeader = { ...original[0], chat_metadata: { ...original[0].chat_metadata, tainted: true } };
        expect(stored()).toEqual([retainedHeader, original[3]]);
        expect(emitted.map(({ event, args }) => ({ event, args }))).toEqual([
            { event: 'message_deleted', args: [2] }, { event: 'message_deleted', args: [1] },
        ]);
        expect(emitted[0].snapshot).toEqual([retainedHeader, original[2], original[3]]);
        expect(emitted[1].snapshot).toEqual([retainedHeader, original[3]]);
        expect(readSettings(session.directories)).toEqual(settings);
    });

    test('removes preceding tool rows even when a selected tool row was already removed before its reply', async () => {
        const original = [header(),
            { name: 'Reader', is_user: true, mes: 'Retained' },
            { name: 'Aria', is_system: true, mes: 'Outside tool', extra: { tool_invocations: [] } },
            { name: 'Aria', is_system: true, mes: 'Selected tool', extra: { tool_invocations: [{ id: 'tool-call' }] } },
            { name: 'Aria', is_user: false, mes: 'Reply' },
            { name: 'Reader', is_user: true, mes: 'Tail', variables: [{ keep: 9 }] },
        ];
        writeChat(resolveChatPath(session, 'Aria', 'main'), original);
        expect((await execute('/cut 2-3')).pipe).toBe('Selected tool\nReply\n');
        expect(stored()).toEqual([{ ...original[0], chat_metadata: { ...original[0].chat_metadata, tainted: true } }, original[1], original[5]]);
        expect(emitted.map(entry => entry.args)).toEqual([[4], [2]]);
    });

    test.each(['cut toolcalls=false 2', 'del toolcalls=off 1'])('retains preceding tool rows when cleanup is disabled: /%s', async command => {
        const original = [header(),
            { name: 'Reader', is_user: true, mes: 'Retained' },
            { name: 'Aria', is_system: true, mes: 'Tool', extra: { tool_invocations: [] } },
            { name: 'Aria', is_user: false, mes: 'Reply' },
        ];
        writeChat(resolveChatPath(session, 'Aria', 'main'), original);
        expect((await execute(`/${command}`)).pipe).toBe('Reply\n');
        expect(stored().slice(1)).toEqual(original.slice(1, 3));
    });

    test.each([{ is_user: true }, { is_system: true }])('does not associate preceding tool rows with target role %j', async role => {
        const original = [header(),
            { is_system: true, mes: 'Tool', extra: { tool_invocations: [] } },
            { ...role, name: 'Reader', mes: 'Selected' },
        ];
        writeChat(resolveChatPath(session, 'Aria', 'main'), original);
        expect((await execute('/cut 1')).pipe).toBe('Selected\n');
        expect(stored().slice(1)).toEqual([original[1]]);
    });

    test.each(['del', 'delete', 'delmode'])('/%s applies the source fractional tail count through inclusive parseInt bounds', async command => {
        expect((await execute(`/${command} 1.5`)).pipe).toBe('Second\nThird\n');
        expect(stored().slice(1)).toEqual([{ name: 'Reader', is_user: true, mes: 'First {{user}}', extra: { kept: true } }]);
        expect(emitted.map(entry => entry.args)).toEqual([[2], [1]]);
    });

    test('can cut every message without replacing the metadata header or inventing a greeting', async () => {
        const original = stored();
        await execute('/del 3');
        expect(stored()).toEqual([{ ...original[0], chat_metadata: { ...original[0].chat_metadata, tainted: true } }]);
        expect(emitted.map(entry => entry.args)).toEqual([[2], [1], [0]]);
    });

    test.each(['-1', '2-1', '0-99', '0-', 'bad'])('does not write an invalid cut range %s', async range => {
        const before = bytes();
        expect((await execute(`/cut ${range}`)).pipe).toBe('');
        expect(bytes()).toEqual(before); expect(emitted).toEqual([]);
    });

    test.each(['0', '-2', 'nope', '999', 'Infinity'])('does not write an invalid or empty tail count %s', async count => {
        const before = bytes();
        expect((await execute(`/del ${count}`)).pipe).toBe('');
        expect(bytes()).toEqual(before); expect(emitted).toEqual([]);
    });

    test('rejects browser deletion mode without claiming that an interactive UI was opened', async () => {
        const before = bytes();
        await expect(execute('/del')).rejects.toThrow('browser message-deletion mode');
        expect(bytes()).toEqual(before); expect(emitted).toEqual([]);
    });

    test.each(['owner', 'selection', 'identity'])('keeps the first committed deletion but stops later writes after listener changes %s', async change => {
        const original = stored();
        host.emit = async () => {
            if (change === 'owner') active = false;
            else if (change === 'selection') selection.chatId = 'different';
            else { const settings = readSettings(session.directories); settings.username = 'Other'; writeSettings(session.directories, settings); }
        };
        await expect(execute('/cut 0-2')).rejects.toThrow();
        expect(stored().slice(1)).toEqual(original.slice(2));
        expect(stored()[0].chat_metadata.tainted).toBe(true);
    });

    test('preserves a newer listener edit and refuses the next stale deletion', async () => {
        let newer;
        host.emit = async () => {
            const rows = stored(); rows[1].mes = 'Newer listener edit';
            writeChat(resolveChatPath(session, 'Aria', 'main'), rows); newer = bytes();
        };
        await expect(execute('/cut 0-2')).rejects.toThrow('Chat changed');
        expect(bytes()).toEqual(newer);
        expect(stored().slice(1).map(row => row.mes)).toEqual(['Newer listener edit', 'Third']);
    });

    test('rejects an existing generation admission before the first deletion', async () => {
        const before = bytes();
        const { record } = createGeneration({ handle: session.handle, directories: session.directories, clientRequestId: 'cut-generation', characterId: 'Aria', chatId: 'main', type: 'normal' });
        try {
            await expect(execute('/cut 0-2')).rejects.toThrow('active generation');
            expect(bytes()).toEqual(before); expect(emitted).toEqual([]);
        } finally { fail(record, 'validation', 'Fixture finished without provider dispatch.'); }
    });
});
