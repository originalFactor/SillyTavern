import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { USER_DIRECTORY_TEMPLATE } from '../dist/src/constants.js';
import { write as writeCard } from '../dist/src/character-card-parser.js';
import { clearGenerations, createGeneration, fail } from '../dist/src/headless/generation-store.js';
import { readGroupConversation } from '../dist/src/headless/group-management.js';
import { readGlobalMacros, readLocalMacros, saveGlobalMacros, saveLocalMacros } from '../dist/src/headless/macro-management.js';
import { listCharactersSync, readSettings, writeSettings, writeChat } from '../dist/src/headless/session.js';
import { setConfigFilePath } from '../dist/src/util.js';

// Delay delivery of a genuine isolated macro-worker result, not a mock evaluator.
const nativePrompt = await import('../dist/src/headless/prompt.js');
let gate;
jest.unstable_mockModule('../dist/src/headless/prompt.js', () => ({
    ...nativePrompt,
    runNativeText: async (...args) => {
        const result = await nativePrompt.runNativeText(...args);
        if (gate) { const current = gate; gate = null; current.enter(); await current.wait; }
        return result;
    },
}));
const { reloadSourceGroupConversation } = await import('../dist/src/headless/source-group-reload.js');
const image = fs.readFileSync(new URL('../default/content/companion-user.png', import.meta.url));
const digest = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
let root, directories, session, file, groupFile, descriptor, pending, held;
const selection = () => ({ groupId: 'group', chatId: 'approved' });
const stored = () => fs.readFileSync(file, 'utf8').split('\n').filter(line => line.trim()).map(line => JSON.parse(line));
function card(id, name, first_mes, alternate_greetings) {
    fs.writeFileSync(path.join(directories.characters, `${id}.png`), writeCard(image, JSON.stringify({
        spec: 'chara_card_v2', spec_version: '2.0',
        data: { name, first_mes, ...(alternate_greetings === undefined ? {} : { alternate_greetings }), vendor: { keep: true } },
    }), { preserveSpec: true }));
}
function configure(change) { const settings = readSettings(directories); change(settings); writeSettings(directories, settings); }
function reload(target = selection(), assertActive = () => {}, emit) { return reloadSourceGroupConversation(session, target, { assertActive, emit }); }
function suspend() {
    let enter, release;
    const entered = new Promise(resolve => { enter = resolve; });
    const wait = new Promise(resolve => { release = resolve; });
    held = { entered, enter, wait, release }; gate = held;
    return held;
}
function admit(characterId, chatId, targetKind = 'group', unknown = false) {
    const { record } = createGeneration({ handle: session.handle, characterId, chatId, targetKind, type: 'normal', directories, clientRequestId: crypto.randomUUID() });
    if (unknown) fail(record, 'unknown', 'Unconfirmed outcome');
}
function hookCommit({ metadata, globals, metadataSaved = true }) {
    const before = {
        metadata: readGroupConversation(session, 'group', 'approved').snapshot.chatMetadata,
        globals: readSettings(directories).extension_settings.variables.global,
    };
    if (globals !== undefined) {
        const current = readGlobalMacros(session);
        saveGlobalMacros(session, { expectedRevision: current.revision, variables: globals, experimental: current.experimental });
    }
    let savedMetadata = before.metadata;
    if (metadataSaved) {
        const current = readLocalMacros(session, 'group', 'approved', 'group');
        const variables = metadata?.variables ?? before.metadata.variables ?? {};
        saveLocalMacros(session, 'group', 'approved', { expectedRevision: current.revision, variables }, undefined, 'group');
        savedMetadata = { ...before.metadata, variables };
    }
    const after = { metadata: savedMetadata, globals: globals ?? before.globals };
    return { before, after, metadataSaved };
}

