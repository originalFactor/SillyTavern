import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, test } from '@jest/globals';
import { USER_DIRECTORY_TEMPLATE } from '../dist/src/constants.js';
import { saveCharacter } from '../dist/src/headless/character-management.js';
import { writeSettings, readSettings, createChat, listCharactersSync } from '../dist/src/headless/session.js';
import { createNativeRawCharacterApi } from '../dist/src/headless/tavern-helper-raw-character.js';
import { createNativeResourceApi } from '../dist/src/headless/tavern-helper-resource-api.js';

const roots = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });
async function fixture() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'native-raw-character-')); roots.push(root);
    const directories = Object.fromEntries(Object.entries(USER_DIRECTORY_TEMPLATE).map(([key, value]) => [key, path.join(root, value)]));
    for (const directory of Object.values(directories)) fs.mkdirSync(directory, { recursive: true });
    writeSettings(directories, { username: 'Reader', main_api: 'openai', extension_settings: {} });
    const session = { handle: 'raw-character-owner', directories, settings: readSettings(directories), userName: 'Reader', extensionSettings: {} };
    await saveCharacter(session, { characterId: 'alice', card: { spec: 'chara_card_v2', data: { name: 'Alice', description: 'Original', character_book: { name: 'Embedded', entries: [] }, extensions: { world: 'Linked', regex_scripts: [{ id: 'opaque-rule', findRegex: 'word', future: 1 }] } } } });
    let active = true;
    let selection = { characterId: 'alice', chatId: 'main' };
    const host = { session: () => session, selection: () => selection, assertActive() { if (!active) throw Error('owner lost'); }, emit: async () => {}, diagnostic() {}, applyMacroLike: text => text };
    return { session, directories, host, ...createNativeRawCharacterApi(host), select(value) { selection = value; }, stop() { active = false; } };
}

test('raw wrappers share caller-owned card references without granting regex execution or persistence', async () => {
    const f = await fixture();
    const found = f.RawCharacter.find({ name: 'current' });
    expect(found).toMatchObject({ name: 'Alice', avatar: 'alice.png', data: { description: 'Original' } });
    const file = path.join(f.directories.characters, 'alice.png');
    const before = fs.readFileSync(file);
    const settingsBefore = readSettings(f.directories);
    const current = new f.RawCharacter(found);
    found.data.description = 'Only the lookup result';
    expect(current.getCardData()).toBe(found);
    expect(current.getCardData().data.description).toBe('Only the lookup result');
    expect(current.getAvatarId()).toBe('alice.png');
    expect(current.getWorldName()).toBe('Linked');
    expect(current.getRegexScripts()).toBe(found.data.extensions.regex_scripts);
    expect(current.getCharacterBook()).toBe(found.data.character_book);
    current.getCardData().data.description = 'Local wrapper edit';
    current.getRegexScripts()[0].future = 9;
    current.getCharacterBook().entries.push({ id: 7, content: 'Local book edit' });
    expect(found.data.description).toBe('Local wrapper edit');
    expect(found.data.extensions.regex_scripts[0].future).toBe(9);
    expect(found.data.character_book.entries).toEqual([{ id: 7, content: 'Local book edit' }]);
    expect(fs.readFileSync(file).equals(before)).toBe(true);
    expect(readSettings(f.directories)).toEqual(settingsBefore);
    expect(f.RawCharacter.find({ name: 'ALICE.png' })).toMatchObject({ avatar: 'alice.png', data: { description: 'Original' } });
    expect(f.RawCharacter.find({ name: 'Missing' })).toBeNull();
    const index = f.RawCharacter.findIndex('current');
    expect(index).toBe(f.RawCharacter.findIndex('Alice'));
    expect(f.RawCharacter.findIndex('Missing')).toBe(-1);
    expect(f.RawCharacter.find({ name: '' })).toBeNull();
    expect(f.RawCharacter.findIndex('')).toBe(-1);
    expect(f.RawCharacter.find({ name: 'CURRENT' })).toBeNull();
    expect(f.RawCharacter.findIndex('CURRENT')).toBe(-1);
    await saveCharacter(f.session, { characterId: 'literal-current', card: { spec: 'chara_card_v2', data: { name: 'CURRENT' } } });
    expect(f.RawCharacter.find({ name: 'CURRENT' })).toMatchObject({ avatar: 'literal-current.png' });
    expect(f.RawCharacter.findIndex('CURRENT')).toBe(f.RawCharacter.findIndex('literal-current.png'));
    expect(f.RawCharacter.find({ name: 'current' }).avatar).toBe('alice.png');
    f.select({});
    expect(f.RawCharacter.findIndex('current')).toBe(-1);
    expect(f.RawCharacter.find()).toBeNull();
});

