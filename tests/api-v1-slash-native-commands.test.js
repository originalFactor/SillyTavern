import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import extractPngChunks from 'png-chunks-extract';
import { SourceImageJimp as Jimp } from '../dist/src/headless/source-image-codecs.js';
import { serverDirectory } from '../dist/src/server-directory.js';
import { USER_DIRECTORY_TEMPLATE } from '../dist/src/constants.js';
import { createChat, listCharacters, readCharacter, readSettings, resolveChatPath, writeChat, writeSettings } from '../dist/src/headless/session.js';
import { saveCharacter } from '../dist/src/headless/character-management.js';
import { getGroup, readGroupConversation, saveGroup } from '../dist/src/headless/group-management.js';
import { runNativeGroupMemberAction } from '../dist/src/headless/slash-group-member.js';
import { createNativeVariableApi } from '../dist/src/headless/tavern-helper-variables.js';
import { createNativeResourceApi } from '../dist/src/headless/tavern-helper-resource-api.js';
import { createNativeFileApi } from '../dist/src/headless/tavern-helper-files.js';
import { createNativeChatApi, sendNativeSlashMessage, setNativeSlashReasoning } from '../dist/src/headless/tavern-helper-chat-api.js';
import { SlashCommand, SlashCommandAbortController, SlashCommandRegistry, SlashCommandScope, executeNativeSlash } from '../dist/src/headless/slash-runtime/index.js';
import { registerNativeSlashCommands } from '../dist/src/headless/slash-native-commands.js';
import { NativeHelperSlash } from '../dist/src/headless/tavern-helper-slash.js';
import { nativeSlashTokenizer } from '../dist/src/headless/slash-tokenizer.js';
import { beginGeneration, complete, createGeneration, endGeneration, fail, markProviderDispatched } from '../dist/src/headless/generation-store.js';
import { readCharacterChatSnapshot } from '../dist/src/headless/chat-snapshot.js';
import { ackNativeDisplaySurface, clearNativeDisplaySurfaces, closeNativeDisplaySurface, pollNativeDisplaySurface, registerNativeDisplaySurface } from '../dist/src/headless/tavern-helper-display-transport.js';
import { createNativeQuickReplyExecutor } from '../dist/src/headless/tavern-helper-quick-reply-execution.js';
import { readNativeQuickReplyStartup } from '../dist/src/headless/tavern-helper-quick-replies.js';
import { ackNativeAudioPlayer, clearNativeAudioPlayers, pollNativeAudioPlayer, registerNativeAudioPlayer } from '../dist/src/headless/tavern-helper-audio-transport.js';

import { parseNativeSlashReasoning } from '../dist/src/headless/slash-reasoning.js';
import { buildPrompt } from '../dist/src/headless/prompt.js';
import { executeNativeAuthorNote } from '../dist/src/headless/slash-author-note.js';
let temporaryRoot;
let session;
let selection;
let active;
let emitted;
let diagnostics;
let host;
let variables;
let registry;
let resources;

beforeEach(() => {
    temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'native-slash-'));
    const directories = Object.fromEntries(Object.entries(USER_DIRECTORY_TEMPLATE).map(([key, value]) => [key, path.join(temporaryRoot, value)]));
    for (const directory of Object.values(directories)) fs.mkdirSync(directory, { recursive: true });
    writeSettings(directories, { username: 'Reader', main_api: 'openai', oai_settings: { chat_completion_source: 'custom', custom_url: 'https://native.invalid/v1', custom_model: 'kept-model', preset_settings_openai: 'Original' }, extension_settings: { variables: { global: { total: 4 } } } });
    session = { handle: 'native-slash-test', directories, settings: {}, extensionSettings: {}, userName: 'Reader', characterAvatar: '' };
    selection = { characterId: 'Aria', chatId: 'main', presetName: 'Preset' };
    createChat(session, selection.characterId, selection.chatId, 'Hello', selection.characterId);
    active = true;
    emitted = [];
    diagnostics = [];
    host = {
        session: () => session,
        selection: () => ({ ...selection }),
        assertActive: () => { if (!active) throw Error('owner lost'); },
        emit: async (event, args) => {
            emitted.push({ event, args });
            if (event === 'lose-owner') active = false;
        },
        applyMacroLike: text => text,
        diagnostic: message => diagnostics.push(message),
    };
    variables = createNativeVariableApi({
        ...host,
        script: () => ({ data: {} }),
        persistScript: () => {},
        scope: () => ({ data: {}, persist: () => {} }),
    });
    registry = new SlashCommandRegistry();
    resources = createNativeResourceApi(host);
    registerNativeSlashCommands(registry, host, { ...resources, ...createNativeChatApi(host), getVariables: variables.get, replaceVariables: variables.replace,
        substitudeMacros: text => text.replaceAll('{{char}}', selection.characterId ?? ''),
    });
});

afterEach(() => {
    clearNativeDisplaySurfaces();
    clearNativeAudioPlayers();
    fs.rmSync(temporaryRoot, { recursive: true, force: true });
});

async function execute(text) {
    return executeNativeSlash(text, { registry, assertActive: host.assertActive, substitute: text => text });
}
function selectChat(selected) {
    selection = selected;
    registry = new SlashCommandRegistry();
    registerNativeSlashCommands(registry, host, { ...resources, ...createNativeChatApi(host), getVariables: variables.get, replaceVariables: variables.replace });
}
function selectGroup(groupId, chatId) {
    selectChat({ groupId, chatId });
}

describe('native World Info timers', () => {
    const get = '/wi-get-timed-effect file=Book effect=sticky';
    const set = '/wi-set-timed-effect file=Book uid=1 effect=sticky';
    beforeEach(() => {
        const entries = {
            1: { uid: 1, content: '@@unknown\nSticky text', key: ['absent'], keysecondary: [], sticky: 3, position: 0, order: 100 },
            2: { uid: 2, content: 'Cooling text', key: ['alpha'], keysecondary: [], cooldown: 4, position: 0, order: 90 },
        };
        fs.writeFileSync(path.join(session.directories.worlds, 'Book.json'), JSON.stringify({ entries }));
    });
    test.each(['character', 'headerless group'])('counts only non-system rows, preserves raw %s history and toggles independently', async target => {
        let file = resolveChatPath(session, 'Aria', 'main');
        if (target !== 'character') {
            saveGroup(session, { groupId: 'Readers', group: { name: 'Readers', members: [], chats: ['notes'], chat_id: 'notes' } });
            selectGroup('Readers', 'notes');
            file = path.join(session.directories.groupChats, 'notes.jsonl');
        }
        const rows = '{ "name":"User", "mes":"alpha" }\r\n{"is_system":true,"mes":"hidden"}\r\n';
        const header = { chat_metadata: { vendor: 5, timedWorldInfo: { sticky: { other: { keep: 1 } } } } };
        const original = (target === 'character' ? JSON.stringify(header) + '\r\n' : '') + rows;
        fs.writeFileSync(file, original);
        expect((await execute(get + ' format=number 1')).pipe).toBe('0');
        await execute(set + ' on');
        expect((await execute(get + ' 1')).pipe).toBe('true');
        const metadata = JSON.parse(fs.readFileSync(file, 'utf8').split('\n')[0]).chat_metadata;
        expect(metadata.timedWorldInfo.sticky['Book.1']).toMatchObject({ start: 1, end: 4, protected: false });
        if (target === 'character') expect(metadata).toMatchObject(header.chat_metadata);
        expect(fs.readFileSync(file, 'utf8').endsWith(rows)).toBe(true);
        fs.appendFileSync(file, '{"name":"Aria","mes":"next"}\n');
        expect((await execute(get + ' format=number 1')).pipe).toBe('2');
        await execute('/pass t | ' + set);
        expect((await execute(get + ' 1')).pipe).toBe('false');
    });
    test('applies saved sticky and cooldown hashes to the next actual prompt scan', async () => {
        const file = resolveChatPath(session, 'Aria', 'main');
        await execute(set + ' on');
        await execute('/wi-set-timed-effect file=Book uid=2 effect=cooldown on');
        const chat = fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
        chat.push({ name: 'Reader', is_user: true, mes: 'alpha' });
        const settings = readSettings(session.directories);
        settings.world_info_settings = { world_info: { globalSelect: ['Book'] }, world_info_depth: 2 };
        settings.oai_settings = { chat_completion_source: 'openai', openai_model: 'gpt-4', openai_max_context: 4096, openai_max_tokens: 100, prompts: [{ identifier: 'main', content: 'Main' }], prompt_order: [{ character_id: 100001, order: ['main', 'worldInfoBefore', 'chatHistory'].map(identifier => ({ identifier, enabled: true })) }] };
        const built = await buildPrompt({ ...session, settings }, { name: 'Aria' }, chat, { type: 'normal', characterId: 'Aria', chatId: 'main' });
        expect(built.warnings.worldInfoActivated).toEqual(['Book:1']);
    });
    test('reads during admission but rejects mutation; invalid targets leave no metadata', async () => {
        const file = resolveChatPath(session, 'Aria', 'main'), before = fs.readFileSync(file);
        await execute('/wi-set-timed-effect file=Book uid=2 effect=sticky on');
        await execute('/wi-set-timed-effect file=Book uid=1 effect=delay on');
        expect((await execute(get + ' 77')).pipe).toBe('');
        const { record } = createGeneration({ handle: session.handle, directories: session.directories, clientRequestId: 'effect-fence', characterId: 'Aria', chatId: 'main', type: 'normal' });
        try {
            expect(beginGeneration(record)).toBe(true);
            expect((await execute(get + ' 1')).pipe).toBe('false');
            await expect(execute(set + ' toggle')).rejects.toThrow(/active|generation/i);
            expect(fs.readFileSync(file)).toEqual(before);
        } finally { fail(record, 'validation', 'Fixture cleanup.'); endGeneration(record); }
        selectChat({});
        await expect(execute(get + ' 1')).rejects.toThrow(/only be used in chat/);
    });
});


describe('native Data Bank commands', () => {
    function bind(options = {}) {
        registry = new SlashCommandRegistry();
        registerNativeSlashCommands(registry, host, { ...resources, ...createNativeChatApi(host), ...createNativeFileApi(host), getVariables: variables.get, replaceVariables: variables.replace }, options);
    }
    test('lists disabled duplicates in source order and resolves URLs before names from stored bytes', async () => {
        bind();
        const settings = readSettings(session.directories);
        const first = { name: '/user/files/other.txt', url: '/user/files/first.txt' };
        const second = { name: 'Other', url: '/user/files/other.txt', text: 'stale' };
        Object.assign(settings.extension_settings, { attachments: [first, second, first], disabled_attachments: [second.url], character_attachments: { 'Aria.png': [{ name: 'Card', url: 'https://example.invalid/' }] } });
        writeSettings(session.directories, settings);
        fs.writeFileSync(path.join(session.directories.files, 'other.txt'), '\uFEFF原文');
        expect((await execute('/data-bank-list source=global field=unknown')).pipe).toBe(JSON.stringify([first.url, second.url, first.url]));
        expect(JSON.parse((await execute('/db-list source=unknown field=name')).pipe)).toEqual([first.name, second.name, first.name, 'Card']);
        expect((await execute('/data-bank-get /USER/FILES/OTHER.TXT')).pipe).toBe('原文');
        expect((await execute('/databank-get source=global other')).pipe).toBe('原文');
        expect((await execute('/db-get source=chat Other')).pipe).toBe('');
        expect(diagnostics).toContain('Attachment not found.');
        await expect(execute('/db-get Card')).rejects.toThrow('local account file');
    });
    test('adds scoped UTF-8 text and uses a localized label without changing the chat rows', async () => {
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria' } });
        bind();
        const snapshot = () => readCharacterChatSnapshot(session, 'Aria', 'main');
        const before = snapshot().messages;
        const global = (await execute('/db-add source=global name=Notes Global')).pipe;
        const character = (await execute('/databank-add source=character name=Notes Card')).pipe;
        const chat = (await execute('/data-bank-add source=invalid 本文')).pipe;
        expect(JSON.parse((await execute('/databank-list')).pipe)).toEqual([global, chat, character]);
        expect((await execute('/db-get Notes')).pipe).toBe('Global');
        expect((await execute('/db-get source=character Notes')).pipe).toBe('Card');
        expect((await execute('/db-get ' + chat)).pipe).toBe('本文');
        expect(snapshot().chatMetadata.attachments).toEqual([{ url: chat, name: expect.stringMatching(/\d/), created: expect.any(Number), size: 6 }]);
        expect(snapshot().messages).toEqual(before);
    });
    test('applies disabled state by URL, updates by URL before name and removes only selected rows', async () => {
        bind();
        const first = (await execute('/db-add source=global name=Notes Global')).pipe;
        const second = (await execute('/db-add name=Notes Chat')).pipe;
        const disabled = () => readSettings(session.directories).extension_settings.disabled_attachments;
        await execute('/databank-disable Notes');
        await execute('/data-bank-disable source=unknown Notes');
        expect(disabled()).toEqual([first]);
        await execute('/db-enable source=chat Notes');
        expect(disabled()).toEqual([first]);
        await execute('/data-bank-enable Notes');
        expect(disabled()).toEqual([]);
        await execute('/db-disable ' + second);
        const updated = (await execute('/db-update source=invalid url=' + second + ' name=missing Replacement')).pipe;
        expect(updated).not.toBe(second);
        expect((await execute('/db-get source=chat Notes')).pipe).toBe('Replacement');
        expect(disabled()).toEqual([]);
        await execute('/data-bank-delete Notes');
        expect(JSON.parse((await execute('/db-list')).pipe)).toEqual([first]);
        expect(emitted.filter(item => item.event === 'file_attachment_deleted')).toEqual([second, updated].map(url => ({ event: 'file_attachment_deleted', args: [url] })));
        expect(fs.readdirSync(session.directories.files)).toEqual([first.split('/').at(-1)]);
    });
    test('removes the first disabled occurrence on enable but all matching rows on delete, without touching external files', async () => {
        const settings = readSettings(session.directories);
        const row = { url: 'https://example.invalid/notes', name: 'notes' };
        Object.assign(settings.extension_settings, { attachments: [row, row], disabled_attachments: [row.url, 'other', row.url] });
        writeSettings(session.directories, settings);
        bind();
        await execute('/databank-enable Notes');
        expect(readSettings(session.directories).extension_settings.disabled_attachments).toEqual(['other', row.url]);
        await execute('/databank-delete source=global Notes');
        expect(readSettings(session.directories).extension_settings).toMatchObject({ attachments: [], disabled_attachments: ['other'] });
        expect(emitted).toEqual([]);
    });
    test('does not re-add after the deletion listener revokes the owner', async () => {
        bind();
        await execute('/db-add name=Old Original');
        host.emit = async () => { active = false; };
        await expect(execute('/data-bank-update name=Old Replacement')).rejects.toThrow('owner lost');
        expect(fs.readdirSync(session.directories.files)).toEqual([]);
        expect(readCharacterChatSnapshot(session, 'Aria', 'main').chatMetadata.attachments).toEqual([]);
    });
    test('blocks implicit file grants, missing scope and selection loss before upload', async () => {
        expect(registry.commands['db-add']).toBeUndefined();
        bind({ nativeComposer: false });
        expect(registry.commands['db-get']).toBeUndefined();
        expect(registry.commands['db-add']).toBeUndefined();
        selection = {};
        bind();
        await expect(execute('/db-add no chat')).rejects.toThrow('approved conversation');
        host.flushSettings = async () => { selection = { characterId: 'Other' }; };
        await expect(execute('/db-add source=global old')).rejects.toThrow('selection changed');
        expect(fs.readdirSync(session.directories.files)).toEqual([]);
    });
});

describe('native source generation slash commands', () => {
    function bind(sourceGeneration, options = {}) {
        registry = new SlashCommandRegistry();
        registerNativeSlashCommands(registry, host, { ...resources, ...createNativeChatApi(host), getVariables: variables.get, replaceVariables: variables.replace }, { sourceGeneration, ...options });
    }

    test('autobg skips generation without candidates and ignores extra generation parameters', async () => {
        const run = jest.fn(async () => 'For this scene I would definitely choose the location named FOREST.');
        bind({ run });
        expect((await execute('/bgauto')).pipe).toBe('');
        expect(run).not.toHaveBeenCalled();
        for (const name of ['Forest.jpg', 'Bay.png']) fs.writeFileSync(path.join(session.directories.backgrounds, name), '');
        expect((await execute('/autobg length=2 stop=HALT | /bg')).pipe).toBe('Forest.jpg');
        expect(run.mock.calls[0].slice(0, 3)).toEqual(['autobg', {}, expect.stringContaining('\n- Bay\n- Forest')]);
    });

    test.each(['selection', 'catalog', 'lock', 'global'])('autobg refuses a late choice after a %s change', async mode => {
        const { directories } = session;
        const file = path.join(directories.backgrounds, 'Forest.jpg');
        fs.writeFileSync(file, '');
        const run = jest.fn(async () => {
            if (mode === 'selection') selection.chatId = 'Elsewhere';
            if (mode === 'catalog') fs.unlinkSync(file);
            if (mode === 'lock') await execute('/lockbg');
            if (mode === 'global') writeSettings(directories, { ...readSettings(directories), background: { name: 'New.png', url: 'url("backgrounds/New.png")' } });
            return 'Forest';
        });
        bind({ run });
        await expect(execute('/autobg')).rejects.toThrow();
        expect(run).toHaveBeenCalledTimes(1);
        expect(readSettings(directories).background?.name).toBe(mode === 'global' ? 'New.png' : undefined);
        expect(readCharacterChatSnapshot(session, 'Aria', 'main').chatMetadata.custom_background).toBe(mode === 'lock' ? 'url("backgrounds/__transparent.png")' : undefined);
    });

    test.each(['gen', 'genraw', 'sysgen', 'autobg', 'bgauto', 'trigger', 'continue', 'cont', 'regenerate', 'regen', 'impersonate', 'imp'].flatMap(command => ['complete', 'cancel', 'timeout'].map(mode => [command, mode])))('/%s retains a separately bounded generation wait: %s', async (command, mode) => {
        if (command === 'autobg' || command === 'bgauto') fs.writeFileSync(path.join(session.directories.backgrounds, 'Bay.png'), '');
        jest.useFakeTimers();
        const abort = new AbortController();
        let providerSignal;
        const run = jest.fn((_command, _args, _value, signal) => new Promise((resolve, reject) => {
            providerSignal = signal;
            const timer = mode === 'complete' ? setTimeout(() => resolve('answer'), 45_000) : undefined;
            signal.addEventListener('abort', () => { clearTimeout(timer); reject(Error('Provider cancelled')); }, { once: true });
        }));
        let heartbeat;
        if (command === 'sysgen') {
            const snapshot = readCharacterChatSnapshot(session, 'Aria', 'main');
            const registered = await registerNativeDisplaySurface(session, { selection: { kind: 'character', id: 'Aria', chatId: 'main' }, view: { epoch: randomUUID(), revision: snapshot.revision, headerPresent: snapshot.headerPresent, nodes: [] } });
            const surface = { surfaceId: registered.surfaceId, view: { epoch: randomUUID(), revision: snapshot.revision, headerPresent: snapshot.headerPresent, nodes: [] } };
            heartbeat = setInterval(async () => {
                for (const delivery of (await pollNativeDisplaySurface(session, surface)).commands) {
                    if (delivery.action === 'refresh') {
                        const saved = readCharacterChatSnapshot(session, 'Aria', 'main');
                        surface.view = { ...surface.view, epoch: randomUUID(), revision: saved.revision, headerPresent: saved.headerPresent };
                    }
                    await ackNativeDisplaySurface(session, { ...surface, commandId: delivery.id, ok: true, result: delivery.action === 'refresh' ? { refreshed: true } : { written: true } });
                }
            }, 1_000);
        }
        const slash = new NativeHelperSlash('bounded-generation-wait', host, { ...resources, getVariables: variables.get, replaceVariables: variables.replace, substitudeMacros: text => text }, text => text, { sourceGeneration: { run } });
        try {
            const awaited = ['trigger', 'continue', 'cont', 'regenerate', 'regen', 'impersonate', 'imp'].includes(command) ? 'await=true ' : '';
            const work = slash.trigger(`/${command} ${awaited}Prompt | /setglobalvar key=after-wait continued`, abort.signal);
            const outcome = work.then(value => ({ value }), error => ({ error }));
            await jest.advanceTimersByTimeAsync(30_001);
            expect(run).toHaveBeenCalledTimes(1); expect(providerSignal.aborted).toBe(false);
            expect(variables.get({ type: 'global' })['after-wait']).toBeUndefined();
            if (mode === 'complete') {
                await jest.advanceTimersByTimeAsync(18_001);
                expect(await outcome).toEqual({ value: 'continued' });
                expect(variables.get({ type: 'global' })['after-wait']).toBe('continued');
            } else {
                if (mode === 'cancel') abort.abort('User cancelled');
                else await jest.advanceTimersByTimeAsync(600_001);
                expect(await outcome).toEqual({ error: expect.any(Error) });
                expect(providerSignal.aborted).toBe(true);
                expect(variables.get({ type: 'global' })['after-wait']).toBeUndefined();
            }
        } finally { slash.dispose(); clearInterval(heartbeat); await jest.runOnlyPendingTimersAsync(); jest.useRealTimers(); }
    });

    test('publishes upstream generation metadata without turning help defaults into implicit arguments', async () => {
        const slash = new NativeHelperSlash('source-generation-catalog', host, { ...resources, ...createNativeChatApi(host), getVariables: variables.get, replaceVariables: variables.replace }, text => text);
        const commands = slash.catalog().commands;
        const gen = commands.find(command => command.name === 'gen');
        const raw = commands.find(command => command.name === 'genraw');
        expect(gen).toMatchObject({ returns: 'generated text', aliases: [], splitUnnamedArgument: false, rawQuotes: false,
            unnamedArguments: [{ description: 'prompt', typeList: ['string'], isRequired: true, acceptsMultiple: false }] });
        expect(raw).toMatchObject({ returns: 'generated text', aliases: [],
            unnamedArguments: [{ description: 'prompt', typeList: ['string'], isRequired: true }] });
        expect(gen.namedArguments.map(argument => argument.name)).toEqual(['trim', 'lock', 'name', 'length', 'as']);
        expect(gen.namedArguments).toMatchObject([
            { name: 'trim', typeList: ['bool'], defaultValue: 'false', hasEnumProvider: true },
            { name: 'lock', typeList: ['bool'], hasDefaultValue: false, enumValues: ['on', 'off'] },
            { name: 'name', typeList: ['string'], defaultValue: 'System', hasEnumProvider: true },
            { name: 'length', typeList: ['number'], hasDefaultValue: false },
            { name: 'as', typeList: ['string'], hasDefaultValue: false, enumValues: ['system', 'char'] },
        ]);
        expect(raw.namedArguments).toMatchObject([
            { name: 'lock', typeList: ['bool'], defaultValue: 'off', enumValues: ['on', 'off'] },
            { name: 'instruct', typeList: ['bool'], defaultValue: 'on', enumValues: ['on', 'off'] },
            { name: 'stop', typeList: ['list'], defaultValue: '[]' },
            { name: 'as', typeList: ['string'], defaultValue: 'system', enumValues: ['system', 'char'] },
            { name: 'system', typeList: ['string', 'varname'], hasDefaultValue: false },
            { name: 'prefill', typeList: ['string', 'varname'], hasDefaultValue: false },
            { name: 'length', typeList: ['number', 'varname'], hasDefaultValue: false },
            { name: 'trim', typeList: ['bool'], defaultValue: 'on', enumValues: ['on', 'off'] },
        ]);
        expect(raw.helpString).toContain('Does not include chat history or character card.');
        expect(raw.helpString).toContain('stop=["\\n"]');
        const run = jest.fn(async () => 'answer');
        bind({ run });
        expect((await execute('/gen Prompt | /pass')).pipe).toBe('answer');
        expect(run.mock.calls[0].slice(0, 3)).toEqual(['gen', {}, 'Prompt']);
        expect((await execute('/genraw Prompt')).pipe).toBe('answer');
        expect(run.mock.calls[1].slice(0, 3)).toEqual(['genraw', {}, 'Prompt']);
        slash.dispose();
    });

    test.each(['impersonate', 'imp'])('/%s shares the canonical callback and delegates only after the source deferral', async command => {
        const args = { _scope: new SlashCommandScope(), _abortController: new SlashCommandAbortController(), await: 'true' };
        const run = jest.fn(async () => 'not the command result');
        bind({ run });
        expect(registry.commands.imp).toBe(registry.commands.impersonate);
        const work = registry.commands[command].callback(args, 'Additional prompt');
        expect(run).not.toHaveBeenCalled();
        expect(await work).toBe('');
        expect(run.mock.calls[0].slice(0, 3)).toEqual(['impersonate', { await: 'true' }, 'Additional prompt']);
    });

    test.each(['gen', 'genraw'])('/%s resolves scope then chat then global values and preserves literal source options', async command => {
        variables.replace({ cap: 64, sys: 'global system', prefix: 'global prefill', stops: '["global"]' }, { type: 'global' });
        variables.replace({ cap: 32, sys: 'chat system', prefix: 'chat prefill', stops: '["chat"]' }, { type: 'chat' });
        const run = jest.fn(async () => 'generated');
        bind({ run });
        const options = 'length=cap system=sys prefill=prefix stop=stops lock=on instruct=off trim=false as=char name=Aria';
        expect((await execute(`/${command} ${options} Literal prompt`)).pipe).toBe('generated');
        expect(run.mock.calls[0].slice(0, 3)).toEqual([command, { length: 32, system: 'chat system', prefill: 'chat prefill', stop: '["chat"]', lock: 'on', instruct: 'off', trim: 'false', as: 'char', name: 'Aria' }, 'Literal prompt']);
        variables.replace({}, { type: 'chat' });
        await execute(`/${command} ${options} Global prompt`);
        expect(run.mock.calls[1][1]).toMatchObject({ length: 64, system: 'global system', prefill: 'global prefill', stop: '["global"]' });
        await execute(`/let cap 8 | /let sys "scope system" | /let prefix "scope prefill" | /let stops ["scope"] | /${command} ${options} Scope prompt`);
        expect(run.mock.calls[2][1]).toMatchObject({ length: 8, system: 'scope system', prefill: 'scope prefill', stop: '["scope"]' });
        await execute(`/${command} length=17 system=literal prefill=unbound stop=["\\n"] Literal`);
        expect(run.mock.calls[3][1]).toEqual({ length: '17', system: 'literal', prefill: 'unbound', stop: '["\\n"]' });
        expect(run.mock.calls.every(([, args, , signal]) => !Object.keys(args).some(key => key.startsWith('_')) && signal instanceof AbortSignal)).toBe(true);
        expect(emitted).toEqual([]);
    });

    test('empty /genraw returns before generation authority or provider work, while empty /gen still delegates', async () => {
        const run = jest.fn(async () => 'empty prompt answer');
        bind({ run });
        for (const text of ['/genraw', '/genraw ""', '/pass "" | /genraw']) expect((await execute(text)).pipe).toBe('');
        expect(run).not.toHaveBeenCalled();
        expect((await execute('/gen')).pipe).toBe('empty prompt answer');
        expect(run.mock.calls[0].slice(0, 3)).toEqual(['gen', {}, '']);
        bind(undefined);
        expect((await execute('/genraw')).pipe).toBe('');
        bind({ run }, { nativeComposer: false });
        expect((await execute('/genraw')).pipe).toBe('');
        expect(run).toHaveBeenCalledTimes(1);
    });

    test.each(['gen', 'genraw'].flatMap(command => ['missing', 'browser'].map(mode => [command, mode])))('/%s fences %s generation authority before dispatch or later pipe effects', async (command, mode) => {
        const run = jest.fn(async () => 'must not run');
        bind(mode === 'missing' ? undefined : { run }, { nativeComposer: mode !== 'browser' });
        await expect(execute(`/${command} Prompt | /setglobalvar key=after-generation forbidden`)).rejects.toMatchObject({ cause: { status: 422, code: 'unsupported' } });
        expect(run).not.toHaveBeenCalled();
        expect(variables.get({ type: 'global' })).toEqual({ total: 4 });
    });

    test.each(['gen', 'genraw'])('/%s rejects closure and array arguments without executing them or calling the adapter', async command => {
        const run = jest.fn(async () => 'must not run');
        bind({ run });
        await expect(execute(`/${command} {: /setglobalvar key=inside-generation forbidden :}`)).rejects.toThrow(/requires text/);
        await expect(execute(`/${command} system={: /setglobalvar key=inside-generation forbidden :} Prompt`)).rejects.toThrow(/scalar/);
        const args = { _scope: new SlashCommandScope(), _abortController: new SlashCommandAbortController() };
        await expect(registry.commands[command].callback(args, ['first', 'second'])).rejects.toThrow(/requires text/);
        await expect(registry.commands[command].callback({ ...args, stop: ['stop'] }, 'Prompt')).rejects.toThrow(/scalar/);
        args._scope.letVariable('container', ['stop']);
        await expect(registry.commands[command].callback({ ...args, stop: 'container' }, 'Prompt')).rejects.toThrow(/scalar/);
        expect(run).not.toHaveBeenCalled();
        expect(variables.get({ type: 'global' })).toEqual({ total: 4 });
    });

    test.each(['gen', 'genraw'])('/%s preserves unsupported, unknown and cancelled adapter failures instead of empty success', async command => {
        for (const code of ['unsupported', 'unknown', 'cancelled']) {
            const failure = Object.assign(Error(`source ${code}`), { code });
            bind({ run: async () => { throw failure; } });
            const args = { _scope: new SlashCommandScope(), _abortController: new SlashCommandAbortController() };
            await expect(registry.commands[command].callback(args, 'Prompt')).rejects.toBe(failure);
            await expect(execute(`/${command} Prompt | /setglobalvar key=after-generation forbidden`)).rejects.toMatchObject({ cause: failure });
        }
        expect(variables.get({ type: 'global' })).toEqual({ total: 4 });
    });

    test.each(['gen', 'genraw'])('/%s forwards cancellation to the adapter and fences completion after abort', async command => {
        const controller = new SlashCommandAbortController();
        let finish;
        let signal;
        let observedAbort = false;
        bind({ run: async (_command, _args, _value, currentSignal) => {
            signal = currentSignal;
            signal.addEventListener('abort', () => { observedAbort = true; });
            await new Promise(resolve => { finish = resolve; });
            return 'late result';
        } });
        const args = { _scope: new SlashCommandScope(), _abortController: controller };
        const pending = registry.commands[command].callback(args, 'Prompt');
        expect(signal.aborted).toBe(false);
        controller.abort('Cancel source generation.', true);
        expect(observedAbort).toBe(true);
        expect(signal.reason).toBe('Cancel source generation.');
        finish();
        await expect(pending).rejects.toThrow('Cancel source generation.');
        expect(controller.listeners.abort).toEqual([]);
        const run = jest.fn(async () => 'must not run');
        bind({ run });
        await expect(registry.commands[command].callback(args, 'Prompt')).rejects.toThrow('Cancel source generation.');
        expect(run).not.toHaveBeenCalled();
    });

    test.each(['gen', 'genraw'].flatMap(command => ['owner', 'selection'].map(mode => [command, mode])))('/%s fences %s loss after awaited generation before downstream effects', async (command, mode) => {
        bind({ run: async () => {
            await Promise.resolve();
            if (mode === 'owner') active = false;
            else selection.chatId = 'other';
            return 'late result';
        } });
        await expect(execute(`/${command} Prompt | /setglobalvar key=after-generation forbidden`)).rejects.toThrow(mode === 'owner' ? /owner lost/ : /selection changed/);
        active = true;
        expect(variables.get({ type: 'global' })).toEqual({ total: 4 });
    });
});

describe('background theme generation', () => {
    const image = (color = 0xff0000ff) => new Jimp({ width: 300, height: 60, color }).getBuffer('image/png');
    const picture = () => path.join(session.directories.backgrounds, 'Red_Moon-night.png');
    const file = name => path.join(session.directories.themes, name + '.json');
    test('derives the upstream red palette, preserves unrelated settings and allows reselection', async () => {
        const { directories } = session;
        const settings = readSettings(directories);
        Object.assign(settings.power_user, { custom_css: 'private', chat_width: 72, user_prompt_bias: 'not a preference' });
        writeSettings(directories, settings);
        fs.writeFileSync(picture(), await image());
        await execute('/bg Red');
        expect((await execute('/bgcol')).pipe).toBe('');
        const name = 'bgcol - Red Moon night';
        const saved = JSON.parse(fs.readFileSync(file(name), 'utf8'));
        expect(saved).toMatchObject({ name, chat_width: 72,
            blur_tint_color: 'rgba(99, 0, 0, 0.95)',
            chat_tint_color: 'rgba(81, 10, 6, 0.6)',
            user_mes_blur_tint_color: 'rgba(90, 23, 0, 0.7)',
            bot_mes_blur_tint_color: 'rgba(91, 19, 25, 0.7)',
            main_text_color: 'rgba(225, 199, 195, 1)',
            italics_text_color: 'rgba(214, 179, 85, 1)',
            underline_text_color: 'rgba(85, 191, 208, 1)',
            quote_text_color: 'rgba(70, 166, 94, 1)',
            shadow_color: 'rgba(0, 0, 0, 0.8)',
            shadow_width: 2,
            border_color: 'rgba(46, 0, 0, 0.7)',
            blur_strength: 10,
        });
        for (const key of ['custom_css', 'user_prompt_bias', 'theme', 'movingUIState']) expect(saved).not.toHaveProperty(key);
        expect(readSettings(directories).power_user).toMatchObject({ theme: name, custom_css: 'private', main_text_color: saved.main_text_color });
        await execute('/theme Azure');
        await execute('/theme ' + name);
        expect(readSettings(directories).power_user).toMatchObject({ theme: name, chat_width: 72, main_text_color: saved.main_text_color });
    });
    test('locked chat media uses the neutral transparent fallback; explicit background wins only with force', async () => {
        const { directories } = session;
        const chat = resolveChatPath(session, 'Aria', 'main');
        const metadata = { custom_background: 'url("/user/images/Blue%20Sky.png")', chat_backgrounds: ['/user/images/Blue Sky.png'] };
        const original = JSON.stringify({ chat_metadata: metadata }) + '\n{"mes":"unchanged"}';
        fs.writeFileSync(chat, original);
        fs.writeFileSync(path.join(directories.userImages, 'Blue Sky.png'), await image(0));
        fs.writeFileSync(picture(), await image());
        await execute('/bgcol name="My Theme"');
        const first = fs.readFileSync(file('My Theme'), 'utf8');
        expect(JSON.parse(first).main_text_color).toBe('rgba(206, 206, 206, 1)');
        const command = '/bgcol name="My Theme" bg=Red_Moon-night.png';
        await execute(command);
        expect(diagnostics.at(-1)).toMatch(/force=true/);
        expect(fs.readFileSync(file('My Theme'), 'utf8')).toBe(first);
        await execute(command + ' force=true');
        expect(JSON.parse(fs.readFileSync(file('My Theme'), 'utf8')).main_text_color).toBe('rgba(225, 199, 195, 1)');
        expect(fs.readFileSync(chat, 'utf8')).toBe(original);
    });
    test('no active background and packaged name collisions leave settings intact', async () => {
        const before = readSettings(session.directories);
        await execute('/bgcol');
        expect(diagnostics.at(-1)).toMatch(/No background/);
        fs.writeFileSync(picture(), await image());
        await execute('/bgcol bg=Red_Moon-night.png name=Azure');
        expect(diagnostics.at(-1)).toMatch(/force=true/);
        expect(readSettings(session.directories)).toEqual(before);
        expect(fs.existsSync(file('Azure'))).toBe(false);
    });
    test.each(['owner', 'source', 'preference', 'target', 'selection', 'lock'])('rejects %s changes before reviewed publication', async mode => {
        const { directories } = session;
        fs.writeFileSync(picture(), await image());
        registry = new SlashCommandRegistry();
        let attempted = false;
        registerNativeSlashCommands(registry, host, { ...resources, ...createNativeChatApi(host), getVariables: variables.get, replaceVariables: variables.replace }, { publishBrowserChange: async (_, publish) => {
            attempted = true;
            if (mode === 'owner') active = false;
            if (mode === 'source') fs.writeFileSync(picture(), 'replaced');
            if (mode === 'selection') selection.chatId = 'Other';
            if (mode === 'preference') writeSettings(directories, { ...readSettings(directories), power_user: { chat_width: 63 } });
            if (mode === 'target') fs.writeFileSync(file('Race'), '{"name":"Race"}');
            if (mode === 'lock') fs.appendFileSync(resolveChatPath(session, 'Aria', 'main'), '\n{"mes":"new row"}');
            publish();
        } });
        await expect(execute('/bgcol bg=Red_Moon-night.png name=Race force=true')).rejects.toThrow();
        expect(attempted).toBe(true);
        if (mode === 'target') expect(fs.readFileSync(file('Race'), 'utf8')).toBe('{"name":"Race"}');
        else expect(fs.existsSync(file('Race'))).toBe(false);
        expect(readSettings(directories).power_user.theme).toBe('Dark Lite');
    });
    test.each(['bg=https://external.invalid/image.png', 'bg=../Red_Moon-night.png', 'bg=/user/images/unlisted.png', 'bg=Red_Moon-night.png name=../settings', 'bg=Red_Moon-night.png name=CON', 'bg=bad.png', 'bg=large.png', 'bg=Red_Moon-night.png name=broken'])('refuses invalid or unsafe %s even with force', async args => {
        fs.writeFileSync(picture(), await image());
        fs.writeFileSync(path.join(session.directories.backgrounds, 'bad.png'), 'corrupt');
        fs.writeFileSync(path.join(session.directories.backgrounds, 'large.png'), Buffer.alloc(4 * 1024 * 1024 + 1));
        fs.writeFileSync(file('broken'), '{');
        const before = readSettings(session.directories);
        await expect(execute('/bgcol force=true ' + args)).rejects.toThrow();
        expect(readSettings(session.directories)).toEqual(before);
        expect(fs.readdirSync(session.directories.themes)).toEqual(['broken.json']);
        expect(fs.readFileSync(file('broken'), 'utf8')).toBe('{');
    });
});

describe('native UI theme preferences', () => {
    test.each(['Azure', 'Dark Lite', 'Cappuccino', 'Celestial Macaron', 'Dark V 1.0'])('applies packaged %s to native preferences without changing the provider', async name => {
        const before = readSettings(session.directories);
        expect((await execute('/theme')).pipe).toBe(before.power_user.theme);
        expect((await execute('/theme ' + name)).pipe).toBe('');
        const result = readSettings(session.directories);
        expect(result.power_user).toMatchObject({ theme: name, enableZenSliders: false, enableLabMode: false, custom_css: '' });
        expect(result.oai_settings).toEqual(before.oai_settings);
        expect((await execute('/theme')).pipe).toBe(name);
    });
    test('account overrides, fuzzy names, partial themes and a concurrent unrelated save', async () => {
        const directory = session.directories.themes;
        fs.writeFileSync(path.join(directory, 'a.json'), JSON.stringify({ name: 'Azure', main_text_color: '#ff0066', chat_width: 0, waifuMode: true, movingUI: true, user_prompt_bias: 'ignored', media_display: 'gallery' }));
        fs.writeFileSync(path.join(directory, 'b.json'), '{');
        host.flushSettings = async () => {
            const settings = readSettings(session.directories);
            Object.assign(settings.power_user, { movingUI: false, user_prompt_bias: 'kept', custom_css: 'kept' });
            writeSettings(session.directories, settings);
        };
        await execute('/theme azur');
        expect(readSettings(session.directories).power_user).toMatchObject({ theme: 'Azure', main_text_color: '#ff0066', chat_width: 50, waifuMode: true, movingUI: false, user_prompt_bias: 'kept', custom_css: 'kept', media_display: 'gallery' });
        expect(emitted).toEqual([]);
        await execute('/theme zzzzzzzz');
        expect(diagnostics).toContain('Could not find theme with name: zzzzzzzz');
        expect((await execute('/theme')).pipe).toBe('Azure');
    });
    test.each([{ custom_css: 'body { display: none }' }, { main_text_color: 'url(foo)' }, { shadow_color: 'rgba(2, 2, 300, 0)' }, { font_scale: -1 }, { media_display: 'none' }, { waifuMode: 'true' }, { chat_display: 3 }])('rejects unsafe theme %j without partial publication', async fields => {
        fs.writeFileSync(path.join(session.directories.themes, 'bad.json'), JSON.stringify({ name: 'Invalid', click_to_edit: true, ...fields }));
        const before = readSettings(session.directories);
        await expect(execute('/theme Invalid')).rejects.toThrow(/theme/i);
        expect(readSettings(session.directories)).toEqual(before);
    });
    test.each(['owner', 'catalog', 'preference'])('rechecks %s before publishing a matched theme', async mode => {
        host.flushSettings = async () => {
            if (mode === 'owner') active = false;
            if (mode === 'catalog') fs.writeFileSync(path.join(session.directories.themes, 'custom.json'), JSON.stringify({ name: 'Azure', waifuMode: true }));
            if (mode === 'preference') {
                const changed = readSettings(session.directories);
                changed.power_user.chat_width = 90;
                writeSettings(session.directories, changed);
            }
        };
        await expect(execute('/theme Azure')).rejects.toThrow(/changed|owner lost/);
        expect(readSettings(session.directories).power_user).toMatchObject({ theme: 'Dark Lite', chat_width: mode === 'preference' ? 90 : 50 });
    });
});

describe('native panel preferences', () => {
    test('movingui fuzzy lookup replaces the layout, keeps latest unrelated settings and skips unreadable JSON', async () => {
        const directory = session.directories.movingUI;
        const state = { drawer: { width: '30vw', left: null }, zoomFor_Aria: { margin: 'unset', height: 132 }, 'qr--popout': { top: '3em' } };
        fs.writeFileSync(path.join(directory, 'a.json'), '{');
        fs.writeFileSync(path.join(directory, 'b.json'), JSON.stringify({ name: 'Two Panels', movingUIState: state }));
        fs.writeFileSync(path.join(directory, 'c.json'), JSON.stringify({ name: 'Two Panels', movingUIState: {} }));
        const before = readSettings(session.directories);
        await execute('/movingui zzzzz');
        expect(diagnostics).toContain('Could not find preset with name: zzzzz');
        expect(readSettings(session.directories)).toEqual(before);
        expect(emitted).toEqual([]);
        host.flushSettings = async () => {
            const settings = readSettings(session.directories);
            Object.assign(settings.power_user, { movingUI: false, other: 'latest' });
            writeSettings(session.directories, settings);
        };
        expect((await execute('/movingui two panls')).pipe).toBe('');
        expect(readSettings(session.directories).power_user).toMatchObject({ movingUI: false, movingUIState: state, movingUIPreset: 'Two Panels', other: 'latest' });
        expect(emitted).toEqual([{ event: 'movable_panels_reset', args: [] }]);
    });
    test.each(['replacement', 'new match', 'lost owner', 'oversize', 'unknown style', 'invalid coordinate', 'invalid id', 'non-file'])('movingui refuses %s without resetting existing panels', async mode => {
        const file = path.join(session.directories.movingUI, 'room.json');
        const state = { drawer: { left: '12px' } };
        if (mode === 'unknown style') state.drawer.position = 'absolute';
        if (mode === 'invalid coordinate') state.drawer.left = 'calc(40% + 3px)';
        if (mode === 'invalid id') state.constructor = {};
        if (mode === 'non-file') fs.mkdirSync(file);
        else fs.writeFileSync(file, mode === 'oversize' ? ' '.repeat(256 * 1024 + 1) : JSON.stringify({ name: 'Room 1', movingUIState: state }));
        const before = readSettings(session.directories);
        host.flushSettings = async () => {
            if (mode === 'lost owner') active = false;
            if (mode === 'replacement') fs.writeFileSync(file, JSON.stringify({ name: 'Room 1', movingUIState: {} }));
            if (mode === 'new match') fs.writeFileSync(path.join(session.directories.movingUI, 'other.json'), JSON.stringify({ name: 'Room', movingUIState: {} }));
        };
        await expect(execute('/movingui Room')).rejects.toThrow(/preset|geometry|owner lost/i);
        expect(readSettings(session.directories)).toEqual(before);
        expect(emitted).toEqual([]);
    });
    test('toggles without a mounted chat and resets every panel without changing the active UI switch', async () => {
        const settings = readSettings(session.directories);
        Object.assign(settings.power_user, { movingUI: true, movingUIState: { drawer: { top: 5 }, zoomFor_aria: { width: 200 } }, movingUIPreset: 'Mine' });
        writeSettings(session.directories, settings);
        expect((await execute('/vn')).pipe).toBe('');
        expect((await execute('/resetui')).pipe).toBe('');
        expect(readSettings(session.directories).power_user).toMatchObject({ waifuMode: true, movingUI: true, movingUIPreset: 'Default' });
        expect(readSettings(session.directories).power_user.movingUIState).toEqual({});
        expect(emitted).toEqual([{ event: 'movable_panels_reset', args: [] }]);
        await execute('/vn');
        expect(readSettings(session.directories).power_user.waifuMode).toBe(false);
    });
    test.each([['vn', 'waifuMode', true], ['resetpanels', 'movingUIState', { drawer: { top: 8 } }], ['resetui', 'movingUIPreset', 'Edited']])('rejects a concurrent /%s change before events', async (command, key, changed) => {
        host.flushSettings = async () => {
            const settings = readSettings(session.directories);
            settings.power_user[key] = changed;
            writeSettings(session.directories, settings);
        };
        await expect(execute('/' + command)).rejects.toThrow(/changed/);
        expect(readSettings(session.directories).power_user[key]).toEqual(changed);
        expect(emitted).toEqual([]);
    });
    test.each([['vn', 'waifuMode', 'off'], ['resetui', 'movingUIState', []], ['resetpanels', 'movingUIPreset', 1]])('preserves an invalid stored %s field', async (command, key, invalid) => {
        const settings = readSettings(session.directories);
        settings.power_user[key] = invalid;
        writeSettings(session.directories, settings);
        await expect(execute('/' + command)).rejects.toThrow(/Invalid stored/);
        expect(readSettings(session.directories).power_user[key]).toEqual(invalid);
        expect(emitted).toEqual([]);
    });
});

describe('native generation preference commands', () => {
    test('normalizes JSON array entries and distinguishes an empty read from forced clearing', async () => {
        const expected = JSON.stringify(['END', '1', 'null', 'true', 'a,b', '[object Object]']);
        expect((await execute('/stop-strings ["END",1,null,true,["a","b"],{}]')).pipe).toBe(expected);
        expect((await execute('/stopping-strings')).pipe).toBe(expected);
        expect((await execute('/custom-stopping-strings force=on')).pipe).toBe('[]');
        expect((await execute('/custom-stop-strings')).pipe).toBe('[]');
        expect((await execute('/pass "  Prefix  " | /start-reply-with')).pipe).toBe('  Prefix  ');
        expect((await execute('/start-reply-with')).pipe).toBe('  Prefix  ');
        expect((await execute('/start-reply-with force=true')).pipe).toBe('');
        expect(readSettings(session.directories).power_user).toMatchObject({ user_prompt_bias: '', custom_stopping_strings: '[]' });
    });

    test('preserves unrelated settings changes but rejects a concurrent edit of the same field', async () => {
        host.flushSettings = async () => {
            const latest = readSettings(session.directories);
            latest.power_user.user_prompt_bias = 'External';
            writeSettings(session.directories, latest);
        };
        await expect(execute('/start-reply-with Lost')).rejects.toThrow(/changed/);
        await execute('/stop-strings ["END"]');
        expect(readSettings(session.directories).power_user).toMatchObject({ user_prompt_bias: 'External', custom_stopping_strings: '["END"]' });
    });

    test('rejects invalid, oversized or cancelled preferences and keeps browser authority separate', async () => {
        const before = readSettings(session.directories);
        for (const text of ['invalid', '{}', 'false', '1']) await expect(execute('/stop-strings ' + text)).rejects.toThrow(/JSON-serialized array/);
        await expect(execute('/start-reply-with ' + '字'.repeat(22000))).rejects.toThrow(/oversized/);
        const isolated = new SlashCommandRegistry();
        registerNativeSlashCommands(isolated, host, { ...resources, getVariables: variables.get, replaceVariables: variables.replace }, { nativeComposer: false });
        expect(isolated.commands['stop-strings']).toBeUndefined();
        expect(isolated.commands['start-reply-with']).toBeUndefined();
        host.flushSettings = async () => { active = false; };
        await expect(execute('/start-reply-with Lost')).rejects.toThrow(/owner lost/);
        expect(readSettings(session.directories)).toEqual(before);
    });
});

describe('native regex slash commands', () => {
    const presetRule = id => ({ id, scriptName: id, findRegex: '/step/g', replaceString: id, placement: [6], opaque: { retained: id } });
    const savedPresets = () => [
        { id: 'Alpha', name: 'First', isSelected: true, global: [], scoped: null, preset: null },
        { id: 'Beta', name: 'Café', global: [{ id: 'b' }, { id: 'a' }], scoped: [], preset: [{ id: 'a' }], future: 5 },
    ];
    test('applies a regex preset independently to approved scopes and retains private named and active fields', async () => {
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria', extensions: { regex_scripts: [presetRule('a')] } } });
        const settings = readSettings(session.directories);
        const file = path.join(session.directories.openAI_Settings, 'Saved.json');
        const named = { ...presetRule('a'), replaceString: 'named-only', disabled: true };
        fs.writeFileSync(file, JSON.stringify({ extensions: { regex_scripts: [named, presetRule('b')] }, temperature: 0.45 }));
        Object.assign(settings.oai_settings, { preset_settings_openai: 'Saved', extensions: { regex_scripts: [presetRule('a'), presetRule('b')] } });
        Object.assign(settings.extension_settings, { regex_presets: savedPresets(), regex: ['a', 'x', 'b', 'y'].map(presetRule),
            character_allowed_regex: ['Aria.png'], preset_allowed_regex: { openai: ['Saved'] } });
        writeSettings(session.directories, settings);
        expect((await execute('/regex-preset')).pipe).toBe('Alpha');
        expect((await execute('/pass CAFE | /regex-preset')).pipe).toBe('Beta');
        expect((await execute('/regex-preset')).pipe).toBe('Beta');
        const updated = readSettings(session.directories);
        expect(updated.extension_settings.regex.map(row => [row.id, row.disabled])).toEqual([['x', true], ['y', true], ['b', false], ['a', false]]);
        expect(updated.extension_settings.regex_presets).toMatchObject([{ isSelected: false }, { isSelected: true, future: 5 }]);
        expect(updated.oai_settings.extensions.regex_scripts).toEqual([{ ...presetRule('b'), disabled: true }, { ...presetRule('a'), disabled: false }]);
        expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ extensions: { regex_scripts: [{ ...presetRule('b'), disabled: true }, { ...named, disabled: false }] }, temperature: 0.45 });
        expect((await readCharacter(session, 'Aria')).data.extensions.regex_scripts).toEqual([{ ...presetRule('a'), disabled: true }]);
        expect((await execute('/regex-preset alpha')).pipe).toBe('Alpha');
        expect(readSettings(session.directories).oai_settings).toEqual(updated.oai_settings);
    });

    test.each(['missing grant', 'changed list', 'bad row', 'owner'])('rejects %s before regex preset effects', async mode => {
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria', extensions: { regex_scripts: [presetRule('a')] } } });
        const settings = readSettings(session.directories);
        Object.assign(settings.extension_settings, { regex_presets: savedPresets(), regex: [presetRule('x')],
            character_allowed_regex: mode === 'missing grant' ? [] : ['Aria.png'] });
        if (mode === 'bad row') settings.extension_settings.regex_presets[1].global = [{}];
        writeSettings(session.directories, settings);
        host.flushSettings = async () => {
            if (mode === 'changed list') {
                settings.extension_settings.regex_presets[1].global = [];
                writeSettings(session.directories, settings);
            }
            if (mode === 'owner') active = false;
        };
        await expect(execute('/regex-preset beta')).rejects.toThrow(/scope grants|changed|script ID|owner lost/);
        expect(readSettings(session.directories).extension_settings).toEqual(settings.extension_settings);
        expect((await readCharacter(session, 'Aria')).data.extensions.regex_scripts).toEqual([presetRule('a')]);
    });

    test('unknown regex preset returns empty without changing selection, quiet suppresses only diagnostics', async () => {
        const settings = readSettings(session.directories);
        settings.extension_settings.regex_presets = savedPresets();
        writeSettings(session.directories, settings);
        expect((await execute('/regex-preset quiet=true Missing')).pipe).toBe('');
        expect(diagnostics).toEqual([]);
        expect((await execute('/regex-preset Missing')).pipe).toBe('');
        expect(diagnostics).toContain('Regex preset not found.');
        expect(readSettings(session.directories).extension_settings.regex_presets).toEqual(savedPresets());
    });

    test('runs directly in the isolated macro worker and toggles the original script without losing opaque settings', async () => {
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria' } });
        const settings = readSettings(session.directories);
        settings.power_user = { ...settings.power_user, experimental_macro_engine: true };
        settings.extension_settings.character_allowed_regex = ['Other.png'];
        settings.extension_settings.preset_allowed_regex = { openai: ['OtherPreset'] };
        settings.extension_settings.regex = [
            { id: 'echo', scriptName: 'Echo', findRegex: '/step/g', replaceString: '{{setglobalvar::regex_global::saved}}{{setvar::regex_local::saved}}MASK {{char}}', placement: [6] },
            { id: 'cafe', scriptName: 'Café', findRegex: '/step/g', replaceString: 'unused', placement: [6], disabled: true, opaque: { retained: true, api_key: 'opaque-private-value' } },
        ];
        writeSettings(session.directories, settings);

        expect((await execute('/regex name=Echo step')).pipe).toBe('MASK Aria');
        expect(readSettings(session.directories).extension_settings.variables.global.regex_global).toBe('saved');
        const rows = fs.readFileSync(resolveChatPath(session, 'Aria', 'main'), 'utf8').trim().split('\n').map(JSON.parse);
        expect(rows[0].chat_metadata.variables.regex_local).toBe('saved');

        const diagnosticCount = diagnostics.length;
        expect((await execute('/regex-toggle quiet=on Cafe')).pipe).toBe('Café');
        expect(diagnostics).toHaveLength(diagnosticCount);
        let saved = readSettings(session.directories);
        expect(saved.extension_settings.regex[1]).toMatchObject({ disabled: false, opaque: { retained: true, api_key: 'opaque-private-value' } });
        expect(saved.extension_settings.character_allowed_regex).toEqual(['Other.png']);
        expect(saved.extension_settings.preset_allowed_regex).toEqual({ openai: ['OtherPreset'] });
        expect(saved.oai_settings).toMatchObject({ custom_url: 'https://native.invalid/v1', custom_model: 'kept-model' });
        expect((await execute('/regex-state Cafe')).pipe).toBe('true');
        await execute('/regex-toggle Café');
        saved = readSettings(session.directories);
        expect(saved.extension_settings.regex[1]).toMatchObject({ disabled: true, opaque: { retained: true, api_key: 'opaque-private-value' } });
    });

    test('refuses scoped toggles without an existing grant and leaves the scope unchanged', async () => {
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria', extensions: { regex_scripts: [
            { id: 'scoped', scriptName: 'Scoped', findRegex: '/step/g', replaceString: 'masked', placement: [6], opaque: { retained: true } },
        ] } } });
        const settings = readSettings(session.directories);
        settings.extension_settings.character_allowed_regex = ['Other.png'];
        writeSettings(session.directories, settings);
        expect((await execute('/regex-state Scoped')).pipe).toBe('true');
        await expect(execute('/regex name=Scoped step')).rejects.toMatchObject({ cause: { status: 403 } });
        await expect(execute('/regex-toggle Scoped')).rejects.toMatchObject({ cause: { status: 403 } });
        expect((await readCharacter(session, 'Aria')).data.extensions.regex_scripts[0]).toMatchObject({ opaque: { retained: true } });
        expect(readSettings(session.directories).extension_settings.character_allowed_regex).toEqual(['Other.png']);
    });

    test('changes only the authorized selected card disabled flag and publishes through the native effect boundary', async () => {
        const script = { scriptName: 'Scoped', findRegex: '/step/g', replaceString: 'masked', placement: [6], opaque: { api_key: 'private-card-value', retained: [1, { enabled: true }] } };
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria', extensions: { regex_scripts: [script], unrelated: { token: 'private-unrelated' } } } });
        const settings = readSettings(session.directories);
        settings.extension_settings.character_allowed_regex = ['Aria.png', 'Other.png'];
        writeSettings(session.directories, settings);
        const before = (await readCharacter(session, 'Aria')).raw;
        let published = 0;
        host.publishNativeEffect = callback => { published++; return callback(); };

        expect((await execute('/regex-toggle state=off Scoped')).pipe).toBe('Scoped');
        expect(published).toBe(1);
        const expected = structuredClone(before);
        expected.extensions.regex_scripts[0].disabled = true;
        expect((await readCharacter(session, 'Aria')).raw).toEqual(expected);
        expect(readSettings(session.directories).extension_settings.character_allowed_regex).toEqual(['Aria.png', 'Other.png']);
        expect(JSON.stringify(diagnostics)).not.toContain('private-card-value');
        expect((await execute('/regex-state scoped')).pipe).toBe('false');
    });

    test('uses upstream boolean tokens and inverts for unrecognized state without treating arbitrary quiet text as true', async () => {
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria' } });
        const settings = readSettings(session.directories);
        settings.extension_settings.regex = [{ scriptName: 'Café', findRegex: '/step/g', replaceString: 'masked', placement: [6], disabled: true }];
        writeSettings(session.directories, settings);

        await execute('/regex-toggle state=1 quiet=on Cafe');
        expect((await execute('/regex-state CAFE')).pipe).toBe('true');
        expect(diagnostics).toEqual([]);
        await execute('/regex-toggle state=unknown quiet=unknown Cafe');
        expect((await execute('/regex-state Café')).pipe).toBe('false');
        expect(diagnostics).toEqual(["Regex script 'Café' has been disabled."]);
        await execute('/regex-toggle state=true quiet=true Cafe');
        expect((await execute('/regex-state Café')).pipe).toBe('true');
        expect((await execute('/regex name=Cafe step')).pipe).toBe('step');
        expect((await execute('/regex name=CAFÉ step')).pipe).toBe('masked');
    });

    test('toggles matching active and named preset rows without replacing private or unrelated fields', async () => {
        const activeScript = { id: 'preset-row', scriptName: 'Preset script', findRegex: '/step/g', replaceString: 'active', placement: [6], opaque: { api_key: 'active-private' } };
        const namedScript = { ...activeScript, replaceString: 'named', opaque: { token: 'named-private' } };
        const untouched = { id: 'other', scriptName: 'Untouched', findRegex: '/step/g', replaceString: 'other', placement: [6], disabled: false };
        const named = { temperature: 0.37, custom_url: 'https://named.invalid/v1', extensions: { regex_scripts: [untouched, namedScript], private_namespace: { token: 'named-namespace' } } };
        const file = path.join(session.directories.openAI_Settings, 'Private regex.json');
        fs.writeFileSync(file, JSON.stringify(named));
        const settings = readSettings(session.directories);
        settings.oai_settings.preset_settings_openai = 'Private regex';
        settings.oai_settings.extensions = { regex_scripts: [activeScript, untouched], private_namespace: { token: 'active-namespace' } };
        settings.extension_settings.preset_allowed_regex = { openai: ['Private regex'] };
        writeSettings(session.directories, settings);
        const activeBefore = structuredClone(readSettings(session.directories).oai_settings);

        expect((await execute('/regex-toggle state=off "Preset script"')).pipe).toBe('Preset script');
        activeBefore.extensions.regex_scripts[0].disabled = true;
        named.extensions.regex_scripts[1].disabled = true;
        expect(readSettings(session.directories).oai_settings).toEqual(activeBefore);
        expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(named);
        expect(readSettings(session.directories).extension_settings.preset_allowed_regex).toEqual({ openai: ['Private regex'] });
        expect(JSON.stringify(diagnostics)).not.toContain('private');
    });
    test('toggles a legacy ID-less preset row without replacing adjacent or private data', async () => {
        const untouched = { id: 'other', scriptName: 'Untouched', findRegex: '/step/g', replaceString: 'other', placement: [6] };
        const legacy = { scriptName: 'Legacy preset', findRegex: '/step/g', replaceString: 'masked', placement: [6], opaque: { retained: true } };
        const named = { temperature: 0.37, extensions: { regex_scripts: [structuredClone(untouched), structuredClone(legacy)], private_namespace: { token: 'preserved' } } };
        const file = path.join(session.directories.openAI_Settings, 'Original.json');
        fs.writeFileSync(file, JSON.stringify(named));
        const settings = readSettings(session.directories);
        settings.oai_settings.extensions = { regex_scripts: [structuredClone(untouched), structuredClone(legacy)], private_namespace: { token: 'active' } };
        settings.extension_settings.preset_allowed_regex = { openai: ['Original'] };
        writeSettings(session.directories, settings);
        const activeBefore = structuredClone(readSettings(session.directories).oai_settings);

        await execute('/regex-toggle "Legacy preset"');
        activeBefore.extensions.regex_scripts[1].disabled = true;
        named.extensions.regex_scripts[1].disabled = true;
        expect(readSettings(session.directories).oai_settings).toEqual(activeBefore);
        expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(named);
    });

    test('selects the first name by source priority and never falls through a disabled match', async () => {
        const rule = replaceString => ({ scriptName: 'Shared', findRegex: '/step/g', replaceString, placement: [6] });
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria', extensions: { regex_scripts: [rule('character')] } } });
        const settings = readSettings(session.directories);
        settings.oai_settings.extensions = { regex_scripts: [rule('preset')] };
        settings.extension_settings.regex = [{ ...rule('global'), disabled: true }];
        settings.extension_settings.character_allowed_regex = ['Aria.png'];
        settings.extension_settings.preset_allowed_regex = { openai: ['Original'] };
        writeSettings(session.directories, settings);

        expect((await execute('/regex name=Shared step')).pipe).toBe('step');
        await execute('/regex-toggle state=on Shared');
        expect((await execute('/regex name=shared step')).pipe).toBe('global');
        const withoutGlobal = readSettings(session.directories);
        withoutGlobal.extension_settings.regex = [];
        writeSettings(session.directories, withoutGlobal);
        expect((await execute('/regex name=Shared step')).pipe).toBe('preset');
        const withoutPreset = readSettings(session.directories);
        withoutPreset.oai_settings.extensions.regex_scripts = [];
        writeSettings(session.directories, withoutPreset);
        expect((await execute('/regex name=Shared step')).pipe).toBe('character');
    });

    test('rejects a preset owner change during settings flush without touching either stored source', async () => {
        const script = { id: 'owned', scriptName: 'Owned', findRegex: '/step/g', replaceString: 'masked', placement: [6] };
        const settings = readSettings(session.directories);
        settings.oai_settings.extensions = { regex_scripts: [script] };
        settings.extension_settings.preset_allowed_regex = { openai: ['Original'] };
        writeSettings(session.directories, settings);
        const file = path.join(session.directories.openAI_Settings, 'Original.json');
        const named = JSON.stringify({ extensions: { regex_scripts: [script] } });
        fs.writeFileSync(file, named);
        host.flushSettings = async () => { selection = { ...selection, presetName: 'Departed' }; };
        host.publishNativeEffect = () => { throw Error('must not publish'); };

        await expect(execute('/regex-toggle Owned')).rejects.toMatchObject({ cause: { status: 409 } });
        expect(readSettings(session.directories).oai_settings.extensions.regex_scripts).toEqual([script]);
        expect(fs.readFileSync(file, 'utf8')).toBe(named);
    });
});

describe('native slash command core', () => {
    describe('source Author\'s Note metadata', () => {
        test('reads effective saved defaults without publishing them and leaves empty text as a getter', async () => {
            const settings = readSettings(session.directories);
            settings.extension_settings.note = { default: 'Default {{char}}', defaultDepth: 7, defaultInterval: 3, defaultPosition: 2, defaultRole: 1 };
            writeSettings(session.directories, settings);
            const file = resolveChatPath(session, 'Aria', 'main'), before = fs.readFileSync(file);
            const settingsBefore = fs.readFileSync(path.join(session.directories.root, 'settings.json'));
            for (const [command, expected] of [['note', 'Default {{char}}'], ['note-depth', '7'], ['note-frequency', '3'], ['note-position', 'before_scenario'], ['note-role', 'user']]) {
                expect((await execute(`/${command}`)).pipe).toBe(expected);
            }
            expect(await registry.commands.note.callback({ _abortController: new SlashCommandAbortController() }, '')).toBe('Default {{char}}');
            expect(fs.readFileSync(file)).toEqual(before);
            expect(fs.readFileSync(path.join(session.directories.root, 'settings.json'))).toEqual(settingsBefore);
            expect(emitted).toEqual([]);
        });

        test.each(['character', 'group', 'headerless group'])('publishes source aliases and canonical return pipes while preserving raw %s history', async target => {
            let file;
            if (target === 'character') file = resolveChatPath(session, 'Aria', 'main');
            else {
                saveGroup(session, { groupId: 'Readers', group: { name: 'Readers', members: [], chats: ['notes'], chat_id: 'notes' } });
                selectGroup('Readers', 'notes');
                file = path.join(session.directories.groupChats, 'notes.jsonl');
            }
            const header = { chat_metadata: { opaque: { keep: true }, variables: { untouched: 9 }, script_injects: { keep: { value: 'saved' } } }, vendor: 'retained' };
            const body = '{ "name": "Historical", "mes": "preserve spaces", "extra": { "keep": true } }\r\n\n';
            fs.writeFileSync(file, (target === 'headerless group' ? '' : JSON.stringify(header) + '\r\n') + body);
            const settingsBefore = fs.readFileSync(path.join(session.directories.root, 'settings.json'));
            expect((await execute('/note Raw {{char}} note | /pass')).pipe).toBe('Raw {{char}} note');
            expect((await execute('/depth -2.5')).pipe).toBe('2.5');
            expect((await execute('/note-freq -3')).pipe).toBe('3');
            expect((await execute('/freq 0')).pipe).toBe('0');
            expect((await execute('/pos BEFORE')).pipe).toBe('before_scenario');
            expect((await execute('/note-pos scenario')).pipe).toBe('after');
            expect((await execute('/note-position chat')).pipe).toBe('chat');
            expect((await execute('/note-role ASSISTANT')).pipe).toBe('assistant');
            const updated = fs.readFileSync(file, 'utf8'), result = JSON.parse(updated.split('\n')[0]);
            expect(result.chat_metadata).toMatchObject({ note_prompt: 'Raw {{char}} note', note_depth: 2.5, note_interval: 0, note_position: 1, note_role: 2 });
            expect(updated.slice(updated.indexOf('\n') + 1)).toBe(body);
            if (target !== 'headerless group') {
                expect(result).toMatchObject(header);
            }
            expect(fs.readFileSync(path.join(session.directories.root, 'settings.json'))).toEqual(settingsBefore);
            expect(emitted).toEqual([]);
        });

        test('returns empty pipes for invalid numbers, positions and roles without overwriting the current note', async () => {
            await execute('/note Original');
            const file = resolveChatPath(session, 'Aria', 'main'), before = fs.readFileSync(file);
            for (const command of ['/depth invalid', '/freq NaN', '/note-depth Infinity', '/pos unknown', '/note-role narrator', '/pos __proto__', '/note-role constructor']) {
                expect((await execute(command)).pipe).toBe('');
            }
            expect(diagnostics).toEqual(['Not a valid number', 'Not a valid number', 'Not a valid number', 'Not a valid position', 'Not a valid role', 'Not a valid position', 'Not a valid role']);
            expect(fs.readFileSync(file)).toEqual(before);
            await expect(execute('/note {: /setglobalvar key=forbidden yes :}')).rejects.toThrow(/text|closures/);
            expect(() => executeNativeAuthorNote(host, 'text', ['bad'])).toThrow(/text|arrays/);
            expect(variables.get({ type: 'global' })).not.toHaveProperty('forbidden');
        });

        test.each(['character', 'group'])('allows %s observation during active or unresolved work but never publishes metadata', async target => {
            if (target === 'group') {
                for (const groupId of ['Readers', 'Alias']) saveGroup(session, { groupId, group: { name: groupId, members: [], chats: ['shared-notes'], chat_id: 'shared-notes' } });
                fs.writeFileSync(path.join(session.directories.groupChats, 'shared-notes.jsonl'), '{"name":"Historical","mes":"Keep first"}\n');
                selectGroup('Readers', 'shared-notes');
            }
            const file = target === 'group' ? path.join(session.directories.groupChats, 'shared-notes.jsonl') : resolveChatPath(session, 'Aria', 'main');
            const before = fs.readFileSync(file);
            const { record } = createGeneration({ handle: session.handle, directories: session.directories, clientRequestId: `note-fence-${target}`, characterId: target === 'group' ? 'Alias' : 'Aria', targetKind: target, chatId: selection.chatId, type: 'normal' });
            try {
                expect(beginGeneration(record)).toBe(true);
                for (const state of ['active', 'unresolved']) {
                    if (state === 'unresolved') { fail(record, 'unknown', 'Uncertain note fixture.'); endGeneration(record); }
                    expect((await execute('/note-depth')).pipe).toBe('4');
                    expect((await execute('/note-position')).pipe).toBe('chat');
                    for (const command of ['/note changed', '/depth 4', '/freq 0', '/pos before', '/note-role user']) {
                        await expect(execute(command + ' | /setglobalvar key=forbidden yes')).rejects.toThrow(/active|unresolved|generation/i);
                    }
                    expect(fs.readFileSync(file)).toEqual(before);
                    expect(variables.get({ type: 'global' })).not.toHaveProperty('forbidden');
                }
            } finally { fail(record, 'validation', 'Fixture cleanup.'); endGeneration(record); }
        });

        test.each(['cancel', 'owner', 'session', 'selection', 'transcript'])('rechecks %s immediately inside the metadata publication boundary', async mode => {
            const file = resolveChatPath(session, 'Aria', 'main');
            let expected = fs.readFileSync(file);
            const controller = new SlashCommandAbortController();
            host.publishNativeEffect = publish => {
                if (mode === 'cancel') controller.abort('Cancelled note publication.');
                if (mode === 'owner') active = false;
                if (mode === 'session') session = { ...session };
                if (mode === 'selection') selection.chatId = 'different';
                if (mode === 'transcript') { fs.appendFileSync(file, '\n{"name":"Newer","mes":"keep"}'); expected = fs.readFileSync(file); }
                publish();
            };
            await expect(registry.commands.note.callback({ _abortController: controller }, 'Forbidden')).rejects.toThrow(/cancel|owner|selection|changed/i);
            expect(fs.readFileSync(file)).toEqual(expected);
            expect(emitted).toEqual([]);
        });

        test('rejects unselected and corrupt transcripts rather than fabricating a successful note write', async () => {
            const file = resolveChatPath(session, 'Aria', 'main');
            fs.appendFileSync(file, '\n{"broken":');
            const before = fs.readFileSync(file);
            await expect(execute('/note')).rejects.toThrow(/invalid UTF-8 or JSONL/);
            await expect(execute('/note forbidden')).rejects.toThrow(/invalid UTF-8 or JSONL/);
            expect(fs.readFileSync(file)).toEqual(before);
            selection = {}; registry = new SlashCommandRegistry();
            registerNativeSlashCommands(registry, host, { ...resources, ...createNativeChatApi(host), getVariables: variables.get, replaceVariables: variables.replace });
            await expect(execute('/note')).rejects.toThrow(/No active chat/);
            await expect(execute('/note forbidden')).rejects.toThrow(/No active chat/);
        });

        test('saved note role, depth and frequency drive real prompt assembly without executing note macros on save or getter', async () => {
            const settings = readSettings(session.directories);
            settings.oai_settings = { chat_completion_source: 'openai', openai_model: 'gpt-4', openai_max_context: 4096, openai_max_tokens: 100, new_chat_prompt: '', prompts: [{ identifier: 'main', content: 'Main' }], prompt_order: [{ character_id: 100001, order: [{ identifier: 'main', enabled: true }, { identifier: 'chatHistory', enabled: true }] }] };
            writeSettings(session.directories, settings);
            await execute('/note Saved {{char}} note');
            await execute('/note-depth 0'); await execute('/note-role assistant'); await execute('/note-frequency 1');
            const file = resolveChatPath(session, 'Aria', 'main'), before = fs.readFileSync(file);
            const build = () => buildPrompt({ ...session, settings: readSettings(session.directories), extensionSettings: readSettings(session.directories).extension_settings }, { name: 'Aria', description: '' }, fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse), { type: 'normal', characterId: 'Aria', chatId: 'main' });
            expect((await build()).messages.some(message => message.role === 'assistant' && message.content.includes('Saved Aria note'))).toBe(true);
            expect((await execute('/note')).pipe).toBe('Saved {{char}} note');
            expect(fs.readFileSync(file)).toEqual(before);
            await execute('/note-frequency 0');
            expect(JSON.stringify((await build()).messages)).not.toContain('Saved Aria note');
        });
    });
    describe('source message notification sound', () => {
        const empty = () => ({ src: '', title: '', playing: false, progress: 0 });
        const configuration = () => ({ enabled: false, bgm: { enabled: false, mode: 'repeat_all', muted: true, volume: 0 }, ambient: { enabled: false, mode: 'play_one_and_stop', muted: true, volume: 0 }, bgmPlaylist: [], ambientPlaylist: [] });
        function connectSound() { return registerNativeAudioPlayer(session, { characterId: selection.characterId, chatId: selection.chatId }, configuration()); }
        function pollSound(player) { return pollNativeAudioPlayer(session, { playerId: player.playerId, configurationVersion: player.configurationVersion, telemetry: { bgm: empty(), ambient: empty() } }); }
        async function nextSound(player) {
            for (let attempt = 0; attempt < 100; attempt++) {
                const result = pollSound(player);
                if (result.commands.length) return result.commands[0];
                await new Promise(resolve => setTimeout(resolve, 2));
            }
            throw Error('Message notification was not delivered.');
        }
        test.each(['beep', 'ding'])('/%s awaits a real receipt, bypasses disabled background settings and preserves files', async command => {
            const player = connectSound(), settings = fs.readFileSync(path.join(session.directories.root, 'settings.json')), file = resolveChatPath(session, 'Aria', 'main'), transcript = fs.readFileSync(file);
            const operation = execute(`/${command}`), delivered = await nextSound(player);
            expect(delivered).toMatchObject({ action: 'message-sound', sound: expect.stringMatching(/^data:audio\/mpeg;base64,/) });
            expect(delivered.channel).toBeUndefined(); expect(pollSound(player).commands).toEqual([]);
            ackNativeAudioPlayer(session, { playerId: player.playerId, commandId: delivered.id, ok: true, current: empty() });
            expect((await operation).pipe).toBe('');
            expect(fs.readFileSync(path.join(session.directories.root, 'settings.json'))).toEqual(settings);
            expect(fs.readFileSync(file)).toEqual(transcript); expect(emitted).toEqual([]);
        });
        test('unconnected and unselected notification sounds fail without later pipeline effects', async () => {
            await expect(execute('/beep | /setglobalvar key=after_sound forbidden')).rejects.toThrow(/connected audio player/);
            selection = {}; registry = new SlashCommandRegistry(); registerNativeSlashCommands(registry, host, { ...resources, getVariables: variables.get, replaceVariables: variables.replace });
            await expect(execute('/ding | /setglobalvar key=after_sound forbidden')).rejects.toThrow(/selected conversation/);
            expect(variables.get({ type: 'global' })).toEqual({ total: 4 });
        });
        test.each(['cancel', 'owner', 'selection'])('notification %s before dispatch prevents playback and later effects', async mode => {
            const player = connectSound(), args = { _abortController: new SlashCommandAbortController() };
            const operation = registry.commands.beep.callback(args, '');
            const rejected = expect(operation).rejects.toThrow(/owner|selection/);
            if (mode === 'cancel') args._abortController.abort('cancelled sound');
            else if (mode === 'owner') active = false;
            else selection = { ...selection, chatId: 'different' };
            expect(pollSound(player).commands).toEqual([]);
            await rejected;
        });
        test('a rejected playback receipt prevents later pipeline commands', async () => {
            const player = connectSound(), operation = execute('/beep | /setglobalvar key=after_sound forbidden');
            const rejected = expect(operation).rejects.toThrow(/rejected/), command = await nextSound(player);
            ackNativeAudioPlayer(session, { playerId: player.playerId, commandId: command.id, ok: false, current: empty(), error: 'Playback permission denied.' });
            await rejected; expect(variables.get({ type: 'global' })).toEqual({ total: 4 });
        });
    });
    test('gallery listing observes account file permission, exact group lookup and source folder precedence', async () => {
        expect(registry.commands['list-gallery']).toBeUndefined();
        const files = { ...resources, ...createNativeChatApi(host), ...createNativeFileApi(host), getVariables: variables.get, replaceVariables: variables.replace };
        registry = new SlashCommandRegistry();
        registerNativeSlashCommands(registry, host, files, { nativeComposer: false });
        expect(registry.commands.lg).toBeUndefined();
        await saveGroup(session, { groupId: 'BookClub', group: { name: 'Readers', members: [], chats: ['notes'], chat_id: 'notes' } });
        for (const album of ['BookClub', 'Aria']) {
            const dir = path.join(session.directories.userImages, album);
            fs.mkdirSync(dir);
            fs.writeFileSync(path.join(dir, 'A space.png'), '');
            fs.writeFileSync(path.join(dir, 'Z.webm'), '');
        }
        const settings = readSettings(session.directories);
        settings.extension_settings.gallery = { sort: 'nameDesc' };
        writeSettings(session.directories, settings);
        registry = new SlashCommandRegistry();
        registerNativeSlashCommands(registry, host, files);
        expect(JSON.parse((await execute('/lg group=Readers')).pipe)).toEqual(['user/images/BookClub/Z.webm', 'user/images/BookClub/A space.png']);
        expect((await execute('/lg group=readers')).pipe).toBe('[]');
        expect(JSON.parse((await execute('/list-gallery char=Aria group=Readers')).pipe)).toEqual(['user/images/Aria/Z.webm', 'user/images/Aria/A space.png']);
        expect((await execute('/lg char=Missing')).pipe).toBe('[]');
        expect(fs.existsSync(path.join(session.directories.userImages, 'Missing'))).toBe(false);
        fs.symlinkSync(path.join(session.directories.userImages, 'Aria'), path.join(session.directories.userImages, 'Link'), 'junction');
        expect((await execute('/lg char=Link')).pipe).toBe('[]');
    });

    test('extension queries distinguish disabled, missing and similarly named packages without granting execution', async () => {
        for (const name of ['Café', 'Café-Plus']) {
            const directory = path.join(session.directories.extensions, name);
            fs.mkdirSync(directory);
            fs.writeFileSync(path.join(directory, 'manifest.json'), JSON.stringify({ display_name: 'Other name', js: 'index.js' }));
        }
        expect((await execute('/extension-state CAFÉ')).pipe).toBe('true');
        const state = registry.commands['extension-state'], exists = registry.commands['extension-installed'];
        expect(state.unnamedArgumentList[0].forceEnum).toBe(true);
        expect(exists.unnamedArgumentList[0].forceEnum).toBe(false);
        expect(state.unnamedArgumentList[0].enumProvider()).toContainEqual(expect.objectContaining({ value: 'Café', type: 'enum', description: 'third party extension' }));
        await expect(exists.callback({}, ['Café'])).rejects.toThrow('Extension name must be a string');
        const settings = readSettings(session.directories);
        settings.extension_settings.disabledExtensions = ['third-party/Café'];
        writeSettings(session.directories, settings);
        const before = fs.readFileSync(path.join(session.directories.root, 'settings.json'));
        expect((await execute('/extension-installed third-party/CAFE')).pipe).toBe('true');
        expect((await execute('/pass cafe | /extension-state')).pipe).toBe('false');
        expect((await execute('/extension-state cafe-plus')).pipe).toBe('true');
        for (const name of ['Other name', 'afé', 'local/Café', 'absent']) {
            expect((await execute(`/extension-exists ${name}`)).pipe).toBe('false');
        }
        expect((await execute('/extension-state absent')).pipe).toBe('');
        expect(diagnostics).toContain('Extension absent does not exist.');
        expect(fs.readFileSync(path.join(session.directories.root, 'settings.json'))).toEqual(before);
    });
    test.each(['character', 'group'])('/count uses the full %s transcript once without names, macros, hidden or empty messages', async target => {
        let file = resolveChatPath(session, 'Aria', 'main');
        if (target === 'group') {
            saveGroup(session, { groupId: 'Readers', group: { name: 'Readers', members: [], chats: ['count'], chat_id: 'count' } });
            selectGroup('Readers', 'count');
            file = path.join(session.directories.groupChats, 'count.jsonl');
        }
        writeChat(file, [{ chat_metadata: { vendor: 'ignored' } }, { name: 'Aria', mes: 'Hello', extra: { reasoning: 'ignored' } },
            { name: 'Reader', mes: '' }, { is_system: true, mes: 'ignored' }, { name: 'Reader', is_user: true, mes: 'world' }]);
        const before = fs.readFileSync(file);
        expect((await execute('/pass unrelated | /count')).pipe).toBe('8');
        expect(fs.readFileSync(file)).toEqual(before);
        host.readStagedChatMessages = () => [{ mes: 'Hello {{char}} {{incglobalvar::total}}' }];
        const expected = (await execute('/tokens Hello {{char}} {{incglobalvar::total}}')).pipe;
        expect((await execute('/count')).pipe).toBe(expected);
        expect(variables.get({ type: 'global' }).total).toBe(4);
        selectChat({});
        delete host.readStagedChatMessages;
        expect((await execute('/count')).pipe).toBe('0');
    });
    test.each([['gpt-4', 8], ['gpt-3.5-turbo-0301', 18]])('/tokens uses the current saved %s model without shadow padding or persistence', async (model, expected) => {
        const settings = readSettings(session.directories);
        settings.oai_settings.custom_model = model;
        settings.power_user = { token_padding: 0 };
        writeSettings(session.directories, settings);
        const settingsBefore = fs.readFileSync(path.join(session.directories.root, 'settings.json'));
        const file = resolveChatPath(session, 'Aria', 'main'), transcriptBefore = fs.readFileSync(file);
        expect((await execute('/tokens Hello world')).pipe).toBe(String(expected));
        expect(fs.readFileSync(path.join(session.directories.root, 'settings.json'))).toEqual(settingsBefore);
        settings.oai_settings.custom_model = model === 'gpt-4' ? 'gpt-3.5-turbo-0301' : 'gpt-4';
        writeSettings(session.directories, settings);
        const changedSettings = fs.readFileSync(path.join(session.directories.root, 'settings.json'));
        expect((await execute('/tokens Hello world | /pass')).pipe).toBe(String(model === 'gpt-4' ? 18 : 8));
        expect(fs.readFileSync(path.join(session.directories.root, 'settings.json'))).toEqual(changedSettings);
        expect(fs.readFileSync(file)).toEqual(transcriptBefore); expect(emitted).toEqual([]);
    });
    test('/tokens counts Unicode and empty text without requiring a selected conversation', async () => {
        const settings = readSettings(session.directories); settings.oai_settings.custom_model = 'gpt-4'; writeSettings(session.directories, settings);
        selection = {}; registry = new SlashCommandRegistry(); registerNativeSlashCommands(registry, host, { ...resources, ...createNativeChatApi(host), getVariables: variables.get, replaceVariables: variables.replace });
        expect((await execute('/tokens 你好😀')).pipe).toBe('10');
        expect((await execute('/tokens ""')).pipe).toBe('0');
    });
    test('/tokens rejects closures, unsupported modes and oversized UTF8 before later effects', async () => {
        await expect(execute('/tokens {: /setglobalvar key=inside-token forbidden :}')).rejects.toThrow(/requires text/);
        const callback = registry.commands.tokens.callback;
        const args = { _abortController: new SlashCommandAbortController() };
        await expect(callback(args, ['Hello', 'world'])).rejects.toThrow(/requires text/);
        await expect(callback(args, '界'.repeat(349526))).rejects.toThrow(/1 MiB/);
        const settings = readSettings(session.directories); settings.main_api = 'kobold'; writeSettings(session.directories, settings);
        await expect(execute('/tokens Hello | /setglobalvar key=after-token forbidden')).rejects.toThrow(/not supported/);
        expect(variables.get({ type: 'global' })).toEqual({ total: 4 });
    });
    test.each(['tokens', 'trimtokens'].flatMap(command => ['owner', 'selection', 'cancel'].map(mode => [command, mode])))('/%s fences %s during real worker token work and never resumes later effects', async (command, mode) => {
        const settings = readSettings(session.directories); settings.oai_settings.custom_model = 'gpt-4'; writeSettings(session.directories, settings);
        const controller = new SlashCommandAbortController(), post = Worker.prototype.postMessage;
        let callbackPromise, counted = false, result, error;
        const callback = registry.commands[command].callback;
        registry.commands[command].callback = (...args) => { callbackPromise = callback(...args); return callbackPromise; };
        const spy = jest.spyOn(Worker.prototype, 'postMessage').mockImplementation(function (message, ...args) {
            const result = post.call(this, message, ...args);
            if (message.payload?.operation === (command === 'tokens' ? 'tokenCount' : 'tokenTrim')) {
                counted = true; spy.mockRestore();
                if (mode === 'owner') active = false;
                if (mode === 'selection') selection.chatId = 'other';
                if (mode === 'cancel') controller.abort('Cancel token counting.', true);
            }
            return result;
        });
        try {
            try { result = await executeNativeSlash(`/${command} ${command === 'trimtokens' ? 'limit=1 ' : ''}Hello world | /setglobalvar key=after-token forbidden`, { registry, assertActive: host.assertActive, abortController: controller }); }
            catch (caught) { error = caught; }
            await callbackPromise?.catch(() => {});
        } finally { spy.mockRestore(); }
        expect(counted).toBe(true);
        if (mode === 'cancel') { expect(error).toBeUndefined(); expect(result.isAborted).toBe(true); }
        else expect(error?.message).toMatch(mode === 'owner' ? /owner lost/ : /selection changed/);
        active = true; expect(variables.get({ type: 'global' })).toEqual({ total: 4 });
    });
    test.each([
        ['limit=1', ' world'], ['limit=1 direction=start', 'Hello'], ['limit=1 direction=end', ' world'],
        ['limit=8', 'Hello world'], ['limit=Infinity', 'Hello world'], ['limit=NaN', 'Hello world'],
        ['limit=0', ''], ['limit=-1', ''], ['limit=0.5 direction=start', ''], ['limit=0.5', 'Hello world'],
        ['limit=1.9 direction=start', 'Hello'], ['limit=1.9', ' world'],
    ])('/trimtokens %s retains source slicing and early-return behavior', async (args, expected) => {
        const settings = readSettings(session.directories); settings.oai_settings.custom_model = 'gpt-4'; writeSettings(session.directories, settings);
        const before = fs.readFileSync(path.join(session.directories.root, 'settings.json'));
        const file = resolveChatPath(session, 'Aria', 'main'), transcript = fs.readFileSync(file);
        expect((await execute(`/trimtokens ${args} Hello world`)).pipe).toBe(expected);
        expect(fs.readFileSync(path.join(session.directories.root, 'settings.json'))).toEqual(before);
        expect(fs.readFileSync(file)).toEqual(transcript); expect(emitted).toEqual([]);
    });
    test('/trimtokens resolves chat then global then literal limit without adopting closure scope', async () => {
        const settings = readSettings(session.directories); settings.oai_settings.custom_model = 'gpt-4'; writeSettings(session.directories, settings);
        variables.replace({ cap: 1 }, { type: 'global' }); variables.replace({ cap: 0 }, { type: 'chat' });
        expect((await execute('/trimtokens limit=cap Hello world')).pipe).toBe('');
        variables.replace({}, { type: 'chat' });
        expect((await execute('/let cap 0 | /trimtokens limit=cap Hello world')).pipe).toBe(' world');
        expect((await execute('/trimtokens limit=0x1 direction=start Hello world')).pipe).toBe('Hello');
    });
    test('/trimtokens empty, invalid and nonpositive limits return without a supported API or selected chat', async () => {
        const settings = readSettings(session.directories); settings.main_api = 'kobold'; writeSettings(session.directories, settings);
        selection = {}; registry = new SlashCommandRegistry(); registerNativeSlashCommands(registry, host, { ...resources, ...createNativeChatApi(host), getVariables: variables.get, replaceVariables: variables.replace });
        for (const [command, expected] of [['/trimtokens limit=1 ""', ''], ['/trimtokens limit=NaN Hello world', 'Hello world'], ['/trimtokens limit=-1 Hello world', '']]) {
            expect((await execute(command)).pipe).toBe(expected);
        }
    });
    test('/trimtokens rejects closures, arrays, oversized UTF8 and unsupported APIs before later effects', async () => {
        await expect(execute('/trimtokens limit=1 {: /setglobalvar key=inside-token forbidden :}')).rejects.toThrow(/requires text/);
        const callback = registry.commands.trimtokens.callback;
        const args = { limit: '1', _abortController: new SlashCommandAbortController() };
        await expect(callback(args, ['Hello', 'world'])).rejects.toThrow(/requires text/);
        await expect(callback(args, '界'.repeat(349526))).rejects.toThrow(/1 MiB/);
        const settings = readSettings(session.directories); settings.main_api = 'kobold'; writeSettings(session.directories, settings);
        await expect(execute('/trimtokens limit=1 Hello | /setglobalvar key=after-token forbidden')).rejects.toThrow(/not supported/);
        expect(variables.get({ type: 'global' })).toEqual({ total: 4 });
    });
    test('/trimtokens preserves source special-token estimation in both directions', async () => {
        const settings = readSettings(session.directories); settings.oai_settings.custom_model = 'gpt-4'; writeSettings(session.directories, settings);
        expect((await execute('/parser-flag STRICT_ESCAPING on | /trimtokens limit=2 direction=start "<|endoftext|>abcdef"')).pipe).toBe('ftext|>abcdef');
        expect((await execute('/parser-flag STRICT_ESCAPING on | /trimtokens limit=2 "<|endoftext|>abcdef"')).pipe).toBe('<|endoftext|>');
    });
    test('registers the source audio Slash commands with source argument shapes', async () => {
        const calls = [];
        const audioApi = Object.fromEntries(['audioEnable', 'audioPlay', 'audioMode', 'audioImport', 'audioSelect'].map(name => [name, (...args) => { calls.push({ name, args }); return ''; }]));
        const audioRegistry = new SlashCommandRegistry();
        registerNativeSlashCommands(audioRegistry, host, { ...resources, ...createNativeChatApi(host), ...audioApi, getVariables: variables.get, replaceVariables: variables.replace });
        const run = command => executeNativeSlash(command, { registry: audioRegistry, assertActive: host.assertActive, substitute: text => text });
        for (const command of [
            '/audioenable type=bgm state=false',
            '/audioplay type=ambient play=false',
            '/audiomode type=bgm mode=random',
            '/audioimport type=bgm play=false one.mp3,two.mp3',
            '/audioselect type=ambient https://audio.invalid/effect.mp3',
        ]) await run(command);
        expect(calls).toMatchObject([
            { name: 'audioEnable', args: [{ type: 'bgm', state: 'false' }] },
            { name: 'audioPlay', args: [{ type: 'ambient', play: 'false' }] },
            { name: 'audioMode', args: [{ type: 'bgm', mode: 'random' }] },
            { name: 'audioImport', args: [{ type: 'bgm', play: 'false' }, 'one.mp3,two.mp3'] },
            { name: 'audioSelect', args: [{ type: 'ambient' }, 'https://audio.invalid/effect.mp3'] },
        ]);
    });
    test.each([false, true])('actual /abort preserves Source result defaults and fences later effects (quiet=%s)', async quiet => {
        const result = await execute(`/pass earlier | /abort quiet=${quiet} requested-stop | /setglobalvar key=after-abort forbidden`);
        expect(result).toMatchObject({ isAborted: true, isQuietlyAborted: quiet, abortReason: 'requested-stop', isError: false, pipe: undefined, errorMessage: undefined });
        expect(JSON.parse(JSON.stringify(result))).not.toHaveProperty('pipe');
        expect(variables.get({ type: 'global' })).not.toHaveProperty('after-abort');
    });

    async function buttonsSurface() {
        const snapshot = readCharacterChatSnapshot(session, 'Aria', 'main');
        const view = { epoch: randomUUID(), revision: snapshot.revision, headerPresent: snapshot.headerPresent, nodes: [] };
        const connected = await registerNativeDisplaySurface(session, { selection: { kind: 'character', id: 'Aria', chatId: 'main' }, view });
        return { surfaceId: connected.surfaceId, view };
    }
    async function buttonsDelivery(surface) {
        for (let attempt = 0; attempt < 100; attempt++) {
            const delivery = await pollNativeDisplaySurface(session, surface);
            if (delivery.commands.length) return delivery.commands[0];
            await new Promise(resolve => setTimeout(resolve, 5));
        }
        throw Error('Expected buttons delivery.');
    }
    test.each([[false, [1], 'same'], [false, null, ''], [true, [2, 0, 1], '["last","same","same"]'], [true, [], '[]'], [true, null, '[]']])('/buttons maps selection indexes without deduplicating captions (multiple=%s selection=%s)', async (multiple, selection, expected) => {
        const surface = await buttonsSurface();
        const file = resolveChatPath(session, 'Aria', 'main'), before = fs.readFileSync(file), settingsBefore = readSettings(session.directories);
        const pending = execute(`/buttons multiple=${multiple} labels=["same",{"text":"same","icon":"  fa-save fa-fw  ","tooltip":42,"opaque":{"ignore":true}},{"text":"last","icon":"   ","tooltip":true}] **raw** <b onclick="bad()">safe</b><script>bad()</script>`);
        const command = await buttonsDelivery(surface);
        expect(command).toMatchObject({ action: 'showButtons', buttons: { multiple, labels: [{ text: 'same' }, { text: 'same', icon: 'fa-save fa-fw', tooltip: '42' }, { text: 'last', icon: '', tooltip: 'true' }] } });
        expect(command.html).toContain('**raw** <b>safe</b>');
        expect(command.html).not.toMatch(/script|onclick/);
        await ackNativeDisplaySurface(session, { ...surface, commandId: command.id, ok: true, result: { closed: true, selection } });
        expect((await pending).pipe).toBe(expected);
        expect(fs.readFileSync(file)).toEqual(before);
        expect(readSettings(session.directories)).toEqual(settingsBefore);
        expect(emitted).toEqual([]);
    });
    test('/buttons resolves chat then global then literal, never closure scope, retaining JSON.parse coercion', async () => {
        variables.replace({ choices: '["chat"]' }, { type: 'chat' });
        variables.replace({ choices: '["global"]', numeric: 123, array: ['coerced'] }, { type: 'global' });
        for (const [command, expected] of [['/let choices ["scope"] | /buttons labels=choices Body', 'chat'], ['/buttons labels=choices Body', 'global'], ['/buttons labels=["literal"] Body', 'literal']]) {
            const surface = await buttonsSurface();
            const pending = execute(command);
            const delivered = await buttonsDelivery(surface);
            expect(delivered.buttons.labels).toEqual([{ text: expected }]);
            await ackNativeDisplaySurface(session, { ...surface, commandId: delivered.id, ok: true, result: { closed: true, selection: [0] } });
            expect((await pending).pipe).toBe(expected);
            closeNativeDisplaySurface(session, { surfaceId: surface.surfaceId });
            variables.replace({}, { type: 'chat' });
        }
        for (const labels of ['numeric', 'array']) expect((await execute(`/buttons labels=${labels} Body`)).pipe).toBe('');
    });
    test.each(['invalid', '{}', '[]', '[""]', '[null]', '[42]', '[{}]', '[{"text":""}]'])('/buttons invalid source labels return empty before requiring display: %s', async labels => {
        expect((await execute(`/buttons labels=${labels} Body`)).pipe).toBe('');
        expect(emitted).toEqual([]);
    });
    test.each([
        Array(129).fill('x'), ['x'.repeat(4097)], [{ text: 'x', icon: 'fa-' + 'x'.repeat(254) }],
        [{ text: 'x', tooltip: 'x'.repeat(4097) }], [{ text: 'x', icon: 'unsafe-class' }],
        [{ text: 'x', tooltip: {} }], [{ text: 'x', icon: [] }], Array(17).fill('x'.repeat(4096)),
    ].map(labels => [labels]))('/buttons rejects unsupported metadata and valid-but-oversized labels before pipeline effects', async labels => {
        variables.replace({ labels: JSON.stringify(labels) }, { type: 'global' });
        const before = readSettings(session.directories);
        await expect(execute('/buttons labels=labels Body | /setglobalvar key=forbidden yes')).rejects.toThrow(/\/buttons/);
        expect(readSettings(session.directories)).toEqual(before);
    });
    test('/buttons rejects oversized body and isolated-browser fallback before later effects', async () => {
        await expect(execute(`/buttons labels=["x"] ${'x'.repeat(65537)} | /setglobalvar key=forbidden yes`)).rejects.toThrow(/65536/);
        await expect(execute('/buttons labels=["x"] Body | /setglobalvar key=forbidden yes')).rejects.toThrow(/connected native display/);
        await buttonsSurface();
        const isolated = new SlashCommandRegistry();
        registerNativeSlashCommands(isolated, host, { ...resources, ...createNativeChatApi(host), getVariables: variables.get, replaceVariables: variables.replace }, { nativeComposer: false });
        await expect(executeNativeSlash('/buttons labels=["x"] Body | /setglobalvar key=forbidden yes', { registry: isolated, assertActive: host.assertActive })).rejects.toThrow(/isolated browser realm/);
        expect(variables.get({ type: 'global' })).toEqual({ total: 4 });
    });
    test.each(['abort', 'owner', 'selection', 'session'])('/buttons fences %s loss while awaiting choice', async mode => {
        const surface = await buttonsSurface();
        const controller = new SlashCommandAbortController();
        const before = readSettings(session.directories);
        const pending = executeNativeSlash('/buttons labels=["x"] Body | /setglobalvar key=forbidden yes', { registry, assertActive: host.assertActive, abortController: controller }).catch(error => error);
        const command = await buttonsDelivery(surface);
        if (mode === 'abort') controller.abort('Cancelled buttons.', true);
        else {
            if (mode === 'owner') active = false;
            if (mode === 'selection') selection.chatId = 'other';
            if (mode === 'session') session = { ...session };
            await expect(ackNativeDisplaySurface(session, { ...surface, commandId: command.id, ok: true, result: { closed: true, selection: [0] } })).rejects.toThrow('owner or selection changed');
        }
        const outcome = await pending;
        expect(outcome instanceof Error || outcome.isAborted === true).toBe(true);
        expect(readSettings(session.directories)).toEqual(before);
        expect(emitted).toEqual([]);
    });
    test.each(['typed value', '', null])('/input treats confirmed %s distinctly from cancellation and discards handler pipes', async value => {
        writeSettings(session.directories, { ...readSettings(session.directories), power_user: { send_on_enter: 0 } });
        const surface = await buttonsSurface();
        const file = resolveChatPath(session, 'Aria', 'main'), before = fs.readFileSync(file), settingsBefore = readSettings(session.directories);
        const pending = execute('/input onSuccess={: /event-emit event=input-success | /pass ignored :} onCancel={: /event-emit event=input-cancel | /pass ignored :} **raw** <b onclick="bad()">safe</b><script>bad()</script> | /pass after:{{pipe}}');
        const command = await buttonsDelivery(surface);
        expect(command).toMatchObject({ action: 'showInput', input: { defaultValue: '', rows: 4, wide: false, large: false, okButton: 'Ok', placeholder: '', tooltip: '', submitOnEnter: true } });
        expect(command.html).toContain('**raw** <b>safe</b>');
        expect(command.html).not.toMatch(/script|onclick/);
        for (const key of ['format', 'header', 'headerHtml', 'dialog', 'buttons', 'nodeId', 'focus', 'messageId']) expect(command).not.toHaveProperty(key);
        await ackNativeDisplaySurface(session, { ...surface, commandId: command.id, ok: true, result: { closed: true, value } });
        expect((await pending).pipe).toBe('after:' + (value ?? ''));
        expect(emitted).toEqual([{ event: value === null ? 'input-cancel' : 'input-success', args: [] }]);
        expect(fs.readFileSync(file)).toEqual(before);
        expect(readSettings(session.directories)).toEqual(settingsBefore);
    });
    test.each([['', 4], ['rows=NaN', 4], ['rows=nonnumeric', 4], ['rows=1', 1], ['rows=3.9', 3], ['rows=100.9', 100]])('/prompt normalizes optional prompt and source options (%s)', async (args, rows) => {
        const surface = await buttonsSurface();
        const pending = execute(`/prompt ${args} default="draft" large=on wide=1 okButton="" placeholder="hint" tooltip="tip"`);
        const command = await buttonsDelivery(surface);
        expect(command).toMatchObject({ action: 'showInput', text: '', input: { defaultValue: 'draft', rows, wide: true, large: true, okButton: 'Save', placeholder: 'hint', tooltip: 'tip' } });
        await ackNativeDisplaySurface(session, { ...surface, commandId: command.id, ok: true, result: { closed: true, value: '' } });
        expect((await pending).pipe).toBe('');
    });
    test.each([-1, 0, 1, 2, '1', null, []].flatMap(setting => [false, true, undefined].map(isMobile => [setting, isMobile])))('/input reads current persisted Enter mode %s and admitted device %s', async (setting, isMobile) => {
        const surface = await buttonsSurface();
        host.nativeContext = isMobile === undefined ? undefined : { isMobile };
        writeSettings(session.directories, { ...readSettings(session.directories), power_user: { send_on_enter: setting } });
        const pending = execute('/input');
        const command = await buttonsDelivery(surface);
        expect(command.input.submitOnEnter).toBe(setting === 1 || (setting === 0 && isMobile !== true));
        await ackNativeDisplaySurface(session, { ...surface, commandId: command.id, ok: true, result: { closed: true, value: null } });
        await pending;
    });
    test.each(['0', '-1', '0.9', '101', 'Infinity', '-Infinity', '4294967297'])('/input rejects out-of-bounds rows before display admission: %s', async rows => {
        await expect(execute(`/input rows=${rows} | /setglobalvar key=forbidden yes`)).rejects.toThrow(/rows.*1.*100/);
        expect(variables.get({ type: 'global' })).toEqual({ total: 4 });
    });
    test.each([
        ['default', 'x'.repeat(65537), /65536/], ['okButton', 'x'.repeat(257), /256/],
        ['placeholder', 'x'.repeat(4097), /4096/], ['tooltip', 'x'.repeat(4097), /4096/],
        ['default', '\n'.repeat(65536), /131072/],
    ])('/input rejects oversized %s before display admission', async (key, value, error) => {
        await expect(execute(`/input ${key}="${value}" | /setglobalvar key=forbidden yes`)).rejects.toThrow(error);
        expect(variables.get({ type: 'global' })).toEqual({ total: 4 });
    });
    test('/input accepts exact text limits and non-string source options fall back without executing closures', async () => {
        const surface = await buttonsSurface();
        const limit = 'x'.repeat(65536);
        let pending = execute(`/input default="${limit}" okButton="${'x'.repeat(256)}" placeholder="${'x'.repeat(4096)}" tooltip="${'x'.repeat(4096)}" ${limit}`);
        let command = await buttonsDelivery(surface);
        expect(command.text).toBe(limit);
        expect(command.input.defaultValue).toBe(limit);
        await ackNativeDisplaySurface(session, { ...surface, commandId: command.id, ok: true, result: { closed: true, value: limit } });
        expect((await pending).pipe).toBe(limit);
        pending = execute('/input default={: /event-emit event=forbidden :} rows={: /pass 1 :} okButton={: /pass caption :} placeholder={: /pass hint :} tooltip={: /pass tip :} large=off wide=false');
        command = await buttonsDelivery(surface);
        expect(command.input).toMatchObject({ defaultValue: '', rows: 4, okButton: 'Ok', placeholder: '', tooltip: '', large: false, wide: false });
        await ackNativeDisplaySurface(session, { ...surface, commandId: command.id, ok: true, result: { closed: true, value: null } });
        expect((await pending).pipe).toBe('');
        expect(emitted).toEqual([]);
    });
    test('/input rejects oversized body, disconnected display and isolated-browser borrowing', async () => {
        await expect(execute(`/input ${'x'.repeat(65537)}`)).rejects.toThrow(/65536/);
        await expect(execute('/input')).rejects.toThrow(/connected native display/);
        await buttonsSurface();
        const isolated = new SlashCommandRegistry();
        registerNativeSlashCommands(isolated, host, { ...resources, ...createNativeChatApi(host), getVariables: variables.get, replaceVariables: variables.replace }, { nativeComposer: false });
        await expect(executeNativeSlash('/input', { registry: isolated, assertActive: host.assertActive })).rejects.toThrow(/isolated browser realm/);
    });
    test.each([['onSuccess', '', 'onCancel'], ['onCancel', null, 'onSuccess']])('/input validates only chosen %s after confirmation', async (chosen, value, other) => {
        const surface = await buttonsSurface();
        const unchosen = execute(`/input ${other}=invalid`);
        let command = await buttonsDelivery(surface);
        await ackNativeDisplaySurface(session, { ...surface, commandId: command.id, ok: true, result: { closed: true, value } });
        expect((await unchosen).pipe).toBe('');
        const pending = execute(`/input ${chosen}=invalid | /setglobalvar key=forbidden yes`).catch(error => error);
        command = await buttonsDelivery(surface);
        await ackNativeDisplaySurface(session, { ...surface, commandId: command.id, ok: true, result: { closed: true, value } });
        expect(await pending).toEqual(expect.objectContaining({ message: expect.stringContaining(`'${chosen}' must be a closure`) }));
        expect(variables.get({ type: 'global' })).toEqual({ total: 4 });
    });
    test.each(['error', 'abort', 'owner', 'budget'])('/input propagates selected callback %s and fences the outer pipe', async mode => {
        const surface = await buttonsSurface();
        const handler = mode === 'error' ? '/var missing' : mode === 'abort' ? '/abort quiet=true cancelled' : mode === 'owner' ? '/event-emit event=lose-owner' : Array(30).fill('/pass x').join(' | ');
        const pending = executeNativeSlash(`/input onSuccess={: ${handler} :} | /setglobalvar key=forbidden yes`, { registry, assertActive: host.assertActive, limits: mode === 'budget' ? { maxOperations: 20 } : undefined }).catch(error => error);
        const command = await buttonsDelivery(surface);
        await ackNativeDisplaySurface(session, { ...surface, commandId: command.id, ok: true, result: { closed: true, value: 'confirmed' } });
        const outcome = await pending;
        expect(outcome instanceof Error || outcome.isAborted === true).toBe(true);
        expect(readSettings(session.directories).extension_settings.variables.global).toEqual({ total: 4 });
    });
    test.each(['abort', 'owner', 'selection', 'session', 'failed', 'stale'])('/input never executes callbacks after %s display loss', async mode => {
        const surface = await buttonsSurface();
        const controller = new SlashCommandAbortController();
        const pending = executeNativeSlash('/input onSuccess={: /event-emit event=forbidden :} onCancel={: /event-emit event=forbidden :} | /setglobalvar key=forbidden yes', { registry, assertActive: host.assertActive, abortController: controller }).catch(error => error);
        const command = await buttonsDelivery(surface);
        if (mode === 'abort') controller.abort('Cancelled input.', true);
        else if (mode === 'failed') await ackNativeDisplaySurface(session, { ...surface, commandId: command.id, ok: false, error: 'Input unavailable.' });
        else if (mode === 'stale') {
            writeChat(resolveChatPath(session, 'Aria', 'main'), [{ chat_metadata: {} }, { name: 'Changed', is_user: false, mes: 'new revision' }]);
            await expect(ackNativeDisplaySurface(session, { ...surface, commandId: command.id, ok: true, result: { closed: true, value: 'late' } })).rejects.toThrow();
            const snapshot = readCharacterChatSnapshot(session, 'Aria', 'main');
            await pollNativeDisplaySurface(session, { surfaceId: surface.surfaceId, view: { epoch: randomUUID(), revision: snapshot.revision, headerPresent: snapshot.headerPresent, nodes: [] } });
        } else {
            if (mode === 'owner') active = false;
            if (mode === 'selection') selection.chatId = 'other';
            if (mode === 'session') session = { ...session };
            await expect(ackNativeDisplaySurface(session, { ...surface, commandId: command.id, ok: true, result: { closed: true, value: 'late' } })).rejects.toThrow('owner or selection changed');
        }
        const outcome = await pending;
        expect(outcome instanceof Error || outcome.isAborted === true).toBe(true);
        expect(readSettings(session.directories).extension_settings.variables.global).toEqual({ total: 4 });
        expect(emitted).toEqual([]);
    });
    test('native /setinput without an explicit connected composer fails before later effects', async () => {
        await expect(execute('/setinput literal | /setglobalvar key=unexpected forbidden')).rejects.toThrow(/connected native display composer/);
        expect(variables.get({ type: 'global' })).toEqual({ total: 4 });
    });

    test.each([1, 0, null])('standalone /popup retains its original pipe independently of choice %s and returns numeric results only on request', async choice => {
        const snapshot = readCharacterChatSnapshot(session, 'Aria', 'main');
        const view = { epoch: randomUUID(), revision: snapshot.revision, headerPresent: snapshot.headerPresent, nodes: [] };
        const registered = await registerNativeDisplaySurface(session, { selection: { kind: 'character', id: 'Aria', chatId: 'main' }, view });
        const surface = { surfaceId: registered.surfaceId, view };
        const file = resolveChatPath(session, 'Aria', 'main'), before = fs.readFileSync(file), settingsBefore = readSettings(session.directories);
        const body = '**literal** <b onclick="bad()">safe</b><script>bad()</script><img src="bad">';
        for (const result of [false, true]) {
            const pending = execute(`/popup scroll=off large=on wide=1 wider=true transparent=on okButton="<b>Accept</b>" cancelButton="false" tooltip="<b>tip</b>" header="**header** <i>safe</i><script>bad()</script>" result=${result} ${body}`);
            let delivery;
            for (let attempt = 0; attempt < 100; attempt++) {
                delivery = await pollNativeDisplaySurface(session, surface);
                if (delivery.commands.length) break;
                await new Promise(resolve => setTimeout(resolve, 10));
            }
            const command = delivery.commands[0];
            expect(command).toMatchObject({ action: 'showDialog', text: body, dialog: { scroll: false, large: true, wide: true, wider: true, transparent: true, okButton: '<b>Accept</b>', cancelButton: 'false', tooltip: '<b>tip</b>' } });
            expect(command.html).toContain('**literal** <b>safe</b>');
            expect(command.headerHtml).toContain('**header** <i>safe</i>');
            expect(command.html + command.headerHtml).not.toMatch(/<(?:script|img)\b|onclick=|src=/i);
            expect(delivery.dialogCommandId).toBe(command.id);
            await ackNativeDisplaySurface(session, { ...surface, commandId: command.id, ok: true, result: { closed: true, choice } });
            expect((await pending).pipe).toBe(result ? String(choice ?? '') : body);
        }
        expect(fs.readFileSync(file)).toEqual(before);
        expect(readSettings(session.directories)).toEqual(settingsBefore);
        expect(emitted).toEqual([]);
    });

    test('standalone /popup uses source false/true predicates and preserves empty captions without interpreting them as booleans', async () => {
        const snapshot = readCharacterChatSnapshot(session, 'Aria', 'main');
        const view = { epoch: randomUUID(), revision: snapshot.revision, headerPresent: snapshot.headerPresent, nodes: [] };
        const registered = await registerNativeDisplaySurface(session, { selection: { kind: 'character', id: 'Aria', chatId: 'main' }, view });
        const surface = { surfaceId: registered.surfaceId, view };
        const pending = execute('/popup scroll=unknown large=false wide=off wider=0 transparent=unknown okButton="" cancelButton="" result=off original');
        let delivery;
        for (let attempt = 0; attempt < 100; attempt++) {
            delivery = await pollNativeDisplaySurface(session, surface);
            if (delivery.commands.length) break;
            await new Promise(resolve => setTimeout(resolve, 10));
        }
        const command = delivery.commands[0];
        expect(command.dialog).toEqual({ scroll: true, large: false, wide: false, wider: false, transparent: false, okButton: '', cancelButton: '' });
        await expect(ackNativeDisplaySurface(session, { ...surface, commandId: command.id, ok: true, result: { closed: true, choice: 0 } })).rejects.toThrow();
        await ackNativeDisplaySurface(session, { ...surface, commandId: command.id, ok: true, result: { closed: true, choice: 1 } });
        expect((await pending).pipe).toBe('original');
    });

    test.each(['chat-jump', 'chat-scrollto', 'floor-teleport'])('native /%s waits for the actual row reveal and returns an empty pipe without writes', async name => {
        const surface = await buttonsSurface(), file = resolveChatPath(session, 'Aria', 'main');
        const before = fs.readFileSync(file), settingsBefore = readSettings(session.directories);
        let finished = false;
        const pending = execute(`/${name} 0 | /pass revealed:{{pipe}}`).then(result => { finished = true; return result; });
        const command = await buttonsDelivery(surface);
        expect(command).toEqual({ id: expect.any(String), action: 'revealMessage', messageId: 0, epoch: surface.view.epoch, revision: surface.view.revision });
        expect(finished).toBe(false);
        const view = { ...surface.view, epoch: randomUUID(), nodes: [{ nodeId: randomUUID(), index: 1, messageId: 0 }] };
        await ackNativeDisplaySurface(session, { surfaceId: surface.surfaceId, view, commandId: command.id, ok: true, result: { revealed: true } });
        expect((await pending).pipe).toBe('revealed:');
        expect(fs.readFileSync(file)).toEqual(before);
        expect(readSettings(session.directories)).toEqual(settingsBefore);
        expect(emitted).toEqual([]);
    });
    test.each(['-1', '1', '0.5', 'NaN', 'Infinity', '10001'])('native /chat-jump %s warns and returns empty without dispatching an invalid target', async index => {
        const surface = await buttonsSurface();
        expect((await execute(`/chat-jump ${index}`)).pipe).toBe('');
        expect(diagnostics).toEqual([expect.stringContaining('Invalid message index:')]);
        expect((await pollNativeDisplaySurface(session, surface)).commands).toEqual([]);
        expect(emitted).toEqual([]);
    });
    test.each(['/chat-jump 0', '/chat-scrollto 0', '/floor-teleport 0'])('native %s requires the matching display and cannot borrow its authority in isolated browser commands', async command => {
        await expect(execute(`${command} | /setglobalvar key=jump_forbidden yes`)).rejects.toThrow(/connected native display/);
        const surface = await buttonsSurface(), isolated = new SlashCommandRegistry();
        registerNativeSlashCommands(isolated, host, { ...resources, getVariables: variables.get, replaceVariables: variables.replace }, { nativeComposer: false });
        await expect(executeNativeSlash(`${command} | /setglobalvar key=jump_forbidden yes`, { registry: isolated, assertActive: host.assertActive })).rejects.toThrow(/isolated browser realm requires its reviewed source callback/);
        expect((await pollNativeDisplaySurface(session, surface)).commands).toEqual([]);
        expect(variables.get({ type: 'global' })).toEqual({ total: 4 });
    });
    test.each(['原文 <b>literal</b> 😀 {{user}} | /pass unexecuted', '', '  ', '🧪'.repeat(32768), null])('native /clipboard-get waits for a fresh client decision and preserves the read result (case %#)', async text => {
        const surface = await buttonsSurface(), file = resolveChatPath(session, 'Aria', 'main');
        const before = fs.readFileSync(file), settingsBefore = readSettings(session.directories);
        let finished = false;
        const pending = execute('/clipboard-get').then(result => { finished = true; return result; });
        const command = await buttonsDelivery(surface);
        expect(command).toEqual({ id: expect.any(String), action: 'readClipboard', epoch: surface.view.epoch, revision: surface.view.revision });
        expect(finished).toBe(false);
        expect((await pollNativeDisplaySurface(session, { ...surface, dialogCommandId: command.id })).commands).toEqual([]);
        await ackNativeDisplaySurface(session, { ...surface, commandId: command.id, ok: true, result: text === null ? { read: false } : { read: true, text } });
        expect((await pending).pipe).toBe(text ?? '');
        expect(fs.readFileSync(file)).toEqual(before);
        expect(readSettings(session.directories)).toEqual(settingsBefore);
        expect(emitted).toEqual([]);
    });
    test.each(['原文 <b>literal</b> 😀', '', '  ', '🧪'.repeat(32768)])('native /clipboard-set preserves literal text and waits for the client before continuing (case %#)', async text => {
        const surface = await buttonsSurface(), file = resolveChatPath(session, 'Aria', 'main');
        const before = fs.readFileSync(file), settingsBefore = readSettings(session.directories);
        let finished = false;
        const pending = execute(`/clipboard-set ${JSON.stringify(text)} | /pass copied:{{pipe}}`).then(result => { finished = true; return result; });
        const command = await buttonsDelivery(surface);
        expect(command).toEqual({ id: expect.any(String), action: 'copyText', text, epoch: surface.view.epoch, revision: surface.view.revision });
        expect(finished).toBe(false);
        expect((await pollNativeDisplaySurface(session, surface)).commands).toEqual([]);
        await ackNativeDisplaySurface(session, { ...surface, commandId: command.id, ok: true, result: { copied: true } });
        expect((await pending).pipe).toBe('copied:');
        expect(fs.readFileSync(file)).toEqual(before);
        expect(readSettings(session.directories)).toEqual(settingsBefore);
        expect(emitted).toEqual([]);
    });
    test('native /clipboard-set rejects oversized text without delivery or later pipeline writes', async () => {
        const surface = await buttonsSurface();
        await expect(execute(`/clipboard-set ${'x'.repeat(65537)} | /setglobalvar key=clipboard_forbidden yes`)).rejects.toThrow(/65536/);
        expect((await pollNativeDisplaySurface(session, surface)).commands).toEqual([]);
        expect(variables.get({ type: 'global' })).toEqual({ total: 4 });
    });
    test.each(['/clipboard-set literal', '/clipboard-get'])('native %s requires the matching native surface and cannot borrow its permission from an isolated browser', async command => {
        await expect(execute(`${command} | /setglobalvar key=clipboard_forbidden yes`)).rejects.toThrow(/connected native display/);
        const surface = await buttonsSurface(), isolated = new SlashCommandRegistry();
        registerNativeSlashCommands(isolated, host, { ...resources, getVariables: variables.get, replaceVariables: variables.replace }, { nativeComposer: false });
        await expect(executeNativeSlash(`${command} | /setglobalvar key=clipboard_forbidden yes`, { registry: isolated, assertActive: host.assertActive })).rejects.toThrow(/isolated browser realm requires its reviewed source callback/);
        expect((await pollNativeDisplaySurface(session, surface)).commands).toEqual([]);
        expect(variables.get({ type: 'global' })).toEqual({ total: 4 });
    });

    test('standalone /popup requires a connected native surface and never falls back to native display in isolated browser commands', async () => {
        const file = resolveChatPath(session, 'Aria', 'main'), before = fs.readFileSync(file), settingsBefore = readSettings(session.directories);
        await expect(execute('/popup text | /setglobalvar key=forbidden yes')).rejects.toThrow('requires a connected native display');
        const isolated = new SlashCommandRegistry();
        registerNativeSlashCommands(isolated, host, { ...resources, ...createNativeChatApi(host), getVariables: variables.get, replaceVariables: variables.replace }, { nativeComposer: false });
        await expect(executeNativeSlash('/popup text | /setglobalvar key=forbidden yes', { registry: isolated, assertActive: host.assertActive })).rejects.toThrow('isolated browser realm requires its reviewed source callback');
        for (const mode of ['selection', 'session', 'owner']) {
            const savedSession = session, savedSelection = { ...selection };
            host.emit = async () => { if (mode === 'selection') selection.chatId = 'other'; else if (mode === 'session') session = { ...session }; else active = false; };
            await expect(execute('/event-emit event=changed | /popup text | /setglobalvar key=forbidden yes')).rejects.toThrow(/owner selection changed|owner lost/);
            session = savedSession; selection = savedSelection; active = true;
        }
        expect(fs.readFileSync(file)).toEqual(before);
        expect(readSettings(session.directories)).toEqual(settingsBefore);
    });

    test.each([false, true])('is-mobile returns the admitted boolean, not the server device (mobile=%s)', async isMobile => {
        host.nativeContext = Object.freeze({ isMobile });
        expect((await execute('/is-mobile')).pipe).toBe(String(isMobile));
        active = false;
        await expect(execute('/is-mobile')).rejects.toThrow('owner lost');
    });
    test('is-mobile without device facts fails before subsequent pipeline effects', async () => {
        const before = fs.readFileSync(path.join(session.directories.root, 'settings.json'));
        await expect(execute('/is-mobile | /setglobalvar key=unreachable yes')).rejects.toThrow('nativeContext.isMobile');
        expect(fs.readFileSync(path.join(session.directories.root, 'settings.json'))).toEqual(before);
    });
    test('reasoning template aliases use source exact and extended fuzzy matching, quiet warnings and same-name reapplication', async () => {
        const file = path.join(session.directories.reasoning, 'Native thought.json');
        fs.writeFileSync(file, JSON.stringify({ prefix: '<r>', suffix: '</r>', separator: '\n', auto_parse: true }));
        const settings = readSettings(session.directories);
        settings.power_user = { reasoning: { name: 'Native thought', prefix: 'old', auto_parse: false, opaque: 'keep' } };
        writeSettings(session.directories, settings);
        expect((await execute('/reasoning-template')).pipe).toBe('Native thought');
        expect((await execute('/reasoning-formatting NATIVE THOUGHT')).pipe).toBe('Native thought');
        expect(readSettings(session.directories).power_user.reasoning).toEqual({ name: 'Native thought', prefix: '<r>', suffix: '</r>', separator: '\n', auto_parse: false, opaque: 'keep' });
        expect((await execute('/reasoning-preset quiet=true ^Native')).pipe).toBe('Native thought');
        expect(diagnostics).toEqual(['Reasoning template "Native thought" selected']);
        expect((await execute('/reasoning-template quiet=true zzzzzzzzzzzzz')).pipe).toBe('');
        expect(diagnostics).toHaveLength(1);
        expect((await execute('/reasoning-template zzzzzzzzzzzzz')).pipe).toBe('');
        expect(diagnostics.at(-1)).toBe('Reasoning template "zzzzzzzzzzzzz" not found');
        expect(readSettings(session.directories).oai_settings).toEqual(settings.oai_settings);
    });
    test.each(['owner', 'session', 'active revision', 'file revision'])('reasoning template selection fences %s changes while flushing queued settings', async mode => {
        const file = path.join(session.directories.reasoning, 'Pending thought.json');
        fs.writeFileSync(file, JSON.stringify({ prefix: 'new', suffix: '', separator: '' }));
        host.flushSettings = async () => {
            if (mode === 'owner') active = false;
            if (mode === 'session') session = { ...session };
            if (mode === 'active revision') {
                const settings = readSettings(session.directories); settings.power_user = { reasoning: { prefix: 'newer' } }; writeSettings(session.directories, settings);
            }
            if (mode === 'file revision') fs.writeFileSync(file, JSON.stringify({ prefix: 'concurrent', suffix: '', separator: '' }));
        };
        await expect(execute('/reasoning-template Pending thought')).rejects.toThrow();
        expect(readSettings(session.directories).power_user?.reasoning?.name).toBeUndefined();
        expect(diagnostics).toEqual([]);
    });
    test('reasoning reads use source parseInt indexes and the complete conversation without writes', async () => {
        const file = resolveChatPath(session, 'Aria', 'main');
        const header = JSON.parse(fs.readFileSync(file, 'utf8').split('\n')[0]);
        const rows = Array.from({ length: 503 }, (_, index) => ({ name: 'Aria', is_user: false, mes: `Row ${index}`, extra: { reasoning: index === 0 ? 0 : `Thought ${index}` } }));
        const transcript = [header, ...rows].map(row => JSON.stringify(row)).join('\n') + '\n';
        fs.writeFileSync(file, transcript);
        for (const [command, expected] of [['/reasoning-get', 'Thought 502'], ['/get-reasoning 0tail', '0'], ['/reasoning-get 501', 'Thought 501'], ['/reasoning-get invalid', 'Thought 502'], ['/reasoning-get -1', ''], ['/reasoning-get 503', '']]) {
            expect((await execute(command)).pipe).toBe(expected);
        }
        expect(fs.readFileSync(file, 'utf8')).toBe(transcript);
    });

    test('reasoning reads preserve headerless group message zero and do not require an idle generation', async () => {
        saveGroup(session, { groupId: 'Reasoning', group: { name: 'Reasoning', members: [], chats: ['shared'], chat_id: 'shared' } });
        const file = path.join(session.directories.groupChats, 'shared.jsonl');
        const transcript = JSON.stringify({ name: 'Historical', mes: 'Hello', extra: { reasoning: 'Group thought' } }) + '\n';
        fs.writeFileSync(file, transcript);
        selection = { groupId: 'Reasoning', chatId: 'shared' };
        registry = new SlashCommandRegistry();
        registerNativeSlashCommands(registry, host, { ...resources, getVariables: variables.get, replaceVariables: variables.replace });
        const { record } = createGeneration({ handle: session.handle, directories: session.directories, clientRequestId: 'reasoning-observation', characterId: 'Reasoning', targetKind: 'group', chatId: 'shared', type: 'normal' });
        expect(beginGeneration(record)).toBe(true);
        try {
            expect((await execute('/get-reasoning 0')).pipe).toBe('Group thought');
            expect(fs.readFileSync(file, 'utf8')).toBe(transcript);
        } finally { fail(record, 'test_cleanup', 'Read-only reasoning test finished.'); endGeneration(record); }
        selection = {};
        registry = new SlashCommandRegistry();
        registerNativeSlashCommands(registry, host, { ...resources, getVariables: variables.get, replaceVariables: variables.replace });
        expect((await execute('/reasoning-get')).pipe).toBe('');
    });

    test('reasoning writes use Number indexes, default to last and preserve opaque message and swipe metadata', async () => {
        const file = resolveChatPath(session, 'Aria', 'main');
        const rows = fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
        rows[0].opaque = { header: ['keep'] };
        Object.assign(rows[1], { extra: { reasoning: 'Old', reasoning_type: 'model', opaque: { keep: true } },
            swipe_id: 0, swipes: ['Hello', 'Alternative'], swipe_info: [{ extra: { reasoning: 'Saved swipe', reasoning_type: 'model' } }, { opaque: 'untouched' }], opaque: { row: [1, 2] } });
        rows.push({ name: 'Aria', mes: 'Last', extra: 'replace primitive', opaque: 'last' });
        writeChat(file, rows);
        const read = () => fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
        expect((await execute('/reasoning-set at=0tail collapse=true Last thought')).pipe).toBe('Last thought');
        expect(read()).toEqual([rows[0], rows[1], { ...rows[2], extra: { reasoning: 'Last thought', reasoning_type: 'manual' } }]);
        expect((await execute('/set-reasoning at=0x0 collapse=false First thought')).pipe).toBe('First thought');
        expect(read()[1]).toEqual({ ...rows[1], extra: { ...rows[1].extra, reasoning: 'First thought', reasoning_type: 'manual' } });
        expect((await execute('/reasoning-set')).pipe).toBe('');
        expect(read()[2].extra).toEqual({ reasoning: '', reasoning_type: 'manual' });
        expect(await setNativeSlashReasoning(host, undefined, null)).toBe('');
        expect(await setNativeSlashReasoning(host, '', 0)).toBe('0');
        expect(read()[1].extra).toEqual({ ...rows[1].extra, reasoning: '0', reasoning_type: 'manual' });
        expect(emitted).toEqual([]);
    });

    test('reasoning writes ignore negative fractional and out-of-range rows without rewriting storage', async () => {
        const file = resolveChatPath(session, 'Aria', 'main');
        const before = fs.readFileSync(file);
        for (const at of ['-1', '0.5', '1', 'Infinity']) expect((await execute(`/reasoning-set at=${at} Forbidden`)).pipe).toBe('');
        expect(fs.readFileSync(file)).toEqual(before);
        writeChat(file, [JSON.parse(before.toString().split('\n')[0])]);
        const empty = fs.readFileSync(file);
        expect((await execute('/set-reasoning Nothing')).pipe).toBe('');
        expect(fs.readFileSync(file)).toEqual(empty);
    });

    test.each(['character', 'group'])('reasoning writes fence active and unresolved %s generations without provider dispatch', async target => {
        if (target === 'group') {
            saveGroup(session, { groupId: 'Reasoning', group: { name: 'Reasoning', members: [], chats: ['shared'], chat_id: 'shared' } });
            fs.writeFileSync(path.join(session.directories.groupChats, 'shared.jsonl'), JSON.stringify({ name: 'Historical', mes: 'First' }) + '\n');
            selection = { groupId: 'Reasoning', chatId: 'shared' };
            registry = new SlashCommandRegistry();
            registerNativeSlashCommands(registry, host, { ...resources, getVariables: variables.get, replaceVariables: variables.replace });
        }
        const file = target === 'group' ? path.join(session.directories.groupChats, 'shared.jsonl') : resolveChatPath(session, 'Aria', 'main');
        const before = fs.readFileSync(file);
        const { record } = createGeneration({ handle: session.handle, directories: session.directories, clientRequestId: `reasoning-write-${target}`, characterId: target === 'group' ? 'Reasoning' : 'Aria', targetKind: target, chatId: selection.chatId, type: 'normal' });
        try {
            expect(beginGeneration(record)).toBe(true);
            await expect(execute('/reasoning-set Forbidden')).rejects.toThrow(/active|generation/i);
            fail(record, 'unknown', 'Uncertain reasoning fixture.'); endGeneration(record);
            await expect(execute('/set-reasoning Forbidden')).rejects.toThrow(/unresolved|generation/i);
            expect(record.providerDispatched).not.toBe(true);
            expect(fs.readFileSync(file)).toEqual(before);
        } finally { fail(record, 'validation', 'Fixture cleanup.'); endGeneration(record); }
    });

    test('reasoning writes preserve a headerless group and initialize missing extra', async () => {
        saveGroup(session, { groupId: 'Reasoning', group: { name: 'Reasoning', members: [], chats: ['shared'], chat_id: 'shared' } });
        const file = path.join(session.directories.groupChats, 'shared.jsonl');
        const message = { name: 'Historical', mes: 'First', opaque: { keep: true }, swipes: ['First'], swipe_info: [{ opaque: 'saved' }] };
        fs.writeFileSync(file, JSON.stringify(message) + '\n');
        selection = { groupId: 'Reasoning', chatId: 'shared' };
        registry = new SlashCommandRegistry();
        registerNativeSlashCommands(registry, host, { ...resources, getVariables: variables.get, replaceVariables: variables.replace });
        expect((await execute('/set-reasoning at=0 Group thought')).pipe).toBe('Group thought');
        expect(fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse)).toEqual([{ ...message, extra: { reasoning: 'Group thought', reasoning_type: 'manual' } }]);
    });

    test.each(['owner', 'selection', 'cancel', 'race'])('reasoning writes recheck %s immediately before atomic publication', async mode => {
        const file = resolveChatPath(session, 'Aria', 'main');
        const before = fs.readFileSync(file);
        const concurrent = before.toString() + (before.toString().endsWith('\n') ? '' : '\n') + JSON.stringify({ name: 'Reader', mes: 'Newer' }) + '\n';
        const controller = new SlashCommandAbortController();
        let checks = 0;
        const guardedHost = { ...host, assertActive: () => {
            if (++checks === 2) {
                if (mode === 'owner') active = false;
                if (mode === 'selection') selection.chatId = 'other';
                if (mode === 'cancel') controller.abort('Cancelled reasoning write.', true);
                if (mode === 'race') fs.writeFileSync(file, concurrent);
            }
            host.assertActive();
            if (controller.signal.aborted) throw Error('Cancelled reasoning write.');
        } };
        await expect(setNativeSlashReasoning(guardedHost, 0, 'Forbidden')).rejects.toThrow(mode === 'owner' ? /owner lost/ : mode === 'selection' ? /selection changed/ : mode === 'cancel' ? /Cancelled reasoning/ : /Chat changed/);
        if (mode === 'race') expect(fs.readFileSync(file, 'utf8')).toBe(concurrent);
        else expect(fs.readFileSync(file)).toEqual(before);
    });

    test('reasoning command cancellation and owner selection loss prevent writes and later pipeline effects', async () => {
        const file = resolveChatPath(session, 'Aria', 'main'), before = fs.readFileSync(file);
        const controller = new SlashCommandAbortController();
        host.emit = async () => { controller.abort('Cancel reasoning command.', true); };
        expect(await executeNativeSlash('/event-emit event=cancel | /set-reasoning Forbidden | /setglobalvar key=forbidden yes', { registry, abortController: controller, assertActive: host.assertActive })).toMatchObject({ isAborted: true });
        selection.chatId = 'other';
        await expect(execute('/reasoning-set Forbidden')).rejects.toThrow(/owner selection changed/);
        expect(fs.readFileSync(file)).toEqual(before);
        expect(variables.get({ type: 'global' })).not.toHaveProperty('forbidden');
    });

    test('reasoning formatting uses source defaults and expands only prefix, suffix and separator in order', async () => {
        expect((await execute('/reasoning-format reasoning=Thought Reply')).pipe).toBe('<think>Thought</think>\nReply');
        const settings = readSettings(session.directories);
        settings.power_user.reasoning = { prefix: '{{char}}[', suffix: ']{{char}}', separator: ' {{char}} ' };
        writeSettings(session.directories, settings);
        const before = fs.readFileSync(path.join(session.directories.root, 'settings.json'));
        expect((await execute('/format-reasoning reasoning="{{char}} thought" {{char}} reply | /pass formatted-{{pipe}}')).pipe).toBe('formatted-Aria[{{char}} thought]Aria Aria {{char}} reply');
        expect(fs.readFileSync(path.join(session.directories.root, 'settings.json'))).toEqual(before);
        expect((await execute('/reasoning-format reasoning="" Reply')).pipe).toBe('');
        expect(diagnostics).toContain('Reasoning argument is required.');
        settings.power_user.reasoning.prefix = '';
        writeSettings(session.directories, settings);
        expect((await execute('/reasoning-format reasoning=Thought Reply')).pipe).toBe('');
        expect(diagnostics).toContain('Both prefix and suffix must be set in the Reasoning Formatting settings.');
    });

    test('reasoning parsing matches literal delimiters and applies storage-only rules without expanding raw text', async () => {
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria' } });
        const settings = readSettings(session.directories);
        settings.power_user = { ...settings.power_user, trim_spaces: true, reasoning: { prefix: '[.*]', suffix: '[/.*]', auto_parse: false } };
        settings.extension_settings.regex = [
            { id: 'storage', scriptName: 'Storage', findRegex: '/step/g', replaceString: 'masked', placement: [6] },
            { id: 'display', scriptName: 'Display only', findRegex: '/masked/g', replaceString: 'WRONG', placement: [6], markdownOnly: true },
            { id: 'prompt', scriptName: 'Prompt only', findRegex: '/masked/g', replaceString: 'WRONG', placement: [6], promptOnly: true },
            { id: 'output', scriptName: 'AI output only', findRegex: '/masked/g', replaceString: 'WRONG', placement: [2] },
        ];
        writeSettings(session.directories, settings);
        const file = resolveChatPath(session, 'Aria', 'main'), before = fs.readFileSync(file);
        for (const [command, expected] of [
            ['/reasoning-parse return=reasoning [.*] step [/.*] Reply', 'masked'],
            ['/parse-reasoning return=content [.*] step [/.*] Reply', 'Reply'],
            ['/reasoning-parse regex=false return=reasoning [.*] {{char}} step [/.*] Reply', '{{char}} step'],
            ['/reasoning-parse return=reasoning Prelude [.*] step [/.*] Reply', ''],
            ['/reasoning-parse strict=false return=reasoning Prelude [.*] step [/.*] Reply', 'masked'],
            ['/reasoning-parse return=content no-block', 'no-block'],
            ['/reasoning-parse return=bad [.*] step [/.*] Reply | /pass result-{{pipe}}', 'result-masked'],
        ]) expect((await execute(command)).pipe).toBe(expected);
        expect(diagnostics).toContain("Invalid return type 'bad', defaulting to 'reasoning'.");
        expect(fs.readFileSync(file)).toEqual(before);
        settings.power_user.trim_spaces = false;
        writeSettings(session.directories, settings);
        expect((await execute('/parse-reasoning regex=false return=reasoning [.*] step [/.*] Reply')).pipe).toBe(' step ');
        settings.power_user.reasoning.prefix = '';
        writeSettings(session.directories, settings);
        expect((await execute('/reasoning-parse return=reasoning raw input')).pipe).toBe('raw input');
        expect(diagnostics).toContain('Both prefix and suffix must be set in the Reasoning Formatting settings.');
    });

    test('reasoning storage regex publishes replacement macros once without expanding untouched reasoning', async () => {
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria' } });
        const settings = readSettings(session.directories);
        settings.power_user = { ...settings.power_user, experimental_macro_engine: true, trim_spaces: true };
        settings.extension_settings.regex = [{ id: 'effects', scriptName: 'Effects', findRegex: '/step/g', replaceString: '{{setglobalvar::reasoning_seen::saved}}{{setvar::reasoning_local::saved}}masked {{char}}', placement: [6] }];
        writeSettings(session.directories, settings);
        expect((await execute('/reasoning-parse return=reasoning <think>{{setglobalvar::untouched::bad}} step</think> Reply')).pipe).toBe('{{setglobalvar::untouched::bad}} masked Aria');
        const global = readSettings(session.directories).extension_settings.variables.global;
        expect(global.reasoning_seen).toBe('saved'); expect(global.untouched).toBeUndefined();
        const rows = fs.readFileSync(resolveChatPath(session, 'Aria', 'main'), 'utf8').trim().split('\n').map(JSON.parse);
        expect(rows[0].chat_metadata.variables.reasoning_local).toBe('saved');
        expect(rows[1].mes).toBe('Hello');
    });

    test.each(['cancel', 'local-race', 'global-race', 'active'])('reasoning regex effects cannot overwrite %s state after worker evaluation', async mode => {
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria' } });
        const settings = readSettings(session.directories);
        settings.power_user = { ...settings.power_user, experimental_macro_engine: true };
        settings.extension_settings.regex = [{ id: 'effects', scriptName: 'Effects', findRegex: '/step/g', replaceString: '{{setglobalvar::reasoning_seen::saved}}{{setvar::reasoning_local::saved}}masked', placement: [6] }];
        writeSettings(session.directories, settings);
        const file = resolveChatPath(session, 'Aria', 'main');
        const pending = parseNativeSlashReasoning(host, '<think>step</think> Reply', { strict: true, regex: true, returnType: 'reasoning' });
        let record;
        if (mode === 'cancel') active = false;
        if (mode === 'local-race') fs.appendFileSync(file, JSON.stringify({ name: 'Reader', is_user: true, mes: 'Newer row' }) + '\n');
        if (mode === 'global-race') { settings.extension_settings.variables.global.newer = 'keep'; writeSettings(session.directories, settings); }
        if (mode === 'active') {
            ({ record } = createGeneration({ handle: session.handle, directories: session.directories, clientRequestId: 'reasoning-effects', characterId: 'Aria', chatId: 'main', type: 'normal' }));
            expect(beginGeneration(record)).toBe(true);
        }
        const before = fs.readFileSync(file);
        try { await expect(pending).rejects.toThrow(mode === 'cancel' ? 'owner lost' : mode === 'local-race' ? 'Chat changed' : mode === 'global-race' ? 'Global macro variables changed' : /active|generation/i); }
        finally { if (record) { fail(record, 'test_cleanup', 'Reasoning effect fence finished.'); endGeneration(record); } }
        expect(fs.readFileSync(file)).toEqual(before);
        const global = readSettings(session.directories).extension_settings.variables.global;
        expect(global.reasoning_seen).toBeUndefined();
        if (mode === 'global-race') expect(global.newer).toBe('keep');
    });

    test('reasoning regex effects add metadata to a headerless group without changing its first message', async () => {
        saveGroup(session, { groupId: 'Reasoning', group: { name: 'Reasoning', members: [], chats: ['shared'], chat_id: 'shared' } });
        const file = path.join(session.directories.groupChats, 'shared.jsonl');
        const message = { name: 'Historical', mes: 'First row', extra: { reasoning: 'Stored' } };
        fs.writeFileSync(file, JSON.stringify(message) + '\n');
        const settings = readSettings(session.directories);
        settings.power_user = { ...settings.power_user, experimental_macro_engine: true };
        settings.extension_settings.regex = [{ id: 'local', scriptName: 'Local', findRegex: '/step/g', replaceString: '{{setvar::reasoning_local::saved}}masked', placement: [6] }];
        writeSettings(session.directories, settings);
        selection = { groupId: 'Reasoning', chatId: 'shared' };
        expect(await parseNativeSlashReasoning(host, '<think>step</think>', { strict: true, regex: true, returnType: 'reasoning' })).toBe('masked');
        const rows = fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
        expect(rows[0].chat_metadata.variables.reasoning_local).toBe('saved');
        expect(rows[1]).toEqual(message);
    });

    test('member queries preserve missing/disabled members and source numeric versus fuzzy index semantics without requiring a chat', async () => {
        for (const characterId of ['Aria', 'Other']) await saveCharacter(session, { characterId, card: { name: characterId } });
        const group = { name: 'Members', members: ['Other.png', 'missing.png', 'Aria.png'], disabled_members: ['Other.png'], chats: ['shared'], chat_id: 'shared' };
        saveGroup(session, { groupId: 'Members', group });
        selection = { groupId: 'Members' };
        registry = new SlashCommandRegistry();
        registerNativeSlashCommands(registry, host, { ...resources, ...createNativeChatApi(host), getVariables: variables.get, replaceVariables: variables.replace });
        const catalog = await listCharacters(session), otherId = catalog.findIndex(character => character.id === 'Other');
        const file = path.join(session.directories.groups, 'Members.json'), before = fs.readFileSync(file);
        const { record } = createGeneration({ handle: session.handle, directories: session.directories, clientRequestId: 'member-observation', characterId: 'Members', targetKind: 'group', chatId: 'shared', type: 'normal' });
        expect(beginGeneration(record)).toBe(true);
        try {
            for (const command of ['member-count', 'countmember', 'membercount']) expect((await execute(`/${command}`)).pipe).toBe('3');
            expect((await execute('/member-get 0')).pipe).toBe('Other');
            expect((await execute('/getmember field=avatar 0')).pipe).toBe('Other.png');
            expect((await execute('/memberget field=id 0')).pipe).toBe(String(otherId));
            expect((await execute('/member-get field=id Other')).pipe).toBe(String(otherId));
            expect((await execute('/member-get field=id 0trailing')).pipe).toBe(String(otherId));
            expect((await execute('/member-get field=index 0')).pipe).toBe('0');
            expect((await execute('/member-get field=index Other')).pipe).toBe(String(otherId));
            expect((await execute('/member-get field=avatar Othr')).pipe).toBe('Other.png');
            expect((await execute('/member-get 2trailing')).pipe).toBe('Aria');
            for (const command of ['1', '-1', '99', 'missing.png', 'qqqqqqqqqqqq']) expect((await execute(`/member-get ${command}`)).pipe).toBe('');
            for (const field of ['unknown', 'NAME', '']) expect((await execute(`/member-get field="${field}" 0`)).pipe).toBe('');
            expect(fs.readFileSync(file)).toEqual(before);
            expect(fs.readdirSync(session.directories.groupChats)).toEqual([]);
        } finally { fail(record, 'test_cleanup', 'Read-only member test finished.'); endGeneration(record); }
    });

    test('member queries outside a group return an empty pipe without inferring the selected character', async () => {
        for (const command of ['member-count', 'member-get 0']) expect((await execute(`/${command}`)).pipe).toBe('');
        expect(diagnostics).toEqual(expect.arrayContaining([expect.stringContaining('/member-count'), expect.stringContaining('/member-get')]));
    });

    test.each([['member-peek', '0trailing'], ['peek', 'Othr'], ['memberpeek', 'Other.png'], ['peekmember', 'Other']])('native /%s displays the complete member definition without selection or storage changes', async (command, target) => {
        await saveCharacter(session, { characterId: 'Other', card: { name: 'Other', description: '<script>unsafe()</script> {{setvar::bad::yes}}', alternate_greetings: ['Hello'], opaque: { keep: true } } });
        saveGroup(session, { groupId: 'Members', group: { name: 'Members', members: ['Other.png', 'missing.png'], chats: ['shared'], chat_id: 'shared', disabled_members: ['Other.png'] } });
        const chatFile = path.join(session.directories.groupChats, 'shared.jsonl');
        fs.writeFileSync(chatFile, JSON.stringify({ name: 'Historical', mes: 'Kept' }) + '\n');
        selectGroup('Members', 'shared');
        const groupFile = path.join(session.directories.groups, 'Members.json'), settingsFile = path.join(session.directories.root, 'settings.json');
        const files = [chatFile, groupFile, settingsFile], before = files.map(file => fs.readFileSync(file));
        const { snapshot } = readGroupConversation(session, 'Members', 'shared', true);
        const view = { epoch: randomUUID(), revision: snapshot.revision, headerPresent: false, nodes: [{ nodeId: randomUUID(), index: 0, messageId: 0 }] };
        const surface = await registerNativeDisplaySurface(session, { selection: { kind: 'group', id: 'Members', chatId: 'shared' }, view });
        const pending = execute(`/${command} ${target} | /pass definition-mounted`);
        let delivery;
        for (let attempt = 0; attempt < 100; attempt++) {
            const polled = await pollNativeDisplaySurface(session, { surfaceId: surface.surfaceId, view });
            if (polled.commands.length) { delivery = polled.commands[0]; expect(polled).not.toHaveProperty('dialogCommandId'); break; }
            await new Promise(resolve => setTimeout(resolve, 5));
        }
        expect(delivery).toMatchObject({ action: 'showCharacter', characterId: 'Other', character: { avatar: 'Other.png', name: 'Other' } });
        expect(JSON.parse(delivery.character.card)).toEqual((await readCharacter(session, 'Other')).raw);
        expect(emitted).toEqual([]);
        await ackNativeDisplaySurface(session, { surfaceId: surface.surfaceId, commandId: delivery.id, view, ok: true, result: { shown: true } });
        expect((await pending).pipe).toBe('definition-mounted');
        expect(emitted).toEqual([{ event: 'group_updated', args: [] }]);
        expect(selection).toEqual({ groupId: 'Members', chatId: 'shared' });
        files.forEach((file, index) => expect(fs.readFileSync(file)).toEqual(before[index]));
    });

    test('native member-peek remains empty outside a group, for missing members and during group generation', async () => {
        expect((await execute('/member-peek 0')).pipe).toBe('');
        await saveCharacter(session, { characterId: 'Other', card: { name: 'Other' } });
        saveGroup(session, { groupId: 'Members', group: { name: 'Members', members: ['Other.png', 'missing.png'], chats: ['shared'], chat_id: 'shared' } });
        selectGroup('Members', 'shared');
        expect((await execute('/member-peek 1')).pipe).toBe('');
        expect((await execute('/member-peek qqqqqqqqqqqq')).pipe).toBe('');
        const { record } = createGeneration({ handle: session.handle, directories: session.directories, clientRequestId: 'peek-generation', characterId: 'Members', targetKind: 'group', chatId: 'shared', type: 'normal' });
        expect(beginGeneration(record)).toBe(true);
        try { expect((await execute('/member-peek 0')).pipe).toBe(''); }
        finally { fail(record, 'test_cleanup', 'Peek generation finished.'); endGeneration(record); }
        expect(emitted).toEqual([]);
        await expect(execute('/member-peek 0')).rejects.toThrow('connected native display');
    });

    test.each(['owner', 'cancel', 'group', 'card', 'generation'])('native member-peek rejects a delivered definition after %s changes without emitting or later pipe effects', async mode => {
        await saveCharacter(session, { characterId: 'Other', card: { name: 'Other' } });
        saveGroup(session, { groupId: 'Members', group: { name: 'Members', members: ['Other.png'], chats: ['shared'], chat_id: 'shared' } });
        fs.writeFileSync(path.join(session.directories.groupChats, 'shared.jsonl'), JSON.stringify({ name: 'Historical', mes: 'Kept' }) + '\n');
        selectGroup('Members', 'shared');
        const { snapshot } = readGroupConversation(session, 'Members', 'shared', true);
        const view = { epoch: randomUUID(), revision: snapshot.revision, headerPresent: false, nodes: [{ nodeId: randomUUID(), index: 0, messageId: 0 }] };
        const surface = await registerNativeDisplaySurface(session, { selection: { kind: 'group', id: 'Members', chatId: 'shared' }, view });
        const controller = new SlashCommandAbortController();
        const pending = executeNativeSlash('/member-peek 0 | /setglobalvar key=after-peek forbidden', { registry, assertActive: host.assertActive, abortController: controller });
        const rejected = mode === 'cancel' ? expect(pending).resolves.toMatchObject({ isAborted: true, abortReason: 'cancel peek' }) : expect(pending).rejects.toThrow();
        let delivery, record;
        for (let attempt = 0; attempt < 100; attempt++) {
            const polled = await pollNativeDisplaySurface(session, { surfaceId: surface.surfaceId, view });
            if (polled.commands.length) { delivery = polled.commands[0]; break; }
            await new Promise(resolve => setTimeout(resolve, 5));
        }
        expect(delivery?.action).toBe('showCharacter');
        if (mode === 'owner') active = false;
        if (mode === 'cancel') controller.abort('cancel peek');
        if (mode === 'group') { const current = await getGroup(session, 'Members'); saveGroup(session, { groupId: 'Members', create: false, expectedRevision: current.revision, group: { ...current.group, name: 'Changed' } }); }
        if (mode === 'card') { const card = await readCharacter(session, 'Other'); await saveCharacter(session, { characterId: 'Other', create: false, expectedRevision: card.revision, card: { name: 'Changed' } }); }
        if (mode === 'generation') { ({ record } = createGeneration({ handle: session.handle, directories: session.directories, clientRequestId: 'peek-race', characterId: 'Members', targetKind: 'group', chatId: 'shared', type: 'normal' })); expect(beginGeneration(record)).toBe(true); }
        try {
            await expect(ackNativeDisplaySurface(session, { surfaceId: surface.surfaceId, commandId: delivery.id, view, ok: true, result: { shown: true } })).rejects.toThrow();
            await rejected;
        } finally { if (record) { fail(record, 'test_cleanup', 'Peek generation finished.'); endGeneration(record); } }
        expect(emitted).toEqual([]);
        expect(readSettings(session.directories).extension_settings.variables.global).not.toHaveProperty('after-peek');
    });

    for (const [command, action, target] of [
        ['member-enable', 'enable', 'Bri'], ['enable', 'enable', 'Bri'], ['enablemember', 'enable', 'Bri'], ['memberenable', 'enable', 'Bri'],
        ['member-disable', 'disable', 'Bri'], ['disable', 'disable', 'Bri'], ['disablemember', 'disable', 'Bri'], ['memberdisable', 'disable', 'Bri'],
        ['member-up', 'up', 'Cora'], ['upmember', 'up', 'Cora'], ['memberup', 'up', 'Cora'],
        ['member-down', 'down', 'Aria'], ['downmember', 'down', 'Aria'], ['memberdown', 'down', 'Aria'],
        ['member-add', 'add', 'Della'], ['addmember', 'add', 'Della'], ['memberadd', 'add', 'Della'],
        ['member-remove', 'remove', 'Bri'], ['removemember', 'remove', 'Bri'], ['memberremove', 'remove', 'Bri'],
    ]) {
        test(`member action alias /${command} persists the source group change and preserves unrelated data`, async () => {
            for (const name of ['Aria', 'Bri', 'Cora', 'Della']) await saveCharacter(session, { characterId: name, card: { name, description: `${name} stays untouched` } });
            const group = {
                name: 'Members', members: ['Aria.png', 'Bri.png', 'Cora.png'], disabled_members: ['enable', 'remove'].includes(action) ? ['Bri.png'] : [], date_last_chat: 17,
                chats: ['shared'], chat_id: 'shared', activation_strategy: 2, generation_mode: 1, allow_self_responses: true,
                opaque: { keep: ['nested', 7] }, source_tag: 'untouched',
            };
            saveGroup(session, { groupId: 'Members', group });
            selectGroup('Members', 'shared');
            const groupFile = path.join(session.directories.groups, 'Members.json');
            const chatFile = path.join(session.directories.groupChats, 'shared.jsonl');
            fs.mkdirSync(path.dirname(chatFile), { recursive: true });
            fs.writeFileSync(chatFile, JSON.stringify({ name: 'Historical', mes: 'Transcript stays untouched' }) + '\n');
            const chatBefore = fs.readFileSync(chatFile), settingsFile = path.join(session.directories.root, 'settings.json'), settingsBefore = fs.readFileSync(settingsFile);
            const cardBytes = Object.fromEntries(fs.readdirSync(session.directories.characters).map(avatar => [avatar, fs.readFileSync(path.join(session.directories.characters, avatar))]));
            const clock = jest.spyOn(Date, 'now').mockReturnValue(1760000000123);
            let result;
            try { result = await execute(`/${command} ${target}`); } finally { clock.mockRestore(); }
            expect(result.pipe).toBe(action === 'add' ? 'Della' : '');
            const saved = JSON.parse(fs.readFileSync(groupFile, 'utf8'));
            expect(saved.members).toEqual(action === 'add' ? [...group.members, 'Della.png'] : action === 'remove' ? ['Aria.png', 'Cora.png'] : action === 'up' ? ['Aria.png', 'Cora.png', 'Bri.png'] : action === 'down' ? ['Bri.png', 'Aria.png', 'Cora.png'] : group.members);
            expect(saved.disabled_members).toEqual(action === 'enable' ? [] : ['disable', 'remove'].includes(action) ? ['Bri.png'] : []);
            expect(saved.date_last_chat).toBe(action === 'add' ? 1760000000123 : 17);
            for (const [avatar, bytes] of Object.entries(cardBytes)) expect(fs.readFileSync(path.join(session.directories.characters, avatar))).toEqual(bytes);
            expect(saved).toMatchObject({ opaque: group.opaque, source_tag: group.source_tag, activation_strategy: 2, generation_mode: 1, allow_self_responses: true, chats: ['shared'], chat_id: 'shared' });
            expect(fs.readFileSync(chatFile)).toEqual(chatBefore);
            expect(fs.readFileSync(settingsFile)).toEqual(settingsBefore);
            expect(emitted).toEqual(action === 'add' ? [] : [{ event: 'group_updated', args: [] }]);
        });
    }

    test('member-add uses literal catalog names and avatar keys, never group preference, fuzzy search or numeric indexes', async () => {
        for (const [characterId, name] of [['Aria', 'Echo'], ['Zed', 'Echo'], ['0', 'Numeric'], ['Other', 'Other']]) await saveCharacter(session, { characterId, card: { name } });
        saveGroup(session, { groupId: 'Members', group: { name: 'Members', members: ['Zed.png', 'Other.png'], disabled_members: ['ghost.png'], chats: [], chat_id: '', date_last_chat: 1, opaque: { keep: true } } });
        selectGroup('Members');
        const file = path.join(session.directories.groups, 'Members.json'), before = fs.readFileSync(file);
        for (const search of ['Eho', '1', '0tail', 'unknown']) {
            expect((await execute(`/member-add ${search}`)).pipe).toBe('');
            expect(fs.readFileSync(file)).toEqual(before);
        }
        expect((await execute('/member-add 0')).pipe).toBe('Numeric');
        expect((await execute('/member-add eChO')).pipe).toBe('Echo');
        expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toMatchObject({ members: ['Zed.png', 'Other.png', '0.png', 'Aria.png'], disabled_members: ['ghost.png'], opaque: { keep: true } });
        const added = fs.readFileSync(file);
        for (const search of ['Aria.png', 'Aria', '0.png', 'Other']) {
            expect((await execute(`/member-add ${search}`)).pipe).toBe('');
            expect(fs.readFileSync(file)).toEqual(added);
        }
        expect(fs.readdirSync(session.directories.groupChats)).toEqual([]);
        expect(emitted).toEqual([]);
    });

    test('duplicate member-add neither publishes nor emits and leaves the following command usable', async () => {
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria' } });
        saveGroup(session, { groupId: 'Members', group: { name: 'Members', members: ['Aria.png'], disabled_members: ['Aria.png', 'ghost.png', 'Aria.png'], chats: [], chat_id: '', date_last_chat: 7 } });
        selectGroup('Members');
        const file = path.join(session.directories.groups, 'Members.json'), before = fs.readFileSync(file);
        host.publishNativeEffect = jest.fn(publish => publish());
        expect((await execute('/memberadd Aria | /setglobalvar key=after-member yes | /pass usable')).pipe).toBe('usable');
        expect(fs.readFileSync(file)).toEqual(before);
        expect(host.publishNativeEffect).not.toHaveBeenCalled();
        expect(emitted).toEqual([]);
        expect(diagnostics).toContain('Aria is already a member of this group.');
        expect(variables.get({ type: 'global' })).toHaveProperty('after-member', 'yes');
    });

    test('member-remove keeps source duplicate order and stale disabled entries, and numeric avatar input remains an index', async () => {
        for (const name of ['Aria', '0', 'Other']) await saveCharacter(session, { characterId: name, card: { name } });
        const disabled = ['Other.png', 'ghost.png', 'Other.png'];
        const initial = saveGroup(session, { groupId: 'Members', group: { name: 'Members', members: ['Aria.png', 'Other.png', '0.png', 'Other.png'], disabled_members: disabled, chats: [], chat_id: '', opaque: { keep: true } } });
        expect(initial.group.disabled_members).toEqual(disabled);
        expect((await getGroup(session, 'Members')).group.members).toEqual(['Aria.png', 'Other.png', '0.png', 'Other.png']);
        selectGroup('Members');
        const file = path.join(session.directories.groups, 'Members.json');
        expect((await execute('/member-remove 0.png')).pipe).toBe('');
        expect(JSON.parse(fs.readFileSync(file, 'utf8')).members).toEqual(['Other.png', '0.png', 'Other.png']);
        expect((await execute('/memberremove 2tail')).pipe).toBe('');
        expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toMatchObject({ members: ['0.png', 'Other.png'], disabled_members: disabled, opaque: { keep: true } });
        expect((await execute('/member-enable Other')).pipe).toBe('');
        expect(JSON.parse(fs.readFileSync(file, 'utf8')).disabled_members).toEqual(['ghost.png', 'Other.png']);
        expect((await execute('/removemember Othr')).pipe).toBe('');
        expect((await getGroup(session, 'Members')).group).toMatchObject({ members: ['0.png'], disabled_members: ['ghost.png', 'Other.png'], opaque: { keep: true } });
        expect(emitted).toEqual(Array.from({ length: 4 }, () => ({ event: 'group_updated', args: [] })));
    });

    test.each([
        { members: Array.from({ length: 33 }, (_, index) => `Member-${index}.png`) },
        { members: ['../unsafe.png'] }, { disabled_members: ['../unsafe.png'] }, { chats: ['../unsafe'] },
    ])('source-compatible member lists retain canonical descriptor bounds for %j', patch => {
        const group = { name: 'Members', members: ['Aria.png'], disabled_members: [], chats: [], chat_id: '', ...patch };
        expect(() => saveGroup(session, { groupId: 'Members', group })).toThrow();
        expect(fs.readdirSync(session.directories.groups)).toEqual([]);
    });

    test('member targeting uses parseInt prefixes and fuzzy names, and movement swaps across a missing-card neighbor', async () => {
        for (const name of ['Aria', 'Other', 'Cora']) await saveCharacter(session, { characterId: name, card: { name } });
        saveGroup(session, { groupId: 'Members', group: { name: 'Members', members: ['Aria.png', 'missing.png', 'Other.png', 'Cora.png'], disabled_members: [], chats: ['shared'], chat_id: 'shared' } });
        selectGroup('Members', 'shared');
        const file = path.join(session.directories.groups, 'Members.json');
        expect((await execute('/member-up 2trailing')).pipe).toBe('');
        expect(JSON.parse(fs.readFileSync(file, 'utf8')).members).toEqual(['Aria.png', 'Other.png', 'missing.png', 'Cora.png']);
        expect((await execute('/member-disable Othr')).pipe).toBe('');
        expect(JSON.parse(fs.readFileSync(file, 'utf8')).disabled_members).toEqual(['Other.png']);
        expect((await execute('/member-enable Other')).pipe).toBe('');
        expect(JSON.parse(fs.readFileSync(file, 'utf8')).disabled_members).toEqual([]);
        expect(emitted).toEqual(Array.from({ length: 3 }, () => ({ event: 'group_updated', args: [] })));
    });

    test.each([
        ['up', ['Aria.png', 'Other.png', 'Cora.png', 'Other.png'], ['Other.png', 'Aria.png', 'Cora.png', 'Other.png']],
        ['down', ['Aria.png', 'Other.png', 'Cora.png', 'Other.png'], ['Aria.png', 'Cora.png', 'Other.png', 'Other.png']],
        ['up', ['Other.png', 'Aria.png', 'Cora.png', 'Other.png'], ['Other.png', 'Aria.png', 'Cora.png', 'Other.png']],
    ])('member-%s targets the first avatar occurrence even when a later duplicate is selected in %j', async (action, members, expected) => {
        for (const name of ['Aria', 'Other', 'Cora']) await saveCharacter(session, { characterId: name, card: { name } });
        saveGroup(session, { groupId: 'Members', group: { name: 'Members', members, disabled_members: ['Other.png', 'ghost.png'], chats: ['shared'], chat_id: 'shared', opaque: { keep: true } } });
        selectGroup('Members', 'shared');
        const file = path.join(session.directories.groups, 'Members.json'), before = fs.readFileSync(file);
        expect((await execute(`/member-${action} 3tail`)).pipe).toBe('');
        expect((await getGroup(session, 'Members')).group).toMatchObject({ members: expected, disabled_members: ['Other.png', 'ghost.png'], opaque: { keep: true } });
        if (members.every((avatar, index) => avatar === expected[index])) expect(fs.readFileSync(file)).toEqual(before);
        expect(emitted).toEqual([{ event: 'group_updated', args: [] }]);
    });

    test('member no-wrap and idempotent actions leave descriptor bytes unchanged but publish each valid action', async () => {
        for (const name of ['Aria', 'Bri', 'Cora']) await saveCharacter(session, { characterId: name, card: { name } });
        saveGroup(session, { groupId: 'Members', group: { name: 'Members', members: ['Aria.png', 'Bri.png', 'Cora.png'], disabled_members: ['Bri.png'], chats: ['shared'], chat_id: 'shared' } });
        selectGroup('Members', 'shared');
        const file = path.join(session.directories.groups, 'Members.json');
        const before = fs.readFileSync(file);
        for (const command of ['/member-disable Bri', '/member-enable Aria', '/member-up Aria', '/member-down Cora']) {
            expect((await execute(command)).pipe).toBe('');
            expect(fs.readFileSync(file)).toEqual(before);
        }
        expect(emitted).toEqual(Array.from({ length: 4 }, () => ({ event: 'group_updated', args: [] })));
    });

    test('member actions for missing cards or outside a group return empty without writes or events', async () => {
        saveGroup(session, { groupId: 'Members', group: { name: 'Members', members: ['ghost.png'], disabled_members: [], chats: ['shared'], chat_id: 'shared', opaque: { kept: true } } });
        selectGroup('Members', 'shared');
        const file = path.join(session.directories.groups, 'Members.json'), before = fs.readFileSync(file);
        for (const command of ['/member-enable 0', '/member-disable unknown', '/member-up ghost', '/member-down 8', '/member-add unknown', '/member-remove 0', '/member-remove unknown', '/member-add ""', '/member-remove ""']) expect((await execute(command)).pipe).toBe('');
        expect(fs.readFileSync(file)).toEqual(before);
        expect(emitted).toEqual([]);
        selectGroup(undefined, 'main');
        for (const command of ['/member-enable Aria', '/member-disable 0', '/member-up unknown', '/member-down 1', '/member-add Aria', '/member-remove 0']) expect((await execute(command)).pipe).toBe('');
        expect(fs.readFileSync(file)).toEqual(before);
        expect(emitted).toEqual([]);
        selectGroup('Missing', 'shared');
        for (const command of ['/member-add Aria', '/member-remove 0']) expect((await execute(command)).pipe).toBe('');
        expect(diagnostics).toEqual(expect.arrayContaining([expect.stringContaining('No character found'), expect.stringContaining('No argument provided'), 'No group member provided.', 'No group found for selected group ID.', expect.stringContaining('outside of a group chat')]));
        expect(fs.readFileSync(file)).toEqual(before);
        expect(emitted).toEqual([]);
    });

    test.each(['enable', 'disable', 'add', 'remove'].flatMap(action => ['active attached group chat', 'unresolved group chat_id', 'active chat shared by another group', 'selected detached chat'].map(mode => [action, mode])))('member %s descriptor edits fence %s admissions, including valid noops', async (action, mode) => {
        for (const characterId of ['Aria', 'Other']) await saveCharacter(session, { characterId, card: { name: characterId } });
        const selectedGroup = { name: 'Members', members: ['Aria.png'], disabled_members: ['Aria.png'], chats: mode === 'active chat shared by another group' ? ['shared'] : ['shared', 'attached'], chat_id: 'primary', opaque: { retained: true } };
        saveGroup(session, { groupId: 'Members', group: selectedGroup });
        if (mode === 'active chat shared by another group') saveGroup(session, { groupId: 'OtherGroup', group: { name: 'Other', members: [], chats: ['shared'], chat_id: 'shared' } });
        selectGroup('Members', mode === 'active attached group chat' ? 'attached' : mode === 'selected detached chat' ? 'detached' : 'primary');
        const file = path.join(session.directories.groups, 'Members.json'), before = fs.readFileSync(file);
        const chatId = mode === 'active attached group chat' ? 'attached' : mode === 'unresolved group chat_id' ? 'primary' : mode === 'selected detached chat' ? 'detached' : 'shared';
        const groupId = mode === 'active chat shared by another group' ? 'OtherGroup' : 'Members';
        const { record } = createGeneration({ handle: session.handle, directories: session.directories, clientRequestId: `member-admission-${mode.replaceAll(' ', '-')}`, characterId: groupId, targetKind: 'group', chatId, type: 'normal' });
        try {
            expect(beginGeneration(record)).toBe(true);
            if (mode === 'unresolved group chat_id') { fail(record, 'unknown', 'Unresolved group member test fixture.'); endGeneration(record); }
            await expect(execute(`/member-${action} ${action === 'add' ? 'Other' : 'Aria'}`)).rejects.toThrow(/active|unresolved|generation/i);
            expect(fs.readFileSync(file)).toEqual(before);
            expect(emitted).toEqual([]);
        } finally { fail(record, 'test_cleanup', 'Group member admission test finished.'); endGeneration(record); }
    });

    test.each(['disable', 'add', 'remove'].flatMap(action => ['owner', 'cancel', 'revision', 'session', 'selection'].map(mode => [action, mode])))('member %s publication fences %s changes after the asynchronous group read', async (action, mode) => {
        for (const characterId of ['Aria', 'Other']) await saveCharacter(session, { characterId, card: { name: characterId } });
        const initial = saveGroup(session, { groupId: 'Members', group: { name: 'Members', members: ['Aria.png'], disabled_members: [], chats: ['shared'], chat_id: 'shared', opaque: { preserved: true } } });
        selectGroup('Members', 'shared');
        const file = path.join(session.directories.groups, 'Members.json'), before = fs.readFileSync(file);
        const controller = new SlashCommandAbortController();
        let callbackPromise;
        const ownership = jest.spyOn(host, 'assertActive').mockImplementation(() => { if (!active) throw Error('owner lost'); });
        const command = `member-${action}`, target = action === 'add' ? 'Other' : 'Aria';
        const callback = registry.commands[command].callback;
        registry.commands[command].callback = (...args) => {
            callbackPromise = callback(...args);
            if (mode === 'owner') active = false;
            if (mode === 'cancel') controller.abort('Cancel member update.', true);
            if (mode === 'session') session = { ...session };
            if (mode === 'selection') selection.chatId = 'newer';
            if (mode === 'revision') {
                const current = JSON.parse(fs.readFileSync(file, 'utf8'));
                saveGroup(session, { groupId: 'Members', group: { ...current, opaque: { concurrent: true } }, create: false, expectedRevision: initial.revision });
            }
            return callbackPromise;
        };
        let result, error;
        try {
            try { result = await executeNativeSlash(`/${command} ${target} | /setglobalvar key=after-member yes`, { registry, assertActive: host.assertActive, abortController: controller }); }
            catch (caught) { error = caught; }
            await callbackPromise?.catch(() => {});
        } finally {
            ownership.mockRestore();
            registry.commands[command].callback = callback;
            if (mode === 'owner') active = true;
        }
        if (mode === 'cancel') expect(result).toMatchObject({ isAborted: true });
        else if (mode === 'owner') expect(error?.message).toMatch(/owner lost/);
        else expect(error?.message).toMatch(mode === 'session' || mode === 'selection' ? /owner|selection|session/i : /changed|revision|conflict/i);
        const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (mode === 'revision') expect(saved.opaque).toEqual({ concurrent: true });
        else expect(fs.readFileSync(file)).toEqual(before);
        expect(emitted).toEqual([]);
        expect(variables.get({ type: 'global' })).not.toHaveProperty('after-member');
    });

    test.each(['disable', 'remove'])('member %s group_updated failure keeps the published descriptor and aborts the next slash command', async action => {
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria' } });
        saveGroup(session, { groupId: 'Members', group: { name: 'Members', members: ['Aria.png'], disabled_members: [], chats: ['shared'], chat_id: 'shared', opaque: 'kept' } });
        selectGroup('Members', 'shared');
        const file = path.join(session.directories.groups, 'Members.json');
        host.emit = async (event, args) => {
            expect(event).toBe('group_updated');
            expect(args).toEqual([]);
            expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toMatchObject(action === 'remove' ? { members: [], disabled_members: [] } : { members: ['Aria.png'], disabled_members: ['Aria.png'] });
            throw Error('group listener failed');
        };
        await expect(execute(`/member-${action} Aria | /member-add Aria | /setglobalvar key=after-member yes`)).rejects.toThrow('group listener failed');
        expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toMatchObject({ ...(action === 'remove' ? { members: [], disabled_members: [] } : { members: ['Aria.png'], disabled_members: ['Aria.png'] }), opaque: 'kept' });
        expect(variables.get({ type: 'global' })).not.toHaveProperty('after-member');
    });

    test.each(['add', 'remove'])('member %s verifies expectedRevision at publication even after the final descriptor read', async action => {
        for (const characterId of ['Aria', 'Other']) await saveCharacter(session, { characterId, card: { name: characterId } });
        const initial = saveGroup(session, { groupId: 'Members', group: { name: 'Members', members: ['Aria.png'], disabled_members: [], chats: [], chat_id: '', opaque: { original: true } } });
        selectGroup('Members');
        const file = path.join(session.directories.groups, 'Members.json');
        let concurrent;
        host.publishNativeEffect = publish => {
            saveGroup(session, { groupId: 'Members', group: { ...initial.group, opaque: { concurrent: true } }, expectedRevision: initial.revision, create: false });
            concurrent = fs.readFileSync(file);
            publish();
        };
        await expect(execute(`/member-${action} ${action === 'add' ? 'Other' : 'Aria'} | /setglobalvar key=after-member yes`)).rejects.toThrow(/changed|revision|conflict/i);
        expect(fs.readFileSync(file)).toEqual(concurrent);
        expect(emitted).toEqual([]);
        expect(variables.get({ type: 'global' })).not.toHaveProperty('after-member');
    });

    test.each(['add', 'remove'])('member %s never rebinds a character name when the catalog changes across awaited lookup', async action => {
        const first = await saveCharacter(session, { characterId: 'Aria', card: { name: 'Echo' } });
        const second = await saveCharacter(session, { characterId: 'Other', card: { name: 'Different' } });
        const firstFile = path.join(session.directories.characters, 'Aria.png'), secondFile = path.join(session.directories.characters, 'Other.png');
        const beforeFirst = fs.readFileSync(firstFile), beforeSecond = fs.readFileSync(secondFile);
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Renamed' }, expectedRevision: first.revision, create: false });
        await saveCharacter(session, { characterId: 'Other', card: { name: 'Echo' }, expectedRevision: second.revision, create: false });
        const newerFirst = fs.readFileSync(firstFile), newerSecond = fs.readFileSync(secondFile);
        fs.writeFileSync(firstFile, beforeFirst); fs.writeFileSync(secondFile, beforeSecond);
        saveGroup(session, { groupId: 'Members', group: { name: 'Members', members: action === 'remove' ? ['Aria.png', 'Other.png'] : [], disabled_members: [], chats: [], chat_id: '' } });
        selectGroup('Members');
        const file = path.join(session.directories.groups, 'Members.json'), before = fs.readFileSync(file);
        const read = fs.readFileSync;
        let scheduled = false;
        const spy = jest.spyOn(fs, 'readFileSync').mockImplementation((target, ...args) => {
            const value = read(target, ...args);
            if (target === firstFile && !scheduled) {
                scheduled = true;
                queueMicrotask(() => { fs.writeFileSync(firstFile, newerFirst); fs.writeFileSync(secondFile, newerSecond); });
            }
            return value;
        });
        try { await expect(execute(`/member-${action} Echo | /setglobalvar key=after-member yes`)).rejects.toThrow(/Character changed/); }
        finally { spy.mockRestore(); }
        expect(scheduled).toBe(true);
        expect(fs.readFileSync(file)).toEqual(before);
        expect(fs.readFileSync(firstFile)).toEqual(newerFirst);
        expect(fs.readFileSync(secondFile)).toEqual(newerSecond);
        expect(emitted).toEqual([]);
        expect(variables.get({ type: 'global' })).not.toHaveProperty('after-member');
    });

    test('member-add lookup composes root ownership with the caller cancellation guard', async () => {
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria' } });
        saveGroup(session, { groupId: 'Members', group: { name: 'Members', members: [], disabled_members: [], chats: [], chat_id: '' } });
        selectGroup('Members');
        const file = path.join(session.directories.groups, 'Members.json'), before = fs.readFileSync(file);
        let cancelled = false;
        const pending = runNativeGroupMemberAction({ host, session, groupId: 'Members', chatId: undefined, action: 'add', search: 'Aria', assertActive: () => { if (cancelled) throw Error('caller cancelled'); } });
        cancelled = true;
        await expect(pending).rejects.toThrow('caller cancelled');
        expect(fs.readFileSync(file)).toEqual(before);
        expect(emitted).toEqual([]);
    });
    test.each([undefined, 'false', 'true'])('char-delete preserves chats unless explicitly authorized (%s) and emits committed source events', async flag => {
        await saveCharacter(session, { characterId: 'Aria', card: { spec: 'chara_card_v3', spec_version: '3.0', data: { name: 'Aria', description: 'Deleted snapshot' }, opaque: 'keep' } });
        createChat(session, 'Aria', 'z-last', 'Other', 'Aria');
        const transcript = fs.readFileSync(resolveChatPath(session, 'Aria', 'main'));
        const settings = readSettings(session.directories); settings.tag_map = { 'Aria.png': ['removed'], 'Other.png': ['kept'] }; writeSettings(session.directories, settings);
        host.flushSettings = async () => {
            const latest = readSettings(session.directories); latest.concurrent = 'preserved'; writeSettings(session.directories, latest);
        };
        const emit = host.emit;
        host.emit = async (event, args) => {
            expect(fs.existsSync(path.join(session.directories.characters, 'Aria.png'))).toBe(false);
            expect(readSettings(session.directories).tag_map).toEqual({ 'Other.png': ['kept'] });
            await emit(event, args);
        };
        expect((await execute('/char-delete silent=on' + (flag === undefined ? '' : ` deleteChats=${flag}`))).pipe).toBe('true');
        expect(fs.existsSync(resolveChatPath(session, 'Aria', 'main'))).toBe(flag !== 'true');
        if (flag !== 'true') expect(fs.readFileSync(resolveChatPath(session, 'Aria', 'main'))).toEqual(transcript);
        expect(emitted).toEqual([
            ...(flag === 'true' ? [{ event: 'chat_deleted', args: ['z-last'] }, { event: 'chat_deleted', args: ['main'] }] : []),
            { event: 'characterDeleted', args: [{ id: 0, character: expect.objectContaining({ avatar: 'Aria.png', name: 'Aria', description: 'Deleted snapshot', chat: 'main', opaque: 'keep', data: expect.objectContaining({ name: 'Aria' }) }) }] },
        ]);
        expect(readSettings(session.directories)).toMatchObject({ concurrent: 'preserved', oai_settings: settings.oai_settings });
        expect(selection).toEqual({ characterId: 'Aria', chatId: 'main', presetName: 'Preset' });
        expect((await execute('/char-delete silent=true')).pipe).toBe('false');
        expect(emitted).toHaveLength(flag === 'true' ? 3 : 1);
    });

    test('char-delete resolves selected names, explicit avatars and literal current without changing selection', async () => {
        for (const [characterId, name] of [['Aria', 'Echo'], ['Other', 'Echo'], ['current', 'current']]) await saveCharacter(session, { characterId, card: { name } });
        expect((await execute('/char-delete char=echo silent=true')).pipe).toBe('true');
        expect(fs.existsSync(path.join(session.directories.characters, 'Other.png'))).toBe(true);
        expect((await execute('/char-delete char=Other.png silent=true')).pipe).toBe('true');
        expect((await execute('/char-delete char=current silent=true')).pipe).toBe('true');
        expect(emitted.map(entry => entry.args[0].character.avatar)).toEqual(['Aria.png', 'Other.png', 'current.png']);
        expect((await execute('/char-delete char=Missing')).pipe).toBe('false');
        selection = {};
        registry = new SlashCommandRegistry(); registerNativeSlashCommands(registry, host, { ...resources, getVariables: variables.get, replaceVariables: variables.replace });
        expect((await execute('/char-delete')).pipe).toBe('false');
    });

    test.each(['', 'silent=false', 'char={: /incglobalvar forbidden :}', 'silent={: /incglobalvar forbidden :}', 'silent=true deleteChats={: /incglobalvar forbidden :}'])('char-delete rejects disconnected confirmation or non-text arguments (%s) without effects', async args => {
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria' } });
        const file = path.join(session.directories.characters, 'Aria.png'), before = fs.readFileSync(file);
        const transcript = fs.readFileSync(resolveChatPath(session, 'Aria', 'main'));
        await expect(execute(`/char-delete ${args} | /setglobalvar key=after-delete yes`)).rejects.toMatchObject({ message: expect.stringMatching(/connected native display|must be text/) });
        expect(fs.readFileSync(file)).toEqual(before);
        expect(fs.readFileSync(resolveChatPath(session, 'Aria', 'main'))).toEqual(transcript);
        expect(emitted).toEqual([]);
        expect(variables.get({ type: 'global' })).not.toHaveProperty('forbidden');
        expect(variables.get({ type: 'global' })).not.toHaveProperty('after-delete');
    });

    test.each(['cancel', 'delete', 'rename', 'avatar', 'transcript'])('persona-delete checks the inspected target across confirmation (%s)', async mode => {
        const id = (await execute('/persona-create name="<b>Reader</b>" select=false')).pipe;
        const avatar = path.join(session.directories.avatars, id);
        const surface = await buttonsSurface();
        const pending = execute(`/persona-delete persona=${id}`);
        const command = await buttonsDelivery(surface);
        expect(command.html).toContain('&lt;b&gt;Reader&lt;/b&gt;');
        expect(command.html).toContain(id);
        if (mode === 'rename') await execute(`/persona-update persona=${id} name=Other`);
        if (mode === 'avatar') fs.appendFileSync(avatar, 'changed');
        if (mode === 'transcript') fs.appendFileSync(resolveChatPath(session, 'Aria', 'main'), '\n{"mes":"new"}');
        const ack = ackNativeDisplaySurface(session, { ...surface, commandId: command.id, ok: true, result: { closed: true, choice: mode === 'cancel' ? 0 : 1 } });
        if (mode === 'transcript') {
            await Promise.all([expect(ack).rejects.toMatchObject({ status: 409 }), expect(pending).rejects.toThrow(/outcome is unknown/)]);
        } else {
            await ack;
            if (mode === 'delete' || mode === 'cancel') expect((await pending).pipe).toBe(String(mode === 'delete'));
            else await expect(pending).rejects.toThrow(/changed/);
        }
        expect(fs.existsSync(avatar)).toBe(mode !== 'delete');
    });

    test.each([1, 0, null])('persona-sync awaits exact native confirmation before updating history (choice=%s)', async choice => {
        const file = resolveChatPath(session, 'Aria', 'main');
        const original = [JSON.parse(fs.readFileSync(file, 'utf8').split('\n')[0]),
            { name: 'Past', is_user: true, mes: 'Retained {{user}}', extra: { keep: 7 } },
            { name: 'Past', is_user: false, mes: 'Retained assistant' },
        ];
        writeChat(file, original);
        const settings = readSettings(session.directories);
        Object.assign(settings, { username: '<b>Reader</b> & {{user}}', user_avatar: 'reader.png' });
        writeSettings(session.directories, settings);
        const before = fs.readFileSync(file), surface = await buttonsSurface();
        const pending = execute('/persona-sync quiet=false | /pass retained:{{pipe}}');
        const command = await buttonsDelivery(surface);
        expect(command).toMatchObject({ action: 'showDialog', dialog: { okButton: 'OK', cancelButton: 'Cancel' } });
        expect(command.html).toContain('All user-sent messages in this chat will be attributed to &lt;b&gt;Reader&lt;/b&gt; &amp; {{user}}.');
        expect(command.html).not.toContain('<b>');
        expect(fs.readFileSync(file)).toEqual(before);
        expect(emitted).toEqual([]);
        const ack = { ...surface, commandId: command.id, ok: true, result: { closed: true, choice } };
        await ackNativeDisplaySurface(session, ack);
        expect((await pending).pipe).toBe('retained:');
        const expected = structuredClone(original);
        if (choice === 1) Object.assign(expected[1], { name: settings.username, force_avatar: '/thumbnail?type=persona&file=reader.png' });
        expect(fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse)).toEqual(expected);
        expect(emitted).toEqual(choice === 1 ? [{ event: 'chat_id_changed', args: ['main'] }] : []);
        // Repeated native receipts cannot repeat the committed event or transcript update.
        await ackNativeDisplaySurface(session, ack);
        expect(emitted).toHaveLength(choice === 1 ? 1 : 0);
        expect(readSettings(session.directories)).toEqual(settings);
    });

    test.each([
        ['', 'User-sent messages with name "<b>Past</b>" will be attributed to Reader.'],
        ['0', 'User-sent messages with name "<b>Past</b>" in the specified range will be attributed to Reader.'],
    ])('persona-sync confirmation describes the filtered target and source range (%s)', async (range, text) => {
        const file = resolveChatPath(session, 'Aria', 'main');
        const header = JSON.parse(fs.readFileSync(file, 'utf8').split('\n')[0]);
        writeChat(file, [header, { name: '<b>Past</b>', is_user: true, mes: 'First' }, { name: 'Other', is_user: true, mes: 'Second' }]);
        const surface = await buttonsSurface();
        const pending = execute(`/sync quiet=off from="<b>Past</b>" ${range}`);
        const command = await buttonsDelivery(surface);
        expect(command.html).toContain(text.replaceAll('<', '&lt;').replaceAll('>', '&gt;'));
        await ackNativeDisplaySurface(session, { ...surface, commandId: command.id, ok: true, result: { closed: true, choice: 1 } });
        await pending;
        const rows = fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
        expect(rows[1]).toMatchObject({ name: 'Reader', mes: 'First' });
        expect(rows[2]).toEqual({ name: 'Other', is_user: true, mes: 'Second' });
    });

    test('persona-sync confirmation describes an unfiltered range', async () => {
        const file = resolveChatPath(session, 'Aria', 'main');
        const rows = fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
        writeChat(file, [...rows, { name: 'Past', is_user: true, mes: 'Second' }]);
        const current = await buttonsSurface(), pending = execute('/sync quiet=0 1');
        const command = await buttonsDelivery(current);
        expect(command.html).toContain('User-sent messages in the specified range will be attributed to Reader.');
        await ackNativeDisplaySurface(session, { ...current, commandId: command.id, ok: true, result: { closed: true, choice: 1 } });
        await pending;
        expect(fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse).at(-1)).toMatchObject({ name: 'Reader', mes: 'Second' });
    });

    test.each(['owner', 'selection', 'cancel', 'transcript', 'admission', 'name', 'avatar', 'disconnect'])('persona-sync confirmation fences %s while the dialog is open', async mode => {
        const file = resolveChatPath(session, 'Aria', 'main');
        const rows = fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
        writeChat(file, [...rows, { name: 'Past', is_user: true, mes: 'Keep' }]);
        const before = fs.readFileSync(file), surface = await buttonsSurface(), controller = new SlashCommandAbortController();
        let record, newer;
        const pending = executeNativeSlash('/sync quiet=false | /setglobalvar key=after-sync forbidden', { registry, assertActive: host.assertActive, abortController: controller })
            .then(result => ({ result }), error => ({ error }));
        const command = await buttonsDelivery(surface);
        if (mode === 'owner') active = false;
        if (mode === 'selection') selection.chatId = 'other';
        if (mode === 'cancel') controller.abort('Cancelled at Persona confirmation.', true);
        if (mode === 'transcript') {
            writeChat(file, [...rows, { name: 'Newer author', is_user: true, mes: 'Newer text' }]);
            newer = fs.readFileSync(file);
        }
        if (mode === 'admission') ({ record } = createGeneration({ handle: session.handle, directories: session.directories, clientRequestId: 'confirmation-blocks-sync', characterId: 'Aria', chatId: 'main', type: 'normal' }));
        if (mode === 'name' || mode === 'avatar') {
            const settings = readSettings(session.directories);
            settings[mode === 'name' ? 'username' : 'user_avatar'] = 'Newer identity';
            writeSettings(session.directories, settings);
        }
        if (mode === 'disconnect') closeNativeDisplaySurface(session, { surfaceId: surface.surfaceId });
        try {
            const ack = ackNativeDisplaySurface(session, { ...surface, commandId: command.id, ok: true, result: { closed: true, choice: 1 } });
            if (['owner', 'selection', 'cancel', 'disconnect', 'transcript'].includes(mode)) await expect(ack).rejects.toBeDefined();
            else await ack;
            if (mode === 'transcript') closeNativeDisplaySurface(session, { surfaceId: surface.surfaceId });
            const outcome = await pending;
            if (mode === 'cancel') expect(outcome.result?.isAborted).toBe(true);
            else expect(outcome.error).toBeDefined();
        } finally {
            if (record) { fail(record, 'test_cleanup', 'Persona confirmation finished.'); endGeneration(record); }
            active = true;
        }
        expect(fs.readFileSync(file)).toEqual(newer ?? before);
        expect(emitted).toEqual([]);
        expect(variables.get({ type: 'global' })).not.toHaveProperty('after-sync');
    });

    test('persona-sync cannot borrow a native display for isolated browser confirmation', async () => {
        const file = resolveChatPath(session, 'Aria', 'main'), before = fs.readFileSync(file);
        const surface = await buttonsSurface(), isolated = new SlashCommandRegistry();
        registerNativeSlashCommands(isolated, host, { ...resources, ...createNativeChatApi(host), getVariables: variables.get, replaceVariables: variables.replace }, { nativeComposer: false });
        await expect(executeNativeSlash('/sync quiet=false', { registry: isolated, assertActive: host.assertActive })).rejects.toThrow('isolated browser realm');
        expect((await pollNativeDisplaySurface(session, surface)).commands).toEqual([]);
        expect(fs.readFileSync(file)).toEqual(before);
        expect(emitted).toEqual([]);
    });

    test.each([false, true].flatMap(deleteChats => [1, 0, null].map(choice => [deleteChats, choice])))('char-delete awaits exact confirmation (deleteChats=%s choice=%s)', async (deleteChats, choice) => {
        const name = '<b>Aria</b> & {{user}}';
        await saveCharacter(session, { characterId: 'Aria', card: { name } });
        const file = path.join(session.directories.characters, 'Aria.png'), before = fs.readFileSync(file);
        const chat = resolveChatPath(session, 'Aria', 'main'), transcript = fs.readFileSync(chat);
        const settingsBefore = readSettings(session.directories);
        const surface = await buttonsSurface();
        const pending = execute(`/char-delete deleteChats=${deleteChats} | /pass deleted:{{pipe}}`);
        const command = await buttonsDelivery(surface);
        expect(command).toMatchObject({ action: 'showDialog', dialog: { okButton: 'Delete', cancelButton: 'Cancel' } });
        expect(command.html).toContain('&lt;b&gt;Aria&lt;/b&gt; &amp; {{user}}');
        expect(command.html.includes('and all associated chats')).toBe(deleteChats);
        expect(command.html).not.toContain('<b>');
        expect(fs.readFileSync(file)).toEqual(before);
        expect(fs.readFileSync(chat)).toEqual(transcript);
        expect(readSettings(session.directories)).toEqual(settingsBefore);
        expect(emitted).toEqual([]);
        const ack = { ...surface, commandId: command.id, ok: true, result: { closed: true, choice } };
        await ackNativeDisplaySurface(session, ack);
        expect((await pending).pipe).toBe(`deleted:${choice === 1}`);
        if (choice === 1) {
            expect(fs.existsSync(file)).toBe(false);
            expect(fs.existsSync(chat)).toBe(!deleteChats);
            expect(emitted.at(-1)).toMatchObject({ event: 'characterDeleted', args: [{ character: { name } }] });
        } else {
            expect(fs.readFileSync(file)).toEqual(before);
            expect(fs.readFileSync(chat)).toEqual(transcript);
            expect(readSettings(session.directories)).toEqual(settingsBefore);
            expect(emitted).toEqual([]);
        }
    });

    test.each(['owner', 'selection', 'cancel', 'revision', 'admission', 'disconnect'])('char-delete confirmation fences %s while the dialog is open', async mode => {
        const original = await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria' } });
        const file = path.join(session.directories.characters, 'Aria.png'), before = fs.readFileSync(file);
        const chat = resolveChatPath(session, 'Aria', 'main'), transcript = fs.readFileSync(chat);
        const surface = await buttonsSurface(), controller = new SlashCommandAbortController();
        let record, newer;
        const pending = executeNativeSlash('/char-delete deleteChats=true | /setglobalvar key=after-delete forbidden', { registry, assertActive: host.assertActive, abortController: controller })
            .then(result => ({ result }), error => ({ error }));
        const command = await buttonsDelivery(surface);
        if (mode === 'owner') active = false;
        if (mode === 'selection') selection.chatId = 'other';
        if (mode === 'cancel') controller.abort('Cancelled at confirmation.', true);
        if (mode === 'revision') {
            await saveCharacter(session, { characterId: 'Aria', card: { name: 'Newer' }, create: false, expectedRevision: original.revision });
            newer = fs.readFileSync(file);
        }
        if (mode === 'admission') ({ record } = createGeneration({ handle: session.handle, directories: session.directories, clientRequestId: 'confirmation-blocks-delete', characterId: 'Aria', chatId: 'main', type: 'normal' }));
        if (mode === 'disconnect') closeNativeDisplaySurface(session, { surfaceId: surface.surfaceId });
        try {
            const ack = ackNativeDisplaySurface(session, { ...surface, commandId: command.id, ok: true, result: { closed: true, choice: 1 } });
            if (['owner', 'selection', 'cancel', 'disconnect'].includes(mode)) await expect(ack).rejects.toBeDefined();
            else await ack;
            const outcome = await pending;
            if (mode === 'cancel') expect(outcome.result?.isAborted).toBe(true);
            else expect(outcome.error).toBeDefined();
        } finally {
            if (record) { fail(record, 'test_cleanup', 'Confirmation finished.'); endGeneration(record); }
            active = true;
        }
        expect(fs.readFileSync(file)).toEqual(newer ?? before);
        expect(fs.readFileSync(chat)).toEqual(transcript);
        expect(emitted).toEqual([]);
        expect(variables.get({ type: 'global' })).not.toHaveProperty('after-delete');
    });

    test('char-delete cannot borrow a native display for isolated browser confirmation', async () => {
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria' } });
        const file = path.join(session.directories.characters, 'Aria.png'), before = fs.readFileSync(file);
        const surface = await buttonsSurface(), isolated = new SlashCommandRegistry();
        registerNativeSlashCommands(isolated, host, { ...resources, ...createNativeChatApi(host), getVariables: variables.get, replaceVariables: variables.replace }, { nativeComposer: false });
        await expect(executeNativeSlash('/char-delete', { registry: isolated, assertActive: host.assertActive })).rejects.toThrow('isolated browser realm');
        expect((await pollNativeDisplaySurface(session, surface)).commands).toEqual([]);
        expect(fs.readFileSync(file)).toEqual(before);
        expect(emitted).toEqual([]);
    });

    test.each(['owner', 'selection', 'cancel', 'revision', 'admission', 'flush failure'])('char-delete fences %s after asynchronous inspection', async mode => {
        const original = await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria' } });
        const file = path.join(session.directories.characters, 'Aria.png'), before = fs.readFileSync(file);
        const transcript = fs.readFileSync(resolveChatPath(session, 'Aria', 'main'));
        const controller = new SlashCommandAbortController();
        let record, callbackPromise, newer;
        host.flushSettings = async () => {
            if (mode === 'owner') active = false;
            if (mode === 'selection') selection.chatId = 'other';
            if (mode === 'cancel') controller.abort('Cancel deletion.', true);
            if (mode === 'revision') {
                await saveCharacter(session, { characterId: 'Aria', card: { name: 'External newer' }, create: false, expectedRevision: original.revision });
                newer = fs.readFileSync(file);
            }
            if (mode === 'admission') ({ record } = createGeneration({ handle: session.handle, directories: session.directories, clientRequestId: 'block-card-delete', characterId: 'Aria', chatId: 'main', type: 'normal' }));
            if (mode === 'flush failure') throw Error('Queued settings failed');
        };
        const callback = registry.commands['char-delete'].callback;
        registry.commands['char-delete'].callback = (...args) => { callbackPromise = callback(...args); return callbackPromise; };
        let result, error;
        try {
            try { result = await executeNativeSlash('/char-delete silent=true deleteChats=true | /setglobalvar key=after-delete yes', { registry, assertActive: host.assertActive, abortController: controller }); }
            catch (caught) { error = caught; }
            await callbackPromise?.catch(() => {});
        } finally { if (record) { fail(record, 'test_cleanup', 'Deletion test finished.'); endGeneration(record); } }
        if (mode === 'cancel') { expect(error).toBeUndefined(); expect(result.isAborted).toBe(true); }
        else expect(error?.message).toMatch(mode === 'owner' ? /owner lost/ : mode === 'selection' ? /selection changed/ : mode === 'admission' ? /generation/i : mode === 'flush failure' ? /Queued settings failed/ : /Character changed/);
        expect(fs.readFileSync(file)).toEqual(newer ?? before);
        expect(fs.readFileSync(resolveChatPath(session, 'Aria', 'main'))).toEqual(transcript);
        expect(emitted).toEqual([]);
        active = true;
        expect(variables.get({ type: 'global' })).not.toHaveProperty('after-delete');
    });

    test('char-delete reports partial filesystem deletion as unknown without success events or later effects', async () => {
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria' } });
        const file = path.join(session.directories.characters, 'Aria.png'), before = fs.readFileSync(file);
        const unlink = fs.unlinkSync;
        fs.unlinkSync = target => { if (path.resolve(String(target)) === path.resolve(file)) throw Error('Denied card unlink'); return unlink(target); };
        try { await expect(execute('/char-delete silent=true deleteChats=true | /setglobalvar key=after-delete yes')).rejects.toMatchObject({ message: expect.stringContaining('Character or chat deletion could not be confirmed') }); }
        finally { fs.unlinkSync = unlink; }
        expect(fs.readFileSync(file)).toEqual(before);
        expect(fs.existsSync(resolveChatPath(session, 'Aria', 'main'))).toBe(false);
        expect(emitted).toEqual([]);
        expect(variables.get({ type: 'global' })).not.toHaveProperty('after-delete');
    });

    test('char-delete rejects a different card published between lookup and inspection', async () => {
        const original = await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria' } });
        const file = path.join(session.directories.characters, 'Aria.png'), before = fs.readFileSync(file);
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Replacement' }, create: false, expectedRevision: original.revision });
        const newer = fs.readFileSync(file); fs.writeFileSync(file, before);
        const read = fs.readFileSync;
        let reads = 0;
        fs.readFileSync = (target, ...args) => {
            const value = read(target, ...args);
            if (path.resolve(String(target)) === path.resolve(file) && ++reads === 1) queueMicrotask(() => fs.writeFileSync(file, newer));
            return value;
        };
        try { await expect(execute('/char-delete silent=true')).rejects.toMatchObject({ message: expect.stringContaining('Character changed') }); }
        finally { fs.readFileSync = read; }
        expect(fs.readFileSync(file)).toEqual(newer);
        expect(fs.existsSync(resolveChatPath(session, 'Aria', 'main'))).toBe(true);
        expect(emitted).toEqual([]);
    });

    test('char-delete reports failed account tag publication as unknown after card removal', async () => {
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria' } });
        const settings = readSettings(session.directories); settings.tag_map = { 'Aria.png': ['old'] }; writeSettings(session.directories, settings);
        const settingsPath = path.join(session.directories.root, 'settings.json'), before = fs.readFileSync(settingsPath);
        const rename = fs.renameSync;
        fs.renameSync = (from, to) => { if (path.resolve(String(to)) === path.resolve(settingsPath)) throw Error('Settings publication denied'); return rename(from, to); };
        try { await expect(execute('/char-delete silent=true | /setglobalvar key=after-delete yes')).rejects.toMatchObject({ message: expect.stringContaining('Character was deleted but account tag cleanup could not be confirmed') }); }
        finally { fs.renameSync = rename; }
        expect(fs.existsSync(path.join(session.directories.characters, 'Aria.png'))).toBe(false);
        expect(fs.readFileSync(settingsPath)).toEqual(before);
        expect(emitted).toEqual([]);
        expect(variables.get({ type: 'global' })).not.toHaveProperty('after-delete');
    });

    test.each(['owner', 'cancel', 'failure'])('char-delete retains committed deletion when the first chat event causes %s', async mode => {
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria' } });
        createChat(session, 'Aria', 'z-last', 'Last', 'Aria');
        const controller = new SlashCommandAbortController(), emit = host.emit;
        host.emit = async (event, args) => {
            await emit(event, args);
            if (mode === 'owner') active = false;
            if (mode === 'cancel') controller.abort('Cancel after deletion.', true);
            if (mode === 'failure') throw Error('Deletion listener failed');
        };
        const pending = executeNativeSlash('/char-delete silent=true deleteChats=true | /setglobalvar key=after-delete yes', { registry, assertActive: host.assertActive, abortController: controller });
        if (mode === 'cancel') expect(await pending).toMatchObject({ isAborted: true });
        else await expect(pending).rejects.toMatchObject({ message: expect.stringMatching(/owner lost|Deletion listener failed/) });
        expect(fs.existsSync(path.join(session.directories.characters, 'Aria.png'))).toBe(false);
        expect(fs.existsSync(resolveChatPath(session, 'Aria', 'main'))).toBe(false);
        expect(emitted).toEqual([{ event: 'chat_deleted', args: ['z-last'] }]);
        active = true;
        expect(variables.get({ type: 'global' })).not.toHaveProperty('after-delete');
    });

    test('char-create maps source V2 defaults and fields without selecting or changing settings or chats', async () => {
        const transcript = fs.readFileSync(resolveChatPath(session, 'Aria', 'main'));
        const settings = fs.readFileSync(path.join(session.directories.root, 'settings.json'));
        expect((await execute('/char-create name="  New/ Reader  " select=false description=Description firstMessage=Greeting personality=Patient scenario=Scene messageExamples=Examples creatorNotes=Notes systemPrompt=System postHistoryInstructions=PHI creator=Author characterVersion=Next tags=" one, ,two,one " favorite=on talkativeness=0 depthPrompt=Deep depthPromptDepth=3.9 depthPromptRole=assistant')).pipe).toBe('New Reader.png');
        const saved = await readCharacter(session, 'New Reader');
        expect(saved.raw).toMatchObject({ spec: 'chara_card_v2', spec_version: '2.0', name: 'New Reader', creatorcomment: 'Notes', avatar: 'none', fav: true, talkativeness: '0',
            data: { name: 'New Reader', description: 'Description', first_mes: 'Greeting', personality: 'Patient', scenario: 'Scene', mes_example: 'Examples', creator_notes: 'Notes', system_prompt: 'System', post_history_instructions: 'PHI', creator: 'Author', character_version: 'Next', tags: ['one', 'two', 'one'], alternate_greetings: [], extensions: { world: '', fav: true, talkativeness: '0', depth_prompt: { prompt: 'Deep', depth: 3.9, role: 'assistant' } } } });
        expect((await execute('/char-create name=Default select=off')).pipe).toBe('Default.png');
        expect((await readCharacter(session, 'Default')).raw.data).toMatchObject({ description: '', first_mes: '', tags: [], alternate_greetings: [], extensions: { talkativeness: '0.5', fav: false, world: '', depth_prompt: { prompt: '', depth: 4, role: 'system' } } });
        expect(selection).toEqual({ characterId: 'Aria', chatId: 'main', presetName: 'Preset' });
        expect(fs.readFileSync(resolveChatPath(session, 'Aria', 'main'))).toEqual(transcript);
        expect(fs.readFileSync(path.join(session.directories.root, 'settings.json'))).toEqual(settings);
        expect(emitted).toEqual([]);
    });

    test('char-create uses source unseparated suffixes and never overwrites an existing card', async () => {
        for (const characterId of ['Aria', 'Aria1']) await saveCharacter(session, { characterId, card: { name: characterId, description: 'Keep original' } });
        const before = fs.readFileSync(path.join(session.directories.characters, 'Aria.png'));
        expect((await execute('/char-create name=Aria select=0 description=New')).pipe).toBe('Aria2.png');
        expect((await readCharacter(session, 'Aria2')).data.description).toBe('New');
        expect(fs.readFileSync(path.join(session.directories.characters, 'Aria.png'))).toEqual(before);
        expect((await readCharacter(session, 'Aria1')).data.description).toBe('Keep original');
    });

    test.each(['', 'select=true', 'select=invalid', 'name={: /incglobalvar forbidden :} select=false', 'select={: /incglobalvar forbidden :}', 'select=false avatar={: /incglobalvar forbidden :}', 'select=false depthPrompt={: /incglobalvar forbidden :}'])('char-create rejects unbound selection or non-text arguments (%s) before all effects', async argumentsText => {
        await expect(execute('/char-create name=Created ' + argumentsText + ' | /setglobalvar key=after-create yes')).rejects.toThrow();
        expect(fs.readdirSync(session.directories.characters)).toEqual([]);
        expect(variables.get({ type: 'global' })).not.toHaveProperty('forbidden');
        expect(variables.get({ type: 'global' })).not.toHaveProperty('after-create');
        expect(emitted).toEqual([]);
    });

    test.each(['', 'name=""', 'name="   "'])('char-create missing names diagnose an empty result without creating a card (%s)', async argument => {
        expect((await execute('/char-create select=false ' + argument)).pipe).toBe('');
        expect(fs.readdirSync(session.directories.characters)).toEqual([]);
        expect(diagnostics).toContain('Character name is required.');
    });

    test.each(['prompt', 'characters/Source.png', 'https://external.invalid/image.png', 'data:image/png;base64,AA==', 'assets/image.png', 'backgrounds/image.png', 'characters/../Source.png', 'User Avatars/unregistered.png'])('char-create rejects unsafe or unbound avatar %s before publishing even a default card', async avatar => {
        await expect(execute(`/char-create name=Created select=false avatar="${avatar}"` + (avatar === 'characters/Source.png' ? '' : ' avatarPromptResize=false'))).rejects.toThrow();
        expect(fs.readdirSync(session.directories.characters)).toEqual([]);
    });

    test.each(['image/png', 'image/jpeg', 'image/webp'])('char-create converts an inline %s avatar without substituting a default', async mime => {
        const source = new Jimp({ width: 17, height: 12, color: 0xe43322ff });
        const avatar = 'data:' + mime + ';base64,' + (await source.getBuffer(mime)).toString('base64');
        expect((await execute('/char-create name=Inline select=false avatar="' + avatar + '" avatarPromptResize=false')).pipe).toBe('Inline.png');
        const saved = await Jimp.read(fs.readFileSync(path.join(session.directories.characters, 'Inline.png')));
        expect([saved.width, saved.height]).toEqual([17, 12]);
        expect(saved.bitmap.data[0]).toBeGreaterThan(205);
    });

    test.each(['character', 'persona'])('char-create combines an owned %s PNG with new metadata without modifying its source', async kind => {
        const image = fs.readFileSync(path.join(serverDirectory, 'default/content/companion-user.png'));
        let avatar, source;
        if (kind === 'character') {
            await saveCharacter(session, { characterId: 'Source', card: { name: 'Source', opaque: 'Do not copy source metadata' }, image });
            avatar = 'characters/Source.png'; source = path.join(session.directories.characters, 'Source.png');
        } else {
            source = path.join(session.directories.avatars, 'registered.png'); fs.writeFileSync(source, image);
            const settings = readSettings(session.directories); settings.power_user.personas = { 'registered.png': 'Registered' }; writeSettings(session.directories, settings);
            avatar = 'User Avatars/registered.png';
        }
        const before = fs.readFileSync(source);
        expect((await execute(`/char-create name=Created select=false avatar="${avatar}" avatarPromptResize=false description=New`)).pipe).toBe('Created.png');
        const bytes = fs.readFileSync(path.join(session.directories.characters, 'Created.png'));
        expect(extractPngChunks(bytes).filter(chunk => chunk.name === 'IDAT')).toEqual(extractPngChunks(before).filter(chunk => chunk.name === 'IDAT'));
        const saved = await readCharacter(session, 'Created');
        expect(saved.data.description).toBe('New'); expect(saved.raw).not.toHaveProperty('opaque');
        expect(fs.readFileSync(source)).toEqual(before);
    });

    test('char-create embeds native World Info with source extensions or preserves an imported original book', async () => {
        const entry = { uid: 7, key: ['dragon'], keysecondary: [], content: 'Lore', order: 25, position: 0, disable: false, sticky: 3, matchPersonaDescription: true, extensions: { opaque: 'Kept' } };
        fs.writeFileSync(path.join(session.directories.worlds, 'Lore.json'), JSON.stringify({ entries: { 7: entry } }));
        expect((await execute('/char-create name=Created select=false world=Lore')).pipe).toBe('Created.png');
        const embedded = (await readCharacter(session, 'Created')).raw.data.character_book;
        expect(embedded).toMatchObject({ name: 'Lore', entries: [{ id: 7, keys: ['dragon'], content: 'Lore', insertion_order: 25, enabled: true, position: 'before_char', use_regex: true, extensions: { opaque: 'Kept', probability: null, depth: 4, sticky: 3, match_persona_description: true, triggers: [] } }] });
        const original = { name: 'Original', entries: [{ id: 99, content: 'Original', opaque: true }], future: true };
        fs.writeFileSync(path.join(session.directories.worlds, 'Lore.json'), JSON.stringify({ entries: { 7: entry }, originalData: original }));
        await execute('/char-create name=Imported select=false world=Lore');
        expect((await readCharacter(session, 'Imported')).raw.data.character_book).toEqual(original);
        await execute('/char-create name=Missing select=false world=Absent');
        const missing = await readCharacter(session, 'Missing');
        expect(missing.raw.data.extensions.world).toBe('Absent'); expect(missing.raw.data).not.toHaveProperty('character_book');
        fs.writeFileSync(path.join(session.directories.worlds, 'Lore.json'), '{broken');
        await expect(execute('/char-create name=Corrupt select=false world=Lore')).rejects.toThrow(/invalid JSON/);
        expect(fs.existsSync(path.join(session.directories.characters, 'Corrupt.png'))).toBe(false);
    });

    test.each(['owner', 'selection', 'cancel', 'admission'])('char-create fences %s after asynchronous image inspection', async mode => {
        await saveCharacter(session, { characterId: 'Source', card: { name: 'Source' } });
        const controller = new SlashCommandAbortController(), read = fs.readSync;
        let record, callbackPromise, inspected = false;
        const callback = registry.commands['char-create'].callback;
        registry.commands['char-create'].callback = (...args) => { callbackPromise = callback(...args); return callbackPromise; };
        fs.readSync = (...args) => {
            const value = read(...args);
            if (!inspected) { inspected = true; queueMicrotask(() => {
                if (mode === 'owner') active = false;
                if (mode === 'selection') selection.chatId = 'other';
                if (mode === 'cancel') controller.abort('Cancel character creation.', true);
                if (mode === 'admission') ({ record } = createGeneration({ handle: session.handle, directories: session.directories, clientRequestId: 'block-card-create', characterId: 'Created', chatId: 'main', type: 'normal' }));
            }); }
            return value;
        };
        let result, error;
        try {
            try { result = await executeNativeSlash('/char-create name=Created select=false avatar=characters/Source.png avatarPromptResize=false | /setglobalvar key=after-create yes', { registry, assertActive: host.assertActive, abortController: controller }); }
            catch (caught) { error = caught; }
            await callbackPromise?.catch(() => {});
        } finally { fs.readSync = read; if (record) { fail(record, 'test_cleanup', 'Creation test finished.'); endGeneration(record); } }
        expect(inspected).toBe(true);
        if (mode === 'cancel') { expect(error).toBeUndefined(); expect(result.isAborted).toBe(true); }
        else expect(error?.message).toMatch(mode === 'owner' ? /owner lost/ : mode === 'selection' ? /selection changed/ : /generation/i);
        expect(fs.readdirSync(session.directories.characters)).toEqual(['Source.png']);
        active = true; expect(variables.get({ type: 'global' })).not.toHaveProperty('after-create');
    });

    test('char-create retains a concurrent destination claim and rejects without retry or later effects', async () => {
        const claimed = fs.readFileSync(path.join(serverDirectory, 'default/content/companion-user.png'));
        const target = path.join(session.directories.characters, 'Created.png'), open = fs.openSync;
        fs.openSync = (file, flags, ...args) => { if (String(file) === target && flags === 'wx') fs.writeFileSync(target, claimed); return open(file, flags, ...args); };
        try { await expect(execute('/char-create name=Created select=false | /setglobalvar key=after-create yes')).rejects.toThrow(); }
        finally { fs.openSync = open; }
        expect(fs.readdirSync(session.directories.characters)).toEqual(['Created.png']);
        expect(fs.readFileSync(target)).toEqual(claimed);
        expect(variables.get({ type: 'global' })).not.toHaveProperty('after-create'); expect(emitted).toEqual([]);
    });

    test('char-create rejects linked storage before discovering filenames outside its character directory', async () => {
        const outside = path.join(temporaryRoot, 'outside-characters'); fs.mkdirSync(outside);
        fs.rmdirSync(session.directories.characters);
        fs.symlinkSync(outside, session.directories.characters, process.platform === 'win32' ? 'junction' : 'dir');
        const exists = fs.existsSync;
        let probed = false;
        fs.existsSync = file => { if (String(file).startsWith(session.directories.characters + path.sep)) probed = true; return exists(file); };
        try { await expect(execute('/char-create name=Created select=false')).rejects.toThrow(/not a regular directory/); }
        finally { fs.existsSync = exists; }
        expect(probed).toBe(false); expect(fs.readdirSync(outside)).toEqual([]);
    });

    test('char-create rejects exhausted source filename suffixes without overwrite or retry', async () => {
        const exists = fs.existsSync;
        let probes = 0;
        fs.existsSync = file => { if (String(file).startsWith(path.join(session.directories.characters, 'Created'))) { probes++; return true; } return exists(file); };
        try { await expect(execute('/char-create name=Created select=false')).rejects.toThrow(/suffix limit/); }
        finally { fs.existsSync = exists; }
        expect(probes).toBe(10000); expect(fs.readdirSync(session.directories.characters)).toEqual([]);
    });

    test.each(['v1', 'chara_card_v2', 'chara_card_v3'])('char-update maps source fields without changing the %s schema or opaque card data', async spec => {
        const data = { name: 'Aria', description: 'Before', alternate_greetings: ['Keep alternate'], extensions: { world: 'Old', depth_prompt: { prompt: 'Old', depth: 4, role: 'system', opaque: true }, untouched: { keep: true } } };
        const card = spec === 'v1' ? { ...data, opaque: 'v1' } : { spec, spec_version: spec === 'chara_card_v2' ? '2.0' : '3.0', opaque: spec, data };
        await saveCharacter(session, { characterId: 'Aria', card });
        const transcript = fs.readFileSync(resolveChatPath(session, 'Aria', 'main'));
        const settings = fs.readFileSync(path.join(session.directories.root, 'settings.json'));
        expect((await execute('/char-update name="Updated Aria" description="New description" firstMessage="New greeting" personality=Patient scenario=New messageExamples=Examples creatorNotes=Notes systemPrompt=System postHistoryInstructions=PHI creator=Creator characterVersion=Next tags=" one, ,two,one " favorite=on talkativeness=0.75suffix world=NewBook depthPrompt=Deep depthPromptDepth=3.9 depthPromptRole=assistant')).pipe).toBe('Aria.png');
        const saved = await readCharacter(session, 'Aria');
        const expected = { name: 'Updated Aria', description: 'New description', first_mes: 'New greeting', personality: 'Patient', scenario: 'New', mes_example: 'Examples', creator_notes: 'Notes', system_prompt: 'System', post_history_instructions: 'PHI', creator: 'Creator', character_version: 'Next', tags: ['one', 'two', 'one'] };
        expect(saved.raw).toMatchObject({ ...expected, opaque: spec === 'v1' ? 'v1' : spec, talkativeness: 0.75, fav: true });
        const actual = spec === 'v1' ? saved.raw : saved.raw.data;
        expect(actual).toMatchObject({ ...expected, alternate_greetings: ['Keep alternate'], extensions: { world: 'NewBook', talkativeness: 0.75, fav: true, depth_prompt: { prompt: 'Deep', depth: 3, role: 'assistant', opaque: true }, untouched: { keep: true } } });
        if (spec === 'v1') { expect(saved.raw).not.toHaveProperty('spec'); expect(saved.raw).not.toHaveProperty('data'); }
        else expect(saved.raw).toMatchObject({ spec, spec_version: spec === 'chara_card_v2' ? '2.0' : '3.0' });
        expect(emitted).toEqual([{ event: 'character_edited', args: [{ detail: { id: '0', character: expect.objectContaining({ avatar: 'Aria.png', name: 'Updated Aria', description: 'New description', chat: 'main', data: expect.objectContaining(expected) }) } }] }]);
        expect(fs.readFileSync(resolveChatPath(session, 'Aria', 'main'))).toEqual(transcript);
        expect(fs.readFileSync(path.join(session.directories.root, 'settings.json'))).toEqual(settings);
        expect((await execute('/char-get field=description')).pipe).toBe('New description');
        expect((await execute('/char-get field=tags')).pipe).toBe('one, two, one');
    });

    test('char-update resolves the selected character, exact avatar and literal current name independently', async () => {
        for (const [characterId, name] of [['Aria', 'Echo'], ['Other', 'Echo'], ['current', 'current']]) await saveCharacter(session, { characterId, card: { name, description: 'Before' } });
        const catalog = await listCharacters(session);
        expect((await execute('/char-update char=echo description=Selected')).pipe).toBe('Aria.png');
        expect((await execute('/char-update char=Other description=Other')).pipe).toBe('Other.png');
        expect((await execute('/char-update char=current description=Literal')).pipe).toBe('current.png');
        expect((await readCharacter(session, 'Aria')).data.description).toBe('Selected');
        expect((await readCharacter(session, 'Other')).data.description).toBe('Other');
        expect((await readCharacter(session, 'current')).data.description).toBe('Literal');
        expect(emitted.map(entry => entry.args[0].detail.id)).toEqual(['Aria', 'Other', 'current'].map(id => String(catalog.findIndex(character => character.id === id))));
        expect(selection).toEqual({ characterId: 'Aria', chatId: 'main', presetName: 'Preset' });
    });

    test('char-update missing targets, empty edits and invalid talkativeness are read-only; supplied empty fields clear', async () => {
        expect((await execute('/char-update char=Missing description=No')).pipe).toBe('');
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria', description: 'Before', tags: ['Old'], extensions: { world: 'Old' } } });
        const file = path.join(session.directories.characters, 'Aria.png'), before = fs.readFileSync(file);
        expect((await execute('/char-update')).pipe).toBe('Aria.png');
        expect((await execute('/char-update talkativeness=invalid')).pipe).toBe('Aria.png');
        expect(fs.readFileSync(file).equals(before)).toBe(true);
        expect(emitted).toEqual([]);
        expect((await execute('/char-update description="" tags="" world="" favorite=false talkativeness=Infinity depthPromptDepth=invalid')).pipe).toBe('Aria.png');
        expect((await readCharacter(session, 'Aria')).raw).toMatchObject({ description: '', tags: [], fav: false, talkativeness: null, extensions: { world: '', fav: false, talkativeness: null, depth_prompt: { depth: null } } });
        const current = fs.readFileSync(file);
        await expect(execute('/char-update name="" | /setglobalvar key=after-update yes')).rejects.toThrow(/Character name/);
        expect(fs.readFileSync(file).equals(current)).toBe(true);
        expect(variables.get({ type: 'global' })).not.toHaveProperty('after-update');
        selection = {};
        const unselected = new SlashCommandRegistry();
        registerNativeSlashCommands(unselected, host, { ...resources, getVariables: variables.get, replaceVariables: variables.replace });
        expect((await executeNativeSlash('/char-update description=No', { registry: unselected })).pipe).toBe('');
        expect(fs.readFileSync(file).equals(current)).toBe(true);
    });

    test.each(['description', 'char', 'tags', 'favorite', 'talkativeness', 'avatar', 'depthPrompt'])('char-update rejects %s closures before any effect', async argument => {
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria', description: 'Before' } });
        const file = path.join(session.directories.characters, 'Aria.png'), before = fs.readFileSync(file);
        await expect(execute(`/char-update ${argument === 'description' ? '' : 'description=Later '}${argument}={: /incglobalvar must-not-run :} | /setglobalvar key=after-update yes`)).rejects.toThrow(/must be text/);
        expect(fs.readFileSync(file).equals(before)).toBe(true);
        expect(emitted).toEqual([]);
        expect(variables.get({ type: 'global' })).not.toHaveProperty('must-not-run');
        expect(variables.get({ type: 'global' })).not.toHaveProperty('after-update');
    });

    test.each([false, true])('char-update saves an owned PNG with crop disabled explicitly or by settings (%s)', async neverResize => {
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria', description: 'Before', opaque: 'destination' } });
        const image = fs.readFileSync(path.join(serverDirectory, 'default/content/companion-user.png'));
        await saveCharacter(session, { characterId: 'Source', card: { name: 'Source', opaque: 'source' }, image });
        if (neverResize) { const settings = readSettings(session.directories); settings.power_user.never_resize_avatars = true; writeSettings(session.directories, settings); }
        const source = fs.readFileSync(path.join(session.directories.characters, 'Source.png'));
        expect((await execute('/char-update description=After avatar=characters/Source.png' + (neverResize ? '' : ' avatarPromptResize=false'))).pipe).toBe('Aria.png');
        const bytes = fs.readFileSync(path.join(session.directories.characters, 'Aria.png'));
        expect(bytes.subarray(0, 33)).toEqual(source.subarray(0, 33));
        expect(extractPngChunks(bytes).filter(chunk => chunk.name === 'IDAT')).toEqual(extractPngChunks(source).filter(chunk => chunk.name === 'IDAT'));
        expect((await readCharacter(session, 'Aria')).raw).toMatchObject({ name: 'Aria', description: 'After', opaque: 'destination' });
        expect(fs.readFileSync(path.join(session.directories.characters, 'Source.png'))).toEqual(source);
    });

    test('char-update copies a registered Persona PNG without changing Persona selection or descriptors', async () => {
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria', description: 'Before' } });
        const image = fs.readFileSync(path.join(serverDirectory, 'default/content/companion-user.png'));
        fs.writeFileSync(path.join(session.directories.avatars, 'registered.png'), image);
        const settings = readSettings(session.directories);
        settings.power_user.personas = { 'registered.png': 'Registered Persona' };
        settings.power_user.persona_descriptions = { 'registered.png': { description: 'Keep description', future: true } };
        settings.user_avatar = 'registered.png';
        writeSettings(session.directories, settings);
        const before = fs.readFileSync(path.join(session.directories.root, 'settings.json'));
        expect((await execute('/char-update avatar="User Avatars/registered.png" avatarPromptResize=false')).pipe).toBe('Aria.png');
        expect(fs.readFileSync(path.join(session.directories.characters, 'Aria.png')).subarray(0, 33)).toEqual(image.subarray(0, 33));
        expect(extractPngChunks(fs.readFileSync(path.join(session.directories.characters, 'Aria.png'))).filter(chunk => chunk.name === 'IDAT')).toEqual(extractPngChunks(image).filter(chunk => chunk.name === 'IDAT'));
        expect((await readCharacter(session, 'Aria')).data.description).toBe('Before');
        expect(fs.readFileSync(path.join(session.directories.root, 'settings.json'))).toEqual(before);
        expect(fs.readFileSync(path.join(session.directories.avatars, 'registered.png'))).toEqual(image);
    });

    test.each(['prompt', 'characters/Aria.png', 'https://external.invalid/image.png', 'data:image/png;base64,AA==', 'assets/image.png', 'backgrounds/image.png', 'characters/../Aria.png', 'User Avatars/unregistered.png'])('char-update rejects unbound or unsafe avatar %s before metadata publication', async avatar => {
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria', description: 'Before' } });
        const file = path.join(session.directories.characters, 'Aria.png'), before = fs.readFileSync(file);
        await expect(execute(`/char-update description=After avatar="${avatar}"` + (avatar === 'characters/Aria.png' ? '' : ' avatarPromptResize=false') + ' | /setglobalvar key=after-update yes')).rejects.toThrow();
        expect(fs.readFileSync(file).equals(before)).toBe(true);
        expect(emitted).toEqual([]);
        expect(variables.get({ type: 'global' })).not.toHaveProperty('after-update');
    });

    test.each(['owner', 'selection', 'cancel', 'revision', 'admission'])('char-update fences %s after asynchronous card inspection', async mode => {
        const first = await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria', description: 'Before' } });
        const file = path.join(session.directories.characters, 'Aria.png'), before = fs.readFileSync(file);
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria', description: 'External newer' }, create: false, expectedRevision: first.revision });
        const newer = fs.readFileSync(file);
        fs.writeFileSync(file, before);
        const controller = new SlashCommandAbortController();
        const read = fs.readFileSync;
        let reads = 0, record, callbackPromise;
        const callback = registry.commands['char-update'].callback;
        registry.commands['char-update'].callback = (...args) => { callbackPromise = callback(...args); return callbackPromise; };
        fs.readFileSync = (target, ...args) => {
            const value = read(target, ...args);
            if (path.resolve(String(target)) === path.resolve(file) && ++reads === 2) queueMicrotask(() => {
                if (mode === 'owner') active = false;
                if (mode === 'selection') selection.chatId = 'other';
                if (mode === 'cancel') controller.abort('Cancel character update.', true);
                if (mode === 'revision') fs.writeFileSync(file, newer);
                if (mode === 'admission') ({ record } = createGeneration({ handle: session.handle, directories: session.directories, clientRequestId: 'block-card-update', characterId: 'Aria', chatId: 'main', type: 'normal' }));
            });
            return value;
        };
        let result, error;
        try {
            try { result = await executeNativeSlash('/char-update description=Later | /setglobalvar key=after-update yes', { registry, assertActive: host.assertActive, abortController: controller }); }
            catch (caught) { error = caught; }
            await callbackPromise?.catch(() => {});
        } finally {
            fs.readFileSync = read;
            registry.commands['char-update'].callback = callback;
            if (record) { fail(record, 'test_cleanup', 'Test finished.'); endGeneration(record); }
        }
        expect(reads).toBeGreaterThanOrEqual(2);
        if (mode === 'cancel') { expect(error).toBeUndefined(); expect(result.isAborted).toBe(true); }
        else expect(error?.message).toMatch(mode === 'owner' ? /owner lost/ : mode === 'selection' ? /selection changed/ : mode === 'admission' ? /generation/i : /changed since/);
        expect(fs.readFileSync(file).equals(mode === 'revision' ? newer : before)).toBe(true);
        expect(emitted).toEqual([]);
        active = true;
        expect(variables.get({ type: 'global' })).not.toHaveProperty('after-update');
    });

    test.each(['cancel', 'failure', 'newer edit'])('char-update retains a committed card when its event causes %s', async mode => {
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria', description: 'Before' } });
        const controller = new SlashCommandAbortController();
        const emit = host.emit;
        host.emit = async (event, args) => {
            await emit(event, args);
            expect((await readCharacter(session, 'Aria')).data.description).toBe('Committed');
            expect(args[0].detail.character.description).toBe('Committed');
            if (mode === 'cancel') controller.abort('Cancel after committed character update.', true);
            if (mode === 'failure') throw Error('character listener failed');
            if (mode === 'newer edit') {
                const current = await readCharacter(session, 'Aria');
                await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria', description: 'Listener edit' }, create: false, expectedRevision: current.revision });
            }
        };
        const pending = executeNativeSlash('/char-update description=Committed | /setglobalvar key=after-update yes', { registry, assertActive: host.assertActive, abortController: controller });
        if (mode === 'failure') await expect(pending).rejects.toThrow('character listener failed');
        else expect(await pending).toMatchObject(mode === 'cancel' ? { isAborted: true } : { isAborted: false, pipe: 'yes' });
        expect((await readCharacter(session, 'Aria')).data.description).toBe(mode === 'newer edit' ? 'Listener edit' : 'Committed');
        if (mode !== 'newer edit') expect(variables.get({ type: 'global' })).not.toHaveProperty('after-update');
        expect(emitted).toHaveLength(1);
    });

    test.each(['v1', 'chara_card_v2', 'chara_card_v3'])('char-duplicate preserves every PNG byte and the %s schema without copying chats or account tags', async spec => {
        const data = { name: 'Aria', description: 'Original', tags: ['Card tag'], alternate_greetings: ['Alternative'], extensions: { opaque: true } };
        const card = spec === 'v1' ? data : { spec, spec_version: spec === 'chara_card_v2' ? '2.0' : '3.0', data, opaque: 'Versioned' };
        await saveCharacter(session, { characterId: 'Aria', card });
        const original = fs.readFileSync(path.join(session.directories.characters, 'Aria.png'));
        const settings = readSettings(session.directories); settings.tag_map = { 'Aria.png': ['Account tag'] }; writeSettings(session.directories, settings);
        const savedSettings = fs.readFileSync(path.join(session.directories.root, 'settings.json'));
        const transcript = fs.readFileSync(resolveChatPath(session, 'Aria', 'main'));
        const emit = host.emit;
        host.emit = async (event, args) => {
            expect(fs.readFileSync(path.join(session.directories.characters, args[0].newAvatar)).equals(original)).toBe(true);
            expect((await readCharacter(session, 'Aria_1')).raw).toEqual(card);
            await emit(event, args);
        };
        expect((await execute('/char-duplicate')).pipe).toBe('Aria_1.png');
        expect(emitted).toEqual([{ event: 'character_duplicated', args: [{ oldAvatar: 'Aria.png', newAvatar: 'Aria_1.png' }] }]);
        expect((await execute('/char-get char=Aria_1.png field=description')).pipe).toBe('Original');
        expect(selection).toMatchObject({ characterId: 'Aria', chatId: 'main' });
        expect(fs.readFileSync(path.join(session.directories.characters, 'Aria.png')).equals(original)).toBe(true);
        expect(fs.readFileSync(resolveChatPath(session, 'Aria', 'main'))).toEqual(transcript);
        expect(fs.existsSync(path.join(session.directories.chats, 'Aria_1'))).toBe(false);
        expect(fs.readFileSync(path.join(session.directories.root, 'settings.json'))).toEqual(savedSettings);
    });

    test.each([
        ['Aria', ['Aria_1', 'Aria_2'], 'Aria_3'], ['Aria_4', ['Aria_5'], 'Aria_6'],
        ['Aria_0', [], 'Aria_1'], ['Aria_1.5', [], 'Aria_2'], ['Aria_', [], 'Aria_NaN'], ['Aria_tail', [], 'Aria_tail_1'],
    ])('dupe follows source numeric suffixes for %s and never overwrites occupied files', async (id, occupied, expected) => {
        for (const characterId of [id, ...occupied]) await saveCharacter(session, { characterId, card: { name: characterId, description: characterId } });
        const existing = new Map([id, ...occupied].map(key => [key, fs.readFileSync(path.join(session.directories.characters, `${key}.png`))]));
        expect((await execute(`/dupe char=${id}.png select=false`)).pipe).toBe(`${expected}.png`);
        expect(fs.readFileSync(path.join(session.directories.characters, `${expected}.png`)).equals(existing.get(id))).toBe(true);
        for (const [key, bytes] of existing) expect(fs.readFileSync(path.join(session.directories.characters, `${key}.png`)).equals(bytes)).toBe(true);
    });

    test('char-duplicate missing targets and an absent selection do not create a file or emit events', async () => {
        expect((await execute('/char-duplicate char=Missing')).pipe).toBe('');
        selection = {};
        const unselected = new SlashCommandRegistry();
        registerNativeSlashCommands(unselected, host, { ...resources, getVariables: variables.get, replaceVariables: variables.replace });
        expect((await executeNativeSlash('/dupe', { registry: unselected })).pipe).toBe('');
        expect(fs.readdirSync(session.directories.characters)).toEqual([]);
        expect(emitted).toEqual([]);
    });

    test.each(['select=true', 'char={: /setglobalvar key=must-not-run yes :}', 'select={: /setglobalvar key=must-not-run yes :}'])('char-duplicate rejects unbound or non-text %s before copying', async argumentsText => {
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria' } });
        await expect(execute(`/char-duplicate ${argumentsText} | /setglobalvar key=after-duplicate yes`)).rejects.toMatchObject({ message: expect.stringMatching(/selection lifecycle|must be text/) });
        expect(fs.readdirSync(session.directories.characters)).toEqual(['Aria.png']);
        expect(emitted).toEqual([]);
        expect(variables.get({ type: 'global' })).not.toHaveProperty('after-duplicate');
        expect(variables.get({ type: 'global' })).not.toHaveProperty('must-not-run');
    });

    test.each(['owner', 'selection', 'cancel', 'revision', 'admission'])('char-duplicate fences %s after its asynchronous PNG snapshot', async mode => {
        const first = await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria', description: 'Before' } });
        const file = path.join(session.directories.characters, 'Aria.png'), before = fs.readFileSync(file);
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria', description: 'Newer' }, create: false, expectedRevision: first.revision });
        const newer = fs.readFileSync(file); fs.writeFileSync(file, before);
        const controller = new SlashCommandAbortController();
        const open = fs.openSync;
        let record, scheduled = false;
        const spy = jest.spyOn(fs, 'openSync').mockImplementation((target, flags, ...args) => {
            const descriptor = open(target, flags, ...args);
            if (!scheduled && target === file && typeof flags === 'number') { scheduled = true; queueMicrotask(() => {
                if (mode === 'owner') active = false;
                if (mode === 'selection') selection.chatId = 'other';
                if (mode === 'cancel') controller.abort('Cancel duplicate.', true);
                if (mode === 'revision') fs.writeFileSync(file, newer);
                if (mode === 'admission') ({ record } = createGeneration({ handle: session.handle, directories: session.directories, clientRequestId: 'block-card-duplicate', characterId: 'Aria', chatId: 'main', type: 'normal' }));
            }); }
            return descriptor;
        });
        let error, result;
        try {
            try { result = await executeNativeSlash('/dupe | /setglobalvar key=after-duplicate yes', { registry, assertActive: host.assertActive, abortController: controller }); }
            catch (caught) { error = caught; }
        } finally { spy.mockRestore(); if (record) { fail(record, 'test_cleanup', 'Test finished.'); endGeneration(record); } }
        expect(scheduled).toBe(true);
        if (mode === 'cancel') expect(result).toMatchObject({ isAborted: true });
        else expect(error?.message).toMatch(mode === 'owner' ? /owner lost/ : mode === 'selection' ? /selection changed/ : mode === 'admission' ? /generation/i : /changed before duplication/);
        expect(fs.readdirSync(session.directories.characters)).toEqual(['Aria.png']);
        expect(fs.readFileSync(file).equals(mode === 'revision' ? newer : before)).toBe(true);
        expect(emitted).toEqual([]);
        active = true;
        expect(variables.get({ type: 'global' })).not.toHaveProperty('after-duplicate');
    });

    test('char-duplicate rejects a concurrent destination claim without overwriting it or trying another suffix', async () => {
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria' } });
        const destination = path.join(session.directories.characters, 'Aria_1.png');
        const open = fs.openSync;
        const spy = jest.spyOn(fs, 'openSync').mockImplementation((file, flags, ...args) => {
            if (file === destination && flags === 'wx') fs.writeFileSync(destination, 'A competing writer');
            return open(file, flags, ...args);
        });
        try { await expect(execute('/dupe | /setglobalvar key=after-duplicate yes')).rejects.toMatchObject({ message: expect.stringContaining('claimed concurrently') }); }
        finally { spy.mockRestore(); }
        expect(fs.readFileSync(destination, 'utf8')).toBe('A competing writer');
        expect(fs.existsSync(path.join(session.directories.characters, 'Aria_2.png'))).toBe(false);
        expect(emitted).toEqual([]);
        expect(variables.get({ type: 'global' })).not.toHaveProperty('after-duplicate');
    });

    test.each([['Aria_', 'Aria_NaN'], ['Aria_9007199254740992', 'Aria_9007199254740992']])('char-duplicate bounds a nonadvancing source suffix for %s', async (id, occupied) => {
        for (const characterId of new Set([id, occupied])) await saveCharacter(session, { characterId, card: { name: characterId } });
        const original = fs.readFileSync(path.join(session.directories.characters, `${occupied}.png`));
        await expect(execute(`/dupe char=${id}.png | /setglobalvar key=after-duplicate yes`)).rejects.toMatchObject({ message: expect.stringContaining('suffix cannot advance safely') });
        expect(fs.readFileSync(path.join(session.directories.characters, `${occupied}.png`)).equals(original)).toBe(true);
        expect(emitted).toEqual([]);
        expect(variables.get({ type: 'global' })).not.toHaveProperty('after-duplicate');
    });

    test.each(['cancel', 'failure', 'newer edit'])('char-duplicate retains the published copy when its event causes %s', async mode => {
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria', description: 'Original' } });
        const controller = new SlashCommandAbortController();
        const emit = host.emit;
        host.emit = async (event, args) => {
            await emit(event, args);
            const copy = await readCharacter(session, 'Aria_1');
            expect(copy.data.description).toBe('Original');
            if (mode === 'cancel') controller.abort('Cancel after duplicate.', true);
            if (mode === 'failure') throw Error('duplicate listener failed');
            if (mode === 'newer edit') await saveCharacter(session, { characterId: copy.id, card: { name: 'Listener', description: 'Newer' }, create: false, expectedRevision: copy.revision });
        };
        const pending = executeNativeSlash('/dupe | /setglobalvar key=after-duplicate yes', { registry, assertActive: host.assertActive, abortController: controller });
        if (mode === 'failure') await expect(pending).rejects.toMatchObject({ message: 'duplicate listener failed' });
        else expect(await pending).toMatchObject(mode === 'cancel' ? { isAborted: true } : { pipe: 'yes', isAborted: false });
        expect((await readCharacter(session, 'Aria_1')).data.description).toBe(mode === 'newer edit' ? 'Newer' : 'Original');
        expect((await readCharacter(session, 'Aria')).data.description).toBe('Original');
        if (mode !== 'newer edit') expect(variables.get({ type: 'global' })).not.toHaveProperty('after-duplicate');
        expect(emitted).toHaveLength(1);
    });

    test.each(['stop', 'generate-stop'])('%s cancels current-chat admissions, reports actual changes and retains provider uncertainty', async command => {
        const file = resolveChatPath(session, selection.characterId, selection.chatId);
        const transcript = fs.readFileSync(file);
        const records = [];
        try {
            expect((await execute(`/${command}`)).pipe).toBe('false');
            for (const dispatched of [false, true]) {
                const { record } = createGeneration({ handle: session.handle, directories: session.directories,
                    clientRequestId: `${command}-${dispatched}`, ...selection, type: 'normal' });
                records.push(record);
                if (dispatched) {
                    expect(beginGeneration(record)).toBe(true);
                    markProviderDispatched(record);
                }
                expect((await execute(`/${command}`)).pipe).toBe('true');
                expect(record.controller.signal.aborted).toBe(true);
                expect(record).toMatchObject({ status: dispatched ? 'cancelling' : 'cancelled', committed: false });
                expect((await execute(`/${command}`)).pipe).toBe('false');
                endGeneration(record);
                expect(record).toMatchObject({ status: 'cancelled', drained: true, cancelOutcome: dispatched ? 'unknown' : 'cancelled', committed: false });
            }
            expect(fs.readFileSync(file)).toEqual(transcript);
        } finally { for (const record of records) { fail(record, 'test_cleanup', 'Test finished.'); endGeneration(record); } }
    });

    test('stop never cancels another account, data root, character, chat, group or terminal outcome', async () => {
        const otherRoot = path.join(temporaryRoot, 'other-root');
        fs.mkdirSync(otherRoot);
        const records = [];
        try {
            for (const override of [
                { handle: 'another-account' }, { directories: { ...session.directories, root: otherRoot } },
                { characterId: 'Other' }, { chatId: 'other-chat' }, { targetKind: 'group' },
            ]) {
                const { record } = createGeneration({ handle: session.handle, directories: session.directories,
                    clientRequestId: `unrelated-${records.length}`, ...selection, type: 'normal', reservationOnly: true, ...override });
                records.push(record);
            }
            for (const status of ['done', 'unknown']) {
                const { record } = createGeneration({ handle: session.handle, directories: session.directories,
                    clientRequestId: `terminal-${status}`, ...selection, type: 'normal', reservationOnly: true });
                records.push(record);
                if (status === 'done') complete(record, { text: 'Retained result' }, { committed: false });
                else fail(record, 'unknown', 'Retained uncertain outcome.');
            }
            const states = records.map(record => ({ status: record.status, seq: record.seq, cancelOutcome: record.cancelOutcome }));
            expect((await execute('/stop')).pipe).toBe('false');
            expect(records.map(record => ({ status: record.status, seq: record.seq, cancelOutcome: record.cancelOutcome }))).toEqual(states);
            expect(records.every(record => !record.controller.signal.aborted)).toBe(true);
        } finally { for (const record of records) { fail(record, 'test_cleanup', 'Test finished.'); endGeneration(record); } }
    });

    test.each(['owner', 'selection', 'cancel'])('stop cannot cancel generation after Slash %s is lost', async mode => {
        const { record } = createGeneration({ handle: session.handle, directories: session.directories,
            clientRequestId: `fenced-stop-${mode}`, ...selection, type: 'normal' });
        const controller = new SlashCommandAbortController();
        try {
            if (mode === 'owner') active = false;
            if (mode === 'selection') selection.chatId = 'other-chat';
            if (mode === 'cancel') controller.abort('Stop invocation cancelled.', true);
            const execution = executeNativeSlash('/stop', { registry, assertActive: host.assertActive, abortController: controller });
            if (mode === 'cancel') expect(await execution).toMatchObject({ isAborted: true });
            else await expect(execution).rejects.toThrow(mode === 'owner' ? /owner lost/ : /owner selection changed/);
            expect(record).toMatchObject({ status: 'accepted', cancelRequested: false });
            expect(record.controller.signal.aborted).toBe(false);
        } finally { fail(record, 'test_cleanup', 'Test finished.'); }
    });

    test('stop without a selected conversation is a read-only false result', async () => {
        selection = {};
        const unselected = new SlashCommandRegistry();
        registerNativeSlashCommands(unselected, host, { ...resources, ...createNativeChatApi(host), getVariables: variables.get, replaceVariables: variables.replace });
        expect((await executeNativeSlash('/stop', { registry: unselected })).pipe).toBe('false');
        expect((await executeNativeSlash('/generate-stop', { registry: unselected })).pipe).toBe('false');
    });

    test('stores closure source without execution and restores defaults, live scope and parser flags', async () => {
        const source = ' x=default /incglobalvar closure-runs | /pass {{var::x}}:{{var::y}} ';
        expect((await execute(`/closure-serialize {:${source}:} | /setglobalvar key=saved-closure`)).pipe).toBe(source);
        expect(variables.get({ type: 'global' })).toMatchObject({ 'saved-closure': source });
        expect((await execute('/getglobalvar saved-closure | /closure-deserialize')).pipe).toBe('[Closure]');
        expect(variables.get({ type: 'global' })).not.toHaveProperty('closure-runs');
        expect((await execute('/getglobalvar saved-closure | /closure-deserialize | /let f {{pipe}} | /let y live | /:f x=override')).pipe).toBe('override:live');
        expect((await execute('/getglobalvar saved-closure | /closure-deserialize | /let f {{pipe}} | /let y current | /:f')).pipe).toBe('default:current');
        expect(variables.get({ type: 'global' })['closure-runs']).toBe(2);
        expect((await execute('/parser-flag STRICT_ESCAPING on | /closure-serialize {: /pass "a|b" :} | /closure-deserialize | /let f {{pipe}} | /:f')).pipe).toBe('a|b');
        await expect(execute('/closure-serialize plain text')).rejects.toThrow('unnamed argument must be a closure');
        await expect(execute('/closure-deserialize {: /pass not text :}')).rejects.toThrow('unnamed argument must be a string');
        await expect(execute('/pass /input forbidden | /closure-deserialize')).rejects.toThrow(/input/);
    });

    test('deserialized closures share operation and depth limits and cannot write after cancellation', async () => {
        const recursive = '/closure-serialize {: /getglobalvar recursive-closure | /closure-deserialize | /let f {{pipe}} | /:f :} | /setglobalvar key=recursive-closure | /getglobalvar recursive-closure | /closure-deserialize | /let f {{pipe}} | /:f';
        for (const [limits, error] of [[{ maxOperations: 40 }, /operation limit/], [{ maxDepth: 4 }, /depth/]]) {
            await expect(executeNativeSlash(recursive, { registry, assertActive: host.assertActive, limits })).rejects.toThrow(error);
        }
        await execute('/closure-serialize {: /event-emit event=closure-cancel | /setglobalvar key=closure-late forbidden :} | /setglobalvar key=cancellable-closure');
        const controller = new SlashCommandAbortController();
        host.emit = async () => { controller.abort('cancel restored closure', true); };
        expect(await executeNativeSlash('/getglobalvar cancellable-closure | /closure-deserialize | /let f {{pipe}} | /:f', { registry, abortController: controller })).toMatchObject({ isAborted: true, abortReason: 'cancel restored closure' });
        await new Promise(resolve => setImmediate(resolve));
        expect(variables.get({ type: 'global' })).not.toHaveProperty('closure-late');
    });

    test.each(['saved', 'failure', 'cancel', 'owner', 'selection', 'notification failure', 'notification cancel', 'notification owner', 'notification selection', 'disconnected'])('forcesave waits for pending saves and fences %s outcomes', async mode => {
        let release, entered;
        const pendingSave = new Promise(resolve => { release = resolve; });
        const saving = new Promise(resolve => { entered = resolve; });
        const saveHost = { ...host, flushSettings: async () => {
            entered();
            await pendingSave;
            if (mode === 'failure') throw Error('Queued settings save failed.');
        } };
        const saveRegistry = new SlashCommandRegistry();
        registerNativeSlashCommands(saveRegistry, saveHost, { ...resources, getVariables: variables.get, replaceVariables: variables.replace });
        const controller = new SlashCommandAbortController();
        const file = resolveChatPath(session, 'Aria', 'main');
        const transcript = fs.readFileSync(file);
        const snapshot = readCharacterChatSnapshot(session, 'Aria', 'main');
        const view = { epoch: randomUUID(), revision: snapshot.revision, headerPresent: snapshot.headerPresent, nodes: [] };
        const connected = mode === 'disconnected' ? undefined : await registerNativeDisplaySurface(session, { selection: { kind: 'character', id: 'Aria', chatId: 'main' }, view });
        const surface = connected && { surfaceId: connected.surfaceId, view };
        const command = executeNativeSlash('/pass previous | /forcesave | /setglobalvar key=after-force-save {{pipe}}', {
            registry: saveRegistry, assertActive: host.assertActive, abortController: controller,
        }).then(result => ({ result }), error => ({ error }));
        try {
            await saving;
            expect(variables.get({ type: 'global' })).not.toHaveProperty('after-force-save');
            expect(diagnostics).toEqual([]);
            if (surface) expect((await pollNativeDisplaySurface(session, surface)).commands).toEqual([]);
            if (mode === 'cancel') controller.abort('Cancelled while saving.', true);
            if (mode === 'owner') active = false;
            if (mode === 'selection') selection.chatId = 'another-chat';
            release();
            if (mode === 'saved' || mode.startsWith('notification')) {
                let toast;
                for (let attempt = 0; attempt < 100 && !toast; attempt++) {
                    toast = (await pollNativeDisplaySurface(session, surface)).commands[0];
                    if (!toast) await new Promise(resolve => setTimeout(resolve, 1));
                }
                expect(toast).toMatchObject({ action: 'showToast', text: 'Chat and settings saved.', format: 'text', severity: 'success' });
                expect(variables.get({ type: 'global' })).not.toHaveProperty('after-force-save');
                if (mode === 'notification cancel') controller.abort('Cancelled while saving.', true);
                if (mode === 'notification owner') active = false;
                if (mode === 'notification selection') selection.chatId = 'another-chat';
                if (mode === 'saved' || mode === 'notification failure') await ackNativeDisplaySurface(session, {
                    ...surface, commandId: toast.id, ok: mode === 'saved',
                    ...(mode === 'saved' ? { result: { shown: true } } : { error: 'Notification mount failed.' }),
                });
                else await expect(ackNativeDisplaySurface(session, { ...surface, commandId: toast.id, ok: true, result: { shown: true } })).rejects.toThrow();
            }
            const outcome = await command;
            expect(fs.readFileSync(file)).toEqual(transcript);
            if (mode === 'saved') {
                expect(outcome.result).toMatchObject({ isAborted: false, pipe: '' });
                expect(variables.get({ type: 'global' })).toHaveProperty('after-force-save', '');
                expect(diagnostics).toEqual([]);
            } else {
                expect(readSettings(session.directories).extension_settings.variables.global).not.toHaveProperty('after-force-save');
                expect(diagnostics).toEqual([]);
                if (mode.endsWith('cancel')) expect(outcome.result).toMatchObject({ isAborted: true, abortReason: 'Cancelled while saving.' });
                else expect(outcome.error?.message).toMatch(mode.startsWith('notification') ? /outcome is unknown.*will not be replayed/ : mode === 'failure' ? /Queued settings save failed/ : mode === 'owner' ? /owner lost/ : mode === 'selection' ? /owner selection changed/ : /connected native display/);
            }
        } finally { release(); await command; }
    });

    test('forcesave in an isolated browser cannot flush native saves or emit native notifications', async () => {
        const flushSettings = jest.fn(async () => {});
        const isolated = new SlashCommandRegistry();
        registerNativeSlashCommands(isolated, { ...host, flushSettings }, { ...resources, getVariables: variables.get, replaceVariables: variables.replace }, { nativeComposer: false });
        await expect(executeNativeSlash('/forcesave | /setglobalvar key=isolated-save forbidden', { registry: isolated })).rejects.toThrow(/reviewed source callback/);
        expect(flushSettings).not.toHaveBeenCalled();
        expect(variables.get({ type: 'global' })).not.toHaveProperty('isolated-save');
        expect(diagnostics).toEqual([]);
    });

    test('rerolls only the selected chat seed with source integer parsing and legacy addition', async () => {
        const file = resolveChatPath(session, 'Aria', 'main');
        const read = () => fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
        const original = read();
        original[0].chat_metadata = { ...original[0].chat_metadata, opaque: { retained: true }, variables: { kept: 7 }, pick_reroll_seed: null };
        writeChat(file, original);
        for (const [command, seed] of [['/reroll-pick', 1], ['/reroll-pick', 2], ['/reroll-pick 8tail', 8], ['/reroll-pick -3.9', -3], ['/reroll-pick 1e3', 1], ['/reroll-pick invalid', 2], ['/pass 5 | /reroll-pick', 5]]) {
            expect((await execute(command)).pipe).toBe(String(seed));
            expect(read()).toEqual([{ ...original[0], chat_metadata: { ...original[0].chat_metadata, pick_reroll_seed: seed } }, ...original.slice(1)]);
        }
        const legacy = read(); legacy[0].chat_metadata.pick_reroll_seed = '12'; writeChat(file, legacy);
        expect((await execute('/reroll-pick')).pipe).toBe('121');
        expect(read()[0].chat_metadata.pick_reroll_seed).toBe('121');
        const before = fs.readFileSync(file);
        await expect(execute('/reroll-pick ' + '9'.repeat(400))).rejects.toThrow('must remain finite');
        expect(fs.readFileSync(file)).toEqual(before);
        expect(emitted).toEqual([]);
    });

    test('source system prompt switches preserve template and private state without implicit toggling', async () => {
        const settings = readSettings(session.directories);
        const sysprompt = { enabled: false, name: 'Retained system', content: 'Retained content', post_history: 'Retained PHI', api_key: 'private-system', future: { keep: true } };
        settings.power_user = { sysprompt, instruct: { enabled: false, preset: 'Instruct' }, context: { story_string: 'Retained context' } };
        writeSettings(session.directories, settings);
        const baseline = readSettings(session.directories);
        const before = fs.readFileSync(path.join(session.directories.root, 'settings.json'));
        expect((await execute('/sysprompt-state')).pipe).toBe('false');
        expect((await execute('/sysprompt-toggle')).pipe).toBe('false');
        expect(fs.readFileSync(path.join(session.directories.root, 'settings.json'))).toEqual(before);
        for (const [command, returned, enabled] of [
            ['/sysprompt-on', '', true], ['/sysprompt-state OFF', 'false', false],
            ['/sysprompt-enable', '', true], ['/sysprompt-disable', '', false],
            ['/sysprompt-toggle on', 'true', true], ['/sysprompt-toggle', 'true', true],
            ['/sysprompt-state nonsense', 'false', false], ['/sysprompt-off', '', false],
            ['/pass 1 | /sysprompt-state', 'true', true],
            ['/sysprompt-state {: /setglobalvar key=sysprompt-closure forbidden :}', 'true', true],
        ]) {
            expect((await execute(command)).pipe).toBe(returned);
            const saved = readSettings(session.directories);
            expect(saved.power_user.sysprompt).toEqual({ ...sysprompt, enabled });
            expect(saved.power_user.instruct).toEqual(baseline.power_user.instruct);
            expect(saved.power_user.context).toEqual(baseline.power_user.context);
            expect(saved.oai_settings).toEqual(baseline.oai_settings);
        }
        expect(variables.get({ type: 'global' })).not.toHaveProperty('sysprompt-closure');
        active = false;
        const committed = fs.readFileSync(path.join(session.directories.root, 'settings.json'));
        await expect(execute('/sysprompt-off')).rejects.toThrow();
        expect(fs.readFileSync(path.join(session.directories.root, 'settings.json'))).toEqual(committed);
    });
    test('source Instruct commands query or change only the active switch without implicit toggling', async () => {
        const settings = readSettings(session.directories);
        const instruct = { enabled: false, preset: 'Retained template', input_sequence: 'User:', output_sequence: 'Assistant:', api_key: 'private-instruct-leaf', future: { keep: true } };
        settings.power_user = { ...settings.power_user, instruct, context: { story_string: 'Unrelated context' } };
        writeSettings(session.directories, settings);
        const baseline = readSettings(session.directories);
        const before = fs.readFileSync(path.join(session.directories.root, 'settings.json'));
        expect((await execute('/instruct-state')).pipe).toBe('false');
        expect((await execute('/instruct-toggle')).pipe).toBe('false');
        expect(fs.readFileSync(path.join(session.directories.root, 'settings.json'))).toEqual(before);
        for (const [command, returned, enabled] of [
            ['/instruct-on', '', true], ['/instruct-state OFF', 'false', false],
            ['/instruct-toggle on', 'true', true], ['/instruct-toggle', 'true', true],
            ['/instruct-state nonsense', 'false', false], ['/instruct-off', '', false],
            ['/pass 1 | /instruct-state', 'true', true],
            ['/instruct-state {: /setglobalvar key=instruct-closure forbidden :}', 'true', true],
        ]) {
            expect((await execute(command)).pipe).toBe(returned);
            const saved = readSettings(session.directories);
            expect(saved.power_user.instruct).toEqual({ ...instruct, enabled });
            expect(saved.power_user.context).toEqual(baseline.power_user.context);
            expect(saved.oai_settings).toEqual(baseline.oai_settings);
        }
        expect(variables.get({ type: 'global' })).not.toHaveProperty('instruct-closure');
    });

    test('lists variable text with source scopes and coercion while object and console retain both scopes', async () => {
        const local = { text: '{{char}}', number: 2, boolean: false, null: null, array: [1, 'two'], object: { kept: true } };
        variables.replace(local, { type: 'chat' });
        variables.replace({ global: 'kept' }, { type: 'global' });
        const file = resolveChatPath(session, 'Aria', 'main');
        const before = fs.readFileSync(file), settingsBefore = readSettings(session.directories);
        const localText = '### Local variables (main):\ntext: {{char}}\n\nnumber: 2\n\nboolean: false\n\nnull: null\n\narray: 1,two\n\nobject: [object Object]';
        const globalText = '### Global variables:\nglobal: kept';
        const rows = [...Object.entries(local).map(([key, value]) => ({ key, value, scope: 'local' })), { key: 'global', value: 'kept', scope: 'global' }];
        for (const [scope, expected] of [['all', localText + '\n\n' + globalText], ['" LOCAL "', localText], ['global', globalText], ['unknown', ''], ['" "', localText + '\n\n' + globalText]]) {
            expect((await execute(`/listchatvar return=pipe scope=${scope}`)).pipe).toBe(expected);
            expect((await execute(`/listvar return=object scope=${scope}`)).pipe).toBe(JSON.stringify(rows));
        }
        expect((await execute('/listvar return=console scope=unknown')).pipe).toBe('');
        expect(diagnostics).toEqual([JSON.stringify(rows)]);
        expect((await execute('/listvar return=none')).pipe).toBe('');
        expect(fs.readFileSync(file)).toEqual(before);
        expect(readSettings(session.directories)).toEqual(settingsBefore);
        variables.replace({}, { type: 'chat' }); variables.replace({}, { type: 'global' });
        expect((await execute('/listvar return=pipe')).pipe).toBe('### Local variables (main):\nNo local variables\n\n### Global variables:\nNo global variables');
        expect((await execute('/listvar return=object')).pipe).toBe('[]');
    });

    test.each(['descriptor', 'parent'])('checkpoint-create reports a failed %s publication without losing an existing transcript', async stage => {
        saveGroup(session, { groupId: 'Readers', group: { name: 'Readers', members: [], chats: ['Shared'], chat_id: 'Shared' } });
        const groupFile = path.join(session.directories.groups, 'Readers.json');
        const file = path.join(session.directories.groupChats, 'Shared.jsonl');
        const target = path.join(session.directories.groupChats, 'Copy.jsonl');
        writeChat(file, [{ mes: 'first' }]);
        selectGroup('Readers', 'Shared');
        const before = fs.readFileSync(file), descriptor = fs.readFileSync(groupFile);
        const rename = fs.renameSync;
        fs.renameSync = (from, to) => {
            if (path.resolve(String(to)) === path.resolve(stage === 'descriptor' ? groupFile : file)) throw Error('Publication denied');
            return rename(from, to);
        };
        try {
            await expect(execute('/checkpoint-create Copy | /setglobalvar key=forbidden yes')).rejects.toThrow(stage === 'descriptor' ? /publication failed.*removed/ : /parent link is unconfirmed/);
        } finally { fs.renameSync = rename; }
        expect(fs.readFileSync(file)).toEqual(before);
        expect(variables.get({ type: 'global' })).not.toHaveProperty('forbidden');
        if (stage === 'descriptor') {
            expect(fs.existsSync(target)).toBe(false);
            expect(fs.readFileSync(groupFile)).toEqual(descriptor);
        } else {
            expect(readGroupConversation(session, 'Readers', 'Copy').snapshot.messages).toEqual([{ mes: 'first' }]);
        }
    });
    test('checkpoint-create snapshots the prefix before relinking, preserves unrelated bytes and picks a free sibling', async () => {
        const file = resolveChatPath(session, 'Aria', 'main');
        const prefix = '{"chat_metadata":{"integrity":"old","variables":{"a":1}}}\r\n{ "mes":"{{char}}" }\r\n';
        const suffix = '\r\n{ "mes":"pending", "swipes":["old"], "swipe_id":1 }\r\n';
        const anchor = { mes: 'anchor', extra: { bookmark_link: 'old link', opaque: [7] } };
        fs.writeFileSync(file, prefix + JSON.stringify(anchor) + suffix);
        createChat(session, 'Aria', 'main - Checkpoint #1', 'Other');
        const name = (await execute('/checkpoint-create')).pipe;
        expect(name).toBe('main - Checkpoint #2');
        const child = readCharacterChatSnapshot(session, 'Aria', name);
        expect(child.chatMetadata).toEqual({ main_chat: 'main', variables: { a: 1 }, integrity: expect.stringMatching(/^[a-f0-9-]{36}$/) });
        expect(child.messages).toEqual([{ mes: '{{char}}' }, anchor]);
        expect(fs.readFileSync(file, 'utf8')).toBe(prefix + JSON.stringify({ ...anchor, extra: { ...anchor.extra, bookmark_link: name } }) + suffix);
        expect((await execute('/checkpoint-get 1')).pipe).toBe(name);
        expect((await execute('/pass Manual | /checkpoint-create mesId=0')).pipe).toBe('Manual');
        expect(readCharacterChatSnapshot(session, 'Aria', 'Manual').messages).toEqual([{ mes: '{{char}}' }]);
        selectChat({ characterId: 'Aria', chatId: name });
        expect((await execute('/checkpoint-parent')).pipe).toBe('main');
        expect((await execute('/checkpoint-create')).pipe).toBe('main - Checkpoint #3');
    });
    test('checkpoint-create preserves a headerless group parent and never adopts another group’s missing chat', async () => {
        const chatId = 'Checkpoint #4 - Shared';
        saveGroup(session, { groupId: 'Readers', group: { name: 'Readers', members: [], chats: [chatId], chat_id: chatId, extra: 'keep' } });
        saveGroup(session, { groupId: 'Other', group: { name: 'Other', members: [], chats: ['Shared - Checkpoint #1'], chat_id: 'Shared - Checkpoint #1' } });
        const file = path.join(session.directories.groupChats, chatId + '.jsonl');
        writeChat(file, [{ mes: 'first' }, { mes: 'second' }]);
        selectGroup('Readers', chatId);
        await expect(execute('/checkpoint-create Shared - Checkpoint #1')).rejects.toThrow(/attached/);
        const name = (await execute('/checkpoint-create mesId=0')).pipe;
        expect(name).toBe('Shared - Checkpoint #2');
        expect(readGroupConversation(session, 'Readers', chatId).snapshot).toMatchObject({ headerPresent: false, messages: [{ mes: 'first', extra: { bookmark_link: name } }, { mes: 'second' }] });
        expect(readGroupConversation(session, 'Readers', name).snapshot).toMatchObject({ chatMetadata: { main_chat: chatId }, messages: [{ mes: 'first' }] });
        expect((await getGroup(session, 'Readers')).group).toMatchObject({ chat_id: chatId, chats: [chatId, name], extra: 'keep' });
    });
    test('checkpoint-create refuses invalid ids, malformed rows, unsafe and occupied names without relinking', async () => {
        const file = resolveChatPath(session, 'Aria', 'main'), before = fs.readFileSync(file);
        for (const id of ['invalid', '1', '-1', '0.5']) expect((await execute(`/checkpoint-create mesId=${id} Forbidden`)).pipe).toBe('');
        await expect(execute('/checkpoint-create main')).rejects.toThrow(/already exists/);
        await expect(execute('/checkpoint-create ../escape')).rejects.toThrow(/valid identifier/);
        expect(fs.readFileSync(file)).toEqual(before);
        fs.appendFileSync(file, '\n{"mes":');
        await expect(execute('/checkpoint-create mesId=0 Forbidden')).rejects.toThrow(/JSONL/);
        expect(fs.existsSync(resolveChatPath(session, 'Aria', 'Forbidden'))).toBe(false);
    });
    test.each(['cancel', 'owner', 'selection', 'transcript', 'destination'])('checkpoint-create rechecks %s before reserving a file', async mode => {
        const controller = new SlashCommandAbortController();
        const file = resolveChatPath(session, 'Aria', 'main'), target = resolveChatPath(session, 'Aria', 'Target');
        host.publishNativeEffect = publish => {
            if (mode === 'cancel') controller.abort('Cancelled checkpoint.');
            if (mode === 'owner') active = false;
            if (mode === 'selection') selection.chatId = 'stale';
            if (mode === 'transcript') fs.appendFileSync(file, '\n{"mes":"newer"}');
            if (mode === 'destination') fs.writeFileSync(target, 'other');
            publish();
        };
        await expect(registry.commands['checkpoint-create'].callback({ _abortController: controller }, 'Target')).rejects.toThrow(/cancel|owner|selection|changed|exists/i);
        expect(fs.readFileSync(file, 'utf8')).not.toContain('bookmark_link');
        if (mode === 'destination') expect(fs.readFileSync(target, 'utf8')).toBe('other');
        else expect(fs.existsSync(target)).toBe(false);
    });
    test.each(['main', 'Target'])('checkpoint-create fences active and unresolved admissions on %s', async chatId => {
        const { record } = createGeneration({ handle: session.handle, directories: session.directories, clientRequestId: `checkpoint-${chatId}`, characterId: 'Aria', chatId, type: 'normal' });
        try {
            expect(beginGeneration(record)).toBe(true);
            await expect(execute('/checkpoint-create Target')).rejects.toThrow(/active generation/);
            fail(record, 'unknown', 'Uncertain checkpoint fixture.'); endGeneration(record);
            await expect(execute('/checkpoint-create Target')).rejects.toThrow(/unresolved/);
            expect(fs.existsSync(resolveChatPath(session, 'Aria', 'Target'))).toBe(false);
            expect((await execute('/checkpoint-get')).pipe).toBe('');
        } finally { fail(record, 'validation', 'Fixture cleanup.'); endGeneration(record); }
    });
    test.each([
        ['Story - Checkpoint #1 - Checkpoint #2', '', 'Story - Checkpoint #1 -'],
        ['Story Checkpoint #3', '  {{char}} | /pass other  ', '  {{char}} | /pass other  '],
        ['Checkpoint #1 - Story', null, ''],
        ['Ordinary', false, ''],
    ])('reads the checkpoint parent of %s without evaluating it or writing inferred metadata', async (chatId, main_chat, expected) => {
        createChat(session, 'Aria', chatId, '', 'Aria', { metadata: { main_chat } });
        selectChat({ characterId: 'Aria', chatId });
        const file = resolveChatPath(session, 'Aria', chatId), before = fs.readFileSync(file);
        expect((await execute('/pass ignored | /checkpoint-parent')).pipe).toBe(expected);
        expect(fs.readFileSync(file)).toEqual(before);
        expect(emitted).toEqual([]);
    });
    test('checkpoint parent clears the pipe when no chat is selected', async () => {
        selectChat({ characterId: 'Aria' });
        expect((await execute('/pass ignored | /checkpoint-parent')).pipe).toBe('');
    });
    test.each([false, true])('checkpoint parent never infers from a group filename (headerless=%s)', async headerless => {
        const chatId = 'Shared Checkpoint #1';
        saveGroup(session, { groupId: 'Readers', group: { name: 'Readers', members: ['Aria.png'], chats: [chatId], chat_id: chatId } });
        selectGroup('Readers', chatId);
        const file = path.join(session.directories.groupChats, `${chatId}.jsonl`);
        const message = { name: 'Aria', mes: 'Hello' };
        writeChat(file, headerless ? [message] : [{ chat_metadata: { main_chat: 'Group parent' } }, message]);
        const before = fs.readFileSync(file);
        expect((await execute('/checkpoint-parent')).pipe).toBe(headerless ? '' : 'Group parent');
        expect(fs.readFileSync(file)).toEqual(before);
    });
    test('lists checkpoints from the complete selected transcript without evaluating or mutating stored links', async () => {
        const file = resolveChatPath(session, 'Aria', 'main');
        const rows = fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
        rows.push(
            { name: 'Aria', mes: 'first', extra: { bookmark_link: 'same' } },
            { name: 'Reader', mes: 'second', extra: {} },
            { name: 'Aria', mes: 'third', extra: { bookmark_link: 'same', private: 'not projected' } },
            { name: 'Reader', mes: 'fourth', extra: { bookmark_link: { opaque: true } } },
        );
        writeChat(file, rows);
        const before = fs.readFileSync(file), settingsBefore = readSettings(session.directories);
        expect((await execute('/checkpoint-list')).pipe).toBe('[1,3,4]');
        expect((await execute('/checkpoint-list links=true')).pipe).toBe('["same","same",{"opaque":true}]');
        expect((await execute('/checkpoint-list links=on')).pipe).toBe('["same","same",{"opaque":true}]');
        expect(fs.readFileSync(file)).toEqual(before);
        expect(readSettings(session.directories)).toEqual(settingsBefore);
        expect(emitted).toEqual([]);
    });
    test.each([false, true])('lists group checkpoints against the attached transcript and supports headerless rows (headerless=%s)', async headerless => {
        const group = { name: 'Readers', members: ['Aria.png'], chats: ['shared'], chat_id: 'shared' };
        saveGroup(session, { groupId: 'Readers', group });
        selection = { groupId: 'Readers', chatId: 'shared' };
        registry = new SlashCommandRegistry();
        registerNativeSlashCommands(registry, host, { ...resources, ...createNativeChatApi(host), getVariables: variables.get, replaceVariables: variables.replace });
        const file = path.join(session.directories.groupChats, 'shared.jsonl');
        const messages = [
            { name: 'Aria', mes: 'one', extra: { bookmark_link: 'Chapter' } },
            { name: 'Reader', mes: 'two', extra: { bookmark_link: '' } },
            { name: 'Aria', mes: 'three', extra: { bookmark_link: 'Chapter' } },
        ];
        writeChat(file, headerless ? messages : [{ chat_metadata: { retained: true } }, ...messages]);
        const before = fs.readFileSync(file);
        expect((await execute('/checkpoint-list')).pipe).toBe('[0,2]');
        expect((await execute('/checkpoint-list links=true')).pipe).toBe('["Chapter","Chapter"]');
        expect(fs.readFileSync(file)).toEqual(before);
    });
    test('gets one checkpoint link with source precedence, pipe coercion and nullish return semantics', async () => {
        const file = resolveChatPath(session, 'Aria', 'main');
        const rows = [JSON.parse(fs.readFileSync(file, 'utf8').split('\n')[0])];
        rows.push(
            { name: 'Aria', mes: 'zero', extra: { bookmark_link: 'zero-link' } },
            { name: 'Reader', mes: 'null', extra: { bookmark_link: null } },
            { name: 'Aria', mes: 'false', extra: { bookmark_link: false } },
            { name: 'Reader', mes: 'zero-value', extra: { bookmark_link: 0 } },
            { name: 'Aria', mes: 'opaque', extra: { bookmark_link: { opaque: true } } },
        );
        writeChat(file, rows);
        const before = fs.readFileSync(file), settingsBefore = readSettings(session.directories);
        expect((await execute('/checkpoint-get')).pipe).toBe('zero-link');
        expect((await execute('/checkpoint-get ""')).pipe).toBe('zero-link');
        expect((await execute('/checkpoint-get 1')).pipe).toBe('');
        expect((await execute('/checkpoint-get 2')).pipe).toBe('false');
        expect((await execute('/checkpoint-get 3')).pipe).toBe('0');
        expect((await execute('/checkpoint-get 4')).pipe).toBe('{"opaque":true}');
        expect((await execute('/pass 2 | /checkpoint-get')).pipe).toBe('false');
        expect((await execute('/pass 2 | /checkpoint-get mesId=4')).pipe).toBe('{"opaque":true}');
        expect((await execute('/checkpoint-get mesId=1 0')).pipe).toBe('');
        expect(fs.readFileSync(file)).toEqual(before);
        expect(readSettings(session.directories)).toEqual(settingsBefore);
        expect(emitted).toEqual([]);
    });
    test.each(['not-a-number', 'Infinity', '-1', '0.5', '99'])('diagnoses an invalid or missing checkpoint message ID (%s) without throwing', async input => {
        expect((await execute(`/checkpoint-get ${input}`)).pipe).toBe('');
        expect(diagnostics.at(-1)).toContain(input === 'not-a-number'
            ? 'Invalid message ID was provided'
            : 'Message for id');
    });
    test.each([false, true])('gets group checkpoint links through attached headed or headerless snapshots (headerless=%s)', async headerless => {
        const group = { name: 'Readers', members: ['Aria.png'], chats: ['shared'], chat_id: 'shared' };
        saveGroup(session, { groupId: 'Readers', group });
        selection = { groupId: 'Readers', chatId: 'shared' };
        registry = new SlashCommandRegistry();
        registerNativeSlashCommands(registry, host, { ...resources, ...createNativeChatApi(host), getVariables: variables.get, replaceVariables: variables.replace });
        const file = path.join(session.directories.groupChats, 'shared.jsonl');
        const messages = [
            { name: 'Aria', mes: 'first', extra: { bookmark_link: 'first-link' } },
            { name: 'Reader', mes: 'second', extra: { bookmark_link: 'second-link' } },
        ];
        writeChat(file, headerless ? messages : [{ chat_metadata: { retained: true } }, ...messages]);
        const before = fs.readFileSync(file);
        expect((await execute('/checkpoint-get')).pipe).toBe('first-link');
        expect((await execute('/checkpoint-get 1')).pipe).toBe('second-link');
        expect(fs.readFileSync(file)).toEqual(before);
    });
    test('rejects corrupt and detached checkpoint reads before later pipeline effects', async () => {
        const file = resolveChatPath(session, 'Aria', 'main');
        fs.appendFileSync(file, '{"mes":');
        await expect(execute('/checkpoint-get 0 | /setglobalvar key=checkpoint-get-followup forbidden')).rejects.toThrow('invalid UTF-8 or JSONL rows');
        await expect(execute('/checkpoint-parent | /setglobalvar key=checkpoint-get-followup forbidden')).rejects.toThrow('invalid UTF-8 or JSONL rows');
        expect(variables.get({ type: 'global' })).not.toHaveProperty('checkpoint-get-followup');
        const group = { name: 'Readers', members: ['Aria.png'], chats: ['shared'], chat_id: 'shared' };
        saveGroup(session, { groupId: 'Readers', group });
        selection = { groupId: 'Readers', chatId: 'shared' };
        registry = new SlashCommandRegistry();
        registerNativeSlashCommands(registry, host, { ...resources, ...createNativeChatApi(host), getVariables: variables.get, replaceVariables: variables.replace });
        const groupFile = path.join(session.directories.groupChats, 'shared.jsonl');
        writeChat(groupFile, [{ name: 'Aria', mes: 'retained', extra: { bookmark_link: 'Chapter' } }]);
        fs.writeFileSync(path.join(session.directories.groups, 'Readers.json'), JSON.stringify({ ...group, chats: [], chat_id: 'shared' }));
        await expect(execute('/checkpoint-get 0 | /setglobalvar key=checkpoint-get-followup forbidden')).rejects.toThrow('not attached');
        await expect(execute('/checkpoint-parent | /setglobalvar key=checkpoint-get-followup forbidden')).rejects.toThrow('not attached');
        expect(variables.get({ type: 'global' })).not.toHaveProperty('checkpoint-get-followup');
    });
    test('rejects corrupt or detached checkpoint transcripts before any later pipeline command', async () => {
        const file = resolveChatPath(session, 'Aria', 'main');
        fs.appendFileSync(file, '{"mes":');
        await expect(execute('/checkpoint-list | /setglobalvar key=checkpoint-followup forbidden')).rejects.toThrow('invalid UTF-8 or JSONL rows');
        expect(variables.get({ type: 'global' })).not.toHaveProperty('checkpoint-followup');
        const group = { name: 'Readers', members: ['Aria.png'], chats: ['shared'], chat_id: 'shared' };
        saveGroup(session, { groupId: 'Readers', group });
        selection = { groupId: 'Readers', chatId: 'shared' };
        registry = new SlashCommandRegistry();
        registerNativeSlashCommands(registry, host, { ...resources, ...createNativeChatApi(host), getVariables: variables.get, replaceVariables: variables.replace });
        const groupFile = path.join(session.directories.groupChats, 'shared.jsonl');
        writeChat(groupFile, [{ name: 'Aria', mes: 'retained', extra: { bookmark_link: 'Chapter' } }]);
        fs.writeFileSync(path.join(session.directories.groups, 'Readers.json'), JSON.stringify({ ...group, chats: [], chat_id: 'shared' }));
        await expect(execute('/checkpoint-list | /setglobalvar key=checkpoint-followup forbidden')).rejects.toThrow('not attached');
        expect(variables.get({ type: 'global' })).not.toHaveProperty('checkpoint-followup');
    });
    test('reads stored script injections verbatim without expanding text, executing filters or changing storage', async () => {
        const file = resolveChatPath(session, 'Aria', 'main');
        const rows = fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
        const injects = {
            scene: { value: '{{char}} <b>scene</b>', position: 1, depth: 4, scan: false, role: 0, filter: '/setglobalvar key=filter-ran yes', future: { keep: [1, false] } },
            ['__proto__']: { value: 'Own property', position: -1, depth: 0, scan: true, role: 2 },
            prompt: { value: 12, position: 0, depth: 2 },
            before: { value: null, position: 2, depth: 3, scan: null, role: null },
            unknown: { value: ['a', 'b'], position: '1', depth: 5, scan: 0, role: false },
            inherited: { value: 'kept', position: 'toString' },
        };
        rows[0].chat_metadata = { ...rows[0].chat_metadata, opaque: { keep: true }, script_injects: injects };
        writeChat(file, rows);
        const before = fs.readFileSync(file), settingsBefore = readSettings(session.directories);
        expect((await execute('/listinjects return=object')).pipe).toBe(JSON.stringify(injects));
        expect((await execute('/listinjects return=pipe')).pipe).toBe('### Script injections:\n' + [
            '* **scene**: <code>{{char}} <b>scene</b></code> (IN_CHAT, depth: 4, scan: false, role: 0)',
            '* **__proto__**: <code>Own property</code> (NONE, depth: 0, scan: true, role: 2)',
            '* **prompt**: <code>12</code> (IN_PROMPT, depth: 2, scan: false, role: 0)',
            '* **before**: <code>null</code> (BEFORE_PROMPT, depth: 3, scan: false, role: 0)',
            '* **unknown**: <code>a,b</code> (unknown, depth: 5, scan: 0, role: false)',
            '* **inherited**: <code>kept</code> (unknown, depth: undefined, scan: false, role: 0)',
        ].join('\n'));
        expect((await execute('/listinjects return=console')).pipe).toBe('');
        expect(diagnostics).toEqual([JSON.stringify(injects)]);
        expect((await execute('/listinjects return=none')).pipe).toBe('');
        expect(fs.readFileSync(file)).toEqual(before);
        expect(readSettings(session.directories)).toEqual(settingsBefore);
        expect(emitted).toEqual([]);
    });

    test.each([false, true])('reads group script injections during a shared generation without creating metadata (headerless=%s)', async headerless => {
        const group = { name: 'Readers', members: ['Aria.png'], chats: ['shared'], chat_id: 'shared' };
        for (const groupId of ['Readers', 'Alias']) saveGroup(session, { groupId, group });
        selection = { groupId: 'Readers', chatId: 'shared' };
        registry = new SlashCommandRegistry();
        registerNativeSlashCommands(registry, host, { ...resources, ...createNativeChatApi(host), getVariables: variables.get, replaceVariables: variables.replace });
        const file = path.join(session.directories.groupChats, 'shared.jsonl');
        const injects = headerless ? {} : { scene: { value: '{{char}}', position: 1, depth: 4, filter: '/setglobalvar key=forbidden yes', opaque: { keep: true } } };
        const messages = [{ name: 'Past', mes: 'Retained history', extra: { keep: true } }];
        writeChat(file, headerless ? messages : [{ chat_metadata: { script_injects: injects, keep: true } }, ...messages]);
        const bytes = fs.readFileSync(file), settings = readSettings(session.directories);
        const { record } = createGeneration({ handle: session.handle, directories: session.directories, clientRequestId: 'group-injection-observation', characterId: 'Alias', targetKind: 'group', chatId: 'shared', type: 'normal' });
        try {
            expect((await execute('/listinjects return=object')).pipe).toBe(JSON.stringify(injects));
            expect((await execute('/listinjects return=pipe')).pipe).toBe('### Script injections:\n' + (headerless ? 'No script injections for the current chat' : '* **scene**: <code>{{char}}</code> (IN_CHAT, depth: 4, scan: false, role: 0)'));
            for (const type of ['console', 'none']) expect((await execute(`/listinjects return=${type}`)).pipe).toBe('');
            expect(diagnostics).toEqual([JSON.stringify(injects)]);
            expect(fs.readFileSync(file)).toEqual(bytes);
            expect(readSettings(session.directories)).toEqual(settings);
            expect(emitted).toEqual([]);
            fs.appendFileSync(file, '{"mes":');
            const corrupt = fs.readFileSync(file);
            for (const type of ['object', 'pipe', 'console', 'none']) await expect(execute(`/listinjects return=${type} | /setglobalvar key=forbidden yes`)).rejects.toThrow('invalid UTF-8 or JSONL rows');
            expect(fs.readFileSync(file)).toEqual(corrupt);
            expect(readSettings(session.directories)).toEqual(settings);
            writeChat(file, headerless ? messages : [{ chat_metadata: { script_injects: injects, keep: true } }, ...messages]);
            fs.writeFileSync(path.join(session.directories.groups, 'Readers.json'), JSON.stringify({ ...group, chats: ['different'], chat_id: 'different' }));
            for (const type of ['object', 'pipe', 'console', 'none']) await expect(execute(`/listinjects return=${type} | /setglobalvar key=forbidden yes`)).rejects.toThrow('not attached');
            expect(fs.readFileSync(file)).toEqual(bytes);
            expect(readSettings(session.directories)).toEqual(settings);
        } finally { fail(record, 'test_cleanup', 'Read-only injection test finished.'); }
    });

    test('returns empty script injections for absent metadata and an unselected chat without persisting defaults', async () => {
        const file = resolveChatPath(session, 'Aria', 'main');
        let before = fs.readFileSync(file);
        expect((await execute('/listinjects return=object')).pipe).toBe('{}');
        expect((await execute('/listinjects return=pipe')).pipe).toBe('### Script injections:\nNo script injections for the current chat');
        expect(fs.readFileSync(file)).toEqual(before);
        const rows = before.toString('utf8').trim().split('\n').map(JSON.parse);
        rows[0].chat_metadata.script_injects = null;
        writeChat(file, rows);
        before = fs.readFileSync(file);
        expect((await execute('/listinjects return=object')).pipe).toBe('{}');
        expect(fs.readFileSync(file)).toEqual(before);
        selection = {};
        const unselected = new SlashCommandRegistry();
        registerNativeSlashCommands(unselected, host, { ...resources, getVariables: variables.get, replaceVariables: variables.replace });
        expect((await executeNativeSlash('/listinjects return=object', { registry: unselected, assertActive: host.assertActive })).pipe).toBe('{}');
        expect((await executeNativeSlash('/listinjects return=pipe', { registry: unselected, assertActive: host.assertActive })).pipe).toBe('### Script injections:\nNo script injections for the current chat');
        await expect(executeNativeSlash('/listvar return=none | /setglobalvar key=forbidden yes', { registry: unselected, assertActive: host.assertActive })).rejects.toThrow('Select a conversation');
        await expect(executeNativeSlash('/listinjects return=chat-text | /setglobalvar key=forbidden yes', { registry: unselected, assertActive: host.assertActive })).rejects.toThrow('No active chat is selected');
        await expect(executeNativeSlash('/listinjects return=chat-html | /setglobalvar key=forbidden yes', { registry: unselected, assertActive: host.assertActive })).rejects.toThrow('No active chat is selected');
        expect(variables.get({ type: 'global' })).not.toHaveProperty('forbidden');
    });

    test.each(['sys', 'comment', 'send', 'sendas name=Aria', 'char-get field=description'])('formats /%s chat-html through the shared safe sink without granting active HTML', async command => {
        const markup = '<b onclick="unsafe()">HTML value</b><script>unsafe()</script><img src="https://private.invalid/image"><iframe src="https://private.invalid">secret frame</iframe>';
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria', description: markup } });
        const file = resolveChatPath(session, 'Aria', 'main');
        const original = fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
        expect((await execute(`/${command} return=chat-html ${command.startsWith('char-get') ? '' : markup}`)).pipe).toBe('');
        const rows = fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
        expect(rows.slice(1, original.length)).toEqual(original.slice(1));
        expect(rows.at(-1)).toMatchObject({ name: 'SillyTavern System', is_user: false, is_system: true, extra: { type: 'generic', swipeable: false } });
        expect(rows.at(-1).mes).toContain('<b>HTML value</b>');
        expect(rows.at(-1).mes).not.toMatch(/unsafe|secret frame|private\.invalid|<script|<img|<iframe|\bonclick=/);
        expect(rows).toHaveLength(original.length + (command.startsWith('char-get') ? 1 : 2));
        expect(diagnostics).toEqual([]);
    });

    test.each(['listvar', 'listinjects'])('rejects unavailable /%s returns and unsafe snapshots before later pipeline effects', async command => {
        const file = resolveChatPath(session, 'Aria', 'main');
        const before = fs.readFileSync(file), settingsBefore = readSettings(session.directories);
        for (const type of [' return=invalid', ' return=Toast-html', ' return=Object', ' return=PIPE', ' return=" pipe "', ' return=unknown']) {
            await expect(execute(`/${command}${type} | /setglobalvar key=forbidden yes`)).rejects.toThrow(`/${command} supports return=pipe, object, console, none, chat-html, chat-text, popup-html, popup-text, toast-html or toast-text`);
        }
        for (const type of ['', ' return=popup-html', ' return=popup-text', ' return=toast-html', ' return=toast-text']) {
            await expect(execute(`/${command}${type} | /setglobalvar key=forbidden yes`)).rejects.toThrow('requires a connected native display');
        }
        expect(fs.readFileSync(file)).toEqual(before);
        fs.appendFileSync(file, '{"mes":');
        const corrupt = fs.readFileSync(file);
        for (const type of ['pipe', 'object', 'console', 'none', 'chat-html', 'chat-text', 'popup-html', 'popup-text', 'toast-html', 'toast-text']) {
            await expect(execute(`/${command} return=${type} | /setglobalvar key=forbidden yes`)).rejects.toThrow(command === 'listvar' ? 'unreadable transcript data' : 'invalid UTF-8 or JSONL rows');
        }
        expect(fs.readFileSync(file)).toEqual(corrupt);
        active = false;
        await expect(execute(`/${command} return=console | /setglobalvar key=forbidden yes`)).rejects.toThrow('owner lost');
        expect(diagnostics).toEqual([]);
        expect(readSettings(session.directories)).toEqual(settingsBefore);
    });
    test.each([
        ['listvar', 'variable coercion'],
        ['listinjects', 'null entry'],
        ['listinjects', 'injection value coercion'],
    ])('propagates /%s %s failures for every sink before output or later writes', async (command, failure) => {
        const file = resolveChatPath(session, 'Aria', 'main');
        if (command === 'listvar') variables.replace({ broken: { toString: null } }, { type: 'chat' });
        else {
            const rows = fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
            rows[0].chat_metadata.script_injects = { broken: failure === 'null entry' ? null : { value: { toString: null }, position: 1 } };
            writeChat(file, rows);
        }
        const before = fs.readFileSync(file), settingsBefore = readSettings(session.directories);
        for (const type of ['pipe', 'object', 'console', 'none', 'chat-html', 'chat-text', 'popup-html', 'popup-text', 'toast-html', 'toast-text']) {
            await expect(execute(`/${command} return=${type} | /setglobalvar key=forbidden yes`)).rejects.toThrow(/position|primitive value/);
        }
        expect(diagnostics).toEqual([]);
        expect(fs.readFileSync(file)).toEqual(before);
        expect(readSettings(session.directories)).toEqual(settingsBefore);
        if (command === 'listvar') {
            // Source scope filtering skips conversion of excluded values, not their JSON rows.
            expect(JSON.parse((await execute('/listvar scope=global return=object')).pipe)).toContainEqual({ key: 'broken', value: { toString: null }, scope: 'local' });
        }
    });

    test.each(['toast-html', 'toast-text'])('isolated-browser native commands cannot inherit the native %s sink', async type => {
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria', description: 'Literal card' } });
        const isolated = new SlashCommandRegistry();
        registerNativeSlashCommands(isolated, host, { ...resources, ...createNativeChatApi(host), getVariables: variables.get, replaceVariables: variables.replace }, { nativeComposer: false });
        const file = resolveChatPath(session, 'Aria', 'main'), before = fs.readFileSync(file), settingsBefore = readSettings(session.directories);
        for (const command of ['listvar', 'listchatvar', 'listinjects', 'char-get field=description', 'char-data field=description']) {
            await expect(executeNativeSlash(`/${command} return=${type} | /setglobalvar key=forbidden yes`, { registry: isolated, assertActive: host.assertActive })).rejects.toThrow('isolated browser realm requires its reviewed source callback');
        }
        expect(fs.readFileSync(file)).toEqual(before);
        expect(readSettings(session.directories)).toEqual(settingsBefore);
        expect(diagnostics).toEqual([]);
    });


    test.each(['listvar', 'listinjects'].flatMap(command => ['console', 'chat-html', 'chat-text', 'toast-html', 'toast-text'].map(type => [command, type])))('fences /%s return=%s cancellation, session and selection without observable output or later effects', async (command, type) => {
        const file = resolveChatPath(session, 'Aria', 'main');
        const before = fs.readFileSync(file), settingsBefore = readSettings(session.directories);
        const controller = new SlashCommandAbortController();
        host.emit = async () => { controller.abort('Cancelled list.', true); };
        expect(await executeNativeSlash(`/event-emit event=cancel-list | /${command} return=${type} | /setglobalvar key=forbidden yes`, { registry, abortController: controller })).toMatchObject({ isAborted: true });
        for (const mode of ['selection', 'session']) {
            const savedSession = session, savedSelection = { ...selection };
            host.emit = async () => { if (mode === 'selection') selection.chatId = 'other'; else session = { ...session }; };
            await expect(execute(`/event-emit event=change-owner | /${command} return=${type} | /setglobalvar key=forbidden yes`)).rejects.toThrow('owner selection changed');
            session = savedSession; selection = savedSelection;
        }
        expect(diagnostics).toEqual([]);
        expect(fs.readFileSync(file)).toEqual(before);
        expect(readSettings(session.directories)).toEqual(settingsBefore);
        expect(variables.get({ type: 'global' })).not.toHaveProperty('forbidden');
    });
    test.each(['listvar', 'listinjects'].flatMap(command => ['chat-html', 'chat-text'].flatMap(type => ['character', 'group'].map(target => [command, type, target]))))('fences /%s %s output during active and unresolved %s generation', async (command, type, target) => {
        if (target === 'group') {
            for (const groupId of ['Readers', 'Alias']) saveGroup(session, { groupId, group: { name: groupId, members: [], chats: ['shared'], chat_id: 'shared' } });
            fs.writeFileSync(path.join(session.directories.groupChats, 'shared.jsonl'), JSON.stringify({ name: 'Historical', mes: 'First', extra: { opaque: true } }) + '\n');
            selectGroup('Readers', 'shared');
        }
        const file = target === 'group' ? path.join(session.directories.groupChats, 'shared.jsonl') : resolveChatPath(session, 'Aria', 'main');
        const before = fs.readFileSync(file), settingsBefore = readSettings(session.directories);
        const { record } = createGeneration({ handle: session.handle, directories: session.directories, clientRequestId: `list-${type}-${command}-${target}`, characterId: target === 'group' ? 'Alias' : 'Aria', targetKind: target, chatId: selection.chatId, type: 'normal' });
        try {
            expect(beginGeneration(record)).toBe(true);
            await expect(execute(`/${command} return=${type} | /setglobalvar key=forbidden yes`)).rejects.toThrow(/active|generation/i);
            fail(record, 'unknown', 'Uncertain list output fixture.'); endGeneration(record);
            await expect(execute(`/${command} return=${type} | /setglobalvar key=forbidden yes`)).rejects.toThrow(/unresolved|generation/i);
            expect(record.providerDispatched).not.toBe(true);
            expect(fs.readFileSync(file)).toEqual(before);
            expect(readSettings(session.directories)).toEqual(settingsBefore);
            expect(emitted).toEqual([]);
        } finally { fail(record, 'validation', 'Fixture cleanup.'); endGeneration(record); }
    });
    test.each(['listvar', 'listinjects'].flatMap(command => ['chat-html', 'chat-text'].map(type => [command, type])))('rejects /%s %s expansion or complete JSONL overflow before publication and later pipeline effects', async (command, type) => {
        const file = resolveChatPath(session, 'Aria', 'main');
        if (command === 'listvar' && type === 'chat-text') variables.replace({ markup: '<'.repeat(2 * 1024 * 1024) }, { type: 'global' });
        else {
            const rows = fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
            rows[0].chat_metadata.script_injects = { scene: { value: 'Bounded', position: 1, depth: 0 } };
            rows[1].extra = { ...rows[1].extra, padding: '' };
            rows[1].extra.padding = 'x'.repeat(8 * 1024 * 1024 - Buffer.byteLength(rows.map(row => JSON.stringify(row)).join('\n')) - 1);
            writeChat(file, rows);
            expect(fs.statSync(file).size).toBe(8 * 1024 * 1024 - 1);
        }
        const before = fs.readFileSync(file), settingsBefore = readSettings(session.directories), diagnosticsBefore = [...diagnostics], emittedBefore = [...emitted];
        await expect(execute(`/${command} return=${type} scope=global | /setglobalvar key=forbidden yes`)).rejects.toThrow('Chat publication exceeds 8 MiB');
        expect(fs.readFileSync(file).equals(before)).toBe(true);
        expect(readSettings(session.directories)).toEqual(settingsBefore);
        expect(diagnostics).toEqual(diagnosticsBefore);
        expect(emitted).toEqual(emittedBefore);
    });

    test.each(['active', 'unresolved'])('allows observation-only list commands during %s generation', async mode => {
        const file = resolveChatPath(session, 'Aria', 'main');
        const before = fs.readFileSync(file), settingsBefore = readSettings(session.directories);
        const { record } = createGeneration({ handle: session.handle, directories: session.directories, clientRequestId: 'list-' + mode, characterId: 'Aria', chatId: 'main', type: 'normal' });
        try {
            expect(beginGeneration(record)).toBe(true);
            if (mode === 'unresolved') { fail(record, 'unknown', 'Uncertain fixture outcome.'); endGeneration(record); }
            expect((await execute('/listvar return=object')).pipe).toBe('[{"key":"total","value":4,"scope":"global"}]');
            expect((await execute('/listinjects return=object')).pipe).toBe('{}');
            expect((await execute('/listvar return=none | /listinjects return=none')).pipe).toBe('');
            expect(fs.readFileSync(file)).toEqual(before);
            expect(readSettings(session.directories)).toEqual(settingsBefore);
        } finally { fail(record, 'validation', 'Fixture cleanup.'); endGeneration(record); }
    });

    test('changes only future narrator names and resets an empty sysname to System', async () => {
        const file = resolveChatPath(session, 'Aria', 'main');
        const read = () => fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
        const initial = read();
        initial[0].chat_metadata.opaque = { retained: true };
        writeChat(file, initial);
        expect((await execute('/sysname " Stage "')).pipe).toBe('');
        expect(read()).toEqual([{ ...initial[0], chat_metadata: { ...initial[0].chat_metadata, narrator_name: ' Stage ' } }, initial[1]]);
        expect(emitted).toEqual([]);
        await execute('/sys First scene');
        expect(read().at(-1).name).toBe(' Stage ');
        expect((await execute('/sysname')).pipe).toBe('');
        await execute('/sys Second scene');
        const saved = read();
        expect(saved[0].chat_metadata).toEqual({ ...initial[0].chat_metadata, narrator_name: 'System', tainted: true });
        expect(saved[2]).toMatchObject({ name: ' Stage ', mes: 'First scene' });
        expect(saved[3]).toMatchObject({ name: 'System', mes: 'Second scene' });
        expect(emitted).toEqual([1, 2].map(index => ({ event: 'message_sent', args: [index] })));
    });

    test('persists narrator messages with source names, metadata, macros, quotes and return values', async () => {
        const file = resolveChatPath(session, 'Aria', 'main');
        const initial = fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
        initial[0].chat_metadata.narrator_name = 'Stage';
        initial[0].chat_metadata.opaque = { retained: true };
        writeChat(file, initial);
        const returned = JSON.parse((await execute('/sys return=object compact=true at=-1  A {{char}} scene  ')).pipe);
        expect(returned).toMatchObject({ name: 'Stage', is_user: false, is_system: '', mes: 'A Aria scene', force_avatar: 'img/five.png',
            extra: { type: 'narrator', bias: null, isSmallSys: true, api: 'manual', model: 'slash command' } });
        expect(returned.send_date).toBe(new Date(returned.extra.gen_id).toISOString());
        let saved = fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
        expect(saved).toEqual([{ ...initial[0], chat_metadata: { ...initial[0].chat_metadata, tainted: true } }, returned, initial[1]]);
        expect((await execute('/nar raw=false return=pipe "unquoted"')).pipe).toBe('unquoted');
        expect((await execute('/sys return=pipe "quoted"')).pipe).toBe('"quoted"');
        expect((await execute('/sys name="" quiet')).pipe).toBe('');
        saved = fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
        expect(saved.at(-1).name).toBe('');
        expect(saved.at(-1).mes).toBe('quiet');
        expect(emitted).toEqual([0, 2, 3, 4].map(index => ({ event: 'message_sent', args: [index] })));
    });

    test('persists source hidden comments without inheriting narrator names or bias fields', async () => {
        await execute('/sysname Different narrator');
        const file = resolveChatPath(session, 'Aria', 'main');
        const returned = JSON.parse((await execute('/comment return=object compact=true at=-1 A {{char}} note')).pipe);
        expect(returned).toMatchObject({ name: 'Note', is_user: false, is_system: true, mes: 'A Aria note', force_avatar: 'img/quill.png',
            extra: { type: 'comment', isSmallSys: true, api: 'manual', model: 'slash command' } });
        expect(returned.extra).not.toHaveProperty('bias');
        expect(returned.send_date).toBe(new Date(returned.extra.gen_id).toISOString());
        expect((await execute('/comment raw=false return=pipe "unquoted"')).pipe).toBe('unquoted');
        expect((await execute('/comment return=pipe "quoted"')).pipe).toBe('"quoted"');
        expect((await execute('/comment Hidden note')).pipe).toBe('');
        const saved = fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
        expect(saved[0].chat_metadata).toMatchObject({ narrator_name: 'Different narrator', tainted: true });
        expect(saved[1]).toEqual(returned);
        expect((await execute('/messages hidden=off 0-4')).pipe).toBe('Aria: Hello');
        expect(emitted).toEqual([0, 2, 3, 4].map(index => ({ event: 'message_sent', args: [index] })));
    });

    test('sends source user rows through ordered storage regex and native macros without manual assistant metadata', async () => {
        const rule = (findRegex, replaceString) => ({ placement: [1], findRegex, replaceString, trimStrings: [] });
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria', extensions: { regex_scripts: [rule('/preset/g', 'scoped')] } } });
        const settings = readSettings(session.directories);
        settings.oai_settings.preset_settings_openai = 'Input preset';
        settings.oai_settings.extensions = { regex_scripts: [rule('/global/g', 'preset')] };
        settings.extension_settings = { ...settings.extension_settings, regex: [rule('/raw/g', 'global'), { ...rule('/scoped/g', 'display-only'), markdownOnly: true }], character_allowed_regex: ['Aria.png'], preset_allowed_regex: { openai: ['Input preset'] } };
        settings.user_avatar = 'reader.png'; settings.power_user.personas = { 'reader.png': 'Reader' };
        writeSettings(session.directories, settings);
        const returned = JSON.parse((await execute('/send compact=true at=-1 return=object raw {{char}} {{setvar::side::kept}}{{getvar::side}}')).pipe);
        expect(returned).toMatchObject({ name: 'Reader', is_user: true, is_system: false, mes: 'scoped Aria kept', force_avatar: '/thumbnail?type=persona&file=reader.png' });
        expect(returned.extra).toEqual({ isSmallSys: true });
        expect(returned).not.toHaveProperty('swipes');
        const file = resolveChatPath(session, 'Aria', 'main');
        const rows = fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
        expect(rows[0].chat_metadata).toMatchObject({ tainted: true, variables: { side: 'kept' } });
        expect(rows[1]).toEqual(returned);
        expect(rows[2].mes).toBe('Hello');
        expect(emitted).toEqual([{ event: 'message_sent', args: [0] }]);
        expect((await execute('/send raw=false return=pipe "unquoted"')).pipe).toBe('unquoted');
        expect((await execute('/send return=pipe "quoted"')).pipe).toBe('"quoted"');
        expect((await execute('/send Added without generation')).pipe).toBe('');
    });

    test.each([['echo', 'current.png'], ['first.png', 'first.png'], ['missing', 'current.png'], ['', 'current.png']])('keeps literal user name %s while selecting the source Persona avatar', async (name, avatar) => {
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria' } });
        const settings = readSettings(session.directories);
        settings.user_avatar = 'current.png'; settings.power_user.personas = { 'first.png': 'Écho', 'current.png': 'Écho' };
        writeSettings(session.directories, settings);
        const returned = JSON.parse((await execute(`/send name="${name}" return=object Text`)).pipe);
        expect(returned.name).toBe(name);
        expect(returned.force_avatar).toBe(`/thumbnail?type=persona&file=${avatar}`);
        expect(returned).not.toHaveProperty('original_avatar');
    });

    test('preserves user bias without hiding the row or forcing an unregistered avatar', async () => {
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria' } });
        const settings = readSettings(session.directories);
        settings.user_avatar = 'unregistered.png'; settings.power_user.personas = {};
        writeSettings(session.directories, settings);
        const returned = JSON.parse((await execute('/send return=object {{bias "steer"}} Some {{unknown}}')).pipe);
        expect(returned).toMatchObject({ name: 'Reader', is_user: true, is_system: false, mes: 'Some', extra: { bias: ' steer', isSmallSys: false } });
        expect(returned).not.toHaveProperty('force_avatar');
    });

    test.each([
        ['gpt-4', 64, 'Hello world', 8],
        ['gpt-3.5-turbo-0301', 64, 'Hello world', 18],
        ['gpt-4', 0, 'Hello world', 4],
        ['gpt-4', 64, '你好😀', 10],
        ['gpt-4', 64, '', 0],
    ])('/send counts processed user text with source model %s and padding %s: %s', async (model, padding, text, expected) => {
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria' } });
        const settings = readSettings(session.directories);
        settings.oai_settings.custom_model = model;
        settings.power_user.message_token_count_enabled = true;
        settings.power_user.token_padding = padding;
        settings.extension_settings.regex = [{ placement: [1], findRegex: '/raw/g', replaceString: 'source output', trimStrings: [] }];
        writeSettings(session.directories, settings);
        host.applyMacroLike = value => value.replace('source output', text);
        const before = fs.readFileSync(path.join(session.directories.root, 'settings.json'));
        const returned = JSON.parse((await execute('/send return=object raw')).pipe);
        expect(returned).toMatchObject({ is_user: true, mes: text, extra: { token_count: expected, isSmallSys: false } });
        expect(fs.readFileSync(resolveChatPath(session, 'Aria', 'main'), 'utf8').trim().split('\n').map(JSON.parse).at(-1)).toEqual(returned);
        expect(fs.readFileSync(path.join(session.directories.root, 'settings.json'))).toEqual(before);
        expect(emitted).toEqual([{ event: 'message_sent', args: [1] }]);
    });

    test('/send counts before bias removes unknown macros', async () => {
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria' } });
        const settings = readSettings(session.directories);
        settings.oai_settings.custom_model = 'gpt-4'; settings.power_user.message_token_count_enabled = true;
        writeSettings(session.directories, settings);
        const count = Number((await execute('/tokens Hello {{unknown}} world')).pipe);
        host.applyMacroLike = () => 'Hello {{unknown}} world';
        const returned = JSON.parse((await execute('/send return=object {{bias "steer"}} raw')).pipe);
        expect(returned).toMatchObject({ mes: 'Hello  world', extra: { bias: ' steer', token_count: count } });
        expect(count).toBeGreaterThan(8);
    });

    test('/send propagates token worker failure without appending, emitting or resuming the pipeline', async () => {
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria' } });
        const settings = readSettings(session.directories); settings.power_user.message_token_count_enabled = true; writeSettings(session.directories, settings);
        const file = resolveChatPath(session, 'Aria', 'main'), before = fs.readFileSync(file), post = Worker.prototype.postMessage;
        const spy = jest.spyOn(Worker.prototype, 'postMessage').mockImplementation(function (message, ...args) {
            if (message.payload?.operation === 'tokenCount') throw Error('Token worker unavailable.');
            return post.call(this, message, ...args);
        });
        try { await expect(execute('/send Must not append | /setglobalvar key=after-send forbidden')).rejects.toThrow('Prompt preparation input cannot be transferred safely.'); }
        finally { spy.mockRestore(); }
        expect(fs.readFileSync(file)).toEqual(before);
        expect(variables.get({ type: 'global' })).toEqual({ total: 4 });
        expect(emitted).toEqual([]);
    });

    test.each(['owner', 'selection', 'cancel', 'transcript', 'generation', 'Persona name', 'Persona avatar'])('/send fences %s during token counting without appending or later pipeline effects', async mode => {
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria' } });
        const settings = readSettings(session.directories); settings.oai_settings.custom_model = 'gpt-4'; settings.power_user.message_token_count_enabled = true; writeSettings(session.directories, settings);
        const file = resolveChatPath(session, 'Aria', 'main'), post = Worker.prototype.postMessage, controller = new SlashCommandAbortController();
        const callback = registry.commands.send.callback;
        let callbackPromise, record, counted = false, result, error;
        registry.commands.send.callback = (...args) => { callbackPromise = callback(...args); return callbackPromise; };
        const spy = jest.spyOn(Worker.prototype, 'postMessage').mockImplementation(function (message, ...args) {
            const result = post.call(this, message, ...args);
            if (message.payload?.operation === 'tokenCount') {
                counted = true; spy.mockRestore();
                if (mode === 'owner') active = false;
                else if (mode === 'selection') selection.chatId = 'other';
                else if (mode === 'cancel') controller.abort('Cancel send token counting.', true);
                else if (mode === 'transcript') {
                    const rows = fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse); rows[1].mes = 'Newer edit'; writeChat(file, rows);
                } else if (mode === 'generation') ({ record } = createGeneration({ handle: session.handle, directories: session.directories, clientRequestId: 'send-count-fence', characterId: 'Aria', chatId: 'main', type: 'normal' }));
                else {
                    const newer = readSettings(session.directories); newer[mode === 'Persona name' ? 'username' : 'user_avatar'] = 'Newer identity'; writeSettings(session.directories, newer);
                }
            }
            return result;
        });
        try {
            try { result = await executeNativeSlash('/send Hello world | /setglobalvar key=after-send forbidden', { registry, assertActive: host.assertActive, abortController: controller }); }
            catch (caught) { error = caught; }
            await callbackPromise?.catch(() => {});
            expect(counted).toBe(true);
            if (mode === 'cancel') { expect(error).toBeUndefined(); expect(result.isAborted).toBe(true); }
            else expect(error).toBeDefined();
            active = true;
            const rows = fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
            expect(rows.slice(1)).toEqual([expect.objectContaining({ mes: mode === 'transcript' ? 'Newer edit' : 'Hello' })]);
            expect(variables.get({ type: 'global' })).toEqual({ total: 4 });
            expect(emitted).toEqual([]);
        } finally { spy.mockRestore(); if (record) fail(record, 'validation', 'Fixture finished without provider dispatch.'); }
    });

    test('sendas resolves sender and avatar independently and creates source swipe metadata', async () => {
        for (const [characterId, name] of [['Aria', 'Aria'], ['Other card', 'Écho'], ['Portrait', 'Portrait Name']]) await saveCharacter(session, { characterId, card: { name } });
        const settings = readSettings(session.directories);
        settings.extension_settings.regex = [{ placement: [3], findRegex: '/raw/g', replaceString: 'filtered', trimStrings: [] }, { placement: [3], findRegex: '/filtered/g', replaceString: 'prompt-only', trimStrings: [], promptOnly: true }];
        writeSettings(session.directories, settings);
        const returned = JSON.parse((await execute('/sendas name=" Other card.png " avatar=Portrait compact=true return=object raw {{char}}')).pipe);
        expect(returned).toMatchObject({ name: 'Écho', is_user: false, is_system: '', mes: 'filtered Aria', force_avatar: '/thumbnail?type=avatar&file=Portrait.png', original_avatar: 'Portrait.png', swipe_id: 0, swipes: ['filtered Aria'] });
        expect(returned.extra).toEqual({ bias: null, gen_id: expect.any(Number), isSmallSys: true, api: 'manual', model: 'slash command' });
        expect(returned.swipe_info).toEqual([{ send_date: returned.send_date, gen_started: null, gen_finished: null, extra: returned.extra }]);
        expect(emitted).toEqual([{ event: 'message_received', args: [1, 'command'] }]);
        const current = JSON.parse((await execute('/sendas return=object Current')).pipe);
        expect(current.name).toBe('Aria');
        expect(current).not.toHaveProperty('force_avatar');
        expect(current).not.toHaveProperty('original_avatar');
        const literal = JSON.parse((await execute('/sendas name=Unknown return=object Literal')).pipe);
        expect(literal).toMatchObject({ name: 'Unknown', force_avatar: 'img/ai4.png', original_avatar: 'img/ai4.png' });
        const overridden = JSON.parse((await execute('/sendas name=Unknown avatar=Aria return=object Literal')).pipe);
        expect(overridden.name).toBe('Unknown');
        expect(overridden).not.toHaveProperty('force_avatar');
    });

    test('sendas uses its requested name for regex trim macros and extracts bias before final substitution', async () => {
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria' } });
        const settings = readSettings(session.directories);
        settings.extension_settings.regex = [{ placement: [3], findRegex: '/(rawActor)/g', replaceString: '$1', trimStrings: ['{{char}}'] }];
        writeSettings(session.directories, settings);
        const returned = JSON.parse((await execute('/sendas name=Actor return=object rawActor {{bias "steer"}}')).pipe);
        expect(returned.mes).toBe('raw {{bias "steer"}}');
        expect(returned.extra.bias).toBe(' steer');
        expect(returned.is_system).toBe(false);
        expect(returned.swipes).toEqual([returned.mes]);
    });

    test.each([false, true])('sendas retains a forced group-member avatar even when its card ID equals the group ID; header=%s', async header => {
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria' } });
        saveGroup(session, { groupId: 'Aria', group: { name: 'Group', members: ['Aria.png'], chats: ['shared'], chat_id: 'shared' } });
        const file = path.join(session.directories.groupChats, 'shared.jsonl');
        const rows = [{ name: 'Reader', is_user: true, mes: 'Question' }];
        writeChat(file, header ? [{ chat_metadata: { opaque: true } }, ...rows] : rows);
        selection = { groupId: 'Aria', chatId: 'shared' };
        registry = new SlashCommandRegistry();
        registerNativeSlashCommands(registry, host, { ...resources, ...createNativeChatApi(host), getVariables: variables.get, replaceVariables: variables.replace, substitudeMacros: text => text });
        const returned = JSON.parse((await execute('/sendas name=Aria return=object Answer')).pipe);
        expect(returned).toMatchObject({ name: 'Aria', mes: 'Answer', force_avatar: '/thumbnail?type=avatar&file=Aria.png', original_avatar: 'Aria.png' });
        expect(returned.swipes).toEqual(['Answer']);
        expect(fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse).at(-1)).toEqual(returned);
        expect(emitted).toEqual([{ event: 'message_received', args: [1, 'command'] }]);
    });

    test('sendas rejects a missing explicit avatar without appending and preserves post-commit listener edits', async () => {
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria' } });
        const file = resolveChatPath(session, 'Aria', 'main'), before = fs.readFileSync(file);
        expect((await execute('/sendas name=Aria avatar=Missing return=object Not published')).pipe).toBe('');
        expect(fs.readFileSync(file)).toEqual(before);
        expect(emitted).toEqual([]);
        host.emit = async (event, args) => {
            emitted.push({ event, args });
            const rows = fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
            expect(rows[args[0] + 1].mes).toBe('Published');
            rows[args[0] + 1].mes = 'Listener edit'; writeChat(file, rows);
        };
        expect((await execute('/sendas name=Aria return=pipe Published')).pipe).toBe('Published');
        expect(fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse).at(-1).mes).toBe('Listener edit');
        expect(emitted).toEqual([{ event: 'message_received', args: [1, 'command'] }]);
    });

    test.each(['user', 'assistant'].flatMap(type => ['transcript', 'selection', 'owner', 'generation', 'cancellation', 'Persona name', 'Persona avatar'].map(mode => [type, mode])))('prevents %s-message row and variable publication after a concurrent %s change', async (type, mode) => {
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria' } });
        const file = resolveChatPath(session, 'Aria', 'main'), controller = new AbortController();
        const settings = readSettings(session.directories);
        settings.extension_settings.regex = [{ placement: [3], findRegex: '/Must not append/g', replaceString: '{{setvar::late::forbidden}}{{setglobalvar::late::forbidden}}Must not append', trimStrings: [] }]; writeSettings(session.directories, settings);
        const pending = sendNativeSlashMessage({ ...host, assertActive: () => { host.assertActive(); if (controller.signal.aborted) throw Error('cancelled'); } }, type, '{{setvar::late::forbidden}}{{setglobalvar::late::forbidden}}Must not append', {}, text => text);
        let record;
        if (mode === 'transcript') {
            const rows = fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse); rows[1].mes = 'Newer edit'; writeChat(file, rows);
        } else if (mode === 'selection') selection.chatId = 'Other';
        else if (mode === 'owner') active = false;
        else if (mode === 'cancellation') controller.abort();
        else if (mode === 'Persona name' || mode === 'Persona avatar') {
            const newer = readSettings(session.directories);
            newer[mode === 'Persona name' ? 'username' : 'user_avatar'] = 'Newer identity';
            writeSettings(session.directories, newer);
        }
        else ({ record } = createGeneration({ handle: session.handle, directories: session.directories, clientRequestId: 'send-fence', characterId: 'Aria', chatId: 'main', type: 'normal' }));
        const before = fs.readFileSync(file), configuration = fs.readFileSync(path.join(session.directories.root, 'settings.json'));
        try {
            await expect(pending).rejects.toThrow();
            expect(fs.readFileSync(file)).toEqual(before);
            expect(fs.readFileSync(path.join(session.directories.root, 'settings.json'))).toEqual(configuration);
            expect(emitted).toEqual([]);
        } finally { if (record) fail(record, 'validation', 'Fixture finished without provider dispatch.'); }
    });

    test.each(['sys', 'comment', 'send', 'sendas'].flatMap(command => [['0', 0], ['-1', 0], ['-0', 1], ['0.5', 0.5], ['999', 1], ['oops', 1], ['-9', 1]].map(([at, index]) => [command, at, index])))('uses source /%s insertion semantics for at=%s', async (command, at, index) => {
        if (command === 'send' || command === 'sendas') await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria' } });
        const file = resolveChatPath(session, 'Aria', 'main');
        await execute(`/${command} at=${at} Inserted`);
        const saved = fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
        expect(saved.slice(1).map(row => row.mes)).toEqual(index < 1 ? ['Inserted', 'Hello'] : ['Hello', 'Inserted']);
        expect(emitted).toEqual([command === 'sendas' ? { event: 'message_received', args: [index, 'command'] } : { event: 'message_sent', args: [index] }]);
    });

    test('retains source bias-only narrator hiding and null bias fallback', async () => {
        const returned = JSON.parse((await execute('/sys return=object {{bias "soft"}}')).pipe);
        expect(returned).toMatchObject({ is_system: true, extra: { type: 'narrator', bias: ' soft' } });
        expect((await execute('/messages role=system hidden=off 0-1')).pipe).toBe('');
    });

    test.each(['sys', 'comment'])('reads the latest macro-written header and never overwrites /%s listener edits', async command => {
        const file = resolveChatPath(session, 'Aria', 'main');
        const read = () => fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
        registry = new SlashCommandRegistry();
        registerNativeSlashCommands(registry, host, { ...resources, ...createNativeChatApi(host), getVariables: variables.get, replaceVariables: variables.replace,
            substitudeMacros: text => {
                const rows = read(); rows[0].chat_metadata.variables = { fromMacro: 'retained' }; writeChat(file, rows);
                return text;
            },
        });
        host.emit = async (event, args) => {
            emitted.push({ event, args });
            const rows = read(); rows[args[0] + 1].mes = 'Listener edit'; writeChat(file, rows);
        };
        expect((await execute(`/${command} return=pipe Initial`)).pipe).toBe('Initial');
        expect(read()[0].chat_metadata).toMatchObject({ variables: { fromMacro: 'retained' }, tainted: true });
        expect(read().at(-1).mes).toBe('Listener edit');
        expect(emitted).toEqual([{ event: 'message_sent', args: [1] }]);
    });

    test.each(['owner', 'generation', 'header'])('narrator messages reject the %s fence before appending', async mode => {
        const file = resolveChatPath(session, 'Aria', 'main');
        let record;
        if (mode === 'owner') active = false;
        else if (mode === 'header') writeChat(file, [{ name: 'Aria', mes: 'Headerless' }]);
        else ({ record } = createGeneration({ handle: session.handle, directories: session.directories, clientRequestId: 'narrator-fence', characterId: 'Aria', chatId: 'main', type: 'normal' }));
        const before = fs.readFileSync(file);
        try {
            for (const command of ['/reroll-pick', '/sysname Forbidden', '/sys Must not append', '/comment Must not append', '/send Must not append', '/sendas name=Aria Must not append']) await expect(execute(command + ' | /setglobalvar key=late forbidden')).rejects.toThrow();
            expect(fs.readFileSync(file)).toEqual(before);
            expect(emitted).toEqual([]);
        } finally {
            if (record) fail(record, 'validation', 'Fixture finished without provider dispatch.');
        }
    });

    test.each(['sys', 'comment', 'send', 'sendas'])('/%s console output observes the committed message without adding a return row', async command => {
        if (command === 'send' || command === 'sendas') await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria' } });
        const file = resolveChatPath(session, 'Aria', 'main');
        const text = 'Literal <b> & "quoted"';
        expect((await execute(`/${command} return=console ${text}`)).pipe).toBe('');
        const rows = fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
        expect(rows.slice(1).map(row => row.mes)).toEqual(['Hello', text]);
        expect(diagnostics.map(JSON.parse)).toEqual([rows.at(-1)]);
        expect(emitted).toEqual([command === 'sendas' ? { event: 'message_received', args: [1, 'command'] } : { event: 'message_sent', args: [1] }]);
    });

    test.each(['sys', 'comment', 'send', 'sendas'])('/%s chat-text output adds one escaped generic row after the original event without evaluating return text', async command => {
        if (command === 'send' || command === 'sendas') await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria' } });
        const file = resolveChatPath(session, 'Aria', 'main');
        const text = '<img src=x onerror="boom"> & {{unknown}}';
        expect((await execute(`/${command} return=chat-text ${text}`)).pipe).toBe('');
        const rows = fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
        expect(rows.slice(1).map(row => row.mes)).toEqual(['Hello', text, '&lt;img src=x onerror=&quot;boom&quot;&gt; &amp; {{unknown}}']);
        expect(rows.at(-1)).toMatchObject({ name: 'SillyTavern System', is_user: false, is_system: true, extra: { type: 'generic', swipeable: false } });
        expect(emitted).toEqual([command === 'sendas' ? { event: 'message_received', args: [1, 'command'] } : { event: 'message_sent', args: [1] }]);
        expect(diagnostics).toEqual([]);
        expect(variables.get({ type: 'global' })).toEqual({ total: 4 });
    });

    test.each(['sys', 'comment', 'send', 'sendas'].flatMap(command => ['console', 'chat-text', 'toast-html', 'toast-text'].map(type => [command, type])))('cancellation after a committed /%s event prevents return=%s output and later writes', async (command, type) => {
        if (command === 'send' || command === 'sendas') await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria' } });
        const file = resolveChatPath(session, 'Aria', 'main'), controller = new SlashCommandAbortController();
        host.emit = async () => { controller.abort('Cancelled after publication'); };
        const result = await executeNativeSlash(`/${command} return=${type} Published once | /setglobalvar key=late forbidden`, { registry, assertActive: host.assertActive, substitute: text => text, abortController: controller });
        expect(result.isAborted).toBe(true);
        expect(fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse).slice(1).map(row => row.mes)).toEqual(['Hello', 'Published once']);
        expect(diagnostics).toEqual([]);
        expect(variables.get({ type: 'global' })).toEqual({ total: 4 });
    });

    test.each(['owner', 'session', 'selection'].flatMap(mode => ['console', 'chat-text'].map(type => [mode, type])))('post-commit %s loss prevents the return=%s sink without rolling back the first message', async (mode, type) => {
        const file = resolveChatPath(session, 'Aria', 'main');
        host.emit = async () => {
            if (mode === 'owner') active = false;
            else if (mode === 'session') session = { ...session };
            else selection.chatId = 'other';
        };
        await expect(execute(`/sys return=${type} Published once | /setglobalvar key=late forbidden`)).rejects.toThrow();
        expect(fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse).slice(1).map(row => row.mes)).toEqual(['Hello', 'Published once']);
        expect(diagnostics).toEqual([]);
        expect(readSettings(session.directories).extension_settings.variables.global).toEqual({ total: 4 });
    });

    test('a generation admitted by the first message event fences chat-text publication without deleting the committed message', async () => {
        const file = resolveChatPath(session, 'Aria', 'main');
        let record;
        host.emit = async () => { ({ record } = createGeneration({ handle: session.handle, directories: session.directories, clientRequestId: 'return-sink-fence', characterId: 'Aria', chatId: 'main', type: 'normal' })); };
        try {
            await expect(execute('/sys return=chat-text Published once | /setglobalvar key=late forbidden')).rejects.toThrow();
            expect(fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse).slice(1).map(row => row.mes)).toEqual(['Hello', 'Published once']);
            expect(variables.get({ type: 'global' })).toEqual({ total: 4 });
            expect(diagnostics).toEqual([]);
        } finally { if (record) fail(record, 'validation', 'Fixture finished without dispatch.'); }
    });

    test('rejects unsupported narrator returns and structured arguments before appending', async () => {
        const file = resolveChatPath(session, 'Aria', 'main'), before = fs.readFileSync(file);
        for (const command of ['sys', 'comment', 'send', 'sendas']) for (const value of ['chat-html', 'invalid', 'Toast-text', 'Console', 'CHAT-TEXT', 'unknown']) await expect(execute(`/${command} return=${value} Must not append`)).rejects.toThrow(`/${command} supports return`);
        await expect(execute('/sys name={: /pass Actor :} Must not append')).rejects.toThrow('/sys name');
        await expect(execute('/comment at={: /pass 0 :} Must not append')).rejects.toThrow('/comment at');
        await expect(execute('/sendas avatar={: /pass Aria :} Must not append')).rejects.toThrow('/sendas avatar');
        expect(fs.readFileSync(file)).toEqual(before);
        expect(emitted).toEqual([]);
    });

    test.each(['sys', 'comment', 'send', 'sendas'])('cancellation during a committed /%s event preserves the row and prevents later effects', async command => {
        if (command === 'send' || command === 'sendas') await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria' } });
        const file = resolveChatPath(session, 'Aria', 'main'), controller = new SlashCommandAbortController();
        host.emit = async (event, args) => { emitted.push({ event, args }); controller.abort('cancelled after publication'); };
        const result = await executeNativeSlash(`/${command} Published once | /setglobalvar key=late forbidden`, {
            registry, assertActive: host.assertActive, substitute: text => text, abortController: controller,
        });
        expect(result).toMatchObject({ isAborted: true });
        expect(fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse).at(-1).mes).toBe('Published once');
        expect(variables.get({ type: 'global' })).not.toHaveProperty('late');
        expect(emitted).toEqual([command === 'sendas' ? { event: 'message_received', args: [1, 'command'] } : { event: 'message_sent', args: [1] }]);
    });

    test('resolves source sender names for delname/cancel and retains literal nonmatching rows', async () => {
        await saveCharacter(session, { characterId: 'Other card', card: { name: 'Écho', description: '' } });
        const file = resolveChatPath(session, 'Aria', 'main');
        const rows = fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
        rows.push({ name: 'Écho', mes: 'Remove by avatar' }, { name: 'Écho', mes: 'Remove by folded name' }, { name: 'echo', mes: 'Retain exact spelling' });
        writeChat(file, rows);
        expect((await execute('/delname "Other card.png"')).pipe).toBe('');
        expect((await execute('/delname echo')).pipe).toBe('');
        const retained = fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
        expect(retained).toEqual(rows.filter((row, index) => index === 0 || row.name !== 'Écho'));
        expect((await execute('/cancel Aria')).pipe).toBe('');
        expect(fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse)).toEqual([retained[0], retained[2]]);
    });

    test('cancels sender deletion during its awaited lookup before publishing transcript changes', async () => {
        const file = resolveChatPath(session, 'Aria', 'main');
        const before = fs.readFileSync(file);
        const controller = new SlashCommandAbortController();
        const command = registry.commands.delname;
        const originalCallback = command.callback;
        let callbackPromise;
        command.callback = (args, value) => {
            callbackPromise = Promise.resolve(originalCallback(args, value));
            controller.abort('cancelled during sender lookup');
            return callbackPromise;
        };
        let result;
        try {
            result = await executeNativeSlash('/delname Aria', { registry, assertActive: host.assertActive, substitute: text => text, abortController: controller });
            if (callbackPromise) await callbackPromise.catch(() => {});
        } finally {
            command.callback = originalCallback;
        }
        expect(result).toMatchObject({ isAborted: true });
        expect(fs.readFileSync(file)).toEqual(before);
        expect(emitted).toEqual([]);
    });
    test('runs source swipe aliases with 1-based deletion and 0-based results', async () => {
        const file = resolveChatPath(session, 'Aria', 'main');
        const initial = fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
        expect((await execute('/swipeadd Second reply')).pipe).toBe('1');
        expect((await execute('/addswipe switch=true Third reply')).pipe).toBe('2');
        let saved = fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
        expect(saved[1]).toMatchObject({ swipe_id: 2, mes: 'Third reply', swipes: ['Hello', 'Second reply', 'Third reply'] });
        expect((await execute('/swipedel 3')).pipe).toBe('1');
        expect((await execute('/delswipe')).pipe).toBe('0');
        expect((await execute('/delswipe')).pipe).toBe('undefined');
        saved = fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
        expect(saved[1]).toMatchObject({ swipe_id: 0, mes: 'Hello', swipes: ['Hello'] });
        expect(saved[0]).toEqual({ ...initial[0], chat_metadata: { ...initial[0].chat_metadata, tainted: true } });
    });

    test('navigates saved source swipes with explicit waiting and case-sensitive direction fallback', async () => {
        const file = resolveChatPath(session, 'Aria', 'main');
        const initial = fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
        initial[1] = { name: 'Aria', mes: 'First', swipe_id: 0, swipes: ['First', 'Second', 'Third'], swipe_info: [{ extra: {} }, { extra: {} }, { extra: {} }] };
        writeChat(file, initial);
        expect((await execute('/swipe await=true direction=left')).pipe).toBe('');
        expect(JSON.parse(fs.readFileSync(file, 'utf8').trim().split('\n')[1])).toMatchObject({ mes: 'Third', swipe_id: 2 });
        expect((await execute('/swipe await=true direction=LEFT')).pipe).toBe('');
        expect(JSON.parse(fs.readFileSync(file, 'utf8').trim().split('\n')[1])).toMatchObject({ mes: 'First', swipe_id: 0 });
        expect((await execute('/swipe await=true')).pipe).toBe('');
        expect(JSON.parse(fs.readFileSync(file, 'utf8').trim().split('\n')[1])).toMatchObject({ mes: 'Second', swipe_id: 1 });
        const before = fs.readFileSync(file);
        for (const command of ['/swipe', '/swipe await=false', '/swipe await=true direction={: /pass left :}']) await expect(execute(command)).rejects.toThrow(/owned background execution|direction must be text/);
        expect(fs.readFileSync(file)).toEqual(before);
        expect(emitted).toEqual(Array.from({ length: 3 }, () => ({ event: 'message_swiped', args: [0] })));
    });

    test('stopping the owner cancels a queued non-awaited swipe before publication', async () => {
        const file = resolveChatPath(session, 'Aria', 'main');
        const rows = fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
        Object.assign(rows[1], { mes: 'First', swipe_id: 0, swipes: ['First', 'Second'] });
        writeChat(file, rows);
        const before = fs.readFileSync(file);
        const owner = new NativeHelperSlash('queued-swipe-owner', host, { ...resources, ...createNativeChatApi(host), getVariables: variables.get, replaceVariables: variables.replace }, text => text);
        try {
            expect(await owner.trigger('/swipe direction=left | /messages names=false 0')).toBe('First');
        } finally { owner.dispose(); }
        await new Promise(resolve => setImmediate(resolve));
        expect(fs.readFileSync(file)).toEqual(before);
        expect(emitted).toEqual([]);
    });

    test.each(['character', 'group'].flatMap(targetKind => ['release', 'timeout', 'cancel', 'owner', 'unknown'].map(mode => [targetKind, mode])))('waiting swipe in a %s chat handles %s without crossing generation or owner fences', async (targetKind, mode) => {
        jest.useFakeTimers();
        let record;
        try {
            const file = targetKind === 'group' ? path.join(session.directories.groupChats, 'main.jsonl') : resolveChatPath(session, 'Aria', 'main');
            if (targetKind === 'group') {
                for (const groupId of ['club', 'alias']) saveGroup(session, { groupId, group: { name: groupId, members: [], chats: ['main'], chat_id: 'main' } });
                writeChat(file, [{ chat_metadata: { retained: true } }, { name: 'Former', mes: 'Hello', is_user: false }]);
                selectGroup('club', 'main');
            }
            const rows = fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
            Object.assign(rows[1], { mes: 'First', swipe_id: 0, swipes: ['First', 'Second'] }); writeChat(file, rows);
            const before = fs.readFileSync(file);
            ({ record } = createGeneration({ handle: session.handle, directories: session.directories, clientRequestId: 'swipe-wait-' + targetKind + '-' + mode, characterId: targetKind === 'group' ? 'alias' : 'Aria', targetKind, chatId: 'main', type: 'normal' }));
            if (mode === 'unknown') expect(beginGeneration(record)).toBe(true);
            const controller = new SlashCommandAbortController();
            let finished = false;
            const pending = executeNativeSlash('/swipe await=true direction=left | /setglobalvar key=after-swipe-wait continued', {
                registry, assertActive: host.assertActive, substitute: text => text, abortController: controller,
            }).then(result => { finished = true; return { result }; }, error => { finished = true; return { error }; });
            await jest.advanceTimersByTimeAsync(100);
            expect(finished).toBe(false);
            expect(fs.readFileSync(file)).toEqual(before);
            if (mode === 'release') fail(record, 'validation', 'Fixture finished before dispatch.');
            else if (mode === 'cancel') controller.abort('Cancel while waiting for generation.');
            else if (mode === 'owner') active = false;
            else if (mode === 'unknown') {
                fail(record, 'unknown', 'Uncertain fixture outcome must remain blocked.');
                await jest.advanceTimersByTimeAsync(100);
                expect(finished).toBe(false);
                expect(fs.readFileSync(file)).toEqual(before);
                endGeneration(record);
            }
            await jest.advanceTimersByTimeAsync(mode === 'timeout' ? 9900 : 100);
            const outcome = await pending;
            if (mode === 'release') {
                expect(outcome.result).toMatchObject({ isAborted: false, pipe: 'continued' });
                expect(JSON.parse(fs.readFileSync(file, 'utf8').trim().split('\n')[1])).toMatchObject({ mes: 'Second', swipe_id: 1 });
                expect(emitted).toEqual([{ event: 'message_swiped', args: [0] }]);
            } else {
                expect(fs.readFileSync(file)).toEqual(before);
                expect(emitted).toEqual([]);
                if (mode === 'timeout') {
                    expect(outcome.result).toMatchObject({ isAborted: false, pipe: 'continued' });
                    expect(diagnostics).toEqual(['[slash swipe:warning] Cannot run /swipe while the reply is being generated.']);
                } else if (mode === 'cancel') expect(outcome.result).toMatchObject({ isAborted: true });
                else expect(outcome.error?.message).toMatch(mode === 'owner' ? /owner lost/ : /unresolved generation outcome/);
            }
            if (mode !== 'timeout' && mode !== 'release') {
                active = true;
                expect(variables.get({ type: 'global' })).not.toHaveProperty('after-swipe-wait');
            }
        } finally {
            active = true;
            if (record) { fail(record, 'validation', 'Fixture cleanup.'); endGeneration(record); }
            jest.clearAllTimers();
            jest.useRealTimers();
        }
    });

    test('does not publish a character World Info binding after cancellation during its pending read', async () => {
        await saveCharacter(session, { characterId: 'Aria', card: { spec: 'chara_card_v2', spec_version: '2.0', data: { name: 'Aria', description: 'Before cancellation' } } });
        const characterFile = path.join(session.directories.characters, 'Aria.png');
        const before = fs.readFileSync(characterFile);
        const controller = new SlashCommandAbortController();
        const command = registry.commands.getcharbook;
        const originalCallback = command.callback;
        let callbackPromise;
        command.callback = (args, value) => {
            callbackPromise = Promise.resolve(originalCallback(args, value));
            return callbackPromise;
        };
        const originalReadDirectory = fs.readdirSync;
        let armed = true;
        fs.readdirSync = (...args) => {
            const result = originalReadDirectory(...args);
            if (armed && path.resolve(String(args[0])) === path.resolve(session.directories.worlds)) {
                armed = false;
                queueMicrotask(() => controller.abort('cancelled'));
            }
            return result;
        };
        let result;
        try {
            result = await executeNativeSlash('/getcharbook name=Cancelled create=true', { registry, assertActive: host.assertActive, substitute: text => text, abortController: controller });
            if (callbackPromise) await callbackPromise.catch(() => {});
        } finally {
            command.callback = originalCallback;
            fs.readdirSync = originalReadDirectory;
        }
        expect(result).toMatchObject({ isAborted: true });
        expect(fs.existsSync(path.join(session.directories.worlds, 'Cancelled.json'))).toBe(false);
        expect(fs.readFileSync(characterFile)).toEqual(before);
    });

    test('creates a unique chat book by default without changing other transcript data', async () => {
        const file = resolveChatPath(session, 'Aria', 'main');
        const rows = [{ chat_metadata: { keep: true }, opaque: 'header' }, { name: 'Aria', is_user: false, mes: 'Kept reply', extra: { keep: true } }];
        writeChat(file, rows);
        fs.writeFileSync(path.join(session.directories.worlds, 'Chat Book main.json'), '{"entries":{}}');
        const before = fs.readFileSync(file);
        expect((await execute('/getchatbook create=false')).pipe).toBe('');
        await expect(execute('/getchatbook name="Chat Book main"')).rejects.toThrow('already in use');
        await expect(execute('/getchatbook name=../Escaped')).rejects.toThrow();
        expect(fs.readFileSync(file)).toEqual(before);
        expect((await execute('/getchatbook')).pipe).toBe('Chat Book main (1)');
        expect(JSON.parse(fs.readFileSync(path.join(session.directories.worlds, 'Chat Book main (1).json'), 'utf8'))).toEqual({ entries: {} });
        const saved = fs.readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line));
        expect(saved).toEqual([{ ...rows[0], chat_metadata: { keep: true, world_info: 'Chat Book main (1)' } }, rows[1]]);
        expect((await execute('/getchatwi name=Ignored')).pipe).toBe('Chat Book main (1)');
        expect(fs.existsSync(path.join(session.directories.worlds, 'Ignored.json'))).toBe(false);
    });

    test.each([false, true])('getchatbook and aliases support a group without a selected member and retain raw rows; header=%s', async header => {
        saveGroup(session, { groupId: 'club', group: { name: 'Club', members: [], chats: ['shared'], chat_id: 'shared' } });
        const file = path.join(session.directories.groupChats, 'shared.jsonl');
        const body = ' { "name": "Former", "mes": "Kept reply", "opaque": [1, 2] }\r\n';
        fs.writeFileSync(file, (header ? '{"chat_metadata":{"keep":true},"opaque":"header"}\n' : '') + body);
        selectGroup('club', 'shared');
        const before = fs.readFileSync(file);
        fs.writeFileSync(path.join(session.directories.worlds, 'Chat Book shared.json'), '{"entries":{}}');
        expect((await execute('/getchatwi create=false')).pipe).toBe('');
        expect(fs.readFileSync(file)).toEqual(before);
        expect((await execute('/getchatbook')).pipe).toBe('Chat Book shared (1)');
        expect(fs.readFileSync(file, 'utf8').endsWith(body)).toBe(true);
        expect(JSON.parse(fs.readFileSync(file, 'utf8').split('\n')[0])).toEqual(header ? { chat_metadata: { keep: true, world_info: 'Chat Book shared (1)' }, opaque: 'header' } : { chat_metadata: { world_info: 'Chat Book shared (1)' } });
        expect((await execute('/getchatlore name=Ignored')).pipe).toBe('Chat Book shared (1)');
        expect(fs.existsSync(path.join(session.directories.worlds, 'Ignored.json'))).toBe(false);
    });

    test('group getchatbook preflights shared admissions before creating a book', async () => {
        for (const groupId of ['club', 'alias']) saveGroup(session, { groupId, group: { name: groupId, members: [], chats: ['shared'], chat_id: 'shared' } });
        const file = path.join(session.directories.groupChats, 'shared.jsonl');
        fs.writeFileSync(file, '{"name":"Former","mes":"Keep message zero"}\n');
        selectGroup('club', 'shared');
        const before = fs.readFileSync(file);
        const { record } = createGeneration({ handle: session.handle, directories: session.directories, characterId: 'alias', chatId: 'shared', targetKind: 'group', type: 'normal', clientRequestId: 'group-chatbook-preflight' });
        try {
            expect((await execute('/getchatbook create=false')).pipe).toBe('');
            await expect(execute('/getchatbook name=Blocked')).rejects.toThrow();
            expect(fs.readFileSync(file)).toEqual(before);
            expect(fs.existsSync(path.join(session.directories.worlds, 'Blocked.json'))).toBe(false);
        } finally { fail(record, 'validation', 'Fixture finished before dispatch.'); endGeneration(record); }
    });

    test('group getchatbook cancellation during naming cannot create or bind a book', async () => {
        saveGroup(session, { groupId: 'club', group: { name: 'Club', members: [], chats: ['shared'], chat_id: 'shared' } });
        const file = path.join(session.directories.groupChats, 'shared.jsonl');
        fs.writeFileSync(file, '{"name":"Former","mes":"Keep message zero"}\n');
        selectGroup('club', 'shared');
        const before = fs.readFileSync(file), controller = new SlashCommandAbortController(), readdir = fs.readdirSync;
        const spy = jest.spyOn(fs, 'readdirSync').mockImplementation((directory, ...args) => {
            const result = readdir(directory, ...args);
            if (directory === session.directories.worlds) controller.abort('Cancel while naming.');
            return result;
        });
        try { expect(await executeNativeSlash('/getchatbook name=Cancelled', { registry, assertActive: host.assertActive, substitute: text => text, abortController: controller })).toMatchObject({ isAborted: true }); }
        finally { spy.mockRestore(); }
        expect(fs.readFileSync(file)).toEqual(before);
        expect(fs.existsSync(path.join(session.directories.worlds, 'Cancelled.json'))).toBe(false);
    });

    test('preflights a Persona binding and changes only its lorebook fields', async () => {
        const descriptor = { description: 'Kept description', title: 'Kept title', position: 1, depth: 9, role: 2, connections: [{ type: 'character', id: 'Aria.png' }], opaque: { keep: true } };
        const defaults = readSettings(session.directories);
        const settings = { ...defaults, username: 'Alternate Reader', user_avatar: 'reader.png', power_user: {
            ...defaults.power_user, personas: { 'reader.png': 'Reader' }, persona_descriptions: { 'reader.png': descriptor }, persona_description: 'Live description',
        } };
        writeSettings(session.directories, settings);
        const settingsFile = path.join(session.directories.root, 'settings.json');
        const before = fs.readFileSync(settingsFile);
        expect((await execute('/getpersonabook')).pipe).toBe('');
        await expect(execute('/getpersonabook create=true name=Rejected')).rejects.toThrow('avatar');
        expect(fs.existsSync(path.join(session.directories.worlds, 'Rejected.json'))).toBe(false);
        expect(fs.readFileSync(settingsFile)).toEqual(before);
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria', description: '' } });
        fs.copyFileSync(path.join(session.directories.characters, 'Aria.png'), path.join(session.directories.avatars, 'reader.png'));
        writeSettings(session.directories, { ...settings, power_user: { ...settings.power_user, persona_descriptions: { 'reader.png': { ...descriptor, oversized: 'x'.repeat(4 * 1024 * 1024) } } } });
        const oversized = fs.readFileSync(settingsFile);
        await expect(execute('/getpersonabook create=true name=Rejected')).rejects.toThrow('size limit');
        expect(fs.existsSync(path.join(session.directories.worlds, 'Rejected.json'))).toBe(false);
        expect(fs.readFileSync(settingsFile).equals(oversized)).toBe(true);
        writeSettings(session.directories, { ...settings, power_user: { ...settings.power_user, persona_descriptions: Object.fromEntries(Array.from({ length: 128 }, (_, index) => [`orphan-${index}.png`, { description: 'Retained' }])) } });
        const fullDescriptors = fs.readFileSync(settingsFile);
        await expect(execute('/getpersonabook create=true name=Rejected')).rejects.toThrow('size limit');
        expect(fs.existsSync(path.join(session.directories.worlds, 'Rejected.json'))).toBe(false);
        expect(fs.readFileSync(settingsFile)).toEqual(fullDescriptors);
        writeSettings(session.directories, settings);
        expect((await execute('/getpersonabook create=true')).pipe).toBe('Persona Book Alternate Reader');
        const saved = readSettings(session.directories);
        expect(saved).toEqual({ ...settings, power_user: { ...settings.power_user,
            persona_descriptions: { 'reader.png': { ...descriptor, lorebook: 'Persona Book Alternate Reader' } },
            persona_description_lorebook: 'Persona Book Alternate Reader',
        } });
        expect((await execute('/getpersonalore create=true name=Ignored')).pipe).toBe('Persona Book Alternate Reader');
        expect(fs.existsSync(path.join(session.directories.worlds, 'Ignored.json'))).toBe(false);
    });

    test('binds the selected character primary and an explicit non-current additional book with source lookup rules', async () => {
        await saveCharacter(session, { characterId: 'Aria', card: { spec: 'chara_card_v2', spec_version: '2.0', data: { name: 'Écho', description: 'Selected', extensions: { opaque: { keep: true } } } } });
        await saveCharacter(session, { characterId: 'Other', card: { name: 'Écho', description: 'Other' } });
        expect((await execute('/getcharbook type=all create=true name=Unused')).pipe).toBe('[]');
        expect(fs.existsSync(path.join(session.directories.worlds, 'Unused.json'))).toBe(false);
        expect((await execute('/getcharbook create=true name=Primary echo')).pipe).toBe('Primary');
        expect((await readCharacter(session, 'Aria')).data.extensions).toMatchObject({ world: 'Primary', opaque: { keep: true } });
        expect((await execute('/getcharwi type=additional create=true name=Extra Other.png')).pipe).toBe('["Extra"]');
        expect(readSettings(session.directories).world_info_settings.world_info.charLore).toEqual([{ name: 'Other', extraBooks: ['Extra'] }]);
        expect((await execute('/getcharbook type=all Other')).pipe).toBe('["Extra"]');
        const otherFile = path.join(session.directories.characters, 'Other.png'), before = fs.readFileSync(otherFile);
        await expect(execute('/getcharbook create=true name=Wrong Other')).rejects.toThrow('non-current');
        expect(fs.readFileSync(otherFile)).toEqual(before);
        expect(fs.existsSync(path.join(session.directories.worlds, 'Wrong.json'))).toBe(false);
        expect((await execute('/getcharlore')).pipe).toBe('Primary');
    });

    test('rejects oversized additional-book settings before publishing the new book', async () => {
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria', description: '' } });
        writeSettings(session.directories, { ...readSettings(session.directories), world_info_settings: { world_info: {}, opaque: 'x'.repeat(1024 * 1024) } });
        const settingsFile = path.join(session.directories.root, 'settings.json'), before = fs.readFileSync(settingsFile);
        await expect(execute('/getcharbook type=additional create=true name=Rejected')).rejects.toThrow(/large|size|limit|MiB/i);
        expect(fs.existsSync(path.join(session.directories.worlds, 'Rejected.json'))).toBe(false);
        expect(fs.readFileSync(settingsFile).equals(before)).toBe(true);
    });

    test('entry creation uses free raw keys and source defaults without replacing opaque book data', async () => {
        const file = path.join(session.directories.worlds, 'Mutable.json');
        const book = { opaque: { keep: true }, entries: { 0: { uid: 9, content: 'First', key: [] }, 2: { uid: 2, content: 'Second', key: [] } } };
        fs.writeFileSync(file, JSON.stringify(book));
        expect((await execute('/createlore file=Mutable key="alpha,beta" New entry')).pipe).toBe('1');
        let saved = JSON.parse(fs.readFileSync(file, 'utf8'));
        expect(saved.opaque).toEqual(book.opaque);
        expect(saved.entries[0]).toEqual(book.entries[0]);
        expect(saved.entries[2]).toEqual(book.entries[2]);
        expect(saved.entries[1]).toMatchObject({ uid: 1, key: ['alpha,beta'], keysecondary: [], comment: 'alpha,beta', content: 'New entry', addMemo: true, depth: 4, sticky: null, triggers: [], selective: true, useProbability: true });
        // The writer addresses the stored key; the reader addresses the entry's UID.
        expect((await execute('/setwifield file=Mutable uid=0 Changed by key')).pipe).toBe('');
        expect((await execute('/getentryfield file=Mutable 9')).pipe).toBe('Changed by key');
        expect((await execute('/createwi file=Mutable')).pipe).toBe('3');
        saved = JSON.parse(fs.readFileSync(file, 'utf8'));
        expect(saved.entries[3]).toMatchObject({ uid: 3, key: [], comment: '', content: '', addMemo: false });
        expect(emitted.filter(item => item.event === 'worldinfo_updated').map(item => item.args[0])).toEqual(['Mutable', 'Mutable', 'Mutable']);
        expect((await execute('/createentry file=Missing ignored')).pipe).toBe('');
        expect(fs.existsSync(path.join(session.directories.worlds, 'Missing.json'))).toBe(false);
    });

    test('entry field writes retain source coercions, filters and strict original-data UID matching', async () => {
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Écho' }, create: true });
        await saveCharacter(session, { characterId: 'Other', card: { name: 'Other' }, create: true });
        const settings = readSettings(session.directories);
        writeSettings(session.directories, { ...settings, tags: [{ id: 'first', name: 'First' }, { id: 'second', name: 'Second' }] });
        const file = path.join(session.directories.worlds, 'Mutable.json');
        const numericOriginal = { uid: 0, content: 'Numeric original', extensions: { keep: 'numeric' } };
        const book = { opaque: { keep: true }, entries: { 0: { uid: 0, key: ['old'], content: 'Original', sticky: null, opaque: { keep: true } } }, originalData: { entries: [{ uid: '0', content: 'Original', keys: ['old'], extensions: { keep: true } }, numericOriginal] } };
        fs.writeFileSync(file, JSON.stringify(book));
        for (const [field, value] of [['content', 'Edited'], ['key', '["alpha",2,null,false]'], ['keysecondary', 'alpha, beta, , gamma'], ['constant', 'true'], ['order', '12'], ['sticky', '12'], ['triggers', 'normal,invalid,quiet'], ['role', '2'], ['ignoreBudget', 'on'], ['depth', '7']]) {
            expect((await execute(`/setentryfield file=Mutable uid=0 field=${field} ${value}`)).pipe).toBe('');
        }
        await execute('/setlorefield file=Mutable uid=0 field=characterFilterNames ["Other.png","echo","not-found","Other.png"]');
        await execute('/setwifield file=Mutable uid=0 field=characterFilterTags ["Second","First"]');
        await execute('/setentryfield file=Mutable uid=0 field=characterFilterExclude 1');
        const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
        const filter = { names: ['Other', 'Aria'], tags: ['first', 'second'], isExclude: true };
        expect(saved.entries[0]).toMatchObject({ content: 'Edited', key: ['alpha', '2', 'null', 'false'], keysecondary: ['alpha', 'beta', 'gamma'], constant: true, order: 12, sticky: '12', triggers: ['normal', 'quiet'], role: 2, ignoreBudget: true, depth: 7, opaque: { keep: true }, characterFilter: filter, characterFilterNames: [], characterFilterTags: [], characterFilterExclude: false });
        expect(saved.originalData.entries[0]).toMatchObject({ uid: '0', content: 'Edited', keys: ['alpha', '2', 'null', 'false'], secondary_keys: ['alpha', 'beta', 'gamma'], insertion_order: 12, extensions: { keep: true, sticky: '12', triggers: ['normal', 'quiet'], role: 2, ignore_budget: true, depth: 7 }, character_filter: filter });
        expect(saved.originalData.entries[1]).toEqual(numericOriginal);
        expect(saved.opaque).toEqual(book.opaque);
        const before = fs.readFileSync(file);
        for (const command of ['/setentryfield file=Mutable uid=missing ignored', '/setentryfield file=Mutable uid=0 field=constructor ignored', '/setentryfield file=Mutable uid=0 field=__proto__ ignored', '/setentryfield file=Mutable uid=0 field=opaque ignored']) {
            expect((await execute(command)).pipe).toBe('');
        }
        expect(fs.readFileSync(file).equals(before)).toBe(true);
        await execute('/setentryfield file=Mutable uid=0 ""');
        expect(JSON.parse(fs.readFileSync(file, 'utf8')).entries[0].content).toBe('');
        await execute('/setentryfield file=Mutable uid=0 Restored');
        await execute('/setentryfield file=Mutable uid=0');
        expect(JSON.parse(fs.readFileSync(file, 'utf8')).entries[0].content).toBe('');
    });

    test.each(['cancel', 'revision'])('entry filters reject %s during asynchronous character reads without later writes', async mode => {
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria' }, create: true });
        const file = path.join(session.directories.worlds, 'Mutable.json');
        const initial = Buffer.from(JSON.stringify({ entries: { 0: { uid: 0, content: 'Before', key: [] } } }));
        const newer = Buffer.from(JSON.stringify({ entries: { 0: { uid: 0, content: 'Newer', key: [] } }, opaque: 'external edit' }));
        fs.writeFileSync(file, initial);
        const controller = new SlashCommandAbortController();
        const originalOpen = fs.openSync;
        const command = registry.commands.setentryfield;
        const callback = command.callback;
        let pending;
        let armed = true;
        let result;
        let error;
        command.callback = (...args) => { pending = callback(...args); return pending; };
        fs.openSync = (target, ...args) => {
            const fd = originalOpen(target, ...args);
            if (armed && String(target) === file) {
                armed = false;
                queueMicrotask(() => mode === 'cancel' ? controller.abort('cancelled') : fs.writeFileSync(file, newer));
            }
            return fd;
        };
        try {
            try { result = await executeNativeSlash('/setentryfield file=Mutable uid=0 field=characterFilterNames Aria', { registry, abortController: controller, assertActive: host.assertActive, substitute: value => value }); }
            catch (caught) { error = caught; }
            await pending?.catch(() => undefined);
        } finally {
            fs.openSync = originalOpen;
            command.callback = callback;
        }
        expect(armed).toBe(false);
        if (mode === 'cancel') { expect(error).toBeUndefined(); expect(result.isAborted).toBe(true); }
        else expect(error?.message).toMatch(/changed|revision|conflict/i);
        expect(fs.readFileSync(file).equals(mode === 'cancel' ? initial : newer)).toBe(true);
        expect(emitted.filter(item => item.event === 'worldinfo_updated')).toEqual([]);
    });
    test('passes computed text through pipes and implements source arithmetic semantics', async () => {
        const result = await execute('/pass 2 3 4 | /add | /upper');
        expect(result).toMatchObject({ pipe: '9', isError: false, isAborted: false });
        expect((await execute('/return native output | /upper')).pipe).toBe('NATIVE OUTPUT');
        expect((await execute('/add 2 "3"')).pipe).toBe('5');
        expect((await execute('/let key="named number" 7 | /add [2,"named number"]')).pipe).toBe('9');
    });
    test.each(['upper', 'uppercase', 'to-upper', 'lower', 'lowercase', 'to-lower', 'substr', 'substring'])('%s discards non-string closures without executing them or stopping the pipe', async name => {
        expect((await execute(`/${name} {: /incglobalvar must-not-run :}`)).pipe).toBe('');
        expect((await execute(`/${name} {: /incglobalvar must-not-run :} | /pass continued`)).pipe).toBe('continued');
        expect((await execute(`/pass {: /incglobalvar must-not-run :} | /${name} | /pass continued`)).pipe).toBe('continued');
        expect(variables.get({ type: 'global' })).not.toHaveProperty('must-not-run');
    });
    test('preserves string slicing and case conversion for the source text commands', async () => {
        expect((await execute('/upper straße')).pipe).toBe('STRASSE');
        expect((await execute('/lower ÄBC')).pipe).toBe('äbc');
        expect((await execute('/substr start=1 end=3 abcd')).pipe).toBe('bc');
        expect((await execute('/substr start=-2 abcd')).pipe).toBe('cd');
    });

    describe('saved connection selectors', () => {
        test.each([
            ['zai', 'common', 'coding'], ['pollinations', 'authenticated', 'anonymous'],
            ['minimax', 'global', 'cn'], ['siliconflow', 'global', 'cn'],
        ])('/api-url reads only the two public %s options, with no implicit switch or reconnect', async (api, initial, other) => {
            const settings = readSettings(session.directories);
            const field = `${api}_endpoint`;
            settings.main_api = 'openai';
            Object.assign(settings.oai_settings, { chat_completion_source: api, [field]: '' });
            writeSettings(session.directories, settings);
            expect((await execute('/server')).pipe).toBe(initial);
            expect((await execute('/api-url invalid')).pipe).toBe('');
            await expect(execute(`/api-url quiet=true ${other}`)).rejects.toThrow(/connect=false/);
            await expect(execute(`/pass ${other} | /server connect=false`)).rejects.toThrow(/connection approval/);
            expect(readSettings(session.directories).oai_settings[field]).toBe('');
            settings.main_api = 'novel';
            settings.oai_settings[field] = other;
            writeSettings(session.directories, settings);
            expect((await execute(`/api-url api=${api}`)).pipe).toBe(other);
            expect((await execute(`/api-url api=${api} ${initial}`)).pipe).toBe('');
            expect((await execute(`/server api=${api} connect=false ${other}`)).pipe).toBe(other);
        });

        test('/api-url keeps private settings and malformed option values out of pipes and errors', async () => {
            const settings = readSettings(session.directories);
            Object.assign(settings.oai_settings, { custom_url: 'private-address', vertexai_region: 'private-region',
                minimax_endpoint: 'unexpected-address', zai_endpoint: { invalid: true }, bogus_endpoint: 'other' });
            writeSettings(session.directories, settings);
            for (const api of ['custom', 'vertexai', 'kobold', 'ooba']) {
                await expect(execute(`/server api=${api} quiet=true`)).rejects.toThrow('Private server URLs and regions are unavailable to Slash commands.');
            }
            for (const api of ['minimax', 'zai']) await expect(execute(`/api-url api=${api}`)).rejects.toThrow('Invalid saved endpoint selector.');
            expect((await execute('/server api=bogus')).pipe).toBe('');
            const isolated = new SlashCommandRegistry();
            registerNativeSlashCommands(isolated, host, { ...resources, getVariables: variables.get, replaceVariables: variables.replace }, { nativeComposer: false });
            expect(isolated.commands['api-url']).toBeUndefined();
            expect(isolated.commands.server).toBeUndefined();
        });

        test.each([
            ['openai', { oai_settings: { chat_completion_source: 'makersuite', google_model: 'gemini' } }, 'google', 'gemini'],
            ['openai', { oai_settings: { chat_completion_source: 'openrouter', openrouter_model: 'OR_Website' } }, 'openrouter', 'OR_Website'],
            ['openai', { oai_settings: { chat_completion_source: 'azure_openai', azure_openai_model: 'unused' } }, 'azure_openai', ''],
            ['openai', { oai_settings: { chat_completion_source: 'private', private_model: 'hidden' } }, '', ''],
            ['textgenerationwebui', { textgenerationwebui_settings: { type: 'openrouter', openrouter_model: 'text-only' } }, 'openrouter-text', 'text-only'],
            ['textgenerationwebui', { textgenerationwebui_settings: { type: 'ooba', custom_model: 'custom-id' } }, 'ooba', 'custom-id'],
            ['textgenerationwebui', { textgenerationwebui_settings: { type: 'koboldcpp', koboldcpp_model: 'unused' } }, 'koboldcpp', ''],
            ['novel', { nai_settings: { model_novel: 'story' } }, 'novel', 'story'],
            ['koboldhorde', { horde_settings: { models: ['alpha', 'beta'] } }, 'horde', 'alpha'],
            ['kobold', {}, 'kobold', ''],
            ['private', { private_model: 'hidden' }, '', ''],
        ])('queries %s %j without a provider dispatch or another model fallback', async (main_api, settings, api, model) => {
            writeSettings(session.directories, { ...readSettings(session.directories), ...settings, main_api });
            expect((await execute('/api quiet=true')).pipe).toBe(api);
            expect((await execute('/model quiet=true')).pipe).toBe(model);
        });

        test('matches source API aliases and refuses piped switches before later writes', async () => {
            const settings = readSettings(session.directories);
            settings.oai_settings.chat_completion_source = 'makersuite';
            settings.oai_settings.google_model = 'selected';
            writeSettings(session.directories, settings);
            expect((await execute('/api MaKeRsUiTe')).pipe).toBe('MaKeRsUiTe');
            expect((await execute('/api not-an-api')).pipe).toBe('');
            expect((await execute('/model selected')).pipe).toBe('selected');
            await expect(execute('/pass other | /model quiet=true | /setglobalvar key=forbidden yes')).rejects.toThrow(/connection approval/);
            await expect(execute('/api openai | /setglobalvar key=forbidden yes')).rejects.toThrow(/connection approval/);
            expect(readSettings(session.directories)).toEqual(settings);
        });

        test.each([{ nested: 'private' }, 'x'.repeat(8193)])('does not stringify malformed or oversized models', async custom_model => {
            const settings = readSettings(session.directories);
            settings.oai_settings.custom_model = custom_model;
            writeSettings(session.directories, settings);
            await expect(execute('/model')).rejects.toThrow(/model identifier/);
        });
    });

    describe('source tokenizer selector', () => {
        const options = [
            [99, 'best_match'], [0, 'none'], [1, 'gpt2'], [3, 'llama'], [12, 'llama3'], [13, 'gemma'],
            [14, 'jamba'], [15, 'qwen2'], [16, 'command_r'], [19, 'command_a'], [4, 'nerd'], [5, 'nerd2'],
            [7, 'mistral'], [17, 'nemo'], [8, 'yi'], [11, 'claude'], [18, 'deepseek'], [6, 'api_current'],
        ];

        test.each(options)('selects source tokenizer id %s by key %s and reads it back', async (id, key) => {
            const settings = readSettings(session.directories);
            settings.power_user.tokenizer = id === 99 ? 0 : 99;
            writeSettings(session.directories, settings);
            expect((await execute(`/tokenizer ${key}`)).pipe).toBe(key);
            expect((await execute('/tokenizer')).pipe).toBe(key);
            expect(readSettings(session.directories).power_user.tokenizer).toBe(id);
            expect(registry.commands.tokenizer.returns).toBe('current tokenizer');
            expect(registry.commands.tokenizer.namedArgumentList).toEqual([]);
            const [argument] = registry.commands.tokenizer.unnamedArgumentList;
            expect(argument.isRequired).toBe(false);
            expect(argument.typeList).toEqual(['string']);
            expect(argument.enumList.map(value => typeof value === 'string' ? value : value.value)).toEqual(options.map(([, value]) => value));
        });

        test.each([
            ['GEMMA / GEMINI', 'gemma', 13], ['DeepSek V3', 'deepseek', 18],
            ['Mistral Nemo', 'nemo', 17], ['NerdStash v2', 'nerd2', 5], ['COMMAND-A', 'command_a', 19],
        ])('fuzzy matches source tokenizer display name %s', async (name, key, id) => {
            expect((await execute(`/tokenizer "${name}"`)).pipe).toBe(key);
            expect(readSettings(session.directories).power_user.tokenizer).toBe(id);
        });

        test('keeps missing, current and unmatched tokenizer queries byte-preserving without flush or publication', async () => {
            const file = path.join(session.directories.root, 'settings.json');
            const settings = JSON.parse(fs.readFileSync(file, 'utf8'));
            if (settings.power_user) delete settings.power_user.tokenizer;
            fs.writeFileSync(file, JSON.stringify(settings));
            const before = fs.readFileSync(file);
            host.flushSettings = jest.fn(async () => {});
            host.publishNativeEffect = jest.fn(publish => publish());
            expect((await execute('/tokenizer')).pipe).toBe('best_match');
            expect((await execute('/tokenizer best_match')).pipe).toBe('best_match');
            const missing = 'z'.repeat(32);
            expect((await execute(`/tokenizer ${missing}`)).pipe).toBe('');
            expect(diagnostics).toEqual([`Tokenizer "${missing}" not found`]);
            expect(host.flushSettings).not.toHaveBeenCalled();
            expect(host.publishNativeEffect).not.toHaveBeenCalled();
            expect(fs.readFileSync(file)).toEqual(before);
        });

        test.each([2, 9, 10, -1, null, '99'])('does not coerce unknown stored tokenizer id %s into a selectable key', async id => {
            const settings = readSettings(session.directories);
            (settings.power_user ??= {}).tokenizer = id;
            writeSettings(session.directories, settings);
            const file = path.join(session.directories.root, 'settings.json'), before = fs.readFileSync(file);
            expect((await execute('/tokenizer')).pipe).toBe('');
            expect(fs.readFileSync(file)).toEqual(before);
            expect((await execute('/tokenizer llama3')).pipe).toBe('llama3');
            expect(readSettings(session.directories).power_user.tokenizer).toBe(12);
        });

        test.each([
            [{}, 'openai'], [{ groupId: 'group-without-storage', chatId: 'group-chat' }, 'openai'],
            [{}, 'unsupported-api'],
        ])('selects tokenizer without requiring conversation or provider support (%j, %s)', async (context, api) => {
            const settings = readSettings(session.directories);
            settings.main_api = api;
            writeSettings(session.directories, settings);
            const before = readSettings(session.directories);
            selection = context;
            const unselected = new SlashCommandRegistry();
            registerNativeSlashCommands(unselected, host, { ...resources, ...createNativeChatApi(host), getVariables: variables.get, replaceVariables: variables.replace });
            expect((await executeNativeSlash('/tokenizer llama3 | /tokenizer', { registry: unselected, assertActive: host.assertActive })).pipe).toBe('llama3');
            const after = readSettings(session.directories);
            expect(after).toEqual({ ...before, power_user: { ...before.power_user, tokenizer: 12 } });
        });

        test('rejects tokenizer closures and arrays without evaluating them or writing', async () => {
            const file = path.join(session.directories.root, 'settings.json'), before = fs.readFileSync(file);
            await expect(execute('/tokenizer {: /setglobalvar key=forbidden yes :}')).rejects.toThrow(/text|closure/);
            await expect(nativeSlashTokenizer(host, ['llama3'])).rejects.toThrow(/text|arrays/);
            await expect(registry.commands.tokenizer.callback({ _abortController: new SlashCommandAbortController() }, ['llama3'])).rejects.toThrow(/text|arrays/);
            expect(fs.readFileSync(file)).toEqual(before);
        });

        test.each(['', 'best_match', 'zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz'])('asserts tokenizer ownership even for no-op %s', async value => {
            active = false;
            await expect(nativeSlashTokenizer(host, value)).rejects.toThrow('owner lost');
            expect(diagnostics).toEqual([]);
        });

        test.each(['owner', 'session', 'character', 'group', 'chat', 'preset', 'stored preset', 'cancel', 'save failure'])('fences tokenizer %s loss after flushing before any publication', async mode => {
            let release, entered;
            const blocked = new Promise(resolve => { release = resolve; });
            const started = new Promise(resolve => { entered = resolve; });
            host.flushSettings = async () => { entered(); await blocked; if (mode === 'save failure') throw Error('queued save failed'); };
            host.publishNativeEffect = jest.fn(publish => publish());
            const controller = new SlashCommandAbortController();
            const pending = executeNativeSlash('/tokenizer llama3 | /setglobalvar key=forbidden yes', { registry, assertActive: host.assertActive, abortController: controller }).catch(error => error);
            await started;
            if (mode === 'owner') active = false;
            if (mode === 'session') session = { ...session };
            if (mode === 'character') selection.characterId = 'Other';
            if (mode === 'group') selection.groupId = 'Other';
            if (mode === 'chat') selection.chatId = 'Other';
            if (mode === 'preset') selection.presetName = 'Other';
            if (mode === 'stored preset') {
                const settings = readSettings(session.directories);
                settings.oai_settings.preset_settings_openai = 'Other';
                writeSettings(session.directories, settings);
            }
            if (mode === 'cancel') controller.abort('Cancelled tokenizer selection.', true);
            const file = path.join(session.directories.root, 'settings.json'), expected = fs.readFileSync(file);
            release();
            const result = await pending;
            if (mode === 'cancel') expect(result).toMatchObject({ isAborted: true });
            else expect(result).toBeInstanceOf(Error);
            expect(host.publishNativeEffect).not.toHaveBeenCalled();
            expect(fs.readFileSync(file)).toEqual(expected);
        });

        test.each([12, 15])('rejects concurrent tokenizer id %s updates instead of overwriting the setting', async id => {
            const file = path.join(session.directories.root, 'settings.json');
            let expected;
            host.flushSettings = async () => {
                const settings = readSettings(session.directories);
                settings.power_user.tokenizer = id;
                writeSettings(session.directories, settings);
                expected = fs.readFileSync(file);
            };
            host.publishNativeEffect = jest.fn(publish => publish());
            await expect(execute('/tokenizer llama3 | /setglobalvar key=forbidden yes')).rejects.toThrow('Tokenizer setting changed');
            expect(host.publishNativeEffect).not.toHaveBeenCalled();
            expect(fs.readFileSync(file)).toEqual(expected);
        });

        test('merges tokenizer selection into latest unrelated settings and publishes only actual changes', async () => {
            const vault = path.join(session.directories.root, 'secrets.json');
            fs.writeFileSync(vault, '{"opaque":"vault-secret"}');
            const vaultBefore = fs.readFileSync(vault);
            let latest;
            host.flushSettings = jest.fn(async () => {
                latest = readSettings(session.directories);
                latest.username = 'Latest reader';
                latest.main_api = 'unsupported-api';
                latest.power_user.unrelated = { kept: true };
                latest.oai_settings.custom_url = 'https://latest.invalid/v1';
                latest.oai_settings.custom_model = 'latest-model';
                latest.oai_settings.private_api_key = 'provider-secret';
                latest.extension_settings.secret_vault = { opaque: 'kept' };
                writeSettings(session.directories, latest);
            });
            host.publishNativeEffect = jest.fn(publish => publish());
            expect((await execute('/tokenizer llama3')).pipe).toBe('llama3');
            expect(readSettings(session.directories)).toEqual({ ...latest, power_user: { ...latest.power_user, tokenizer: 12 } });
            expect(host.publishNativeEffect).toHaveBeenCalledTimes(1);
            expect(host.flushSettings).toHaveBeenCalledTimes(1);
            const file = path.join(session.directories.root, 'settings.json'), before = fs.readFileSync(file);
            expect((await execute('/tokenizer llama3 | /tokenizer')).pipe).toBe('llama3');
            expect(host.publishNativeEffect).toHaveBeenCalledTimes(1);
            expect(host.flushSettings).toHaveBeenCalledTimes(1);
            expect(fs.readFileSync(file)).toEqual(before);
            expect(fs.readFileSync(vault)).toEqual(vaultBefore);
        });

        test.each([
            ['JSON', Buffer.from('{broken')],
            ['UTF-8', Buffer.concat([Buffer.from('{"username":"'), Buffer.from([0xff]), Buffer.from('"}')])],
        ])('preserves corrupt tokenizer settings %s before and during flush', async (_encoding, bytes) => {
            const file = path.join(session.directories.root, 'settings.json');
            const valid = fs.readFileSync(file);
            fs.writeFileSync(file, bytes);
            for (const value of ['', 'llama3']) await expect(nativeSlashTokenizer(host, value)).rejects.toThrow('Stored settings are unreadable');
            expect(fs.readFileSync(file)).toEqual(bytes);
            fs.writeFileSync(file, valid);
            host.flushSettings = async () => { fs.writeFileSync(file, bytes); };
            host.publishNativeEffect = jest.fn(publish => publish());
            await expect(execute('/tokenizer llama3 | /setglobalvar key=forbidden yes')).rejects.toThrow('Stored settings are unreadable');
            expect(host.publishNativeEffect).not.toHaveBeenCalled();
            expect(fs.readFileSync(file)).toEqual(bytes);
        });
    });

    test('queries and selects only source prompt post-processing options while preserving private and unrelated settings', async () => {
        const file = path.join(session.directories.root, 'settings.json'), before = fs.readFileSync(file);
        expect((await execute('/prompt-post-processing')).pipe).toBe('none');
        expect(fs.readFileSync(file)).toEqual(before);
        expect((await execute('/ppp " SINGLE "')).pipe).toBe('single');
        for (const mode of ['merge_tools', 'semi_tools', 'strict_tools', 'merge', 'semi', 'strict']) {
            expect((await execute(`/ppp ${mode} | /prompt-post-processing`)).pipe).toBe(mode);
        }
        expect((await execute('/ppp none')).pipe).toBe('');
        expect(readSettings(session.directories).oai_settings).toMatchObject({ custom_prompt_post_processing: '', custom_url: 'https://native.invalid/v1', custom_model: 'kept-model', preset_settings_openai: 'Original' });
        expect((await execute('/ppp none | /ppp')).pipe).toBe('none');
        const unchanged = fs.readFileSync(file);
        for (const mode of ['invalid', 'claude']) await expect(execute(`/ppp ${mode} | /setglobalvar key=unexpected yes`)).rejects.toThrow('Invalid value');
        expect(fs.readFileSync(file)).toEqual(unchanged);
        expect(variables.get({ type: 'global' })).not.toHaveProperty('unexpected');
    });
    test.each(['revision', 'owner', 'selection', 'cancel', 'save failure'])('prompt processing fences %s before publishing a queued change', async mode => {
        let release, entered;
        const blocked = new Promise(resolve => { release = resolve; });
        const started = new Promise(resolve => { entered = resolve; });
        host.flushSettings = async () => { entered(); await blocked; if (mode === 'save failure') throw Error('queued save failed'); };
        const controller = new SlashCommandAbortController();
        const pending = executeNativeSlash('/ppp single | /setglobalvar key=unexpected yes', { registry, assertActive: host.assertActive, abortController: controller }).catch(error => error);
        await started;
        if (mode === 'revision') { const settings = readSettings(session.directories); settings.oai_settings.custom_prompt_post_processing = 'merge'; writeSettings(session.directories, settings); }
        if (mode === 'owner') active = false;
        if (mode === 'selection') selection.presetName = 'New preset';
        if (mode === 'cancel') controller.abort('cancel prompt processing', true);
        const expected = fs.readFileSync(path.join(session.directories.root, 'settings.json'));
        release();
        const result = await pending;
        if (mode === 'cancel') expect(result.isAborted).toBe(true);
        else expect(result).toBeInstanceOf(Error);
        expect(fs.readFileSync(path.join(session.directories.root, 'settings.json'))).toEqual(expected);
        expect(readSettings(session.directories).extension_settings.variables.global).not.toHaveProperty('unexpected');
    });

    test.each([
        ['add', 2, '9'], ['mul', 2, '14'], ['sub', 2, '-5'],
        ['div', 14, '2'], ['mod', 16, '2'], ['pow', 2, '128'],
        ['min', 9, '7'], ['max', 2, '7'],
    ])('%s preserves quoted numeric variable operands after the first operand', async (name, first, expected) => {
        expect((await execute(`/let key="named number" 7 | /${name} ${first} "named number"`)).pipe).toBe(expected);
    });

    test('preserves source unary and binary numeric inputs', async () => {
        for (const [command, expected] of [
            ['/sin 0', '0'], ['/round "1.6"', '2'], ['/let x 7 | /abs x', '7'],
            ['/sqrt [9,16]', '3'], ['/log [1,2]', '0'], ['/div [14,7]', '2'], ['/pow 2 "3"', '8'],
        ]) expect((await execute(command)).pipe).toBe(expected);
    });

    test('resolves scoped and global arithmetic, condition and fuzzy operands without a selected chat', async () => {
        selection = {};
        const unselected = new SlashCommandRegistry();
        registerNativeSlashCommands(unselected, host, { ...resources, getVariables: variables.get, replaceVariables: variables.replace });
        const run = command => executeNativeSlash(command, { registry: unselected, assertActive: host.assertActive });
        expect((await run('/setglobalvar key="named number" 7 | /mul 2 "named number"')).pipe).toBe('14');
        expect((await run('/let key="named number" 9 | /add 2 "named number"')).pipe).toBe('11');
        expect((await run('/if left="named number" right=7 {: /pass matched :}')).pipe).toBe('matched');
        expect((await run('/setglobalvar key=choices ["north","south"] | /fuzzy list=choices north')).pipe).toBe('north');
        expect((await run('/let choices ["scoped"] | /fuzzy mode=best threshold=0 list=choices north')).pipe).toBe('north');
        expect((await run('/add 2 unknown-number')).pipe).toBe('2');
        await expect(run('/getvar forbidden')).rejects.toThrow('Select a conversation');
        await expect(run('/setvar key=forbidden value')).rejects.toThrow('Select a conversation');
    });

    test('does not hide selected chat storage errors behind global numeric operands', async () => {
        const file = resolveChatPath(session, 'Aria', 'main');
        fs.writeFileSync(file, '{}\nnot-json\n');
        const transcript = fs.readFileSync(file), saved = readSettings(session.directories);
        await expect(execute('/add 2 total')).rejects.toThrow();
        await expect(execute('/fuzzy list=choices north')).rejects.toThrow();
        expect(fs.readFileSync(file)).toEqual(transcript);
        expect(readSettings(session.directories)).toEqual(saved);
    });

    test('matches source fuzzy, array, and sentence-trimming commands', async () => {
        expect((await execute('/fuzzy list=["quick brown foxes","quick brown fox"] "quick brown fox"')).pipe).toBe('quick brown foxes');
        expect((await execute('/fuzzy mode=best list=["quick brown foxes","quick brown fox"] "quick brown fox"')).pipe).toBe('quick brown fox');
        expect((await execute('/fuzzy list=["north","south"] east')).pipe).toBe('');
        expect((await execute('/setglobalvar key=choices ["global"] | /setvar key=choices ["local"] | /let choices ["scoped"] | /fuzzy mode=best threshold=0 list=choices local')).pipe).toBe('local');

        expect((await execute('/array-wrap stringify=false null')).pipe).toBe('[null]');
        expect((await execute('/array-wrap stringify=false false')).pipe).toBe('[false]');
        expect((await execute('/array-wrap stringify=false 23')).pipe).toBe('[23]');
        expect((await execute('/list-wrap [1,2]')).pipe).toBe('[1,2]');
        expect((await execute('/array-unwrap [null]')).pipe).toBe('');
        expect((await execute('/list-unwrap [{"key":true}]')).pipe).toBe('{"key":true}');

        expect((await execute('/trimstart First sentence. Second sentence!')).pipe).toBe('Second sentence!');
        expect((await execute('/trimstart First sentence! Second sentence?')).pipe).toBe('First sentence! Second sentence?');
        expect((await execute('/trimstart .First sentence. Second sentence!')).pipe).toBe('.First sentence. Second sentence!');
        expect((await execute('/trimend First sentence. Last sentence! trailing text')).pipe).toBe('First sentence. Last sentence!');
        expect((await execute('/getchatname')).pipe).toBe('main');
    });

    test('flushes a variable using a closure result and preserves source sort behavior for nulls', async () => {
        expect((await execute('/setvar key=score 9 | /flushvar {: /pass score :} | /getvar score')).pipe).toBe('');
        expect(variables.get({ type: 'chat' })).not.toHaveProperty('score');
        expect((await execute('/sort "[null,{}]"')).pipe).toBe('[null,{}]');
        await expect(execute('/len null')).rejects.toThrow();
    });

    test('reads the selected transcript with source ranges, names, roles and hidden filtering', async () => {
        const file = resolveChatPath(session, selection.characterId, selection.chatId);
        writeChat(file, [
            { chat_metadata: { keep: true }, vendor: { opaque: true } },
            { name: 'Reader', is_user: true, is_system: false, mes: 'Question' },
            { name: 'Aria', is_user: false, is_system: false, mes: 'Selected reply', swipe_id: 1, swipes: ['Old reply', 'Selected reply'] },
            { name: 'Narrator', is_user: false, is_system: true, mes: 'Hidden narration', extra: { type: 'narrator' } },
            { name: 'Reader', is_user: true, is_system: true, mes: 'Hidden question' },
            { name: 'Reader', is_user: true, mes: 'User narrator', extra: { type: 'narrator' } },
        ]);
        const original = fs.readFileSync(file);
        expect((await execute('/messages 0-4')).pipe).toBe('Reader: Question\n\nAria: Selected reply\n\nReader: User narrator');
        expect((await execute('/messages names=off hidden=on 0-4')).pipe).toBe('Question\n\nSelected reply\n\nHidden narration\n\nHidden question\n\nUser narrator');
        expect((await execute('/message names=on hidden=off 0-4')).pipe).toBe('Reader: Question\n\nAria: Selected reply\n\nReader: User narrator');
        expect((await execute('/messages role=assistant 0-4')).pipe).toBe('Aria: Selected reply');
        expect((await execute('/messages role=system 0-4')).pipe).toBe('');
        expect((await execute('/messages role=system hidden=on 0-4')).pipe).toBe('Narrator: Hidden narration');
        expect((await execute('/messages role=user names=true 0-4')).pipe).toBe('Reader: Question');
        expect((await execute('/messages role=user names=off hidden=on 0-4')).pipe).toBe('Question\n\nHidden question');
        expect((await execute('/messages 1tail')).pipe).toBe('Aria: Selected reply');
        for (const range of ['-1', '3-1', '0-20', '20', 'invalid']) expect((await execute(`/messages ${range}`)).pipe).toBe('');
        await expect(execute('/messages role=invalid 0-4 | /setglobalvar key=forbidden yes')).rejects.toThrow('Invalid role');
        expect(variables.get({ type: 'global' })).toEqual({ total: 4 });
        expect(fs.readFileSync(file)).toEqual(original);
    });

    test('messages preserves source row coercion instead of normalizing through Helper DTOs', async () => {
        const file = resolveChatPath(session, selection.characterId, selection.chatId);
        writeChat(file, [
            { chat_metadata: { keep: true } },
            { mes: 'Unnamed imported message', is_user: false },
            { name: 'Legacy user', mes: 42, is_user: 1 },
            { name: 'Legacy hidden', mes: 'Hidden imported message', is_system: 1 },
            { name: 'Empty', mes: null, is_user: false },
            { name: 'Missing body', is_user: false },
        ]);
        const before = fs.readFileSync(file);
        expect((await execute('/messages names=on hidden=on 0-4')).pipe).toBe('undefined: Unnamed imported message\n\nLegacy user: 42\n\nLegacy hidden: Hidden imported message\n\nEmpty: null\n\nMissing body: undefined');
        expect((await execute('/message names=off hidden=on 0-4')).pipe).toBe('Unnamed imported message\n\n42\n\nHidden imported message\n\n\n\n');
        expect((await execute('/messages names=off hidden=off role=user 0-4')).pipe).toBe('42');
        expect((await execute('/messages names=on hidden=off role=assistant 0-4')).pipe).toBe('undefined: Unnamed imported message\n\nEmpty: null\n\nMissing body: undefined');
        expect(fs.readFileSync(file)).toEqual(before);
        expect(emitted).toEqual([]);
    });

    test.each([['chara_card_v2', '2.0'], ['chara_card_v3', '3.0']])('reads native character fields and preserves source return and fallback behavior (%s)', async (spec, spec_version) => {
        await saveCharacter(session, { characterId: 'Aria', card: { spec, spec_version, data: {
            name: 'Aria', description: 'Native description', personality: 'Patient', tags: ['friend', 'mage'],
            extensions: { talkativeness: 0.7, fav: true },
        } } });
        const all = JSON.parse((await execute('/char-get')).pipe);
        expect(all).toMatchObject({ name: 'Aria', description: 'Native description', personality: 'Patient', tags: ['friend', 'mage'], talkativeness: 0.7, fav: true, chat: 'main' });
        expect((await execute('/char-get field=avatar')).pipe).toBe('Aria.png');
        expect((await execute('/char-get field=chat')).pipe).toBe(all.chat);
        expect((await execute('/char-get return=object field=chat')).pipe).toBe(JSON.stringify(all.chat));
        expect((await execute('/char-get field=tags')).pipe).toBe('friend, mage');
        expect((await execute('/char-get field=talkativeness')).pipe).toBe('0.7');
        expect((await execute('/char-get field=fav')).pipe).toBe('true');
        expect((await execute('/char-get return=object field=fav')).pipe).toBe('true');
        expect((await execute('/char-get return=object field=personality')).pipe).toBe('"Patient"');
        expect((await execute('/char-get field=missing')).pipe).toBe('');
        expect((await execute('/char-get char=missing')).pipe).toBe('');
        await expect(execute('/char-get return=popup-html')).rejects.toThrow('requires a connected native display');
    });

    test('maps legacy V1 creatorcomment to source creator_notes without rewriting the card', async () => {
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria', creatorcomment: 'Author notes' } });
        const file = path.join(session.directories.characters, 'Aria.png'), before = fs.readFileSync(file);
        expect((await execute('/char-get field=creator_notes')).pipe).toBe('Author notes');
        expect((await execute('/char-data return=object')).pipe).toContain('"creator_notes":"Author notes"');
        expect((await execute('/char-data field=creator_notes return=object')).pipe).toBe(JSON.stringify('Author notes'));
        expect(fs.readFileSync(file)).toEqual(before);
    });
    test('char-get chat-text escapes card fields literally without macros, filters or extra message events', async () => {
        const text = '<b title="literal">{{setvar::not_executed::yes}}</b> & {{char}}';
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria', description: text } });
        const file = resolveChatPath(session, 'Aria', 'main');
        expect((await execute('/char-get field=description return=chat-text')).pipe).toBe('');
        const rows = fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
        expect(rows.slice(1).map(row => row.mes)).toEqual(['Hello', '&lt;b title=&quot;literal&quot;&gt;{{setvar::not_executed::yes}}&lt;/b&gt; &amp; {{char}}']);
        expect(rows.at(-1)).toMatchObject({ is_system: true, extra: { type: 'generic', swipeable: false } });
        expect(variables.get({ type: 'chat' })).toEqual({});
        expect((await readCharacter(session, 'Aria')).data.description).toBe(text);
        expect(emitted).toEqual([]);
    });
    test('char-get console keeps the original field/object value and rejects chat output without a selected transcript', async () => {
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria', description: 'Literal <b>', extensions: { fav: false } } });
        const file = resolveChatPath(session, 'Aria', 'main'), before = fs.readFileSync(file);
        expect((await execute('/char-get field=fav return=console')).pipe).toBe('');
        expect(diagnostics).toEqual(['false']);
        expect((await execute('/char-data return=console')).pipe).toBe('');
        expect(JSON.parse(diagnostics[1])).toMatchObject({ name: 'Aria', description: 'Literal <b>', fav: false, chat: 'main' });
        expect(fs.readFileSync(file)).toEqual(before);
        selection.chatId = undefined;
        registry = new SlashCommandRegistry();
        registerNativeSlashCommands(registry, host, { ...resources, getVariables: variables.get, replaceVariables: variables.replace });
        await expect(execute('/char-get field=description return=chat-text | /setglobalvar key=late forbidden')).rejects.toThrow();
        expect(fs.readFileSync(file)).toEqual(before);
        expect(variables.get({ type: 'global' })).toEqual({ total: 4 });
        expect(emitted).toEqual([]);
    });

    test('char-get chat-text retains the source generic-system fallback for an empty field', async () => {
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria', description: '' } });
        const file = resolveChatPath(session, 'Aria', 'main');
        expect((await execute('/char-data field=description return=chat-text')).pipe).toBe('');
        const rows = fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
        expect(rows.slice(1).map(row => row.mes)).toEqual(['Hello', 'Generic system message. User `text` parameter to override the contents']);
        expect(emitted).toEqual([]);
    });

    test('char-get reads the live selected chat but retains other characters stored chat names', async () => {
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria', chat: 'stale-selected' } });
        await saveCharacter(session, { characterId: 'Bea', card: { name: 'Bea', chat: 'stored-other' } });
        for (const [args, expected] of [['', 'main'], ['char=Aria', 'main'], ['char=Bea', 'stored-other']]) {
            expect((await execute(`/char-get ${args} field=chat`)).pipe).toBe(expected);
            expect(JSON.parse((await execute(`/char-get ${args}`)).pipe).chat).toBe(expected);
        }
        expect(emitted).toEqual([]);
    });

    test('reads global lorebook selections and source entry fields without rewriting their files', async () => {
        const settings = readSettings(session.directories);
        writeSettings(session.directories, { ...settings, tags: [{ id: 'first', name: 'First' }, { id: 'second', name: '{{char}} tag' }],
            world_info_settings: { world_info: { globalSelect: ['Other', 'Lore'] } },
        });
        const file = path.join(session.directories.worlds, 'Lore.json');
        fs.writeFileSync(file, JSON.stringify({ opaque: { keep: true }, entries: { unrelatedKey: {
            uid: 7, content: 'Entry {{char}}', key: ['alpha', '{{char}}'], constant: false, probability: 0,
            characterFilter: { names: ['{{char}}'], tags: ['second', 'missing', 'first'], isExclude: true },
            privateUnknownField: 'not a source field',
        }, anotherKey: { uid: 9, content: 'Unfiltered' } } }));
        fs.writeFileSync(path.join(session.directories.worlds, 'Other.json'), JSON.stringify({ entries: {} }));
        const originalBook = fs.readFileSync(file);
        const originalSettings = fs.readFileSync(path.join(session.directories.root, 'settings.json'));
        for (const name of ['getglobalbooks', 'getgloballore', 'getglobalwi']) {
            expect((await execute(`/${name}`)).pipe).toBe('["Other","Lore"]');
        }
        expect((await execute('/getentryfield file=Lore 7')).pipe).toBe('Entry Aria');
        const fields = {
            key: '["alpha","Aria"]', keysecondary: '[]', constant: 'false', selective: 'true',
            probability: '0', order: '100', depth: '4', sticky: 'null', ignoreBudget: 'false',
            characterFilterNames: '["Aria"]', characterFilterTags: '["First","Aria tag"]', characterFilterExclude: 'true',
        };
        for (const [field, expected] of Object.entries(fields)) {
            expect((await execute(`/getentryfield file=Lore field=${field} 7`)).pipe).toBe(expected);
        }
        expect((await execute('/getlorefield file=Lore field=content 7')).pipe).toBe('Entry Aria');
        expect((await execute('/getwifield file=Lore field=characterFilterNames 9')).pipe).toBe('');
        for (const suffix of ['07', 'missing', '7 field=privateUnknownField', '7 field=constructor']) {
            expect((await execute(`/getentryfield file=Lore ${suffix}`)).pipe).toBe('');
        }
        expect((await execute('/getentryfield file=Missing 7')).pipe).toBe('');
        expect(fs.readFileSync(file)).toEqual(originalBook);
        expect(fs.readFileSync(path.join(session.directories.root, 'settings.json'))).toEqual(originalSettings);
    });

    test('profile-list returns ordered duplicate names only and does not evaluate or publish settings', async () => {
        expect((await execute('/profile-list')).pipe).toBe('[]');
        const settings = readSettings(session.directories);
        settings.extension_settings.connectionManager = { profiles: [
            { name: 'Z', id: 'private-id', api_key: 'private-secret', url: 'https://private.invalid', headers: { Authorization: 'Bearer private-secret' } },
            { name: '{{incvar::notRun}}', api_key: 'another-private-secret' },
            { name: 'A' }, { name: 'A' },
        ] };
        writeSettings(session.directories, settings);
        const settingsPath = path.join(session.directories.root, 'settings.json');
        const settingsBytes = fs.readFileSync(settingsPath);
        const transcriptPath = resolveChatPath(session, 'Aria', 'main');
        const transcriptBytes = fs.readFileSync(transcriptPath);
        const result = await execute('/profile-list');
        expect(result.pipe).toBe('["Z","{{incvar::notRun}}","A","A"]');
        expect(result.pipe).not.toContain('private');
        expect(variables.get({ type: 'global' })).toEqual({ total: 4 });
        expect(fs.readFileSync(settingsPath)).toEqual(settingsBytes);
        expect(fs.readFileSync(transcriptPath)).toEqual(transcriptBytes);
        expect(emitted).toEqual([]);
    });

    test.each([
        ['non-array profiles', {}],
        ['non-string name', [{ name: 1 }]],
        ['too many profiles', Array.from({ length: 513 }, () => ({ name: 'A' }))],
        ['oversized profile name', [{ name: 'x'.repeat(65_537) }]],
    ])('profile-list rejects %s before running later pipeline commands', async (_case, profiles) => {
        const settings = readSettings(session.directories);
        settings.extension_settings.connectionManager = { profiles };
        writeSettings(session.directories, settings);
        await expect(execute('/profile-list | /setglobalvar key=late forbidden')).rejects.toThrow(/connection profile/i);
        expect(variables.get({ type: 'global' })).toEqual({ total: 4 });
    });

    test('finds raw lorebook fields with source Fuse scoring, nested fields and stable zero UIDs', async () => {
        const file = path.join(session.directories.worlds, 'Search.json');
        fs.writeFileSync(file, JSON.stringify({ entries: {
            first: { uid: 0, key: ['Shadowfang'], comment: 'Night Watch', content: 'Zero entry', constant: false, probability: 0, characterFilter: { names: ['Aria'] } },
            second: { uid: 12, key: ['Shadowfang scout'], content: 'Longer match', constant: true, probability: 100 },
            third: { uid: 7, key: ['{{char}}'], content: 'Stored macro' },
            fourth: { uid: 99, key: ['Identical'], content: 'First tie' },
            fifth: { uid: 55, key: ['Identical'], content: 'Second tie' },
        } }));
        const before = fs.readFileSync(file);
        for (const [args, expected] of [
            ['Shadowfang', '0'], ['Shadowfng', '0'], ['field=comment "Night Watch"', '0'],
            ['field=characterFilter.names Aria', '0'], ['field=probability 0', '0'],
            ['field=constant on', '12'], ['field=constant off', '0'],
            ['Identical', '99'], ['Aria', ''], ['Unknown', ''], ['field=missing Shadowfang', ''],
        ]) {
            expect((await execute(`/findentry file=Search ${args}`)).pipe).toBe(expected);
        }
        expect((await execute('/findlore file=Search Shadowfng | /getentryfield file=Search')).pipe).toBe('Zero entry');
        expect((await execute('/findwi file=Search Identical')).pipe).toBe('99');
        expect((await execute('/findentry file=Missing Shadowfang')).pipe).toBe('');
        fs.writeFileSync(path.join(session.directories.worlds, 'Empty.json'), '{"entries":{}}');
        expect((await execute('/findentry file=Empty Shadowfang')).pipe).toBe('');
        expect(fs.readFileSync(file)).toEqual(before);
    });

    test('bounds costly entry searches off-thread and recovers without later pipeline effects', async () => {
        const entries = Object.fromEntries(Array.from({ length: 12000 }, (_, uid) => [uid, { uid, content: '', key: [`${'a'.repeat(80)}!`] }]));
        fs.writeFileSync(path.join(session.directories.worlds, 'Costly.json'), JSON.stringify({ entries }));
        let responsive = false;
        const timer = setTimeout(() => { responsive = true; }, 10);
        try {
            await expect(execute(`/findentry file=Costly ${'a'.repeat(200000)} | /setglobalvar key=forbidden yes`)).rejects.toThrow('time limit');
            expect(responsive).toBe(true);
            expect(variables.get({ type: 'global' })).toEqual({ total: 4 });
            fs.writeFileSync(path.join(session.directories.worlds, 'Fast.json'), JSON.stringify({ entries: { 0: { uid: 0, content: 'Recovered', key: ['safe'] } } }));
            expect((await execute('/findentry file=Fast safe | /getentryfield file=Fast')).pipe).toBe('Recovered');
        } finally { clearTimeout(timer); }
    }, 10000);

    test('fails visibly on unsafe, corrupt and oversized lorebook reads before later commands', async () => {
        fs.writeFileSync(path.join(session.directories.worlds, 'Corrupt.json'), '{"entries":');
        fs.writeFileSync(path.join(session.directories.worlds, 'Oversized.json'), Buffer.alloc(4_194_305, 32));
        for (const name of ['../outside', 'Corrupt', 'Oversized']) {
            for (const command of [`getentryfield file=${name} 7`, `findentry file=${name} needle`]) {
                await expect(execute(`/${command} | /setglobalvar key=forbidden yes`)).rejects.toThrow();
            }
        }
        expect(variables.get({ type: 'global' })).toEqual({ total: 4 });
        active = false;
        await expect(execute('/getglobalbooks | /setglobalvar key=forbidden yes')).rejects.toThrow('owner lost');
    });

    test('reads and writes selected message roles through the native chat API', async () => {
        const file = resolveChatPath(session, selection.characterId, selection.chatId);
        writeChat(file, [
            { chat_metadata: { keep: true } },
            { name: 'Reader', is_user: true, mes: 'Question' },
            { name: 'Aria', is_user: false, mes: 'Answer' },
        ]);
        expect((await execute('/message-role at=-2')).pipe).toBe('user');
        expect((await execute('/message-role at=-2 unsupported')).pipe).toBe('user');
        expect((await execute('/message-role at=-2 system')).pipe).toBe('system');
        expect((await execute('/messages role=system 0')).pipe).toBe('Reader: Question');
        expect(emitted).toEqual([{ event: 'message_edited', args: [0] }, { event: 'message_updated', args: [0] }]);
        const afterRoleChange = fs.readFileSync(file);
        expect((await execute('/message-role at=0 system')).pipe).toBe('system');
        expect(fs.readFileSync(file)).toEqual(afterRoleChange);
        expect(emitted).toEqual([
            { event: 'message_edited', args: [0] }, { event: 'message_updated', args: [0] },
            { event: 'message_edited', args: [0] }, { event: 'message_updated', args: [0] },
        ]);
        expect((await execute('/message-role at=99 user')).pipe).toBe('');
        expect((await execute('/message-role at=-0 user')).pipe).toBe('');
        expect(fs.readFileSync(file)).toEqual(afterRoleChange);
        await execute('/comment Annotation');
        const comment = JSON.parse(fs.readFileSync(file, 'utf8').trim().split('\n')[3]);
        expect(comment.extra.type).toBe('comment');
        delete comment.extra.type;
        emitted.length = 0;
        expect((await execute('/message-role at=2 assistant')).pipe).toBe('assistant');
        expect(JSON.parse(fs.readFileSync(file, 'utf8').trim().split('\n')[3])).toEqual(comment);
        expect(emitted).toEqual([{ event: 'message_edited', args: [2] }, { event: 'message_updated', args: [2] }]);
    });

    test.each(['all', 'existing', 'none'])('native tag-import mode=%s uses embedded card tags without touching transcript or provider settings', async mode => {
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria', tags: ['Known', 'New'] } });
        const initial = readSettings(session.directories);
        writeSettings(session.directories, { ...initial, tags: [{ id: 'known', name: 'Known' }], tag_map: { 'Aria.png': [] } });
        const file = resolveChatPath(session, 'Aria', 'main'), before = fs.readFileSync(file);
        expect((await execute(`/tag-import name=Aria mode=${mode}`)).pipe).toBe(String(mode !== 'none'));
        const saved = readSettings(session.directories);
        expect(saved.tags.map(tag => tag.name)).toEqual(mode === 'all' ? ['Known', 'New'] : ['Known']);
        expect(saved.tag_map['Aria.png']).toEqual(mode === 'none' ? [] : mode === 'existing' ? ['known'] : ['known', saved.tags[1].id]);
        expect(saved.oai_settings).toEqual(initial.oai_settings);
        expect(fs.readFileSync(file).equals(before)).toBe(true);
    });

    test.each(['selected', 'all', 'existing', 'none', 'cancel'])('native tag-import ask honors selected candidates and %s remembrance through the actual display receipt', async action => {
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria', tags: ['Known', 'New'] } });
        writeSettings(session.directories, { ...readSettings(session.directories), tags: [{ id: 'known', name: 'Known' }], tag_map: { 'Aria.png': [] } });
        const surface = await buttonsSurface();
        const file = path.join(session.directories.root, 'settings.json'), before = fs.readFileSync(file);
        const pending = execute('/tag-import name=Aria mode=ask');
        const command = await buttonsDelivery(surface);
        expect(command).toMatchObject({ action: 'showTagImport', tagImport: { characterName: 'Aria', mode: 'ask', candidates: [{ kind: 'existing', name: 'Known' }, { kind: 'new', name: 'New' }] } });
        await ackNativeDisplaySurface(session, { ...surface, commandId: command.id, ok: true, result: { closed: true, tagImport: action === 'cancel' ? null : { action, selected: action === 'selected' || action === 'all' ? [1] : [], remember: true } } });
        expect((await pending).pipe).toBe(String(action === 'selected' || action === 'all'));
        const saved = readSettings(session.directories);
        if (action === 'cancel') expect(fs.readFileSync(file).equals(before)).toBe(true);
        else {
            expect(saved.power_user.tag_import_setting).toBe({ selected: 1, all: 3, existing: 4, none: 2 }[action]);
            expect(saved.tags.map(tag => tag.name)).toEqual(action === 'selected' || action === 'all' ? ['Known', 'New'] : ['Known']);
            expect(saved.tag_map['Aria.png']).toEqual(action === 'selected' || action === 'all' ? [saved.tags[1].id] : []);
        }
    });

    test('native tag mutations share source matching and literal names with existing tag reads', async () => {
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria' } });
        writeSettings(session.directories, { ...readSettings(session.directories), tags: [{ id: 'first', name: 'Résumé', sort_order: 1 }, { id: 'second', name: 'resume', sort_order: 2 }], tag_map: { 'Aria.png': ['second', 'second'] } });
        expect((await execute('/tag-add name=Aria reSuMe')).pipe).toBe('true');
        expect(readSettings(session.directories).tag_map['Aria.png']).toEqual(['second', 'first']);
        const file = path.join(session.directories.root, 'settings.json'), before = fs.readFileSync(file);
        expect((await execute('/tag-add name=Aria resume')).pipe).toBe('false');
        expect(fs.readFileSync(file)).toEqual(before);
        expect((await execute('/tag-remove name=Aria resume')).pipe).toBe('true');
        expect(readSettings(session.directories).tag_map['Aria.png']).toEqual(['second']);
        expect((await execute('/tag-exists name=Aria resume')).pipe).toBe('false');
        expect((await execute('/tag-add name=Aria " A, {{literal}}, B "')).pipe).toBe('true');
        expect(readSettings(session.directories).tags.at(-1).name).toBe(' A, {{literal}}, B ');
        expect((await execute('/tag-remove name=Aria " A, {{literal}}, B "')).pipe).toBe('true');
        expect(readSettings(session.directories).tags.at(-1).name).toBe(' A, {{literal}}, B ');
        expect(emitted).toEqual([]);
    });

    test('native tag mutations reject closure arguments before later pipeline effects', async () => {
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria' } });
        const file = path.join(session.directories.root, 'settings.json'), before = fs.readFileSync(file);
        for (const command of ['tag-add', 'tag-remove']) {
            await expect(execute(`/${command} name={: /echo Aria :} Known | /setglobalvar key=after-tag forbidden`)).rejects.toThrow(/text/);
            await expect(execute(`/${command} name=Aria {: /echo Known :} | /setglobalvar key=after-tag forbidden`)).rejects.toThrow(/text/);
        }
        expect(variables.get({ type: 'global' })).not.toHaveProperty('after-tag');
        expect(fs.readFileSync(file)).toEqual(before);
    });

    test.each([
        [undefined, 'Zulu, With, comma, béta, béta, alpha'],
        ['manual', 'Zulu, With, comma, béta, béta, alpha'],
        ['unknown', 'Zulu, With, comma, béta, béta, alpha'],
        ['alphabetical', 'alpha, béta, béta, With, comma, Zulu'],
        ['by_entries', 'alpha, béta, béta, With, comma, Zulu'],
    ])('native tag-list preserves source sorting, repeated IDs and literal commas (%s)', async (mode, expected) => {
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria' } });
        const settings = readSettings(session.directories);
        writeSettings(session.directories, { ...settings,
            tags: [
                { id: 'zulu', name: 'Zulu', sort_order: -2.5 },
                { id: 'beta', name: 'béta', sort_order: 0.25 },
                { id: 'comma', name: 'With, comma', sort_order: 0.25 },
                { id: 'alpha', name: 'alpha' },
                { id: 'beta', name: 'Ignored duplicate definition', sort_order: -100 },
            ],
            tag_map: { 'Aria.png': ['alpha', 'comma', 'missing', 'zulu', 'beta', 'beta'], unused: ['zulu', 'zulu', 'zulu', 'zulu'] },
            power_user: { ...settings.power_user, ...(mode === undefined ? {} : { tag_sort_mode: mode }) },
        });
        const file = path.join(session.directories.root, 'settings.json'), before = fs.readFileSync(file);
        expect((await execute('/tag-list')).pipe).toBe(expected);
        expect((await execute('/tag-list name=Aria.png')).pipe).toBe(expected);
        expect(fs.readFileSync(file)).toEqual(before);
        expect(emitted).toEqual([]);
    });

    test('native tag-exists uses the first accent-insensitive definition without trimming or splitting commas', async () => {
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria' } });
        writeSettings(session.directories, { ...readSettings(session.directories),
            tags: [{ id: 'first', name: 'Résumé' }, { id: 'second', name: 'resume' }, { id: 'cafe', name: 'Café' }, { id: 'comma', name: ' A, B ' }],
            tag_map: { 'Aria.png': ['second', 'cafe', 'cafe', 'comma', 'unknown'] },
        });
        const file = path.join(session.directories.root, 'settings.json'), before = fs.readFileSync(file);
        for (const [tag, expected] of [['CAFE', 'true'], ['cafe\u0301', 'true'], ['Résumé', 'false'], ['resume', 'false'], [' Café ', 'false'], [' A, B ', 'true'], ['A, B', 'false'], ['A', 'false'], ['unknown', 'false'], ['', 'false']]) {
            expect((await execute(`/tag-exists name=Aria "${tag}"`)).pipe).toBe(expected);
        }
        expect((await execute('/tag-exists')).pipe).toBe('false');
        expect(fs.readFileSync(file)).toEqual(before);
        expect(emitted).toEqual([]);
    });

    test('native tag commands prefer characters over colliding group names and retain selected group semantics', async () => {
        for (const id of ['Aria', 'Other']) await saveCharacter(session, { characterId: id, card: { name: 'Écho' } });
        saveGroup(session, { groupId: 'collision', group: { name: 'echo', members: ['Other.png', 'Aria.png'], chats: ['shared'], chat_id: 'shared' } });
        saveGroup(session, { groupId: 'named', group: { name: 'Café Club', members: [], chats: [], chat_id: '' } });
        writeSettings(session.directories, { ...readSettings(session.directories),
            tags: [{ id: 'aria', name: 'Aria tag' }, { id: 'other', name: 'Other tag' }, { id: 'group', name: 'Group tag' }, { id: 'named', name: 'Named tag' }],
            tag_map: { 'Aria.png': ['aria'], 'Other.png': ['other'], collision: ['group'], named: ['named'] },
        });
        const file = path.join(session.directories.root, 'settings.json'), before = fs.readFileSync(file);
        for (const [name, expected] of [['ÉCHO', 'Aria tag'], ['Other.png', 'Other tag'], ['Other', 'Other tag'], ['other.png', ''], [' echo ', ''], ['CAFE CLUB', 'Named tag'], [' Café Club ', ''], ['named', ''], ['Missing', '']]) {
            expect((await execute(`/tag-list name="${name}"`)).pipe).toBe(expected);
        }
        expect((await execute('/tag-exists name="cafe\u0301 club" Named tag')).pipe).toBe('true');
        expect((await execute('/tag-exists name=Missing Aria tag')).pipe).toBe('false');
        expect((await executeNativeSlash('/tag-list name={{char}}', { registry, assertActive: host.assertActive, substitute: text => text.replaceAll('{{char}}', 'Écho') })).pipe).toBe('Aria tag');
        selectGroup('collision', 'shared');
        expect((await execute('/tag-list')).pipe).toBe('Group tag');
        expect((await execute('/tag-list name=""')).pipe).toBe('Group tag');
        expect((await execute('/tag-exists Group tag')).pipe).toBe('true');
        expect((await execute('/tag-list name=ECHO')).pipe).toBe('Other tag');
        expect((await execute('/tag-exists name=echo Other tag')).pipe).toBe('true');
        expect((await execute('/tag-exists name=echo Group tag')).pipe).toBe('false');
        expect((await execute('/tag-list name="cafe club"')).pipe).toBe('Named tag');
        expect(fs.readFileSync(file)).toEqual(before);
        expect(emitted).toEqual([]);
    });

    test.each(['absent map', 'absent entry', 'absent definitions', 'unknown definitions'])('native tag commands treat %s as read-only empty assignments', async mode => {
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria' } });
        saveGroup(session, { groupId: 'tags', group: { name: 'Tags', members: [], chats: [], chat_id: '' } });
        const settings = { ...readSettings(session.directories), tags: [{ id: 'known', name: 'Known' }] };
        if (mode === 'absent map') delete settings.tag_map;
        else settings.tag_map = mode === 'absent entry' ? {} : { 'Aria.png': ['known'], tags: ['known'] };
        if (mode === 'absent definitions') delete settings.tags;
        if (mode === 'unknown definitions') settings.tags = [{ id: 'other', name: 'Other' }];
        writeSettings(session.directories, settings);
        const file = path.join(session.directories.root, 'settings.json'), before = fs.readFileSync(file);
        for (const name of ['Aria', 'Tags']) {
            expect((await execute(`/tag-list name=${name}`)).pipe).toBe('');
            expect((await execute(`/tag-exists name=${name} Known`)).pipe).toBe('false');
        }
        selectGroup('tags');
        expect((await execute('/tag-list')).pipe).toBe('');
        expect((await execute('/tag-exists Known')).pipe).toBe('false');
        expect(fs.readFileSync(file)).toEqual(before);
        expect(emitted).toEqual([]);
    });

    test.each([
        ['null definitions', () => ({ tags: null })],
        ['object definitions', () => ({ tags: {} })],
        ['null definition', () => ({ tags: [null] })],
        ['array definition', () => ({ tags: [[]] })],
        ['empty definition ID', () => ({ tags: [{ id: '', name: 'Known' }] })],
        ['non-string definition ID', () => ({ tags: [{ id: 1, name: 'Known' }] })],
        ['oversized definition ID', () => ({ tags: [{ id: 'x'.repeat(257), name: 'Known' }] })],
        ['non-string definition name', () => ({ tags: [{ id: 'known', name: null }] })],
        ['oversized definition name', () => ({ tags: [{ id: 'known', name: 'x'.repeat(65_537) }] })],
        ['null sort order', () => ({ tags: [{ id: 'known', name: 'Known', sort_order: null }] })],
        ['string sort order', () => ({ tags: [{ id: 'known', name: 'Known', sort_order: '1' }] })],
        ['nonfinite sort order', () => ({ tags: [{ id: 'known', name: 'Known', sort_order: 'OVERFLOW_SORT_ORDER' }] })],
        ['too many definitions', () => ({ tags: Array.from({ length: 4097 }, (_, id) => ({ id: String(id), name: 'Known' })) })],
        ['null map', () => ({ tag_map: null })],
        ['scalar map', () => ({ tag_map: 'known' })],
        ['array map', () => ({ tag_map: [] })],
        ['null assignment', () => ({ tag_map: { 'Aria.png': null, tags: null } })],
        ['scalar assignment', () => ({ tag_map: { 'Aria.png': 'known', tags: 'known' } })],
        ['object assignment', () => ({ tag_map: { 'Aria.png': {}, tags: {} } })],
        ['non-string assigned ID', () => ({ tag_map: { 'Aria.png': [1], tags: [1] } })],
        ['oversized assigned ID', () => ({ tag_map: { 'Aria.png': ['x'.repeat(257)], tags: ['x'.repeat(257)] } })],
        ['too many assigned IDs', () => ({ tag_map: { 'Aria.png': Array(4097).fill('known'), tags: Array(4097).fill('known') } })],
        ['too many map entries', () => ({ tag_map: Object.fromEntries(Array.from({ length: 10001 }, (_, id) => [String(id), []])) })],
        ['oversized map key', () => ({ tag_map: { ['x'.repeat(257)]: [] } })],
        ['oversized tag settings', () => ({ tags: [{ id: 'known', name: 'Known', opaque: 'x'.repeat(4_194_304) }] })],
    ])('native tag commands reject %s without writes or later pipeline effects', async (_label, invalid) => {
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria' } });
        saveGroup(session, { groupId: 'tags', group: { name: 'Tags', members: [], chats: [], chat_id: '' } });
        const settings = { ...readSettings(session.directories), tags: [{ id: 'known', name: 'Known' }], tag_map: { 'Aria.png': ['known'], tags: ['known'] }, ...invalid() };
        const file = path.join(session.directories.root, 'settings.json');
        fs.writeFileSync(file, JSON.stringify(settings).replace('"OVERFLOW_SORT_ORDER"', '1e999'));
        const before = fs.readFileSync(file);
        for (const name of ['Aria', 'Tags']) {
            for (const command of ['tag-list', 'tag-exists', 'tag-add', 'tag-remove']) {
                await expect(execute(`/${command} name=${name} Known | /setglobalvar key=after-tag forbidden`)).rejects.toThrow(/tag/i);
            }
        }
        selectGroup('tags');
        for (const command of ['tag-list', 'tag-exists', 'tag-add', 'tag-remove']) await expect(execute(`/${command} Known | /setglobalvar key=after-tag forbidden`)).rejects.toThrow(/tag/i);
        expect(variables.get({ type: 'global' })).not.toHaveProperty('after-tag');
        expect(fs.readFileSync(file)).toEqual(before);
        expect(emitted).toEqual([]);
    });

    test('native tag commands never fall back to a catalog character when selection is absent or missing', async () => {
        await saveCharacter(session, { characterId: 'Other', card: { name: 'Other' } });
        writeSettings(session.directories, { ...readSettings(session.directories), tags: [{ id: 'known', name: 'Known' }], tag_map: { 'Other.png': ['known'], Aria: ['known'] } });
        expect((await execute('/tag-list')).pipe).toBe('');
        expect((await execute('/tag-exists Known')).pipe).toBe('false');
        selectGroup(undefined);
        expect((await execute('/tag-list')).pipe).toBe('');
        expect((await execute('/tag-exists Known')).pipe).toBe('false');
        expect((await execute('/tag-list name=Other')).pipe).toBe('Known');
        selectGroup('missing');
        expect((await execute('/tag-list')).pipe).toBe('');
        expect((await execute('/tag-exists Known')).pipe).toBe('false');
    });

    test.each(['tag-list', 'tag-exists'])('native %s rejects non-text names before lookup or later effects', async command => {
        const file = path.join(session.directories.root, 'settings.json'), before = fs.readFileSync(file);
        await expect(execute(`/${command} name={: /setglobalvar key=tag-name-closure forbidden :} Known | /setglobalvar key=after-tag forbidden`)).rejects.toThrow(/name must be text/);
        await expect(registry.commands[command].callback({ name: ['Aria'], _abortController: new SlashCommandAbortController() }, 'Known')).rejects.toThrow(/name must be text/);
        expect(variables.get({ type: 'global' })).not.toHaveProperty('tag-name-closure');
        expect(variables.get({ type: 'global' })).not.toHaveProperty('after-tag');
        expect(fs.readFileSync(file)).toEqual(before);
        expect(emitted).toEqual([]);
    });

    test.each(['tag-list', 'tag-exists'].flatMap(command => ['character', 'named group', 'selected group'].flatMap(target => ['owner', 'cancel', 'session', 'selection'].map(mode => [command, target, mode]))))('native %s fences %s lookup after awaited %s changes', async (command, target, mode) => {
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria' } });
        saveGroup(session, { groupId: 'tags', group: { name: 'Tags', members: [], chats: [], chat_id: '' } });
        writeSettings(session.directories, { ...readSettings(session.directories), tags: [{ id: 'known', name: 'Known' }], tag_map: { 'Aria.png': ['known'], tags: ['known'] } });
        if (target === 'selected group') selectGroup('tags');
        const originalSession = session;
        const settingsFile = path.join(session.directories.root, 'settings.json'), before = fs.readFileSync(settingsFile);
        const watched = target === 'character' ? path.join(session.directories.characters, 'Aria.png') : path.join(session.directories.groups, 'tags.json');
        const controller = new SlashCommandAbortController();
        const read = fs.readFileSync;
        let scheduled = false, callbackPromise;
        const callback = registry.commands[command].callback;
        registry.commands[command].callback = (...args) => (callbackPromise = callback(...args));
        const spy = jest.spyOn(fs, 'readFileSync').mockImplementation((file, ...args) => {
            const result = read(file, ...args);
            if (file === watched && !scheduled) {
                scheduled = true;
                queueMicrotask(() => {
                    if (mode === 'owner') active = false;
                    if (mode === 'cancel') controller.abort('Cancel tag lookup.', true);
                    if (mode === 'session') session = { ...session };
                    if (mode === 'selection') selection.chatId = 'newer';
                });
            }
            return result;
        });
        let result, error;
        try {
            try { result = await executeNativeSlash(`/${command}${target === 'selected group' ? '' : ` name=${target === 'character' ? 'Aria' : 'Tags'}`} Known | /setglobalvar key=after-tag forbidden`, { registry, assertActive: host.assertActive, abortController: controller }); }
            catch (caught) { error = caught; }
            await callbackPromise?.catch(() => {});
        } finally {
            spy.mockRestore();
            registry.commands[command].callback = callback;
            active = true;
            session = originalSession;
        }
        expect(scheduled).toBe(true);
        if (mode === 'cancel') expect(result).toMatchObject({ isAborted: true });
        else expect(error?.message).toMatch(mode === 'owner' ? /owner lost/ : /owner|selection|session/i);
        expect(variables.get({ type: 'global' })).not.toHaveProperty('after-tag');
        expect(fs.readFileSync(settingsFile)).toEqual(before);
        expect(emitted).toEqual([]);
    });

    test('native tag commands use exact normalized tag and group equality rather than collation equivalence', async () => {
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria' } });
        saveGroup(session, { groupId: 'street', group: { name: 'Straße', members: [], chats: [], chat_id: '' } });
        writeSettings(session.directories, { ...readSettings(session.directories),
            tags: [{ id: 'street', name: 'Straße' }, { id: 'ligature', name: 'Œuvre' }],
            tag_map: { 'Aria.png': ['street', 'ligature'], street: ['street'] },
        });
        expect((await execute('/tag-exists STRAẞE')).pipe).toBe('true');
        expect((await execute('/tag-exists STRASSE')).pipe).toBe('false');
        expect((await execute('/tag-exists œuvre')).pipe).toBe('true');
        expect((await execute('/tag-exists oeuvre')).pipe).toBe('false');
        expect((await execute('/tag-list name=STRAẞE')).pipe).toBe('Straße');
        expect((await execute('/tag-list name=STRASSE')).pipe).toBe('');
    });

    test('character lookup keeps source current preference, exact avatars, all tags and literal current names', async () => {
        for (const [id, name, description] of [['Aria', 'Écho', 'Selected'], ['A first', 'Écho', 'First'], ['B second', 'Écho', 'Second'], ['Literal', 'current', 'Literal current']]) {
            await saveCharacter(session, { characterId: id, card: { name, description } });
        }
        const settings = readSettings(session.directories);
        writeSettings(session.directories, { ...settings, tags: [{ id: 'red', name: 'Red' }, { id: 'blue', name: 'Blue' }], tag_map: { 'Aria.png': ['red'], 'A first.png': ['red', 'blue'], 'B second.png': ['blue'] } });
        const before = fs.readFileSync(path.join(session.directories.root, 'settings.json'));
        expect((await execute('/char-find echo')).pipe).toBe('Aria.png');
        expect((await execute('/findchar preferCurrent=false echo')).pipe).toBe('A first.png');
        expect((await execute('/char-find tag=Red tag=Blue echo')).pipe).toBe('A first.png');
        expect((await execute('/char-find tag=Blue quiet=true echo')).pipe).toBe('A first.png');
        expect((await execute('/char-find tag=red echo')).pipe).toBe('');
        expect((await execute('/char-find "A first"')).pipe).toBe('A first.png');
        expect((await execute('/char-find "a first.png"')).pipe).toBe('');
        expect((await execute('/char-find " echo "')).pipe).toBe('');
        expect((await execute('/char-find Missing')).pipe).toBe('');
        expect((await execute('/char-find')).pipe).toBe('Aria.png');
        expect((await execute('/char-get char=current field=description')).pipe).toBe('Literal current');
        expect((await execute('/char-get char=echo field=description')).pipe).toBe('Selected');
        selection.characterId = undefined;
        registry = new SlashCommandRegistry();
        registerNativeSlashCommands(registry, host, { ...resources, ...createNativeChatApi(host), getVariables: variables.get, replaceVariables: variables.replace, substitudeMacros: text => text });
        expect((await execute('/char-get')).pipe).toBe('');
        expect((await execute('/char-get char=echo field=description')).pipe).toBe('First');
        expect((await execute('/char-find preferCurrent=false')).pipe).toBe('A first.png');
        expect(diagnostics.some(message => message.includes('Multiple characters'))).toBe(true);
        await expect(execute('/char-find preferCurrent={: /pass off :} echo | /setglobalvar key=late forbidden')).rejects.toThrow('preferCurrent');
        await expect(execute('/char-find tag={: /pass Red :} echo | /setglobalvar key=late forbidden')).rejects.toThrow('tag');
        expect(fs.readFileSync(path.join(session.directories.root, 'settings.json'))).toEqual(before);
        expect(emitted).toEqual([]);
    });

    test('character lookup prefers matching group members in descriptor order and retains explicit catalog fallback', async () => {
        for (const [id, description] of [['Aria', 'Aria member'], ['A first', 'Catalog first'], ['B second', 'First group member']]) {
            await saveCharacter(session, { characterId: id, card: { name: 'Écho', description } });
        }
        const group = { name: 'Lookup', members: ['B second.png', 'Aria.png'], chats: ['main'], chat_id: 'main' };
        const saved = await saveGroup(session, { groupId: 'lookup', group });
        selection = { groupId: 'lookup', chatId: 'main', presetName: 'Preset' };
        registry = new SlashCommandRegistry();
        registerNativeSlashCommands(registry, host, { ...resources, ...createNativeChatApi(host), getVariables: variables.get, replaceVariables: variables.replace, substitudeMacros: text => text });
        const settings = readSettings(session.directories);
        writeSettings(session.directories, { ...settings, tags: [{ id: 'blue', name: 'Blue' }], tag_map: { 'Aria.png': ['blue'], 'B second.png': ['blue'] } });
        const before = fs.readFileSync(path.join(session.directories.root, 'settings.json'));
        expect((await execute('/char-find echo')).pipe).toBe('B second.png');
        expect((await execute('/char-find')).pipe).toBe('B second.png');
        expect((await execute('/char-find tag=Blue echo')).pipe).toBe('B second.png');
        expect((await execute('/char-find Aria.png')).pipe).toBe('Aria.png');
        expect((await execute('/char-find "A first"')).pipe).toBe('A first.png');
        expect((await execute('/findchar preferCurrent=false echo')).pipe).toBe('A first.png');
        expect((await execute('/char-get char=echo field=description')).pipe).toBe('First group member');
        await saveGroup(session, { groupId: 'lookup', group: { ...group, members: ['Aria.png', 'B second.png'] }, create: false, expectedRevision: saved.revision });
        expect((await execute('/char-find echo')).pipe).toBe('Aria.png');
        expect(diagnostics.some(message => message.includes('Multiple characters'))).toBe(true);
        expect(fs.readFileSync(path.join(session.directories.root, 'settings.json'))).toEqual(before);
        expect(emitted).toEqual([]);
    });

    test('hide and unhide retain source ranges and exact names while preserving message metadata', async () => {
        const file = resolveChatPath(session, selection.characterId, selection.chatId);
        const rows = [
            { chat_metadata: { opaque: true } },
            { name: 'Reader', is_user: true, mes: 'Question', is_system: false, extra: { keep: true } },
            { name: 'Écho', is_user: false, mes: 'Answer', is_system: false, swipes: ['Alternative', 'Answer'], swipe_id: 1, variables: [{ first: true }, { second: true }] },
            { name: 'echo', is_user: false, mes: 'Lower', is_system: false },
            { name: 'Écho', is_user: false, mes: 'Last', is_system: true, force_avatar: 'kept.png' },
        ];
        writeChat(file, rows);
        const read = () => fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
        expect((await execute('/hide name=" Écho " 0-3')).pipe).toBe('');
        expect(read()).toEqual(rows.map((row, index) => index === 2 ? { ...row, is_system: true } : row));
        const before = fs.readFileSync(file);
        await execute('/unhide name=écho 0-3');
        expect(fs.readFileSync(file)).toEqual(before);
        await execute('/unhide name=Écho 1-3');
        expect(read()).toEqual(rows.map((row, index) => index === 4 ? { ...row, is_system: false } : row));
        await execute('/hide');
        expect(read()[4].is_system).toBe(true);
        await execute('/unhide');
        expect(read()[4].is_system).toBe(false);
        await execute('/hide 0ignored-1suffix');
        expect(read()).toEqual(rows.map((row, index) => index === 1 || index === 2 ? { ...row, is_system: true } : index === 4 ? { ...row, is_system: false } : row));
        const visible = (await execute('/messages hidden=off 0-3')).pipe;
        expect(visible).not.toContain('Question');
        expect(visible).not.toContain('Answer');
        expect(visible).toContain('Lower');
        expect(visible).toContain('Last');
        expect(emitted).toEqual([]);
        const invalidBefore = fs.readFileSync(file);
        for (const value of ['-1', '99', '2-1', '0-99', 'nonsense', '0--0']) expect((await execute(`/hide ${value}`)).pipe).toBe('');
        expect(fs.readFileSync(file)).toEqual(invalidBefore);
        writeChat(file, [rows[0]]);
        expect((await execute('/hide')).pipe).toBe('');
        expect(read()).toEqual([rows[0]]);
    });

    test.each(['owner', 'generation', 'header'])('visibility commands reject the %s fence before changing the transcript', async mode => {
        const file = resolveChatPath(session, selection.characterId, selection.chatId);
        let record;
        if (mode === 'owner') active = false;
        else if (mode === 'header') writeChat(file, [{ name: 'Aria', is_user: false, mes: 'Headerless' }]);
        else ({ record } = createGeneration({ handle: session.handle, directories: session.directories, clientRequestId: 'visibility-fence', characterId: selection.characterId, chatId: selection.chatId, type: 'normal' }));
        const before = fs.readFileSync(file);
        try {
            await expect(execute('/hide | /setglobalvar key=late forbidden')).rejects.toThrow();
            expect(fs.readFileSync(file)).toEqual(before);
        } finally {
            if (record) fail(record, 'validation', 'Fixture finished without provider dispatch.');
        }
    });

    test('renames source message senders with Persona and character avatar precedence without changing roles or settings', async () => {
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Écho', description: '' } });
        await saveCharacter(session, { characterId: 'alternate card', card: { name: 'Écho', description: '' } });
        const settings = readSettings(session.directories);
        writeSettings(session.directories, { ...settings, user_avatar: 'selected.png', power_user: {
            ...settings.power_user, personas: { 'first.png': 'Écho', 'selected.png': 'Écho' },
        } });
        const settingsBefore = fs.readFileSync(path.join(session.directories.root, 'settings.json'));
        const file = resolveChatPath(session, selection.characterId, selection.chatId);
        const original = [
            { chat_metadata: { opaque: true } },
            { name: 'Reader', is_user: true, mes: 'Question', extra: { keep: true } },
            { name: 'Before', is_user: false, mes: 'Answer', is_system: true, force_avatar: 'old', original_avatar: 'old.png',
                swipes: ['Alternative', 'Answer'], swipe_id: 1, variables: [{ first: true }, { second: true }], extra: { type: 'narrator', keep: true } },
        ];
        writeChat(file, original);
        const read = () => fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
        const before = fs.readFileSync(file);
        expect((await execute('/message-name')).pipe).toBe('Before');
        for (const at of ['-0', '99', '0.5', 'invalid']) expect((await execute(`/message-name at=${at} Nobody`)).pipe).toBe('');
        expect(fs.readFileSync(file)).toEqual(before);
        expect(emitted).toEqual([]);
        expect((await execute('/message-name at=-2 ECHO')).pipe).toBe('Écho');
        expect(read()[1]).toEqual({ ...original[1], name: 'Écho', force_avatar: '/thumbnail?type=persona&file=selected.png', original_avatar: 'selected.png' });
        expect((await execute('/message-name at=0 first.png')).pipe).toBe('Écho');
        expect(read()[1].original_avatar).toBe('first.png');
        expect((await execute('/message-name at=0 Visitor')).pipe).toBe('Visitor');
        expect(read()[1]).toEqual({ ...original[1], name: 'Visitor', force_avatar: 'img/ai4.png', original_avatar: 'img/ai4.png' });
        expect((await execute('/message-name echo')).pipe).toBe('Écho');
        const { force_avatar: _force, original_avatar: _original, ...selected } = original[2];
        expect(read()[2]).toEqual({ ...selected, name: 'Écho' });
        expect((await execute('/message-name "alternate card"')).pipe).toBe('Écho');
        expect(read()[2]).toEqual({ ...original[2], name: 'Écho', force_avatar: '/thumbnail?type=avatar&file=alternate%20card.png', original_avatar: 'alternate card.png' });
        expect((await execute('/message-name Unlisted')).pipe).toBe('Unlisted');
        expect(read()[2]).toEqual({ ...original[2], name: 'Unlisted', force_avatar: 'img/ai4.png', original_avatar: 'img/ai4.png' });
        expect(read()[0]).toEqual(original[0]);
        expect(fs.readFileSync(path.join(session.directories.root, 'settings.json'))).toEqual(settingsBefore);
        expect(emitted.slice(-2)).toEqual([{ event: 'message_edited', args: [1] }, { event: 'message_updated', args: [1] }]);
    });

    test.each([
        [['Zed.png', 'Other.png'], 'echo', 'Zed'],
        [['Other.png', 'Zed.png'], 'echo', 'Other'],
        [['Zed.png', 'Other.png'], 'Other', 'Other'],
        [['ghost.png'], 'echo', 'A'],
        [['ghost.png'], 'Missing', undefined],
    ].flatMap(args => [false, true].map(header => [...args, header])))('message-name follows group order %j for %s rather than catalog order; avatar=%s header=%s', async (members, search, avatar, header) => {
        for (const characterId of ['A', 'Other', 'Zed']) await saveCharacter(session, { characterId, card: { name: 'Écho' } });
        saveGroup(session, { groupId: 'Zed', group: { name: 'Group', members, chats: ['shared'], chat_id: 'shared' } });
        const file = path.join(session.directories.groupChats, 'shared.jsonl');
        const original = { name: 'Before', is_user: false, mes: 'Answer', extra: { opaque: true }, swipes: ['Answer'], swipe_id: 0 };
        writeChat(file, header ? [{ chat_metadata: { retained: true } }, original] : [original]);
        const settingsBefore = fs.readFileSync(path.join(session.directories.root, 'settings.json'));
        selectGroup('Zed', 'shared');
        expect((await execute(`/message-name ${search}`)).pipe).toBe(avatar ? 'Écho' : 'Missing');
        const rows = fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
        expect(rows.at(-1)).toEqual({ ...original, name: avatar ? 'Écho' : 'Missing',
            force_avatar: avatar ? `/thumbnail?type=avatar&file=${avatar}.png` : 'img/ai4.png', original_avatar: avatar ? `${avatar}.png` : 'img/ai4.png' });
        expect(rows).toHaveLength(header ? 2 : 1);
        if (header) expect(rows[0]).toEqual({ chat_metadata: { retained: true } });
        expect(fs.readFileSync(path.join(session.directories.root, 'settings.json'))).toEqual(settingsBefore);
        expect(emitted).toEqual([{ event: 'message_edited', args: [0] }, { event: 'message_updated', args: [0] }]);
    });

    test.each(['lookup', 'edited-event'])('message-name cancellation at %s prevents later writes or events', async phase => {
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria', description: '' } });
        const file = resolveChatPath(session, selection.characterId, selection.chatId);
        const rows = [{ chat_metadata: { opaque: true } }, { name: 'Before', is_user: false, mes: 'Answer', extra: { keep: true } }];
        writeChat(file, rows);
        const before = fs.readFileSync(file);
        const controller = new SlashCommandAbortController();
        const command = registry.commands['message-name'];
        const callback = command.callback;
        let pending;
        command.callback = (...args) => {
            pending = callback(...args);
            if (phase === 'lookup') controller.abort('Cancelled during avatar lookup.');
            return pending;
        };
        host.emit = async (event, args) => {
            emitted.push({ event, args });
            if (phase === 'edited-event' && event === 'message_edited') controller.abort('Cancelled after persistence.');
        };
        try {
            const result = await executeNativeSlash('/message-name Renamed | /setglobalvar key=late forbidden', { registry, abortController: controller, assertActive: host.assertActive, substitute: value => value });
            await pending?.catch(() => undefined);
            expect(result.isAborted).toBe(true);
            if (phase === 'lookup') {
                expect(fs.readFileSync(file)).toEqual(before);
                expect(emitted).toEqual([]);
            } else {
                expect(fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse)).toEqual([rows[0], { ...rows[1], name: 'Renamed', force_avatar: 'img/ai4.png', original_avatar: 'img/ai4.png' }]);
                expect(emitted).toEqual([{ event: 'message_edited', args: [0] }]);
            }
            expect(variables.get({ type: 'global' })).toEqual({ total: 4 });
        } finally {
            command.callback = callback;
        }
    });

    test.each(['user', 'assistant'])('message-role %s cancellation after persistence suppresses later events and pipeline commands', async role => {
        const file = resolveChatPath(session, selection.characterId, selection.chatId);
        const rows = [{ chat_metadata: { opaque: true } }, { name: 'Aria', is_user: false, mes: 'Answer', extra: { type: 'comment', kept: true } }];
        writeChat(file, rows);
        const controller = new SlashCommandAbortController();
        host.emit = async (event, args) => {
            emitted.push({ event, args });
            if (event === 'message_edited') controller.abort('Cancelled after persistence.');
        };
        const result = await executeNativeSlash(`/message-role at=0 ${role} | /setglobalvar key=late forbidden`, {
            registry, abortController: controller, assertActive: host.assertActive, substitute: value => value,
        });
        expect(result.isAborted).toBe(true);
        expect(fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse)).toEqual([rows[0], { ...rows[1], is_user: role === 'user', extra: { kept: true } }]);
        expect(emitted).toEqual([{ event: 'message_edited', args: [0] }]);
        expect(variables.get({ type: 'global' })).toEqual({ total: 4 });
    });

    test('uses actual native chat/global variable storage and source argument conventions', async () => {
        const local = await execute('/setvar key=score 3 | /addvar key=score 4 | /getvar score');
        expect(local.pipe).toBe('7');
        expect(variables.get({ type: 'chat' })).toMatchObject({ score: 7 });

        const global = await execute('/incglobalvar total | /getglobalvar total');
        expect(global.pipe).toBe('5');
        expect(variables.get({ type: 'global' })).toMatchObject({ total: 5 });
        for (const suffix of ['var', 'globalvar']) {
            expect((await execute(`/set${suffix} key=nullable [null] | /get${suffix} index=0 nullable`)).pipe).toBe('null');
            expect((await execute(`/set${suffix} key=nullable {"item":null} | /get${suffix} index=item nullable`)).pipe).toBe('null');
            expect((await execute(`/set${suffix} key=nullable null | /get${suffix} index=0 nullable`)).pipe).toBe('0');
            await execute(`/set${suffix} key=padding "  "`);
            await execute(`/set${suffix} key=paddedArray ["  "]`);
            await execute(`/set${suffix} key=paddedObject {"item":"  "}`);
            const type = suffix === 'var' ? 'chat' : 'global';
            const before = variables.get({ type });
            for (const getter of [`/get${suffix} padding`, `/get${suffix} index=0 paddedArray`, `/get${suffix} index=item paddedObject`]) {
                expect((await execute(getter)).pipe).toBe('  ');
                expect((await execute(`${getter} | /len`)).pipe).toBe('2');
            }
            expect(variables.get({ type })).toEqual(before);
        }
    });

    test('keeps scoped indexed boolean conversion and array length writes source-compatible', async () => {
        for (const [value, expected] of [['yes', false], [' on ', true], ['TRUE', true], ['1', true], ['off', false]]) {
            const result = await execute('/let flags {} | /var key=flags index=enabled as=boolean ' + JSON.stringify(value) + ' | /var flags');
            expect(result.pipe).toBe(JSON.stringify({ enabled: expected }));
        }
        expect((await execute('/let items [1,2,3] | /var key=items index=length as=number 1 | /var items')).pipe).toBe('[1]');
    });

    test('runs /if else closures and bounded while/times closures in the current scope', async () => {
        const conditional = await execute('/if left=2 right=2 rule=eq {: /upper matched :} else={: /lower missed :}');
        expect(conditional.pipe).toBe('MATCHED');

        const loop = await execute('/let count 0 | /while left=count right=3 rule=lt {: /add count 1 | /var count {{pipe}} :} | /var count');
        expect(loop.pipe).toBe('3');

        const repeated = await execute('/let count 0 | /times 3 {: /add count 1 | /var count {{pipe}} :} | /var count');
        expect(repeated.pipe).toBe('3');
    });

    test.each(['3', '"3"'])('executes source quoted /times bodies for count %s rather than silently skipping the loop', async count => {
        expect((await execute(`/times ${count} "/incglobalvar quoted-times"`)).pipe).toBe('3');
        expect(variables.get({ type: 'global' })['quoted-times']).toBe(3);
        expect((await execute('/pass 2 | /times {{pipe}} "/incglobalvar quoted-times"')).pipe).toBe('5');
        expect(variables.get({ type: 'global' })['quoted-times']).toBe(5);
    });
    test('retains source quoted /if and /while fragments, unary conditions and nonexecuting branches', async () => {
        expect((await execute('/if left=1 "/pass alpha" "beta"')).pipe).toBe('alpha beta');
        expect((await execute('/if left=0 else="/pass fallback" "/incglobalvar forbidden-branch"')).pipe).toBe('fallback');
        expect((await execute('/let n 0 | /while left=n right=0 "/var n alpha" "beta" | /var n')).pipe).toBe('alpha beta');
        expect((await execute('/while left=0 "/incglobalvar forbidden-branch"')).pipe).toBe('');
        for (const count of ['0', '-1', 'NaN']) expect((await execute(`/times ${count} "/incglobalvar forbidden-branch"`)).pipe).toBe('');
        expect(variables.get({ type: 'global' })).not.toHaveProperty('forbidden-branch');
    });
    test('preserves source string and closure timesIndex, fractional counts and advisory loop guard defaults', async () => {
        expect((await execute('/times 3 "/pass {{timesIndex}}"')).pipe).toBe('2');
        expect((await execute('/times 3 {: /pass {{timesIndex}} :}')).pipe).toBe('2');
        expect((await execute('/times 2.5 "/incglobalvar fractional-count"')).pipe).toBe('3');
        for (const [guard, expected] of [['', 100], ['guard=off ', 101]]) {
            await execute('/setglobalvar key=guard-count 0');
            expect((await execute(`/times ${guard}101 "/incglobalvar guard-count"`)).pipe).toBe(String(expected));
            expect(variables.get({ type: 'global' })['guard-count']).toBe(expected);
            await execute('/setglobalvar key=while-guard-count 0');
            expect((await execute(`/while ${guard}left=while-guard-count right=101 rule=lt "/incglobalvar while-guard-count"`)).pipe).toBe(String(expected));
            expect(variables.get({ type: 'global' })['while-guard-count']).toBe(expected);
        }
    });

    test('runs scoped closure variables through /run', async () => {
        expect((await execute('/let saved {: /upper callable :} | /run saved')).pipe).toBe('CALLABLE');
    });

    test.each([
        [undefined, '"quoted words"'], ['true', '"quoted words"'], ['false', 'quoted words'],
        ['off', 'quoted words'], ['0', 'quoted words'], ['no', 'quoted words'], ['FALSE', 'quoted words'],
        ['{: /event-emit event=forbidden :}', '"quoted words"'],
    ])('/echo preserves raw=%s while awaiting a literal native notification', async (raw, expected) => {
        const surface = await buttonsSurface(), before = fs.readFileSync(resolveChatPath(session, 'Aria', 'main'));
        let finished = false;
        const option = raw === undefined ? '' : `raw=${raw} `;
        const pending = execute(`/echo ${option}title="<b>Check</b>" severity=warning "quoted words"`).then(result => { finished = true; return result; });
        const command = await buttonsDelivery(surface);
        expect(command).toMatchObject({ action: 'showToast', text: expected, title: '<b>Check</b>', severity: 'warning', format: 'text' });
        expect(command).not.toHaveProperty('html');
        expect(finished).toBe(false);
        await ackNativeDisplaySurface(session, { ...surface, commandId: command.id, ok: true, result: { shown: true } });
        expect((await pending).pipe).toBe(expected);
        expect(diagnostics).toEqual([]); expect(emitted).toEqual([]);
        expect(fs.readFileSync(resolveChatPath(session, 'Aria', 'main'))).toEqual(before);
    });

    test('/echo passes CSS presentation separately from body and pipe, preserving quoted values', async () => {
        const surface = await buttonsSurface();
        const pending = execute('/echo color="rgb(45, 60, 70)" cssClass="wide_dialogue_popup custom" styled');
        const command = await buttonsDelivery(surface);
        expect(command).toMatchObject({ text: 'styled', echo: { color: 'rgb(45, 60, 70)', cssClass: 'wide_dialogue_popup custom' } });
        await ackNativeDisplaySurface(session, { ...surface, commandId: command.id, ok: true, result: { shown: true } });
        expect((await pending).pipe).toBe('styled');
    });
    test('/echo sanitizes opted-in markup before display and returns the same HTML without applying Markdown', async () => {
        const surface = await buttonsSurface();
        const pending = execute('/echo escapeHtml=false title="<em class=x>My title</em>" <b onclick=bad>**text**</b><script>bad</script><img src=x><style>bad</style>');
        const command = await buttonsDelivery(surface);
        expect(command).toMatchObject({ text: '<b>**text**</b>', title: '<em>My title</em>', format: 'text', echo: { html: true } });
        await ackNativeDisplaySurface(session, { ...surface, commandId: command.id, ok: true, result: { shown: true } });
        expect((await pending).pipe).toBe('<b>**text**</b>');
    });
    test.each(['invalid', 'INFO', '<b>invalid</b>'])('/echo warns before falling back to info for invalid severity %s', async severity => {
        const surface = await buttonsSurface(), before = fs.readFileSync(resolveChatPath(session, 'Aria', 'main'));
        let finished = false;
        const pending = execute(`/echo raw=false severity=${JSON.stringify(severity)} title="<b>Kept</b>" "<b>Body</b>"`).then(result => { finished = true; return result; });
        const warning = await buttonsDelivery(surface);
        expect(warning).toMatchObject({ action: 'showToast', text: `Invalid severity provided for /echo command: ${severity}`, format: 'text', severity: 'warning' });
        expect(warning).not.toHaveProperty('title');
        expect(warning).not.toHaveProperty('html');
        expect(finished).toBe(false);
        expect((await pollNativeDisplaySurface(session, surface)).commands).toEqual([]);
        await ackNativeDisplaySurface(session, { ...surface, commandId: warning.id, ok: true, result: { shown: true } });
        const toast = await buttonsDelivery(surface);
        expect(toast).toMatchObject({ action: 'showToast', text: '<b>Body</b>', title: '<b>Kept</b>', format: 'text', severity: 'info' });
        expect(toast).not.toHaveProperty('html');
        expect(finished).toBe(false);
        await ackNativeDisplaySurface(session, { ...surface, commandId: toast.id, ok: true, result: { shown: true } });
        expect((await pending).pipe).toBe('<b>Body</b>');
        expect(fs.readFileSync(resolveChatPath(session, 'Aria', 'main'))).toEqual(before);
        expect(diagnostics).toEqual([]); expect(emitted).toEqual([]);
    });

    test('/echo awaits an actual dismissal receipt, not a mount, before resuming the pipeline', async () => {
        const surface = await buttonsSurface();
        const pending = execute('/echo timeout=0 extendedTimeout=125ms preventDuplicates=true awaitDismissal=true escapeHtml=true Wait | /pass after');
        const command = await buttonsDelivery(surface);
        expect(command.echo).toEqual({ timeout: 0, extendedTimeout: 125, preventDuplicates: true, awaitDismissal: true });
        const heartbeat = await pollNativeDisplaySurface(session, { ...surface, dialogCommandId: command.id });
        expect(heartbeat).toMatchObject({ commands: [], dialogCommandId: command.id });
        const receipt = { ...surface, commandId: command.id, ok: true };
        await expect(ackNativeDisplaySurface(session, { ...receipt, result: { shown: true } })).rejects.toMatchObject({ status: 400 });
        await ackNativeDisplaySurface(session, { ...receipt, result: { closed: true } });
        expect((await pending).pipe).toBe('after');
    });

    test('/echo requires actual native display permission, and rejects browser-only options before delivery', async () => {
        await expect(execute('/echo visible')).rejects.toThrow('connected native display');
        for (const options of ['', 'severity=invalid', 'title={: /incglobalvar forbidden :}', 'onClick={: /incglobalvar forbidden :}', 'timeout=0']) {
            expect((await execute(`/echo ${options}`)).pipe).toBe('');
        }
        expect(variables.get({ type: 'global' })).not.toHaveProperty('forbidden');
        const surface = await buttonsSurface();
        for (const options of ['extendedTimeout=300001', 'cssClass=' + 'x'.repeat(257), 'color=' + 'x'.repeat(257), 'color={: /incglobalvar forbidden :}', 'timeout=-1', 'title={: /incglobalvar forbidden :}']) {
            await expect(execute(`/echo ${options} visible`)).rejects.toThrow();
        }
        expect((await pollNativeDisplaySurface(session, surface)).commands).toEqual([]);
        expect(diagnostics).toEqual([]); expect(emitted).toEqual([]);
    });

    describe('named Quick Reply execution', () => {
        beforeEach(async () => {
            await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria' } });
        });

        function writeSet(name, qrList, options = {}) {
            const file = path.join(session.directories.quickreplies, `${name}.json`);
            fs.writeFileSync(file, JSON.stringify({ version: 2, name, disableSend: false, ...options, qrList }));
            return file;
        }

        function configure(setNames, characterConfigs = {}) {
            const settings = readSettings(session.directories);
            settings.extension_settings.quickReplyV2 = {
                isEnabled: false,
                config: { setList: setNames.map(set => ({ set, isVisible: false })) },
                characterConfigs,
            };
            writeSettings(session.directories, settings);
        }

        function snapshotExecutionContext(composer) {
            return {
                assertActive: host.assertActive,
                async executeScript(input, namedScope, source) {
                    const scope = new SlashCommandScope();
                    if (namedScope) scope.setMacro('arg::*', '');
                    const result = await executeNativeSlash(input, { registry, scope, source, assertActive: host.assertActive, substitute: text => text });
                    if (result.isError) throw Error(result.errorMessage);
                    return result.pipe;
                },
                substitute: text => text.replaceAll('{{char}}', 'Aria'),
                withComposer: async operation => {
                    if (!composer) throw Error('Composer unavailable');
                    return operation(composer);
                },
            };
        }

        test.each(['/run Labels.inspect', '/:Labels.inspect', '/qr 0'])('Quick Reply %s propagates its actual set and reply label into literal closures', async command => {
            writeSet('Labels', [{ label: 'inspect', message: '/inspect-source {: :}' }]);
            configure(['Labels']);
            registry.addCommandObject(SlashCommand.fromProps({ name: 'inspect-source', callback: (_args, value) => value.source }));
            expect((await execute(command)).pipe).toBe('Labels.inspect');
        });

        test.each(['named', 'automatic', 'indexed'])('shared %s script execution retains its QuickReply source label', async mode => {
            registry.addCommandObject(SlashCommand.fromProps({ name: 'inspect-source', callback: (_args, value) => value.source }));
            const invoke = createNativeQuickReplyExecutor();
            expect(await invoke({ setName: 'Snapshots', label: 'inspect', message: '/inspect-source {: :}', disableSend: false }, mode, snapshotExecutionContext())).toBe('Snapshots.inspect');
        });

        test('a composer-promoted script keeps the fresh chat-input source default, not the QuickReply label', async () => {
            const seen = [], writes = [];
            registry.addCommandObject(SlashCommand.fromProps({ name: 'inspect-source', callback: (_args, value) => { seen.push(value.source); return ''; } }));
            const context = snapshotExecutionContext({ writeInput: async text => { writes.push(text); }, sendInput: async () => { throw Error('must not send'); } });
            context.substitute = () => '/inspect-source {: :}';
            expect(await createNativeQuickReplyExecutor()({ setName: 'Snapshots', label: 'promoted', message: '{{script}}', disableSend: false }, 'automatic', context)).toBe('');
            expect(seen).toEqual([null]);
            expect(writes).toEqual(['/inspect-source {: :}', '']);
        });

        test('shared automatic executor consumes exact duplicate snapshots, never a later label lookup', async () => {
            writeSet('Snapshots', [
                { label: 'same', message: '/incglobalvar snapshot-first | /pass {{arg::missing}}', executeOnStartup: true },
                { label: 'same', message: '/incglobalvar snapshot-second', executeOnStartup: true },
            ]);
            configure(['Snapshots', 'Snapshots']);
            const plan = await readNativeQuickReplyStartup(host);
            writeSet('Snapshots', [{ label: 'same', message: '/setglobalvar key=snapshot-replacement forbidden', executeOnStartup: true }]);
            const invoke = createNativeQuickReplyExecutor(), context = snapshotExecutionContext();
            const result = [];
            for (const reply of plan.replies) result.push(await invoke(reply, 'automatic', context));
            expect(result).toEqual(['', '1', '', '2']);
            expect(variables.get({ type: 'global' })).toEqual({ total: 4, 'snapshot-first': 2, 'snapshot-second': 2 });
        });

        test.each(['named', 'automatic', 'indexed'])('shared %s executor keeps source trailing whitespace and only indexed execution reads the draft', async mode => {
            let draft = 'existing draft';
            const reads = jest.fn(async () => draft), sent = [];
            const composer = {
                readInput: reads,
                writeInput: async text => { draft = text; },
                sendInput: async text => { sent.push(text); },
            };
            const invoke = createNativeQuickReplyExecutor();
            expect(await invoke({ setName: 'S', label: 'same', message: ' text {{char}}  ', disableSend: false, injectInput: true, placeBeforeInput: true }, mode, snapshotExecutionContext(composer))).toBe('');
            const expected = mode === 'indexed' ? ' text Aria   existing draft' : ' text Aria   ';
            expect(draft).toBe(expected); expect(sent).toEqual([expected]);
            expect(reads).toHaveBeenCalledTimes(mode === 'indexed' ? 1 : 0);
        });

        test.each(['named', 'automatic'])('shared %s empty message is a no-op even with composer flags', async mode => {
            const invoke = createNativeQuickReplyExecutor();
            expect(await invoke({ setName: 'S', label: 'empty', message: '', disableSend: true, injectInput: true }, mode, snapshotExecutionContext())).toBe('');
            expect(variables.get({ type: 'global' })).toEqual({ total: 4 });
        });

        test('shared automatic disableSend substitutes text but never parses or sends it', async () => {
            let draft = 'untouched';
            const composer = { readInput: async () => { throw Error('must not borrow draft'); }, writeInput: async text => { draft = text; }, sendInput: async () => { throw Error('must not send'); } };
            await createNativeQuickReplyExecutor()({ setName: 'S', label: 'disabled', message: '/setglobalvar key=forbidden {{char}}', disableSend: true }, 'automatic', snapshotExecutionContext(composer));
            expect(draft).toBe('/setglobalvar key=forbidden Aria ');
            expect(variables.get({ type: 'global' })).toEqual({ total: 4 });
        });

        test('shared automatic execution fences cancellation after asynchronous substitution before draft or send effects', async () => {
            let draft = 'untouched';
            const composer = { readInput: async () => draft, writeInput: async text => { draft = text; }, sendInput: async () => { throw Error('must not send'); } };
            const context = snapshotExecutionContext(composer);
            context.substitute = async text => { active = false; return text; };
            await expect(createNativeQuickReplyExecutor()({ setName: 'S', label: 'stale', message: 'must not send', disableSend: false }, 'automatic', context)).rejects.toThrow('owner lost');
            expect(draft).toBe('untouched');
        });

        test('shared executor releases its indexed guard after failure without blocking automatic or named execution', async () => {
            const invoke = createNativeQuickReplyExecutor(), context = snapshotExecutionContext();
            const reply = message => ({ setName: 'S', label: 'same', message, disableSend: false });
            const run = context.executeScript;
            context.executeScript = async (input, namedScope, source) => {
                if (input === '/pass outer ') {
                    expect(await invoke(reply('/setglobalvar key=indexed-nested forbidden'), 'indexed', context)).toBe('');
                    expect(await invoke(reply('/incglobalvar automatic-nested'), 'automatic', context)).toBe('1');
                    expect(await invoke(reply('/incglobalvar named-nested'), 'named', context)).toBe('1');
                    throw Error('outer failure');
                }
                return run(input, namedScope, source);
            };
            await expect(invoke(reply('/pass outer'), 'indexed', context)).rejects.toThrow('outer failure');
            expect(await invoke(reply('/incglobalvar indexed-recovered'), 'indexed', context)).toBe('1');
            expect(variables.get({ type: 'global' })).toEqual({ total: 4, 'automatic-nested': 1, 'named-nested': 1, 'indexed-recovered': 1 });
        });

        test('indexed Quick Reply uses repeated links, fresh scope, chat order and non-reentrant source execution', async () => {
            writeSet('A', [{ label: 'same', isHidden: true, message: '/pass global' }, { label: 'same', message: '/qr 0 | /pass nested-continued' }]);
            writeSet('B', [{ label: 'chat', message: '/pass chat' }, { label: 'fresh', message: '/var secret' }, { label: 'pipe', message: '/pass {{pipe}}' }]);
            configure(['A', 'missing', 'A']);
            await execute('/qr-chat-set-on B');
            expect((await execute('/pass inherited | /qr 0')).pipe).toBe('global');
            expect((await execute('/qr 1')).pipe).toBe('nested-continued');
            expect((await execute('/qr 2')).pipe).toBe('global');
            expect((await execute('/qr 4')).pipe).toBe('chat');
            await expect(execute('/let secret caller | /qr 5')).rejects.toThrow('No such variable: "secret"');
            expect((await execute('/pass inherited | /qr 6')).pipe).toBe('');
            expect((await execute('/qr 0')).pipe).toBe('global');
        });

        test.each(['-1', '1.5', 'NaN', 'Infinity', '1'])('indexed Quick Reply invalid index %s diagnoses and continues without execution', async index => {
            writeSet('A', [{ label: 'go', message: '/setglobalvar key=unexpected forbidden' }]); configure(['A']);
            expect((await execute(`/qr ${index} | /pass continued`)).pipe).toBe('continued');
            expect(diagnostics).toEqual([`No quick reply at index "${Number(index)}"`]);
            expect(variables.get({ type: 'global' })).toEqual({ total: 4 });
        });

        test.each([{ message: 'text' }, { message: '' }, { message: '/pass no', disableSend: true }, { message: '/pass no', injectInput: true }])('indexed Quick Reply rejects unavailable composer mode %j before later effects', async options => {
            const { message, ...flags } = options; writeSet('A', [{ label: 'go', message }], flags); configure(['A']);
            await expect(execute('/qr 0 | /setglobalvar key=unexpected forbidden')).rejects.toThrow(/connected native display/i);
            expect(variables.get({ type: 'global' })).toEqual({ total: 4 });
        });

        test('indexed Quick Reply releases its execution guard after a command error and propagates corrupt storage', async () => {
            const file = writeSet('A', [{ label: 'bad', message: '/var missing' }, { label: 'good', message: '/pass recovered' }]); configure(['A']);
            await expect(execute('/qr 0')).rejects.toThrow('No such variable: "missing"');
            expect((await execute('/qr 1')).pipe).toBe('recovered');
            fs.writeFileSync(file, 'corrupt');
            await expect(execute('/qr 1 | /setglobalvar key=unexpected forbidden')).rejects.toThrow(/invalid UTF-8 or JSON/);
            expect(variables.get({ type: 'global' })).toEqual({ total: 4 });
        });

        test('indexed Quick Reply cancellation at the save barrier prevents execution and deprecated qrset never changes links', async () => {
            writeSet('A', [{ label: 'go', message: '/setglobalvar key=unexpected forbidden' }]); configure(['A']);
            const before = fs.readFileSync(path.join(session.directories.root, 'settings.json'));
            expect((await execute('/qrset A | /pass continued')).pipe).toBe('continued');
            expect(diagnostics).toEqual(['The command /qrset has been deprecated. Use /qr-set, /qr-set-on, and /qr-set-off instead.']);
            expect(fs.readFileSync(path.join(session.directories.root, 'settings.json'))).toEqual(before);
            const controller = new SlashCommandAbortController();
            host.flushSettings = async () => { controller.abort('Cancelled indexed reply.', true); };
            expect(await executeNativeSlash('/qr 0 | /setglobalvar key=unexpected forbidden', { registry, assertActive: host.assertActive, abortController: controller })).toMatchObject({ isAborted: true });
            expect(variables.get({ type: 'global' })).toEqual({ total: 4 });
        });

        test.each(['global', 'chat'])('Quick Reply %s set commands persist source toggle, visibility and first-duplicate behavior without executing replies', async scope => {
            const libraries = [writeSet('A', [{ label: 'active', message: '/pass active', executeOnStartup: true }]), writeSet('B', [{ label: 'automatic', message: '/setglobalvar key=quick-links-automatic forbidden', executeOnChatChange: true }])];
            configure([]);
            const file = scope === 'global' ? path.join(session.directories.root, 'settings.json') : resolveChatPath(session, 'Aria', 'main');
            const config = { opaque: { keep: true }, setList: [{ set: 'A', isVisible: false, future: 'first' }, { set: 'A', isVisible: true, future: 'second' }, { set: 'B', isVisible: false, future: 'retained' }] };
            if (scope === 'global') {
                const settings = readSettings(session.directories); settings.extension_settings.quickReplyV2.config = config; settings.extension_settings.quickReplyV2.future = 'retained'; writeSettings(session.directories, settings);
            } else {
                const rows = fs.readFileSync(file, 'utf8').trimEnd().split('\n').map(JSON.parse); rows[0].chat_metadata.quickReply = config; writeChat(file, rows);
            }
            const before = fs.readFileSync(file), libraryBytes = libraries.map(file => [file, fs.readFileSync(file)]);
            const base = scope === 'global' ? 'qr-set' : 'qr-chat-set';
            const stored = () => scope === 'global' ? readSettings(session.directories).extension_settings.quickReplyV2.config : JSON.parse(fs.readFileSync(file, 'utf8').split('\n')[0]).chat_metadata.quickReply;
            expect((await execute(`/${base}-on visible=true A`)).pipe).toBe('');
            expect(fs.readFileSync(file)).toEqual(before);
            await execute(`/${base}-off A`);
            expect(stored().setList).toEqual([config.setList[1], config.setList[2]]);
            await execute(`/${base} A`);
            expect(stored().setList).toEqual([config.setList[2]]);
            await execute(`/${base}-on visible=OFF A`);
            expect(stored().setList).toEqual([config.setList[2], { set: 'A', isVisible: false }]);
            expect((await execute('/run active')).pipe).toBe('active');
            await execute(`/${base} visible=true A`);
            await execute(`/${base} visible=false A`);
            expect(stored()).toEqual({ opaque: { keep: true }, setList: [config.setList[2], { set: 'A', isVisible: false }] });
            expect((await execute(`/qr-set-list ${scope}`)).pipe).toBe('["B","A"]');
            expect(variables.get({ type: 'global' })).toEqual({ total: 4 });
            expect(readSettings(session.directories).oai_settings.custom_url).toBe('https://native.invalid/v1');
            for (const [file, bytes] of libraryBytes) expect(fs.readFileSync(file)).toEqual(bytes);
            if (scope === 'chat') expect(fs.readFileSync(file, 'utf8').slice(fs.readFileSync(file, 'utf8').indexOf('\n') + 1)).toBe(before.toString('utf8').slice(before.toString('utf8').indexOf('\n') + 1));
            expect(diagnostics).toEqual([]);
        });

        test.each(['qr-set', 'qr-set-on', 'qr-set-off', 'qr-chat-set', 'qr-chat-set-on', 'qr-chat-set-off'])('Quick Reply /%s missing-set diagnostics retain the source empty return and continue the pipeline', async command => {
            const files = [path.join(session.directories.root, 'settings.json'), resolveChatPath(session, 'Aria', 'main')].map(file => [file, fs.readFileSync(file)]);
            expect((await execute(`/${command} Missing | /pass continued`)).pipe).toBe('continued');
            expect(diagnostics).toEqual(['No Quick Reply set with name "Missing" found.']);
            for (const [file, bytes] of files) expect(fs.readFileSync(file)).toEqual(bytes);
        });

        test.each(['qr-set', 'qr-set-on', 'qr-set-off', 'qr-chat-set', 'qr-chat-set-on', 'qr-chat-set-off'])('Quick Reply /%s cancellation while flushing prevents link and later pipeline writes', async command => {
            writeSet('A', []); configure(['A']);
            const controller = new SlashCommandAbortController();
            host.flushSettings = async () => { controller.abort('Cancelled Quick Reply links.', true); };
            const files = [path.join(session.directories.root, 'settings.json'), resolveChatPath(session, 'Aria', 'main')].map(file => [file, fs.readFileSync(file)]);
            expect(await executeNativeSlash(`/${command} A | /setglobalvar key=quick-links-after forbidden`, { registry, assertActive: host.assertActive, abortController: controller })).toMatchObject({ isAborted: true, abortReason: 'Cancelled Quick Reply links.' });
            await new Promise(resolve => setImmediate(resolve));
            for (const [file, bytes] of files) expect(fs.readFileSync(file)).toEqual(bytes);
            expect(variables.get({ type: 'global' })).toEqual({ total: 4 });
        });

        test('Quick Reply chat set commands without a selected chat are source no-ops before missing-set diagnostics', async () => {
            selection = {};
            registry = new SlashCommandRegistry();
            registerNativeSlashCommands(registry, host, { ...resources, ...createNativeChatApi(host), getVariables: variables.get, replaceVariables: variables.replace });
            const before = fs.readFileSync(path.join(session.directories.root, 'settings.json'));
            for (const command of ['qr-chat-set', 'qr-chat-set-on', 'qr-chat-set-off']) expect((await execute(`/${command} Missing`)).pipe).toBe('');
            expect(diagnostics).toEqual([]);
            expect(fs.readFileSync(path.join(session.directories.root, 'settings.json'))).toEqual(before);
        });

        test('Quick Reply /qr-get returns source properties, prefers id and keeps missing targets as empty pipes', async () => {
            writeSet('Props', [{ id: 0, label: 'zero', message: '/setglobalvar forbidden yes' }, { id: '7', label: 'seven', message: '/send no execution' }, { label: '1.5', message: 'fraction' }, { label: 'plain' }]);
            expect(JSON.parse((await execute('/qr-get set=Props label=zero')).pipe)).toMatchObject({ id: 0, label: 'zero', message: '/setglobalvar forbidden yes', preventAutoExecute: true });
            expect(JSON.parse((await execute('/qr-get set=Props id=0')).pipe).label).toBe('zero');
            expect(JSON.parse((await execute('/qr-get set=Props id=7 label=zero')).pipe).label).toBe('seven');
            expect(JSON.parse((await execute('/qr-get set=Props id=1.5')).pipe).message).toBe('fraction');
            for (const command of ['/qr-get set=Props id=NaN', '/qr-get set=Props label=missing', '/qr-get set=Missing label=zero']) expect((await execute(command)).pipe).toBe('');
            expect(diagnostics).toEqual([]);
            expect((await execute('/qr-get set=Props | /pass continued')).pipe).toBe('continued');
            expect(diagnostics).toEqual(['Please provide a valid id or label.']);
            expect(variables.get({ type: 'global' })).toEqual({ total: 4 });
            const controller = new SlashCommandAbortController();
            host.flushSettings = async () => { controller.abort('Cancelled property read.', true); };
            expect(await executeNativeSlash('/qr-get set=Props label=zero | /setglobalvar key=forbidden yes', { registry, assertActive: host.assertActive, abortController: controller })).toMatchObject({ isAborted: true, abortReason: 'Cancelled property read.' });
            expect(variables.get({ type: 'global' })).toEqual({ total: 4 });
        });

        test('Quick Reply create, update and delete preserve source flags, allocator and explicit execution only', async () => {
            const file = writeSet('Props', [{ id: 7, label: 'first', message: '/pass original', contextList: [{ set: 'Props', isChained: true }], opaque: 'kept' }], { idIndex: 9 });
            const stored = () => JSON.parse(fs.readFileSync(file, 'utf8'));
            expect((await execute('/qr-create set=Props label=created icon=fa-star showlabel=on hidden=true startup=true user=true bot=true load=true new=true group=true generation=true title="New title" automationId=entry "/setglobalvar key=qr-created-executed yes"')).pipe).toBe('');
            expect(stored()).toMatchObject({ idIndex: 11, qrList: [{ id: 7, opaque: 'kept' }, { id: 11, icon: 'fa-star', showLabel: true, title: 'New title', label: 'created', automationId: 'entry', isHidden: true, executeOnStartup: true, executeOnUser: true, executeOnAi: true, executeOnChatChange: true, executeOnNewChat: true, executeOnGroupMemberDraft: true, executeBeforeGeneration: true }] });
            expect(variables.get({ type: 'global' })).toEqual({ total: 4 });
            expect((await execute('/qr-update set=Props id=11 label=first newlabel=renamed title="" "  "')).pipe).toBe('');
            expect(stored().qrList[1]).toMatchObject({ id: 11, label: 'renamed', title: '', message: '/setglobalvar key=qr-created-executed yes', icon: 'fa-star', showLabel: true, automationId: '', isHidden: false, executeOnStartup: false, executeOnUser: false, executeOnAi: false, executeOnChatChange: false, executeOnNewChat: false, executeOnGroupMemberDraft: false, executeBeforeGeneration: false });
            expect(stored().qrList[0]).toMatchObject({ id: 7, label: 'first', opaque: 'kept', contextList: [{ set: 'Props', isChained: true }] });
            await execute('/run Props.renamed');
            expect(variables.get({ type: 'global' })['qr-created-executed']).toBe('yes');
            expect((await execute('/qr-delete set=Props label=first renamed')).pipe).toBe('');
            expect(stored().qrList.map(reply => reply.label)).toEqual(['renamed']);
            await execute('/qr-delete set=Props id=11 label=wrong');
            expect(stored().qrList).toEqual([]);
            await execute('/qr-create set=Props label="" "/pass empty-label"');
            expect(stored()).toMatchObject({ idIndex: 13, qrList: [{ id: 13, label: '', message: '/pass empty-label' }] });
            await execute('/qr-delete set=Props label="" ignored');
            expect(stored().qrList).toEqual([]);
            expect(diagnostics).toEqual([]);
        });

        test.each(['qr-create', 'qr-update', 'qr-delete'])('Quick Reply /%s reports missing targets but does not swallow storage or cancellation failures', async command => {
            const file = writeSet('Props', [{ id: 2, label: 'go', message: '/pass no-execution' }]);
            const bytes = fs.readFileSync(file);
            expect((await execute(`/${command} set=Missing label=go "/pass no-execution" | /pass continued`)).pipe).toBe('continued');
            expect(diagnostics).toEqual([command === 'qr-create' ? 'No quick reply set with named "Missing" found.' : 'No quick reply with label "go" in set "Missing" found.']);
            expect(fs.readFileSync(file).equals(bytes)).toBe(true);
            const controller = new SlashCommandAbortController();
            host.flushSettings = async () => { controller.abort('Cancelled Quick Reply management.', true); };
            expect(await executeNativeSlash(`/${command} set=Props label=go "/pass late" | /setglobalvar key=late forbidden`, { registry, assertActive: host.assertActive, abortController: controller })).toMatchObject({ isAborted: true, abortReason: 'Cancelled Quick Reply management.' });
            await new Promise(resolve => setImmediate(resolve));
            expect(fs.readFileSync(file).equals(bytes)).toBe(true);
            expect(variables.get({ type: 'global' })).toEqual({ total: 4 });
            delete host.flushSettings;
            fs.writeFileSync(file, '{');
            await expect(execute(`/${command} set=Props label=go "/pass no" | /setglobalvar key=late forbidden`)).rejects.toThrow();
            expect(variables.get({ type: 'global' })).toEqual({ total: 4 });
        });

        test('Quick Reply context commands use ID precedence, first-duplicate removal and label fallback only for clear', async () => {
            const file = writeSet('Props', [{ id: 2, label: 'go', message: '/pass no execution', executeOnStartup: true }]);
            writeSet('Other', []);
            const contexts = () => JSON.parse(fs.readFileSync(file, 'utf8')).qrList[0].contextList;
            expect((await execute('/qr-contextadd set=Props id=2 label=wrong chain=on Other')).pipe).toBe('');
            await execute('/qr-contextadd set=Props label=go Other');
            expect(contexts()).toEqual([{ set: 'Other', isChained: true }, { set: 'Other', isChained: false }]);
            await execute('/qr-contextdel set=Props id=2 Other');
            expect(contexts()).toEqual([{ set: 'Other', isChained: false }]);
            await execute('/qr-contextclear set=Props go');
            expect(contexts()).toEqual([]);
            expect(JSON.parse(fs.readFileSync(file, 'utf8')).qrList[0].executeOnStartup).toBe(true);
            expect((await execute('/qr-contextadd set=Props label=go Missing | /pass continued')).pipe).toBe('continued');
            expect(diagnostics).toEqual(['No quick reply set with name "Missing" found.']);
            expect(contexts()).toEqual([]);
            expect(variables.get({ type: 'global' })).toEqual({ total: 4 });
        });

        test.each(['qr-contextadd', 'qr-contextdel', 'qr-contextclear'])('Quick Reply /%s cancellation during flush prevents link publication', async command => {
            const file = writeSet('Props', [{ id: 2, label: 'go', message: '', contextList: [{ set: 'Props', isChained: true }] }]);
            const before = fs.readFileSync(file), controller = new SlashCommandAbortController();
            host.flushSettings = async () => { controller.abort('Cancelled Quick Reply contexts.', true); };
            expect(await executeNativeSlash(`/${command} set=Props id=2 Props | /setglobalvar key=late forbidden`, { registry, assertActive: host.assertActive, abortController: controller })).toMatchObject({ isAborted: true, abortReason: 'Cancelled Quick Reply contexts.' });
            await new Promise(resolve => setImmediate(resolve));
            expect(fs.readFileSync(file).equals(before)).toBe(true);
            expect(variables.get({ type: 'global' })).toEqual({ total: 4 });
        });

        test('Quick Reply set CRUD and aliases honor source names, flag resets and create-overwrite behavior', async () => {
            expect((await execute('/qr-presetadd nosend=true before=true inject=true name=Created ignored')).pipe).toBe('');
            const file = path.join(session.directories.quickreplies, 'Created.json'), read = () => JSON.parse(fs.readFileSync(file, 'utf8'));
            expect(read()).toMatchObject({ name: 'Created', qrList: [], idIndex: 0, disableSend: true, placeBeforeInput: true, injectInput: true });
            await execute('/qr-create set=Created label=go "/pass retained"');
            await execute('/qr-presetupdate inject=true Created');
            expect(read()).toMatchObject({ disableSend: false, placeBeforeInput: false, injectInput: true, qrList: [{ id: 2, label: 'go' }] });
            await execute('/qr-set-create Created');
            expect(read()).toMatchObject({ idIndex: 0, qrList: [], disableSend: false, placeBeforeInput: false, injectInput: false });
            await execute('/qr-set-update before=on Created');
            expect(read().placeBeforeInput).toBe(true);
            await execute('/qr-presetdelete Created');
            expect(fs.existsSync(file)).toBe(false);
            expect((await execute('/qr-set-delete Missing | /pass continued')).pipe).toBe('continued');
            expect(diagnostics).toEqual(['No quick reply set with name "Missing" found.']);
            expect(variables.get({ type: 'global' })).toEqual({ total: 4 });
        });

        test.each(['qr-set-create', 'qr-set-update', 'qr-set-delete', 'qr-presetadd', 'qr-presetupdate', 'qr-presetdelete'])('Quick Reply /%s cancellation during flush prevents set mutation', async command => {
            const file = writeSet('Props', [{ id: 2, label: 'go', message: '' }]), bytes = fs.readFileSync(file);
            const controller = new SlashCommandAbortController();
            host.flushSettings = async () => { controller.abort('Cancelled Quick Reply sets.', true); };
            expect(await executeNativeSlash(`/${command} Props | /setglobalvar key=late forbidden`, { registry, assertActive: host.assertActive, abortController: controller })).toMatchObject({ isAborted: true, abortReason: 'Cancelled Quick Reply sets.' });
            await new Promise(resolve => setImmediate(resolve));
            expect(fs.readFileSync(file).equals(bytes)).toBe(true); expect(variables.get({ type: 'global' })).toEqual({ total: 4 });
        });

        test('Quick Reply directory commands expose source JSON arrays without execution, sorting or deduplication', async () => {
            writeSet('Z', [{ label: 'hidden', message: '/setglobalvar key=quick-catalog-forbidden yes', isHidden: true }, { label: 'hidden', message: '/pass duplicate' }, { label: '', message: '' }]);
            writeSet('A', []);
            configure(['Z', 'missing', 'Z']);
            const files = [path.join(session.directories.quickreplies, 'Z.json'), path.join(session.directories.root, 'settings.json'), resolveChatPath(session, 'Aria', 'main')].map(file => [file, fs.readFileSync(file)]);
            expect((await execute('/qr-set-list')).pipe).toBe('["A","Z"]');
            expect((await execute('/qr-set-list global')).pipe).toBe('["Z","Z"]');
            expect((await execute('/qr-set-list chat')).pipe).toBe('[]');
            expect((await execute('/qr-set-list GLOBAL')).pipe).toBe('["A","Z"]');
            expect((await execute('/qr-list Z')).pipe).toBe('["hidden","hidden",""]');
            expect((await execute('/qr-list A')).pipe).toBe('[]');
            expect((await execute('/qr-list missing')).pipe).toBe('');
            expect(diagnostics).toEqual(['No Quick Reply set with name "missing" found.']);
            expect(variables.get({ type: 'global' })).toEqual({ total: 4 });
            for (const [file, bytes] of files) expect(fs.readFileSync(file)).toEqual(bytes);
        });

        test.each(['qr-set-list', 'qr-list Library'].flatMap(command => ['owner', 'session', 'selection', 'cancel'].map(mode => [command, mode])))('Quick Reply /%s fences %s loss before publishing a catalog or later effects', async (command, mode) => {
            writeSet('Library', [{ label: 'item', message: '/pass never executed' }]);
            const originalSession = session, originalSelection = { ...selection };
            const controller = new SlashCommandAbortController();
            host.flushSettings = async () => {
                if (mode === 'owner') active = false;
                if (mode === 'session') session = { ...session };
                if (mode === 'selection') selection.chatId = 'other-chat';
                if (mode === 'cancel') controller.abort('Cancelled Quick Reply catalog.', true);
            };
            let result, error;
            try {
                try { result = await executeNativeSlash(`/${command} | /setglobalvar key=quick-catalog-after forbidden`, { registry, assertActive: host.assertActive, abortController: controller }); }
                catch (caught) { error = caught; }
            } finally {
                active = true; session = originalSession; selection = originalSelection;
            }
            if (mode === 'cancel') expect(result).toMatchObject({ isAborted: true, abortReason: 'Cancelled Quick Reply catalog.' });
            else expect(error?.message).toMatch(/owner|selection|session|context/i);
            expect(variables.get({ type: 'global' })).toEqual({ total: 4 });
        });

        test('Quick Reply qr-arg defaults preserve explicit arguments, first exact defaults and source scalar/list text', async () => {
            writeSet('Defaults', [{ label: 'defaults', message: '/qr-arg x first | /qr-arg x second | /qr-arg zero 0 | /qr-arg flag false | /qr-arg data ["a","b"] | /pass {{arg::x}}:{{arg::zero}}:{{arg::flag}}:{{arg::data}}:{{arg::missing}}' }]);
            configure(['Defaults']);
            expect((await execute('/run defaults')).pipe).toBe('first:0:false:["a","b"]:');
            expect((await execute('/run x=provided flag="" defaults')).pipe).toBe('provided:0::["a","b"]:');
            expect((await execute('/qr-arg x "several words" | /qr-arg x ignored | /pass {{arg::x}}')).pipe).toBe('several words');
            expect((await execute('/qr-arg x one two three | /pass {{arg::x}}')).pipe).toBe('one');
            expect((await execute('/pass "" | /qr-arg empty {{pipe}} | /pass {{arg::empty}}')).pipe).toBe('');
        });

        test('Quick Reply qr-arg preserves inherited exact defaults and overwrites wildcard defaults', async () => {
            expect((await execute('/qr-arg x parent | /let task {: /qr-arg x child | /pass {{arg::x}} :} | /run task')).pipe).toBe('parent');
            expect((await execute('/qr-arg item* first | /qr-arg item* second | /qr-arg item7 exact | /pass {{arg::item7}}:{{arg::item8}}')).pipe).toBe('exact:second');
            writeSet('Wildcard', [{ label: 'wildcard', message: '/qr-arg * fallback | /qr-arg * replacement | /pass {{arg::unknown}}' }]);
            expect((await execute('/run Wildcard.wildcard')).pipe).toBe('replacement');
            expect(variables.get({ type: 'global' })).toEqual({ total: 4 });
        });

        test('Quick Reply import extracts only direct closures, supports aliases and first definitions, and never executes library code', async () => {
            const file = writeSet('Library', [{ label: 'lib', message: '/setglobalvar key=quick-import-top forbidden | /let first {: /pass first :} | /var first {: /pass later :} | /let key=second {: value=default /pass {{var::value}}:{{var::caller}} :} | /let eager {: /incglobalvar quick-import-eager | /pass eager :}() | /if left=true {: /let hidden {: /pass hidden :} :} | /run eager', isHidden: true }], { disableSend: true });
            configure(['Library']);
            const before = fs.readFileSync(file);
            expect((await execute('/let caller outside | /import from=Library.lib first as one second as two eager | /run one | /let result {{pipe}} | /run value=provided two | /pass {{var::result}}:{{pipe}}')).pipe).toBe('first:provided:outside');
            expect(variables.get({ type: 'global' })).toEqual({ total: 4 });
            expect((await execute('/import from=Library.lib eager | /run eager')).pipe).toBe('eager');
            expect(variables.get({ type: 'global' })).toEqual({ total: 4, 'quick-import-eager': 1 });
            await expect(execute('/import from=Library.lib hidden | /setglobalvar key=quick-import-after forbidden')).rejects.toThrow('No scoped closure named "hidden"');
            expect(variables.get({ type: 'global' })).not.toHaveProperty('quick-import-after');
            expect(fs.readFileSync(file)).toEqual(before);
        });

        test('Quick Reply import replaces own variables and shadows parent variables without executing assignments', async () => {
            writeSet('Library', [{ label: 'lib', message: '/let first {: /pass imported :}' }]);
            expect((await execute('/let f old | /import from=Library.lib first as f | /run f')).pipe).toBe('imported');
            expect((await execute('/let f {: /pass outer :} | /let task {: /import from=Library.lib first as f | /run f :} | /run task | /let captured {{pipe}} | /run f | /pass {{var::captured}}:{{pipe}}')).pipe).toBe('imported:outer');
        });

        test.each([
            ['/import first', /requires from=/],
            ['/import from=Library.lib', /requires closure names/],
            ['/import from=Library.lib missing', /No scoped closure named "missing"/],
            ['/import from=Library.lib first as', /No scoped closure named "as"/],
            ['/import from=Library.lib first as __proto__', /valid variable key/],
            ['/import from=Library.missing first', /No Quick Reply found/],
            ['/qr-arg only', /argument name and fallback/],
        ])('Quick Reply invalid library request %s fails before persistent pipeline effects', async (command, error) => {
            writeSet('Library', [{ label: 'lib', message: '/setglobalvar key=quick-import-top forbidden | /let first {: /pass available :}' }]);
            await expect(execute(`${command} | /setglobalvar key=quick-import-after forbidden`)).rejects.toThrow(error);
            expect(variables.get({ type: 'global' })).toEqual({ total: 4 });
        });

        test('Quick Reply import parses against the real catalog without dispatching preceding library commands', async () => {
            writeSet('Library', [{ label: 'unknown', message: '/setglobalvar key=quick-import-top forbidden | /extension-only | /let first {: /pass unreachable :}' }]);
            await expect(execute('/import from=Library.unknown first | /setglobalvar key=quick-import-after forbidden')).rejects.toThrow('Unknown command: "/extension-only"');
            expect(variables.get({ type: 'global' })).toEqual({ total: 4 });
        });

        test('Quick Reply import shares exact library input bounds without appending the named-run trailing space', async () => {
            const output = 'x'.repeat(100), message = `/let first {: /pass ${output} :}`;
            writeSet('Library', [{ label: 'bounded', message }]);
            const command = '/import from=Library.bounded first | /run first';
            expect((await executeNativeSlash(command, { registry, limits: { maxInputLength: message.length } })).pipe).toBe(output);
            await expect(executeNativeSlash(command, { registry, limits: { maxInputLength: message.length - 1 } })).rejects.toThrow(/input.*limit/i);
        });

        test.each([[{ maxOperations: 60 }, /operation limit/], [{ maxDepth: 4 }, /depth/]])('Quick Reply imported recursion shares admission limits %j', async (limits, error) => {
            writeSet('Library', [{ label: 'recursive', message: '/let recurse {: /run recurse | /setglobalvar key=quick-import-after forbidden :}' }]);
            await expect(executeNativeSlash('/import from=Library.recursive recurse | /run recurse', { registry, limits })).rejects.toThrow(error);
            expect(variables.get({ type: 'global' })).toEqual({ total: 4 });
        });

        test.each(['owner', 'session', 'selection', 'cancel'])('Quick Reply import fences %s loss after awaiting settings and before exposing closures', async mode => {
            writeSet('Library', [{ label: 'lib', message: '/let first {: /setglobalvar key=quick-import-body forbidden :}' }]);
            const originalSession = session, originalSelection = { ...selection };
            const controller = new SlashCommandAbortController();
            host.flushSettings = async () => {
                if (mode === 'owner') active = false;
                if (mode === 'session') session = { ...session };
                if (mode === 'selection') selection.chatId = 'other-chat';
                if (mode === 'cancel') controller.abort('Cancelled Quick Reply import.', true);
            };
            let result, error;
            try {
                try { result = await executeNativeSlash('/import from=Library.lib first | /run first | /setglobalvar key=quick-import-after forbidden', { registry, assertActive: host.assertActive, abortController: controller }); }
                catch (caught) { error = caught; }
            } finally {
                active = true; session = originalSession; selection = originalSelection;
            }
            if (mode === 'cancel') expect(result).toMatchObject({ isAborted: true, abortReason: 'Cancelled Quick Reply import.' });
            else expect(error?.message).toMatch(/owner|selection|session|context/i);
            expect(variables.get({ type: 'global' })).toEqual({ total: 4 });
        });

        test('Quick Reply shorthand resolves named replies through the existing run parser', async () => {
            writeSet('Shorthand', [{ label: 'named', message: '/pass {{arg::value}}' }]);
            configure(['Shorthand']);
            expect((await execute('/:named value=argument')).pipe).toBe('argument');
        });

        test('Quick Reply final source includes its trailing space in the shared input admission limit', async () => {
            const message = '/pass bounded-source';
            writeSet('Bounded', [{ label: 'bounded', message }]);
            configure(['Bounded']);
            await expect(executeNativeSlash('/run bounded', { registry, limits: { maxInputLength: message.length } })).rejects.toThrow(/input.*limit/i);
        });

        test('Quick Reply cannot register or dispatch an arbitrary extension command', async () => {
            writeSet('Unknown', [{ label: 'unknown', message: '/setglobalvar key=quick-reply-before-unknown forbidden | /extension-only' }]);
            configure(['Unknown']);
            await expect(execute('/run unknown | /setglobalvar key=quick-reply-after forbidden')).rejects.toThrow('Unknown command: "/extension-only"');
            expect(variables.get({ type: 'global' })).not.toHaveProperty('quick-reply-before-unknown');
            expect(variables.get({ type: 'global' })).not.toHaveProperty('quick-reply-after');
        });

        test.each(['run', 'call', 'exec'])('Quick Reply /%s resolves actual configured sets and preserves literal and named closure precedence', async command => {
            writeSet('Native', [
                { label: 'saved', message: '/setglobalvar key=quick-reply-fallback forbidden' },
                { label: 'named', message: '/pass named reply', isHidden: true, executeOnStartup: true },
                { label: 'autorun', message: '/setglobalvar key=quick-reply-autorun forbidden', executeOnStartup: true },
            ]);
            configure(['Native']);
            expect((await execute(`/${command} named`)).pipe).toBe('named reply');
            expect((await execute(`/${command} {: /pass literal :}`)).pipe).toBe('literal');
            expect((await execute(`/let saved {: value=default /pass closure:{{var::value}} :} | /${command} value=override saved`)).pipe).toBe('closure:override');
            await expect(execute(`/let saved not-callable | /${command} saved | /setglobalvar key=quick-reply-after forbidden`)).rejects.toThrow('"saved" is not callable.');
            expect(variables.get({ type: 'global' })).not.toHaveProperty('quick-reply-fallback');
            expect(variables.get({ type: 'global' })).not.toHaveProperty('quick-reply-autorun');
            expect(variables.get({ type: 'global' })).not.toHaveProperty('quick-reply-after');
        });

        test('Quick Reply lookup uses global then chat then character links before first-dot qualification', async () => {
            const files = [
                writeSet('Global', [
                    { label: 'shared', message: '/pass global' },
                    { label: 'Other.deep.label', message: '/pass exact active label' },
                ]),
                writeSet('Chat', [{ label: 'shared', message: '/pass chat' }, { label: 'local', message: '/pass chat local' }]),
                writeSet('Character', [{ label: 'local', message: '/pass character local' }, { label: 'character', message: '/pass character only' }]),
                writeSet('Other', [{ label: 'deep.label', message: '/pass qualified dotted label' }, { label: 'standalone', message: '/pass unlinked set' }]),
            ];
            configure(['Global'], { 'Aria.png': { setList: [{ set: 'Character', isVisible: false }] } });
            const chatFile = resolveChatPath(session, 'Aria', 'main');
            const rows = fs.readFileSync(chatFile, 'utf8').trimEnd().split('\n').map(JSON.parse);
            rows[0].chat_metadata.quickReply = { setList: [{ set: 'Chat', isVisible: false }] };
            writeChat(chatFile, rows);
            const snapshots = [...files, chatFile, path.join(session.directories.root, 'settings.json')].map(file => [file, fs.readFileSync(file)]);
            for (const [name, expected] of [['shared', 'global'], ['local', 'chat local'], ['character', 'character only'], ['Other.deep.label', 'exact active label'], ['Other.standalone', 'unlinked set'], ['Chat.shared', 'chat']]) {
                expect((await execute(`/run " ${name} "`)).pipe).toBe(expected);
            }
            await expect(execute('/run other.standalone')).rejects.toThrow('No Quick Reply found for "other.standalone".');
            await expect(execute('/run SHARED')).rejects.toThrow('No Quick Reply found for "SHARED".');
            for (const [file, bytes] of snapshots) expect(fs.readFileSync(file)).toEqual(bytes);
            expect(emitted).toEqual([]);
            expect(diagnostics).toEqual([]);
        });

        test('Quick Reply arguments expose public macros with an empty wildcard and isolate caller variables, macros and pipe', async () => {
            writeSet('Scopes', [
                { label: 'arguments', message: '/pass {{arg::value}}:{{arg::missing}}:{{arg::isAutoExecute}}:{{arg::_private}}:{{arg::_scope}}:{{arg::args}}:{{pipe}}' },
                { label: 'locals', message: '/let owned inside | /pass {{var::owned}}' },
                { label: 'leak', message: '/pass {{var::secret}} | /setglobalvar key=quick-reply-leaked forbidden' },
                { label: 'outer', message: '/run inner' },
                { label: 'inner', message: '/pass "{{arg::value}}"' },
            ]);
            configure(['Scopes']);
            expect((await execute('/pass caller-pipe | /run value=public args=one args=two isAutoExecute=true _private=private arguments')).pipe).toBe('public:::::one,two:');
            expect((await execute('/let owned outside | /run locals | /pass {{var::owned}}')).pipe).toBe('outside');
            expect((await execute('/run value=caller-argument outer')).pipe).toBe('');
            await expect(execute('/let secret caller-secret | /run leak | /setglobalvar key=quick-reply-after forbidden')).rejects.toThrow('No such variable: "secret"');
            expect(variables.get({ type: 'global' })).not.toHaveProperty('quick-reply-leaked');
            expect(variables.get({ type: 'global' })).not.toHaveProperty('quick-reply-after');
        });

        test('Quick Reply nested breaks stop only their own invocation, not the enclosing reply or caller loop', async () => {
            writeSet('Breaks', [
                { label: 'inner', message: '/incglobalvar quick-reply-breaks | /break interrupted | /incglobalvar quick-reply-forbidden' },
                { label: 'outer', message: '/run inner | /incglobalvar quick-reply-after-inner' },
            ]);
            configure(['Breaks']);
            expect((await execute('/times 3 {: /run outer | /incglobalvar quick-reply-after-outer :} | /pass finished')).pipe).toBe('finished');
            expect(variables.get({ type: 'global' })).toMatchObject({ 'quick-reply-breaks': 3, 'quick-reply-after-inner': 3, 'quick-reply-after-outer': 3 });
            expect(variables.get({ type: 'global' })).not.toHaveProperty('quick-reply-forbidden');
        });

        test.each([[{ maxOperations: 60 }, /operation limit/], [{ maxDepth: 4 }, /depth/]])('Quick Reply recursion shares the caller admission limit %j', async (limits, error) => {
            writeSet('Recursive', [{ label: 'recursive', message: '/run recursive | /setglobalvar key=quick-reply-after-recursion forbidden' }]);
            configure(['Recursive']);
            await expect(executeNativeSlash('/run recursive | /setglobalvar key=quick-reply-after forbidden', { registry, assertActive: host.assertActive, limits })).rejects.toThrow(error);
            expect(variables.get({ type: 'global' })).not.toHaveProperty('quick-reply-after-recursion');
            expect(variables.get({ type: 'global' })).not.toHaveProperty('quick-reply-after');
        });

        test.each(['owner', 'session', 'selection', 'cancel'])('Quick Reply resolution fences %s loss before nested code or later pipeline effects', async mode => {
            writeSet('Pending', [{ label: 'pending', message: '/setglobalvar key=quick-reply-nested forbidden' }]);
            configure(['Pending']);
            const originalSession = session, originalSelection = { ...selection };
            const files = [path.join(session.directories.root, 'settings.json'), resolveChatPath(session, 'Aria', 'main')].map(file => [file, fs.readFileSync(file)]);
            const controller = new SlashCommandAbortController();
            const callback = registry.commands.run.callback;
            let callbackPromise;
            registry.commands.run.callback = (...args) => {
                callbackPromise = callback(...args);
                if (mode === 'owner') active = false;
                if (mode === 'session') session = { ...session };
                if (mode === 'selection') selection.chatId = 'other-chat';
                if (mode === 'cancel') controller.abort('Cancelled Quick Reply resolution.', true);
                return callbackPromise;
            };
            let result, error;
            try {
                try { result = await executeNativeSlash('/run pending | /setglobalvar key=quick-reply-after forbidden', { registry, assertActive: host.assertActive, abortController: controller }); }
                catch (caught) { error = caught; }
                await callbackPromise?.catch(() => {});
            } finally {
                registry.commands.run.callback = callback;
                active = true;
                session = originalSession;
                selection = originalSelection;
            }
            if (mode === 'cancel') expect(result).toMatchObject({ isAborted: true, abortReason: 'Cancelled Quick Reply resolution.' });
            else expect(error?.message).toMatch(mode === 'owner' ? /owner lost/ : /owner|selection|session|context/i);
            expect(variables.get({ type: 'global' })).not.toHaveProperty('quick-reply-nested');
            expect(variables.get({ type: 'global' })).not.toHaveProperty('quick-reply-after');
            for (const [file, bytes] of files) expect(fs.readFileSync(file)).toEqual(bytes);
            expect(emitted).toEqual([]);
        });

        test.each(['owner', 'session', 'selection', 'cancel'])('Quick Reply nested asynchronous execution fences %s loss and shares cancellation', async mode => {
            writeSet('Awaiting', [{ label: 'awaiting', message: '/event-emit event=quick-reply-await | /setglobalvar key=quick-reply-late forbidden' }]);
            configure(['Awaiting']);
            const originalSession = session, originalSelection = { ...selection };
            let enter, release;
            const entered = new Promise(resolve => { enter = resolve; });
            const barrier = new Promise(resolve => { release = resolve; });
            host.emit = async () => { enter(); await barrier; };
            const controller = new SlashCommandAbortController();
            const execution = executeNativeSlash('/run awaiting | /setglobalvar key=quick-reply-after forbidden', { registry, assertActive: host.assertActive, abortController: controller })
                .then(result => ({ result }), error => ({ error }));
            let outcome;
            try {
                await Promise.race([entered, execution.then(outcome => {
                    throw outcome.error ?? Error('Quick Reply completed before entering its awaited event.');
                })]);
                if (mode === 'owner') active = false;
                if (mode === 'session') session = { ...session };
                if (mode === 'selection') selection.chatId = 'other-chat';
                if (mode === 'cancel') controller.abort('Cancelled nested Quick Reply.', true);
                release();
                outcome = await execution;
                await new Promise(resolve => setImmediate(resolve));
            } finally {
                release();
                await execution;
                active = true;
                session = originalSession;
                selection = originalSelection;
            }
            if (mode === 'cancel') expect(outcome.result).toMatchObject({ isAborted: true, abortReason: 'Cancelled nested Quick Reply.' });
            else expect(outcome.error?.message).toMatch(mode === 'owner' ? /owner lost/ : /owner|selection|session/i);
            expect(variables.get({ type: 'global' })).not.toHaveProperty('quick-reply-late');
            expect(variables.get({ type: 'global' })).not.toHaveProperty('quick-reply-after');
        });

        test.each(['/run Sending.plain', '/call Sending.plain', '/exec Sending.plain', '/qr 0'])('Quick Reply %s substitutes literal sending text and awaits admission, not a provider result', async command => {
            writeSet('Sending', [{ label: 'plain', message: 'Hello {{char}} {{arg::name}}' }], { injectInput: true }); configure(['Sending']);
            const calls = [];
            let release, entered;
            const enteredSend = new Promise(resolve => { entered = resolve; }), admission = new Promise(resolve => { release = resolve; });
            const native = new SlashCommandRegistry();
            registerNativeSlashCommands(native, host, { ...resources, getVariables: variables.get, replaceVariables: variables.replace,
                substitudeMacros: text => text.replaceAll('{{char}}', 'Aria').replaceAll('{{arg::name}}', ''),
            }, { withQuickReplyComposer: operation => operation({
                readInput: async () => { calls.push(['read']); return 'User draft'; },
                writeInput: async (text, focus) => { calls.push(['write', text, focus]); },
                sendInput: async text => { calls.push(['send', text]); entered(); await admission; },
            }) });
            const execution = executeNativeSlash(`${command} | /incglobalvar sent_after`, { registry: native, assertActive: host.assertActive });
            await enteredSend;
            expect(variables.get({ type: 'global' })).not.toHaveProperty('sent_after');
            release();
            expect((await execution).pipe).toBe('1');
            const expected = command === '/qr 0' ? 'User draft Hello Aria ' : 'Hello Aria  ';
            expect(calls).toEqual([...(command === '/qr 0' ? [['read']] : []), ['write', expected, true], ['send', expected]]);
        });

        test.each([' /incglobalvar sent_command', '{{becomes-command}}'])('Quick Reply composer text %s takes source processCommands path without sending and discards its pipe', async message => {
            writeSet('Sending', [{ label: 'go', message }]); configure(['Sending']);
            const calls = [], native = new SlashCommandRegistry();
            registerNativeSlashCommands(native, host, { ...resources, getVariables: variables.get, replaceVariables: variables.replace,
                substitudeMacros: text => text.replace('{{becomes-command}}', ' /incglobalvar sent_command'),
            }, { withQuickReplyComposer: operation => operation({
                readInput: async () => '', writeInput: async (text, focus) => { calls.push(['write', text, focus]); },
                sendInput: async () => { throw Error('Slash text must not reach generation admission.'); },
            }) });
            expect((await executeNativeSlash('/run Sending.go', { registry: native, assertActive: host.assertActive })).pipe).toBe('');
            expect(variables.get({ type: 'global' }).sent_command).toBe(1);
            expect(calls).toEqual([['write', ' /incglobalvar sent_command ', true], ['write', '', undefined]]);
        });

        test('Quick Reply sending rejects missing source send authority before macros or writes', async () => {
            writeSet('Sending', [{ label: 'go', message: 'plain' }]); configure(['Sending']);
            const native = new SlashCommandRegistry();
            registerNativeSlashCommands(native, host, { ...resources, getVariables: variables.get, replaceVariables: variables.replace,
                substitudeMacros: () => { throw Error('Unauthorized source sending must not evaluate macros.'); },
            }, { nativeComposer: false, withQuickReplyComposer: operation => operation({
                readInput: async () => '', writeInput: async () => { throw Error('Unauthorized source sending must not write.'); },
            }) });
            await expect(executeNativeSlash('/run Sending.go | /incglobalvar sent_after', { registry: native, assertActive: host.assertActive })).rejects.toThrow(/reviewed source sending callback/);
            expect(variables.get({ type: 'global' })).not.toHaveProperty('sent_after');
        });

        test('Quick Reply sending remains inert during indexed chat-input execution while retaining the source literal write', async () => {
            writeSet('Sending', [{ label: 'outer', message: '/run Sending.plain | /pass outer' }, { label: 'plain', message: 'literal' }]); configure(['Sending']);
            const calls = [], native = new SlashCommandRegistry();
            registerNativeSlashCommands(native, host, { ...resources, getVariables: variables.get, replaceVariables: variables.replace, substitudeMacros: text => text }, {
                withQuickReplyComposer: operation => operation({ readInput: async () => '', writeInput: async (text, focus) => { calls.push([text, focus]); }, sendInput: async () => { throw Error('Reentrant send must remain inert.'); } }),
            });
            expect((await executeNativeSlash('/qr 0', { registry: native, assertActive: host.assertActive })).pipe).toBe('outer');
            expect(calls).toEqual([['literal ', true]]);
        });

        test.each([
            ['Plain', 'ordinary text', false],
            ['Leading', ' /setglobalvar key=quick-reply-forbidden yes', false],
            ['Disabled', '/setglobalvar key=quick-reply-forbidden yes', true],
        ])('Quick Reply %s rejects unavailable composer execution before any persistent or later pipeline effect', async (name, message, disableSend) => {
            const setFile = writeSet(name, [{ label: 'blocked', message }], { disableSend });
            configure([name]);
            const files = [setFile, path.join(session.directories.root, 'settings.json'), resolveChatPath(session, 'Aria', 'main')].map(file => [file, fs.readFileSync(file)]);
            await expect(execute('/run blocked | /setglobalvar key=quick-reply-after forbidden')).rejects.toThrow(/connected native display/i);
            for (const [file, bytes] of files) expect(fs.readFileSync(file)).toEqual(bytes);
            expect(emitted).toEqual([]);
            expect(diagnostics).toEqual([]);
        });

        test.each([false, true])('Quick Reply empty messages are source no-ops even when disableSend=%s', async disableSend => {
            const setFile = writeSet('Empty', [{ label: 'empty', message: '' }], { disableSend });
            configure(['Empty']);
            const files = [setFile, path.join(session.directories.root, 'settings.json'), resolveChatPath(session, 'Aria', 'main')].map(file => [file, fs.readFileSync(file)]);
            expect((await execute('/pass previous | /run empty')).pipe).toBe('');
            for (const [file, bytes] of files) expect(fs.readFileSync(file)).toEqual(bytes);
            expect(emitted).toEqual([]);
        });
    });

    test('emits native events and stops after ownership loss before later effects', async () => {
        await expect(execute('/event-emit event=lose-owner data=payload | /echo SHOULD-NOT-RUN')).rejects.toThrow('owner lost');
        expect(emitted).toEqual([{ event: 'lose-owner', args: ['payload'] }]);
        expect(diagnostics).toEqual([]);
    });

    test('executes literal replacement, regex captures and global matches through the bounded worker', async () => {
        expect((await execute('/replace pattern=a replacer=xy aab')).pipe).toBe('xyxyb');
        expect((await execute('/replace mode=regex pattern=/a/g replacer=z aab')).pipe).toBe('zzb');
        expect((await execute('/test pattern=/^abc$/i ABC')).pipe).toBe('true');
        expect((await execute('/match pattern=/(a)(b)/ ab')).pipe).toBe('["ab","a","b"]');
        expect((await execute('/match pattern=/a/g aba')).pipe).toBe('[["a"],["a"]]');
        await expect(execute('/test pattern=/[/ text')).rejects.toThrow('not a valid regular expression');
    });

    test('terminates pathological regex off the event loop and accepts a later independent job', async () => {
        let responsive = false;
        const timer = setTimeout(() => { responsive = true; }, 10);
        try {
            await expect(execute(`/test pattern=/^(a+)+$/ ${'a'.repeat(64)}!`)).rejects.toThrow('time limit');
            expect(responsive).toBe(true);
            expect((await execute('/test pattern=/safe/ safe')).pipe).toBe('true');
        } finally { clearTimeout(timer); }
    }, 10_000);

    test('selects real presets by case-insensitive exact name or source Fuse matching', async () => {
        await resources.createPreset('Native Blue', { ...resources.default_preset, settings: { ...resources.default_preset.settings, temperature: 0.31 } });
        await resources.createPreset('Native Brown', { ...resources.default_preset, settings: { ...resources.default_preset.settings, temperature: 0.62 } });
        const file = path.join(session.directories.openAI_Settings, 'Native Blue.json');
        const bytes = fs.readFileSync(file), before = readSettings(session.directories);
        expect((await execute('/preset')).pipe).toBe('Original');
        expect((await execute('/preset native BLUE')).pipe).toBe('Native Blue');
        expect(readSettings(session.directories).oai_settings).toMatchObject({
            chat_completion_source: before.oai_settings.chat_completion_source,
            custom_url: before.oai_settings.custom_url,
            custom_model: before.oai_settings.custom_model,
            preset_settings_openai: 'Native Blue', temp_openai: 0.31,
        });
        expect(fs.readFileSync(file)).toEqual(bytes);
        expect((await execute('/preset Nativ Brow')).pipe).toBe('Native Brown');
        expect(readSettings(session.directories).oai_settings.temp_openai).toBe(0.62);
        expect(variables.get({ type: 'global' })).toEqual({ total: 4 });
    });

    test('does not select a preset after cancellation while its lifecycle operation is queued', async () => {
        await resources.createPreset('Delayed preset');
        const settingsFile = path.join(session.directories.root, 'settings.json'), before = fs.readFileSync(settingsFile);
        const controller = new SlashCommandAbortController();
        let enter, release, finish;
        const entered = new Promise(resolve => { enter = resolve; });
        const gate = new Promise(resolve => { release = resolve; });
        const finished = new Promise(resolve => { finish = resolve; });
        host.selectPreset = async (_name, activate) => {
            enter();
            await gate;
            try { activate(); } finally { finish(); }
        };
        const pending = executeNativeSlash('/preset Delayed preset | /setglobalvar key=late forbidden', {
            registry, assertActive: host.assertActive, substitute: text => text, abortController: controller,
        });
        await entered;
        controller.abort('cancelled');
        release();
        await finished;
        expect((await pending).isAborted).toBe(true);
        expect(fs.readFileSync(settingsFile)).toEqual(before);
        expect(variables.get({ type: 'global' })).toEqual({ total: 4 });
    });

    test('does not rewrite settings for the current preset or an unmatched name', async () => {
        await resources.createPreset('Native Current');
        await resources.loadPreset('Native Current');
        const file = path.join(session.directories.root, 'settings.json'), before = fs.readFileSync(file);
        expect((await execute('/preset native current')).pipe).toBe('Native Current');
        expect((await execute(`/preset ${'z'.repeat(200)}`)).pipe).toBe('Native Current');
        expect(fs.readFileSync(file)).toEqual(before);
    });

    test('reports the actual selected preset when an inspected preset disappears before loading', async () => {
        await resources.createPreset('Departing preset');
        const file = path.join(session.directories.openAI_Settings, 'Departing preset.json');
        const settingsFile = path.join(session.directories.root, 'settings.json'), before = fs.readFileSync(settingsFile);
        const racingRegistry = new SlashCommandRegistry();
        registerNativeSlashCommands(racingRegistry, host, {
            ...resources, getVariables: variables.get, replaceVariables: variables.replace,
            getPresetNames: () => { const names = resources.getPresetNames(); fs.unlinkSync(file); return names; },
        });
        const result = await executeNativeSlash('/preset Departing preset', { registry: racingRegistry, assertActive: host.assertActive, substitute: text => text });
        expect(result.pipe).toBe('Original');
        expect(resources.getLoadedPresetName()).toBe('Original');
        expect(fs.existsSync(file)).toBe(false);
        expect(fs.readFileSync(settingsFile)).toEqual(before);
    });

    test('refuses preset connection changes and does not execute later persistent effects', async () => {
        const settings = readSettings(session.directories); settings.oai_settings.bind_preset_to_connection = true; writeSettings(session.directories, settings);
        fs.writeFileSync(path.join(session.directories.openAI_Settings, 'Changed connection.json'), JSON.stringify({ custom_url: 'https://different.invalid/v1', temperature: 0.12 }));
        const file = path.join(session.directories.root, 'settings.json'), before = fs.readFileSync(file);
        await expect(execute('/preset Changed connection | /setglobalvar key=forbidden yes')).rejects.toThrow('Explicit confirmation is required.');
        expect(fs.readFileSync(file)).toEqual(before);
        expect(variables.get({ type: 'global' })).toEqual({ total: 4 });
    });

    test('runs Persona lock aliases through actual storage and rejects invalid state before later effects', async () => {
        const settings = readSettings(session.directories);
        writeSettings(session.directories, { ...settings, user_avatar: 'reader.png', power_user: {
            ...settings.power_user, personas: { 'reader.png': 'Reader' }, persona_descriptions: { 'reader.png': { description: 'Kept' } },
        } });
        expect((await execute('/bind type=character on | /persona-lock type=character')).pipe).toBe('true');
        expect(readSettings(session.directories).power_user.persona_descriptions['reader.png'].connections).toEqual([{ type: 'character', id: 'Aria.png' }]);
        expect((await execute('/lock type=character t | /persona-lock type=character')).pipe).toBe('false');
        const file = path.join(session.directories.root, 'settings.json'), before = fs.readFileSync(file);
        await expect(execute('/persona-lock invalid | /setglobalvar key=forbidden yes')).rejects.toThrow('requires on, off or toggle');
        await expect(execute('/persona-lock type=invalid on | /setglobalvar key=forbidden yes')).rejects.toThrow('lock type');
        expect(fs.readFileSync(file)).toEqual(before);
        expect(variables.get({ type: 'global' })).toEqual({ total: 4 });
    });

    test('reads and writes source prompt-entry identifiers, names, shapes and toggle states', async () => {
        const settings = readSettings(session.directories);
        settings.oai_settings.prompts = [
            { identifier: 'rule-a', name: 'Shared', enabled: true, content: 'private prompt A', opaque: { keep: 'a' } },
            { identifier: 'rule-b', name: 'Shared', enabled: false, content: 'private prompt B', opaque: { keep: 'b' } },
            { identifier: 'other', name: 'Other', enabled: true, content: 'private prompt C' },
            { identifier: 'unused', name: 'Unused', enabled: true, content: 'Keep outside active order' },
        ];
        settings.oai_settings.prompt_order = [
            { character_id: 100001, opaque: { active: true }, order: [
                { identifier: 'rule-a', enabled: true, opaque: 'a' },
                { identifier: 'rule-b', enabled: false, opaque: 'b' },
                { identifier: 'other', enabled: true, opaque: 'c' },
            ] },
            { character_id: 'Aria', opaque: { inactive: true }, order: [{ identifier: 'rule-a', enabled: false, opaque: 'inactive' }] },
        ];
        settings.oai_settings.private_api_key = 'private-key';
        writeSettings(session.directories, settings);
        const before = readSettings(session.directories).oai_settings;

        expect(registry.commands.getpromptentries).toBe(registry.commands.getpromptentry);
        expect(registry.commands.setpromptentries).toBe(registry.commands.setpromptentry);
        expect((await execute('/getpromptentry identifier=rule-a')).pipe).toBe('true');
        expect((await execute('/getpromptentries name=Shared')).pipe).toBe('[true,false]');
        expect((await execute('/getpromptentry identifier=rule-a identifier=rule-b')).pipe).toBe('{"rule-a":true,"rule-b":false}');
        expect((await execute('/getpromptentry identifier=rule-a identifier=rule-b return=list')).pipe).toBe('[true,false]');
        expect((await execute('/getpromptentry identifier=rule-b identifier=rule-a return=dict')).pipe).toBe('{"rule-b":false,"rule-a":true}');
        expect((await execute('/getpromptentry name=Shared name=Other return=list')).pipe).toBe('[true,false,true]');
        expect((await execute('/getpromptentry identifier=rule-a identifier=rule-a return=list')).pipe).toBe('[true]');
        expect((await execute('/getpromptentry identifier=missing return=list')).pipe).toBe('[]');

        await execute('/setpromptentry identifier=rule-a identifier=rule-a toggle');
        expect((await execute('/getpromptentry identifier=rule-a')).pipe).toBe('false');
        let after = readSettings(session.directories).oai_settings;
        expect(after).toEqual({
            ...before,
            prompt_order: [
                { ...before.prompt_order[0], order: [
                    { ...before.prompt_order[0].order[0], enabled: false },
                    ...before.prompt_order[0].order.slice(1),
                ] },
                before.prompt_order[1],
            ],
        });

        await execute('/setpromptentries name=Shared on');
        expect((await execute('/getpromptentry name=Shared return=dict')).pipe).toBe('{"rule-a":true,"rule-b":true}');
        await execute('/setpromptentry name=Shared false');
        expect((await execute('/getpromptentry name=Shared')).pipe).toBe('[false,false]');
        const unchanged = fs.readFileSync(path.join(session.directories.root, 'settings.json'));
        await execute('/setpromptentry identifier=missing off');
        expect(fs.readFileSync(path.join(session.directories.root, 'settings.json'))).toEqual(unchanged);
        expect((await execute('/getpromptentry identifier=unused return=list')).pipe).toBe('[]');
        await expect(execute('/setpromptentry identifier=rule-a identifier=unused toggle')).rejects.toThrow('not in the active prompt order');
        expect(fs.readFileSync(path.join(session.directories.root, 'settings.json'))).toEqual(unchanged);
        after = readSettings(session.directories).oai_settings;
        expect(after.prompts).toEqual(before.prompts);
        expect(after.private_api_key).toBe('private-key');
        expect(after.prompt_order[1]).toEqual(before.prompt_order[1]);
    });

    test('reports effective dynamic markers and writes only the explicitly selected missing marker', async () => {
        const settings = readSettings(session.directories);
        settings.oai_settings.prompts = [{ identifier: 'rule', name: 'Rule', enabled: true, content: 'private' }];
        settings.oai_settings.prompt_order = [{ character_id: 100001, order: [{ identifier: 'rule', enabled: true, opaque: 'keep' }] }];
        writeSettings(session.directories, settings);

        expect((await execute('/getpromptentry identifier=worldInfoBefore')).pipe).toBe('true');
        await execute('/setpromptentry identifier=worldInfoBefore off');
        expect((await execute('/getpromptentry identifier=worldInfoBefore')).pipe).toBe('false');
        const saved = readSettings(session.directories).oai_settings;
        expect(saved.prompt_order[0].order).toEqual([
            { identifier: 'rule', enabled: true, opaque: 'keep' },
            { identifier: 'worldInfoBefore', enabled: false },
        ]);
        expect(saved.prompt_order[0].order.some(entry => entry.identifier === 'scenario')).toBe(false);
        const noOrder = readSettings(session.directories);
        noOrder.oai_settings.prompt_order = [];
        writeSettings(session.directories, noOrder);
        await execute('/setpromptentry identifier=worldInfoBefore off');
        const created = readSettings(session.directories).oai_settings;
        expect(created.prompt_order[0].order).toEqual([
            { identifier: 'rule', enabled: true },
            { identifier: 'worldInfoBefore', enabled: false },
        ]);
        expect(created.prompt_order[0].order.some(entry => entry.identifier === 'scenario')).toBe(false);
    });

    test('rejects queued prompt writes after cancellation', async () => {
        const settings = readSettings(session.directories);
        settings.oai_settings.prompts = [{ identifier: 'rule', name: 'Rule', enabled: true, content: 'private' }];
        settings.oai_settings.prompt_order = [{ character_id: 100001, order: [{ identifier: 'rule', enabled: true }] }];
        writeSettings(session.directories, settings);
        const file = path.join(session.directories.root, 'settings.json');
        const before = fs.readFileSync(file);

        const controller = new SlashCommandAbortController();
        const pending = executeNativeSlash('/delay 100 | /setpromptentry identifier=rule off', {
            registry, assertActive: host.assertActive, substitute: text => text, abortController: controller,
        });
        setTimeout(() => controller.abort('cancelled'), 0);
        expect(await pending).toMatchObject({ isAborted: true });
        expect(fs.readFileSync(file)).toEqual(before);
    });
    test('rejects UI-dependent echo arguments and unknown commands instead of silently succeeding', async () => {
        await expect(execute('/echo color=red text')).rejects.toThrow('connected native display');
        const unknown = await execute('/show-popup text');
        expect(unknown).toMatchObject({ isError: true });
    });
});