beforeAll(() => setConfigFilePath(path.resolve('default/config.yaml')));
beforeEach(() => {
    clearGenerations(); gate = null; pending = null; held = null;
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-source-group-reload-'));
    directories = Object.fromEntries(Object.entries(USER_DIRECTORY_TEMPLATE).map(([key, value]) => [key, path.join(root, value)]));
    for (const directory of Object.values(directories)) fs.mkdirSync(directory, { recursive: true });
    writeSettings(directories, {
        username: 'Selected Persona', user_avatar: 'selected.png', main_api: 'openai',
        power_user: { experimental_macro_engine: true, persona_description: 'Selected description', personas: { 'selected.png': 'Selected Persona' } },
        extension_settings: { variables: { global: { count: 0, keep: 'global' } }, regex: [
            { placement: [2], findRegex: '/Hello/g', replaceString: 'REGEX-MUST-NOT-RUN', trimStrings: [] },
        ] },
    });
    // A retained Helper host can have the old Persona. Persisted selection wins.
    session = { handle: 'source-group-reload', directories, settings: readSettings(directories), extensionSettings: {}, userName: 'Old Persona', characterAvatar: '' };
    card('a', 'Alice', 'Hello {{char}}/{{user}}/{{persona}}');
    card('b', 'Bob', 'Hello {{char}}/{{user}}/{{persona}}');
    descriptor = { name: 'Group', members: ['b.png', 'missing.png', 'a.png'], disabled_members: ['b.png'], chats: ['approved', 'elsewhere'], chat_id: 'elsewhere' };
    groupFile = path.join(directories.groups, 'group.json');
    fs.writeFileSync(groupFile, JSON.stringify(descriptor));
    file = path.join(directories.groupChats, 'approved.jsonl');
    fs.writeFileSync(file, '');
    writeChat(path.join(directories.groupChats, 'elsewhere.jsonl'), [{ chat_metadata: { untouched: true } }, { mes: 'Unselected history' }]);
});
afterEach(async () => {
    if (held) held.release();
    if (pending) await pending.catch(() => {});
    jest.restoreAllMocks(); clearGenerations(); fs.rmSync(root, { recursive: true, force: true });
});