test.each(['chara_card_v2', 'chara_card_v3'])('raw lookups mirror nested %s fields without changing stored cards', async spec => {
    const f = await fixture();
    const fields = { description: 'Nested description', personality: 'Nested personality', scenario: 'Nested scenario', first_mes: 'Nested greeting', mes_example: 'Nested examples' };
    await saveCharacter(f.session, { characterId: 'nested', card: { spec, spec_version: spec === 'chara_card_v3' ? '3.0' : '2.0', description: 'Stale V1 description', data: { name: 'Nested', ...fields, future: { retained: true } } } });
    const file = path.join(f.directories.characters, 'nested.png'), before = fs.readFileSync(file);
    for (const card of [f.RawCharacter.find({ name: 'Nested' }), f.getCharData('nested.png')]) {
        expect(card).toMatchObject({ ...fields, data: { ...fields, future: { retained: true } } });
        card.description = 'Unsaved'; card.data.first_mes = 'Unsaved';
    }
    expect(f.getCharData('Nested')).toMatchObject(fields);
    expect(fs.readFileSync(file)).toEqual(before);
});

test('raw lookups expose V1 description and greeting from Helper-created cards', async () => {
    const f = await fixture();
    const api = createNativeResourceApi(f.host);
    expect(await api.createCharacter('Created', { description: 'Created description', first_messages: ['Created greeting', 'Alternate'] })).toBe(true);
    for (const card of [f.RawCharacter.find({ name: 'Created' }), api.getCharData('Created')]) {
        expect(card).toMatchObject({ name: 'Created', description: 'Created description', first_mes: 'Created greeting', personality: '', scenario: '', mes_example: '', data: { alternate_greetings: ['Alternate'] } });
    }
});

test('raw wrappers observe replaced fields and keep frozen caller data unchanged', async () => {
    const f = await fixture();
    const input = { avatar: 'before.png', data: { extensions: { world: 'Before', regex_scripts: [] }, character_book: { name: 'Before' } } };
    const current = new f.RawCharacter(input);
    input.avatar = 'after.png';
    input.data = { extensions: { world: 'After', regex_scripts: [{ id: 'after' }] }, character_book: { name: 'After' } };
    expect(current.getAvatarId()).toBe('after.png');
    expect(current.getWorldName()).toBe('After');
    expect(current.getRegexScripts()).toBe(input.data.extensions.regex_scripts);
    expect(current.getCharacterBook()).toBe(input.data.character_book);
    const frozen = Object.freeze({ data: Object.freeze({ extensions: Object.freeze({ regex_scripts: Object.freeze([]) }) }) });
    const wrapped = new f.RawCharacter(frozen);
    expect(wrapped.getCardData()).toBe(frozen);
    expect(wrapped.getRegexScripts()).toBe(frozen.data.extensions.regex_scripts);
    for (const missing of [undefined, null, false, 0, '']) {
        const empty = new f.RawCharacter({ avatar: missing, data: missing });
        expect(empty.getAvatarId()).toBe('');
        expect(empty.getRegexScripts()).toEqual([]);
        expect(empty.getCharacterBook()).toBeNull();
        expect(empty.getWorldName()).toBe('');
    }
    f.stop();
    for (const method of ['getCardData', 'getAvatarId', 'getRegexScripts', 'getCharacterBook', 'getWorldName']) {
        expect(() => current[method]()).toThrow('owner lost');
    }
});

test('raw lookup uses the first case-insensitive name or full-avatar match without ID priority or aliases', async () => {
    const f = await fixture();
    for (const [id, name] of [['aaa', 'ZED.PNG'], ['bbb', 'Shared'], ['ccc', 'Shared'], ['zed', 'Zed']]) {
        await saveCharacter(f.session, { characterId: id, card: { spec: 'chara_card_v2', data: { name } } });
    }
    const catalog = listCharactersSync(f.session);
    for (const [name, avatar] of [['zed.png', 'aaa.png'], ['SHARED', 'bbb.png'], ['Zed', 'zed.png'], ['CCC.PNG', 'ccc.png']]) {
        const found = f.RawCharacter.find({ name });
        expect(found.avatar).toBe(avatar);
        expect(f.RawCharacter.findIndex(name)).toBe(catalog.findIndex(item => item.avatar === avatar));
        expect(f.getCharData(name).avatar).toBe(avatar);
    }
    expect(f.RawCharacter.find({ name: 'ccc' })).toBeNull();
    expect(f.RawCharacter.findIndex('ccc')).toBe(-1);
    expect(f.getCharData('ccc')).toBeNull();
    for (const name of [undefined, null, false, 0, '']) expect(f.getCharData(name).avatar).toBe('alice.png');
    const detached = f.getCharData(); detached.data.description = 'Unsaved';
    expect(f.getCharData().data.description).toBe('Original');
    f.select({ groupId: 'idle', chatId: 'group-chat' });
    expect(f.getCharData()).toBeNull();
    expect(f.RawCharacter.findIndex('current')).toBe(-1);
    expect(f.getCharData('shared').avatar).toBe('bbb.png');
    f.stop();
    expect(() => f.getCharData()).toThrow("获取 'current' 角色卡数据失败: owner lost");
});

test.each([null, false, 0, ''])('raw wrapper applies source falsey defaults for %p without coercing truthy fields', async value => {
    const f = await fixture();
    const empty = new f.RawCharacter({ avatar: value, data: { extensions: { regex_scripts: value, world: value }, character_book: value } });
    expect(empty.getAvatarId()).toBe('');
    expect(empty.getRegexScripts()).toEqual([]);
    expect(empty.getCharacterBook()).toBeNull();
    expect(empty.getWorldName()).toBe('');
    const input = { avatar: { opaque: true }, data: { extensions: { regex_scripts: { opaque: true }, world: 7 }, character_book: { opaque: ['preserved'] } } };
    const raw = new f.RawCharacter(input);
    expect(raw.getAvatarId()).toBe(input.avatar);
    expect(raw.getRegexScripts()).toBe(input.data.extensions.regex_scripts);
    expect(raw.getWorldName()).toBe(7);
    const book = raw.getCharacterBook(); book.opaque.push('unsaved');
    expect(raw.getCharacterBook()).toBe(book);
    expect(input.data.character_book.opaque).toEqual(['preserved', 'unsaved']);
    f.stop();
    expect(() => raw.getWorldName()).toThrow('owner lost');
});

test.each(['owner', 'selection'])('raw card reads recheck %s after obtaining the card', async reason => {
    const f = await fixture(), assertActive = f.host.assertActive;
    let checks = 0;
    f.host.assertActive = () => {
        if (++checks === 3) {
            if (reason === 'owner') f.stop();
            else f.select({ characterId: 'replacement', chatId: 'main' });
        }
        assertActive();
    };
    expect(() => f.getCharData()).toThrow(reason === 'owner' ? 'owner lost' : 'selected character changed');
});

test('raw character history delegates to the strict source first-row projection', async () => {
    const f = await fixture();
    createChat(f.session, 'alice', 'main', 'Greeting', 'Alice');
    expect(await f.RawCharacter.getChatsFromFiles({ main: { file_name: 'main.jsonl', avatar_url: 'alice.png' } })).toMatchObject({ 'main.jsonl': [{ name: 'Alice', mes: 'Greeting' }] });
    expect(await f.RawCharacter.getChatsFromFiles()).toEqual({});
    fs.appendFileSync(path.join(f.directories.chats, 'alice', 'main.jsonl'), '{invalid\n');
    await expect(f.RawCharacter.getChatsFromFiles([{ file_name: 'main.jsonl', avatar_url: 'alice.png' }])).rejects.toMatchObject({ status: 422, code: 'storage' });
});

test.each([false, true])('raw character history shifts a headerless file without inheriting group selection; group=%s', async group => {
    const f = await fixture();
    createChat(f.session, 'alice', 'main', 'Greeting', 'Alice');
    const file = path.join(f.directories.chats, 'alice', 'main.jsonl');
    const messages = [{ mes: 'Source drops this first row' }, { mes: 'Retained', opaque: { keep: true } }];
    fs.writeFileSync(file, messages.map(row => JSON.stringify(row)).join('\n'));
    if (group) f.select({ groupId: 'unrelated', chatId: 'not-this-file' });
    const before = fs.readFileSync(file);
    expect(await f.RawCharacter.getChatsFromFiles([{ file_name: 'main.jsonl', avatar_url: 'alice.png' }])).toEqual({ 'main.jsonl': messages.slice(1) });
    expect(fs.readFileSync(file)).toEqual(before);
});

test('stopped owners and unknown lookup fields cannot access a live native character', async () => {
    const f = await fixture();
    expect(() => f.RawCharacter.find({ name: 'Alice', path: 'ignored' })).toThrow('Unknown raw character lookup field.');
    expect(() => f.RawCharacter.find({ name: null })).toThrow('Character name must be text.');
    expect(() => f.RawCharacter.findIndex(null)).toThrow('Character name must be text.');
    const snapshot = f.RawCharacter.find({ name: 'Alice' });
    f.stop();
    expect(snapshot.data.description).toBe('Original');
    expect(() => f.RawCharacter.find({ name: 'Alice' })).toThrow('owner lost');
    expect(() => f.RawCharacter.findIndex('current')).toThrow('owner lost');
});