describe('source group reload freshness and source greetings', () => {
    test.each([false, true])('creates real fresh greetings (missing file=%s) in member order, including disabled members, in the approved attachment only', async missing => {
        if (missing) fs.unlinkSync(file);
        const descriptorBytes = fs.readFileSync(groupFile), other = path.join(directories.groupChats, 'elsewhere.jsonl'), otherBytes = fs.readFileSync(other);
        const settings = fs.readFileSync(path.join(root, 'settings.json'));
        const result = await reload();
        expect(result).toMatchObject({ groupId: 'group', chatId: 'approved', created: true, metadata: { integrity: expect.any(String) } });
        expect(result.messages.map(message => message.mes)).toEqual(['Hello Bob/Selected Persona/Selected description', 'Hello Alice/Selected Persona/Selected description']);
        expect(stored()).toEqual([{ user_name: 'unused', character_name: 'unused', chat_metadata: result.metadata }, ...result.messages]);
        for (const [index, avatar] of ['b.png', 'a.png'].entries()) {
            expect(result.messages[index]).toEqual({ name: index === 0 ? 'Bob' : 'Alice', is_user: false, is_system: false,
                send_date: expect.any(String), original_avatar: avatar, force_avatar: `/thumbnail?type=avatar&file=${avatar}`,
                mes: expect.any(String), extra: { gen_id: expect.any(Number) } });
            expect(Number.isNaN(Date.parse(result.messages[index].send_date))).toBe(false);
        }
        expect(result.chatRevision).toBe(digest(fs.readFileSync(file)));
        expect(fs.readFileSync(groupFile)).toEqual(descriptorBytes); expect(fs.readFileSync(other)).toEqual(otherBytes);
        expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(settings);
    });

    test.each(['header-only', 'headerless history', 'history', 'tainted'])('preserves exact %s bytes and returns only in-memory missing integrity', async shape => {
        const history = { name: 'Prior', mes: '{{user}}', extra: { media: null, opaque: true }, swipes: ['Keep'] };
        const metadata = { vendor: { keep: true }, ...(shape === 'tainted' ? { tainted: true } : {}) };
        const rows = shape === 'headerless history' ? [history] : [{ vendorHeader: 'keep', chat_metadata: metadata }, ...(shape === 'header-only' ? [] : [history])];
        fs.writeFileSync(file, ` \r\n${rows.map(row => JSON.stringify(row, null, 0)).join('\r\n')}\r\n\r\n`);
        const before = fs.readFileSync(file), settings = fs.readFileSync(path.join(root, 'settings.json')), events = [];
        const result = await reload(selection(), () => {}, async event => { events.push(event); });
        expect(result.created).toBe(false); expect(result.chatRevision).toBe(digest(before));
        expect(result.messages).toEqual(shape === 'header-only' ? [] : [history]);
        expect(result.metadata).toEqual({ ...(shape === 'headerless history' ? {} : metadata), integrity: expect.any(String) });
        expect(events).toEqual([]); expect(fs.readFileSync(file)).toEqual(before);
        expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(settings);
    });

    test('does not replace an existing truthy integrity or mistake an empty metadata header for a fresh chat', async () => {
        writeChat(file, [{ chat_metadata: { integrity: 'original', persona: 'selected.png', vendor: 1 } }]);
        const before = fs.readFileSync(file);
        expect(await reload()).toEqual({ groupId: 'group', chatId: 'approved', chatRevision: digest(before), messages: [],
            metadata: { integrity: 'original', persona: 'selected.png', vendor: 1 }, created: false });
        expect(fs.readFileSync(file)).toEqual(before);
    });

    test('an earlier nonmember name collision wins over a member avatar in the full source catalog', async () => {
        descriptor.members = ['b.png']; fs.writeFileSync(groupFile, JSON.stringify(descriptor));
        card('0-outsider', 'b.png', 'Nonmember {{char}}');
        const catalog = listCharactersSync(session);
        expect(catalog.find(character => character.avatar === 'b.png' || character.name === 'b.png').avatar).toBe('0-outsider.png');
        const result = await reload();
        expect(result.messages.map(({ original_avatar, name, mes }) => ({ original_avatar, name, mes }))).toEqual([
            { original_avatar: '0-outsider.png', name: 'b.png', mes: 'Nonmember b.png' },
        ]);
        expect(stored().slice(1)).toEqual(result.messages);
    });

    test('catalog order rather than member order decides competing avatar and name matches', async () => {
        descriptor.members = ['b.png', 'a.png']; fs.writeFileSync(groupFile, JSON.stringify(descriptor));
        card('a', 'b.png', 'Catalog first {{char}}');
        const catalog = listCharactersSync(session);
        expect(catalog.map(character => character.avatar)).toEqual(['a.png', 'b.png']);
        const result = await reload();
        expect(result.messages.map(message => [message.original_avatar, message.mes])).toEqual([
            ['a.png', 'Catalog first b.png'], ['a.png', 'Catalog first b.png'],
        ]);
    });

    test('a nonmember selected by name remains the same live card for later hook-mutated name lookup', async () => {
        descriptor.members = ['b.png', 'a.png']; fs.writeFileSync(groupFile, JSON.stringify(descriptor));
        card('0-outsider', 'b.png', 'First {{char}}');
        let selected;
        const seen = [];
        const result = await reload(selection(), () => {}, async (_event, args) => {
            const { character, input } = args[0]; seen.push(input);
            if (!selected) {
                selected = character; character.avatar = 'none'; character.name = 'a.png'; character.first_mes = 'Reused {{char}}';
            } else expect(character).toBe(selected);
            await Promise.resolve();
        });
        expect(seen).toEqual(['First {{char}}', 'Reused {{char}}']);
        expect(result.messages.map(message => [message.original_avatar, message.mes])).toEqual([
            ['none', 'First a.png'], ['none', 'Reused a.png'],
        ]);
    });

    test('picks a random nonempty alternate before the awaited mutable selection hook and honors output/name/avatar overrides without regex', async () => {
        descriptor.members = ['a.png']; fs.writeFileSync(groupFile, JSON.stringify(descriptor));
        card('a', 'Alice', 'Main', ['', 'Alternate {{char}} {{user}}']);
        jest.spyOn(Math, 'random').mockReturnValue(0.9); jest.spyOn(Date, 'now').mockReturnValue(123456);
        const events = [];
        const result = await reload(selection(), () => {}, async (event, args) => {
            events.push([event, args[0].input]);
            await Promise.resolve();
            args[0].input = 'Input mutation is ignored by source';
            args[0].output = ' Hello {{char}} {{user}} ';
            args[0].character.name = 'Hook name'; args[0].character.avatar = 'none';
        });
        expect(events).toEqual([['character_first_message_selected', 'Alternate {{char}} {{user}}']]);
        expect(result.messages).toEqual([{ name: 'Hook name', is_user: false, is_system: false, mes: 'Hello Hook name Selected Persona',
            send_date: expect.any(String), original_avatar: 'none', force_avatar: 'img/ai4.png', extra: { gen_id: 123456 * 0.9 * 1000000 } }]);
    });

    test('later members resolve the live shared character after a hook changes its avatar', async () => {
        descriptor.members = ['a.png', 'b.png', 'a.png']; fs.writeFileSync(groupFile, JSON.stringify(descriptor));
        card('a', 'Alice', 'Initial {{char}}'); card('b', 'Bob', 'Other {{char}}');
        let firstCharacter;
        const seen = [];
        const result = await reload(selection(), () => {}, async (_event, args) => {
            const { character, input } = args[0];
            seen.push(input);
            if (seen.length === 1) {
                firstCharacter = character;
                character.name = 'Changed Alice'; character.avatar = 'b.png';
                character.first_mes = 'Repeated {{char}}';
            } else {
                expect(character).toBe(firstCharacter);
                character.avatar = 'none';
            }
            await Promise.resolve();
        });
        expect(seen).toEqual(['Initial {{char}}', 'Repeated {{char}}']);
        expect(result.messages.map(({ name, mes, original_avatar, force_avatar }) => ({ name, mes, original_avatar, force_avatar }))).toEqual([
            { name: 'Changed Alice', mes: 'Initial Changed Alice', original_avatar: 'b.png', force_avatar: '/thumbnail?type=avatar&file=b.png' },
            { name: 'Changed Alice', mes: 'Repeated Changed Alice', original_avatar: 'none', force_avatar: 'img/ai4.png' },
        ]);
        expect(stored()).toEqual([{ user_name: 'unused', character_name: 'unused', chat_metadata: result.metadata }, ...result.messages]);
    });

    test('later members can resolve a hook-mutated name without leaking credential-shaped card extensions', async () => {
        descriptor.members = ['a.png', 'b.png']; fs.writeFileSync(groupFile, JSON.stringify(descriptor));
        fs.writeFileSync(path.join(directories.characters, 'a.png'), writeCard(image, JSON.stringify({
            name: 'Alice', first_mes: 'First {{char}}', data: { name: 'Alice', first_mes: 'First {{char}}',
                extensions: { api_key: 'private-card-key', vendor: { keep: true } } },
        })));
        const seen = [];
        const result = await reload(selection(), () => {}, async (_event, args) => {
            const { character } = args[0];
            expect(JSON.stringify(character)).not.toContain('private-card-key');
            seen.push(character.name);
            if (seen.length === 1) { character.name = 'b.png'; character.first_mes = 'By name {{char}}'; }
        });
        expect(seen).toEqual(['Alice', 'b.png']);
        expect(result.messages.map(message => message.mes)).toEqual(['First b.png', 'By name b.png']);
    });

    test('empty output does not replace the chosen greeting; hooks can supply an otherwise absent greeting and blank final greetings are skipped', async () => {
        card('b', 'Bob', ' Original {{char}} '); card('a', 'Alice', '', []);
        const seen = [];
        const result = await reload(selection(), () => {}, async (_event, args) => {
            seen.push(args[0].character.name);
            args[0].input = 'Ignored';
            if (args[0].character.name === 'Alice') args[0].output = '   ';
        });
        expect(seen).toEqual(['Bob', 'Alice']); expect(result.messages.map(message => message.mes)).toEqual(['Original Bob']);
        fs.writeFileSync(file, ''); card('b', 'Bob', '', []);
        const supplied = await reload(selection(), () => {}, async (_event, args) => { args[0].output = 'Supplied {{char}}'; });
        expect(supplied.messages.map(message => message.mes)).toEqual(['Supplied Bob', 'Supplied Alice']);
    });

    test.each([true, false])('stages per-member local/global effects across worker calls (engine=%s)', async engine => {
        configure(settings => { settings.power_user.experimental_macro_engine = engine; });
        card('b', 'Bob', '{{user}} {{char}} {{incvar::count}} {{incglobalvar::count}}');
        card('a', 'Alice', '{{user}} {{char}} {{getvar::count}} {{getglobalvar::count}}');
        const result = await reload();
        const count = readSettings(directories).extension_settings.variables.global.count;
        // Legacy eagerly expands card fields; the next member must still see the
        // previous worker's staged state rather than reloading the disk baseline.
        expect(count).toBeGreaterThan(0);
        expect(result.messages[1].mes).toBe(`Selected Persona Alice ${count} ${count}`);
        expect(result.metadata.variables.count).toBe(count);
        expect(readSettings(directories).extension_settings.variables.global.keep).toBe('global');
    });

    test('all-empty greetings still create and save the fresh group metadata without inventing a message', async () => {
        card('a', 'Alice', '', []); card('b', 'Bob', '', []);
        const result = await reload();
        expect(result).toMatchObject({ created: true, messages: [], metadata: { integrity: expect.any(String) } });
        expect(stored()).toEqual([{ user_name: 'unused', character_name: 'unused', chat_metadata: result.metadata }]);
    });
});

describe('group reload drift and partial-publication fences', () => {
    test.each(['owner', 'account', 'selection', 'session identity', 'Persona settings', 'macro settings', 'group descriptor', 'attachment', 'transcript', 'metadata', 'member card', 'missing member', 'active group', 'unknown group', 'active shared chat', 'unknown shared chat', 'active member', 'unknown member'])('rejects %s drift during an actual macro worker without publishing staged effects', async change => {
        card('b', 'Bob', '{{incvar::count}}{{incglobalvar::count}}');
        const target = selection(), hold = suspend(); let live = true;
        pending = reload(target, () => { if (!live) throw new Error('Owner retired'); });
        await hold.entered;
        if (change === 'owner') live = false;
        if (change === 'account') session.handle = 'other-owner';
        if (change === 'selection') target.chatId = 'elsewhere';
        if (change === 'session identity') session.userName = 'Changed';
        if (change === 'Persona settings') configure(settings => { settings.user_avatar = 'another.png'; });
        if (change === 'macro settings') configure(settings => { settings.power_user.experimental_macro_engine = false; });
        if (change === 'group descriptor') { descriptor.chat_id = 'approved'; fs.writeFileSync(groupFile, JSON.stringify(descriptor)); }
        if (change === 'attachment') { descriptor.chats = ['elsewhere']; fs.writeFileSync(groupFile, JSON.stringify(descriptor)); }
        if (change === 'transcript') writeChat(file, [{ mes: 'A newer turn', is_user: true }]);
        if (change === 'metadata') writeChat(file, [{ chat_metadata: { tainted: true } }]);
        if (change === 'member card') card('a', 'Alice', 'Changed card');
        if (change === 'missing member') card('missing', 'Arrived', 'New greeting');
        if (change.endsWith('group')) admit('group', 'elsewhere', 'group', change.startsWith('unknown'));
        if (change.endsWith('shared chat')) admit('other-group', 'approved', 'group', change.startsWith('unknown'));
        if (change.endsWith('member')) admit('a', 'character-chat', 'character', change.startsWith('unknown'));
        const transcript = fs.readFileSync(file), settings = fs.readFileSync(path.join(root, 'settings.json'));
        hold.release();
        if (change === 'owner') await expect(pending).rejects.toThrow('Owner retired');
        else await expect(pending).rejects.toMatchObject({ status: 409, code: 'conflict', retryable: false });
        expect(fs.readFileSync(file)).toEqual(transcript); expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(settings);
        expect(readSettings(directories).extension_settings.variables.global.count).toBe(0);
    });

    test.each(['change', 'rename', 'add', 'delete', 'replace', 'active generation', 'unknown generation'])('rejects nonmember catalog %s across a worker await without publishing staged effects', async change => {
        card('c', 'Outside', 'Not a member'); card('b', 'Bob', '{{incvar::count}}{{incglobalvar::count}}');
        const hold = suspend(); pending = reload(); await hold.entered;
        const outsider = path.join(directories.characters, 'c.png');
        if (change === 'change') card('c', 'b.png', 'Changed collision');
        if (change === 'rename') fs.renameSync(outsider, path.join(directories.characters, '0-outsider.png'));
        if (change === 'add') card('0-outsider', 'b.png', 'New earlier collision');
        if (change === 'delete') fs.unlinkSync(outsider);
        if (change === 'replace') { fs.copyFileSync(outsider, `${outsider}.replacement`); fs.renameSync(`${outsider}.replacement`, outsider); }
        if (change.endsWith('generation')) admit('c', 'character-chat', 'character', change.startsWith('unknown'));
        hold.release(); await expect(pending).rejects.toMatchObject({ status: 409, code: 'conflict', retryable: false });
        expect(fs.readFileSync(file, 'utf8')).toBe('');
        expect(readSettings(directories).extension_settings.variables.global.count).toBe(0);
    });

    test.each(['change', 'rename', 'add', 'delete', 'generation'])('rejects catalog %s after a live selection hook without publishing any greeting', async change => {
        card('0-outsider', 'b.png', '{{incvar::count}}{{incglobalvar::count}}');
        const events = [], outsider = path.join(directories.characters, '0-outsider.png');
        await expect(reload(selection(), () => {}, async (_event, args) => {
            events.push(args[0].character.avatar);
            args[0].character.name = 'Hook name';
            await Promise.resolve();
            if (change === 'change') card('0-outsider', 'External name', 'External greeting');
            if (change === 'rename') fs.renameSync(outsider, path.join(directories.characters, 'c.png'));
            if (change === 'add') card('0-added', 'a.png', 'New earlier collision');
            if (change === 'delete') fs.unlinkSync(outsider);
            if (change === 'generation') admit('0-outsider', 'character-chat', 'character');
        })).rejects.toMatchObject({ status: 409, code: 'unknown', retryable: false });
        expect(events).toEqual(['0-outsider.png']); expect(fs.readFileSync(file, 'utf8')).toBe('');
        expect(readSettings(directories).extension_settings.variables.global.count).toBe(0);
    });

    test.each(['corrupt', 'linked', 'oversized', 'aggregate image bytes', 'aggregate source input', 'card count'])('rejects an unsafe full catalog (%s) before hooks or transcript publication', async shape => {
        const outsider = path.join(directories.characters, '0-outsider.png'), events = [];
        let expected = { code: 'storage' };
        if (shape === 'corrupt') fs.writeFileSync(outsider, 'Not a PNG card');
        if (shape === 'linked') fs.symlinkSync(path.join(directories.characters, 'a.png'), outsider, 'file');
        if (shape === 'oversized') { fs.writeFileSync(outsider, ''); fs.truncateSync(outsider, 4 * 1024 * 1024 + 1); }
        if (shape === 'aggregate image bytes') {
            for (let index = 0; index < 9; index++) {
                const imageFile = path.join(directories.characters, `outside-${index}.png`);
                fs.writeFileSync(imageFile, ''); fs.truncateSync(imageFile, 4 * 1024 * 1024);
            }
        }
        if (shape === 'aggregate source input') {
            const greeting = 'x'.repeat(700_000);
            for (let index = 0; index < 12; index++) card(`outside-${index}`, 'Outside', greeting);
            expected = { status: 413, code: 'validation', message: expect.stringContaining('aggregate input limit') };
        }
        if (shape === 'card count') {
            for (let index = 0; index < 511; index++) fs.writeFileSync(path.join(directories.characters, `outside-${index}.png`), '');
        }
        const settings = fs.readFileSync(path.join(root, 'settings.json'));
        await expect(reload(selection(), () => {}, async event => { events.push(event); })).rejects.toMatchObject(expected);
        expect(events).toEqual([]); expect(fs.readFileSync(file, 'utf8')).toBe('');
        expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(settings);
    });

    test('rejects hook-expanded catalog input without publishing staged greetings or variables', async () => {
        descriptor.members = ['b.png']; fs.writeFileSync(groupFile, JSON.stringify(descriptor));
        card('b', 'Bob', '{{incvar::count}}{{incglobalvar::count}}');
        await expect(reload(selection(), () => {}, async (_event, args) => {
            args[0].character.description = 'x'.repeat(16 * 1024 * 1024);
        })).rejects.toMatchObject({ code: 'unknown', retryable: false });
        expect(fs.readFileSync(file, 'utf8')).toBe('');
        expect(readSettings(directories).extension_settings.variables.global.count).toBe(0);
    });

    test('nonfresh reload keeps its idle member fence without loading an unrelated corrupt card', async () => {
        writeChat(file, [{ chat_metadata: { integrity: 'saved' } }, { mes: 'Retained' }]);
        fs.writeFileSync(path.join(directories.characters, '0-outsider.png'), 'Not a PNG card');
        const before = fs.readFileSync(file);
        expect(await reload()).toMatchObject({ created: false, messages: [{ mes: 'Retained' }] });
        expect(fs.readFileSync(file)).toEqual(before);
        admit('a', 'character-chat', 'character');
        await expect(reload()).rejects.toMatchObject({ code: 'conflict' });
        expect(fs.readFileSync(file)).toEqual(before);
    });

    test.each(['groups', 'groupChats', 'characters'])('rejects a linked %s directory without following storage outside the owner tree', async key => {
        const directory = directories[key], moved = `${directory}-real`;
        fs.renameSync(directory, moved);
        fs.symlinkSync(moved, directory, 'junction');
        const before = fs.readFileSync(path.join(moved, key === 'groups' ? 'group.json' : key === 'groupChats' ? 'approved.jsonl' : 'b.png'));
        await expect(reload()).rejects.toMatchObject({ code: 'storage' });
        expect(fs.readFileSync(path.join(moved, key === 'groups' ? 'group.json' : key === 'groupChats' ? 'approved.jsonl' : 'b.png'))).toEqual(before);
    });

    test('rejects replacement of a member file with identical bytes while a real worker is suspended', async () => {
        const hold = suspend(); pending = reload(); await hold.entered;
        const member = path.join(directories.characters, 'a.png'), replacement = `${member}.replacement`;
        fs.copyFileSync(member, replacement); fs.renameSync(replacement, member);
        hold.release(); await expect(pending).rejects.toMatchObject({ code: 'conflict' });
        expect(fs.readFileSync(file, 'utf8')).toBe('');
    });

    test.each(['card', 'settings', 'group generation', 'shared generation', 'member generation'])('fences %s changes made inside awaited first-selection hooks', async change => {
        await expect(reload(selection(), () => {}, async () => {
            if (change === 'card') card('a', 'Alice', 'Hook changed another member');
            if (change === 'settings') configure(settings => { settings.username = 'Hook changed Persona'; });
            if (change === 'group generation') admit('group', 'elsewhere');
            if (change === 'shared generation') admit('other-group', 'approved');
            if (change === 'member generation') admit('a', 'character-chat', 'character');
        })).rejects.toMatchObject({ code: 'unknown', retryable: false });
        expect(fs.readFileSync(file, 'utf8')).toBe('');
    });

    test('an unacknowledged metadata write in an awaited selection hook fails unknown without later greetings or effects', async () => {
        card('b', 'Bob', '{{incglobalvar::count}}'); const events = [];
        await expect(reload(selection(), () => {}, async event => {
            events.push(event); writeChat(file, [{ chat_metadata: { variables: { hook: true } } }]);
        })).rejects.toMatchObject({ code: 'unknown', retryable: false });
        expect(events).toEqual(['character_first_message_selected']);
        expect(stored()).toEqual([{ chat_metadata: { variables: { hook: true } } }]);
        expect(readSettings(directories).extension_settings.variables.global.count).toBe(0);
    });

    test('cancellation after an awaited hook is unknown and cannot publish the selected greeting', async () => {
        let live = true;
        await expect(reload(selection(), () => { if (!live) throw new Error('Retired'); }, async () => { live = false; }))
            .rejects.toMatchObject({ code: 'unknown', retryable: false });
        expect(fs.readFileSync(file, 'utf8')).toBe('');
    });

    test('a global CAS competitor wins without partial local publication', async () => {
        card('b', 'Bob', '{{incvar::count}}{{incglobalvar::count}}'); const hold = suspend();
        pending = reload(); await hold.entered;
        configure(settings => { settings.extension_settings.variables.global.count = 90; });
        hold.release(); await expect(pending).rejects.toMatchObject({ code: 'conflict' });
        expect(fs.readFileSync(file, 'utf8')).toBe('');
        expect(readSettings(directories).extension_settings.variables.global.count).toBe(90);
    });

    test('reports unknown once on transcript failure after global effects without automatic replay', async () => {
        card('b', 'Bob', '{{incglobalvar::count}}'); const rename = fs.renameSync; let attempts = 0;
        jest.spyOn(fs, 'renameSync').mockImplementation((source, destination) => {
            if (destination === file) { attempts++; throw Object.assign(new Error('Publication failed'), { code: 'EIO' }); }
            return rename(source, destination);
        });
        await expect(reload()).rejects.toMatchObject({ code: 'unknown', retryable: false, message: expect.stringContaining('Do not automatically retry') });
        expect(attempts).toBe(1); expect(fs.readFileSync(file, 'utf8')).toBe('');
        expect(readSettings(directories).extension_settings.variables.global.count).toBe(1);
    });
});

describe('trusted selection-hook macro CAS acknowledgments', () => {
    test('awaited later hooks consume staged native greeting effects while receipts remain durable disk deltas', async () => {
        descriptor.members = ['a.png', 'b.png']; fs.writeFileSync(groupFile, JSON.stringify(descriptor));
        card('a', 'Alice', '{{setvar::staged::A}}{{setvar::untouched::local}}{{setglobalvar::staged::A}}{{setglobalvar::untouched::global}}Alice');
        card('b', 'Bob', 'Replaced by the staged hook');
        const diskGlobals = { count: 0, keep: 'global' }, events = [];
        const result = await reload(selection(), () => {}, async (event, args, staged) => {
            events.push([event, args[0].character.name]);
            await Promise.resolve();
            expect(fs.readFileSync(file, 'utf8')).toBe('');
            expect(readSettings(directories).extension_settings.variables.global).toEqual(diskGlobals);
            expect(staged.metadata.integrity).toEqual(expect.any(String));
            if (args[0].character.name === 'Alice') {
                expect(staged.metadata.variables).toBeUndefined();
                expect(staged.globals).toEqual(diskGlobals);
                return;
            }
            expect(staged.metadata.variables).toEqual({ staged: 'A', untouched: 'local' });
            expect(staged.globals).toEqual({ ...diskGlobals, staged: 'A', untouched: 'global' });
            const local = `${staged.metadata.variables.staged}:local`, global = `${staged.globals.staged}:global`;
            args[0].output = `${staged.metadata.variables.staged}/${staged.globals.staged}/{{getvar::hook}}/{{getglobalvar::hook}}/{{getvar::untouched}}/{{getglobalvar::untouched}}`;
            const receipt = hookCommit({ metadata: { variables: { hook: local } }, globals: { ...diskGlobals, hook: global } });
            expect(receipt.before).toEqual({ metadata: {}, globals: diskGlobals });
            expect(receipt.after).toEqual({ metadata: { variables: { hook: local } }, globals: { ...diskGlobals, hook: global } });
            expect(stored()).toEqual([{ chat_metadata: receipt.after.metadata }]);
            return receipt;
        });
        expect(events).toEqual([['character_first_message_selected', 'Alice'], ['character_first_message_selected', 'Bob']]);
        expect(result.messages.map(message => message.mes)).toEqual(['Alice', 'A/A/A:local/A:global/local/global']);
        expect(result.metadata).toEqual({ integrity: expect.any(String), variables: { staged: 'A', untouched: 'local', hook: 'A:local' } });
        expect(readSettings(directories).extension_settings.variables.global).toEqual({ ...diskGlobals, staged: 'A', untouched: 'global', hook: 'A:global' });
        expect(stored()).toEqual([{ user_name: 'unused', character_name: 'unused', chat_metadata: result.metadata }, ...result.messages]);
        expect(result.chatRevision).toBe(digest(fs.readFileSync(file)));
    });

    test('merges only touched hook keys into staged earlier greetings and advances exact disk CAS baselines', async () => {
        card('b', 'Bob', '{{setvar::staged::B}}{{setglobalvar::staged::B}}Bob');
        card('a', 'Alice', '{{getvar::staged}}/{{getvar::hook}}/{{getglobalvar::staged}}/{{getglobalvar::hook}}');
        const result = await reload(selection(), () => {}, async (_event, args) => {
            if (args[0].character.name === 'Alice') return hookCommit({ metadata: { variables: { hook: 'H' } }, globals: { count: 0, keep: 'global', hook: 'H' } });
        });
        expect(result.messages.map(message => message.mes)).toEqual(['Bob', 'B/H/B/H']);
        expect(result.metadata).toMatchObject({ integrity: expect.any(String), variables: { staged: 'B', hook: 'H' } });
        expect(readSettings(directories).extension_settings.variables.global).toEqual({ count: 0, keep: 'global', hook: 'H', staged: 'B' });
        expect(stored()[0].chat_metadata).toEqual(result.metadata);
    });

    test('accepts an acknowledged same-value local save and preserves staged local values', async () => {
        card('b', 'Bob', '{{setvar::staged::B}}Bob');
        card('a', 'Alice', '{{getvar::staged}}');
        const result = await reload(selection(), () => {}, async (_event, args) => {
            return hookCommit({ metadata: {} });
        });
        expect(result.messages.map(message => message.mes)).toEqual(['Bob', 'B']);
        expect(result.metadata.variables).toEqual({ staged: 'B' });
    });

    test('acknowledged hook key deletions override staged keys without discarding untouched staged values', async () => {
        card('b', 'Bob', '{{setvar::drop::staged}}{{setvar::keep::B}}{{setglobalvar::drop::staged}}{{setglobalvar::other::B}}Bob');
        card('a', 'Alice', '{{getvar::keep}}/{{getglobalvar::other}}');
        const result = await reload(selection(), () => {}, async (_event, args) => {
            if (args[0].character.name === 'Bob') return hookCommit({ metadata: { variables: { drop: 'disk' } },
                globals: { count: 0, keep: 'global', drop: 'disk' } });
            return hookCommit({ metadata: { variables: {} }, globals: { count: 0, keep: 'global' } });
        });
        expect(result.messages.map(message => message.mes)).toEqual(['Bob', 'B/B']);
        expect(result.metadata.variables).toEqual({ keep: 'B' });
        expect(readSettings(directories).extension_settings.variables.global).toEqual({ count: 0, keep: 'global', other: 'B' });
    });

    test('a globals-only acknowledged hook does not require or authorize a transcript header save', async () => {
        card('b', 'Bob', '{{getglobalvar::hook}}');
        const result = await reload(selection(), () => {}, async (_event, args) => {
            if (args[0].character.name === 'Bob') return hookCommit({ globals: { count: 0, keep: 'global', hook: 'G' }, metadataSaved: false });
        });
        expect(result.messages[0].mes).toBe('G');
        expect(result.metadata.integrity).toEqual(expect.any(String));
    });

    test.each(['wrong before', 'unrelated metadata', 'wrong saved transcript', 'wrong globals'])('rejects a %s acknowledgment instead of adopting arbitrary disk state', async fault => {
        const before = fs.readFileSync(file);
        await expect(reload(selection(), () => {}, async () => {
            const receipt = hookCommit({ metadata: { variables: { hook: 1 } } });
            if (fault === 'wrong before') receipt.before.metadata = { forged: true };
            if (fault === 'unrelated metadata') { receipt.after.metadata.tainted = true; writeChat(file, [{ chat_metadata: receipt.after.metadata }]); }
            if (fault === 'wrong saved transcript') writeChat(file, [{ chat_metadata: receipt.after.metadata }, { mes: 'Unexpected turn' }]);
            if (fault === 'wrong globals') receipt.after.globals = { forged: true };
            return receipt;
        })).rejects.toMatchObject({ code: 'unknown', retryable: false });
        expect(readSettings(directories).extension_settings.variables.global.count).toBe(0);
        expect(fs.readFileSync(file)).not.toEqual(before); // The actual hook save is not rolled back.
    });
});
