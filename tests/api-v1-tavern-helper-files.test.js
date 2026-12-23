import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { File } from 'node:buffer';
import { webcrypto } from 'node:crypto';
import { runInNewContext } from 'node:vm';
import { parseHTML } from 'linkedom';
import Handlebars from 'handlebars';
import { JSDOM } from 'jsdom';
import createDOMPurify from 'dompurify';
import readability from '@mozilla/readability';
import * as fflate from 'fflate';
import { afterEach, describe, expect, jest, test } from '@jest/globals';
import { USER_DIRECTORY_TEMPLATE } from '../dist/src/constants.js';
import { exportCharacter, importCharacter } from '../dist/src/headless/character-management.js';
import { clearGenerations, createGeneration } from '../dist/src/headless/generation-store.js';
import { readCharacterChatSnapshot } from '../dist/src/headless/chat-snapshot.js';
import { importNativeChat, prepareNativeChatImport } from '../dist/src/headless/chat-import.js';
import { createChat, readCharacter, readSettings, writeSettings } from '../dist/src/headless/session.js';
import { createNativeFileApi, readSourceFile, writeSourceFile, writeSourceMedia, removeSourceFile, resolveSourceQuietFilePrefixes } from '../dist/src/headless/tavern-helper-files.js';
import { sourceAttachmentFiles, uploadSourceTextAttachments } from '../dist/src/headless/source-text-attachments.js';
import { SourceImageJimp } from '../dist/src/headless/source-image-codecs.js';
import sanitize from 'sanitize-filename';
import { installServerExtensionHost } from '../dist/src/headless/extension-host.js';
import { installExtensionScript } from '../dist/src/headless/extension-runtime/script.js';
import { installExtensionRuntime } from '../dist/src/headless/extension-runtime/core.js';
import { extractSourceEpub } from '../dist/src/headless/source-epub.js';
import { extractSourcePdf } from '../dist/src/headless/source-pdf.js';
import { createSourcePdfFixture } from './helpers/source-pdf-fixture.js';

const temporaryRoots = [];
const htmlWindows = [];
afterEach(() => {
    clearGenerations();
    for (const window of htmlWindows.splice(0)) window.close();
    for (const root of temporaryRoots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
    jest.restoreAllMocks();
});

function fixture(handle = 'native-helper-files-test') {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'native-helper-files-'));
    temporaryRoots.push(root);
    const directories = Object.fromEntries(Object.entries(USER_DIRECTORY_TEMPLATE).map(([key, value]) => [key, path.join(root, value)]));
    for (const directory of Object.values(directories)) fs.mkdirSync(directory, { recursive: true });
    writeSettings(directories, {
        username: 'Test user', user_avatar: '',
        power_user: { personas: {}, persona_descriptions: {}, default_persona: null },
        extension_settings: { regex: [], character_allowed_regex: [], preset_allowed_regex: {} },
        world_info_settings: { world_info: { globalSelect: [], charLore: [] } },
    });
    const settings = readSettings(directories);
    const session = { handle, directories, settings, extensionSettings: settings.extension_settings, userName: 'Test user', characterAvatar: '' };
    let active = true;
    let selection = { characterId: 'alice', chatId: 'main' };
    const applyMacroLike = jest.fn((text, context) => `${text}:${context.role}`);
    const host = {
        session: () => session,
        selection: () => selection,
        assertActive: () => { if (!active) throw new Error('owner lost'); },
        emit: async () => {},
        applyMacroLike,
        diagnostic: () => {},
    };
    return {
        root, directories, session, host, applyMacroLike,
        api: createNativeFileApi(host),
        select(value) { selection = value; },
        loseOwner() { active = false; },
        restoreOwner() { active = true; },
    };
}

function envelope(fileName, text, mimeType = 'application/octet-stream', extra = {}) {
    const bytes = Buffer.from(text);
    return { fileName, mimeType, dataBase64: bytes.toString('base64'), byteLength: bytes.length, ...extra };
}

const card = {
    spec: 'chara_card_v2',
    data: {
        name: 'Alice', description: 'Imported without execution', first_mes: 'Hello',
        extensions: { tavern_helper: { scripts: [{ name: 'not executed' }], opaque: { retained: true } } },
    },
};
const seedCharacter = (session, characterId = 'alice') => importCharacter(session, {
    characterId, format: 'json', dataBase64: Buffer.from(JSON.stringify(card)).toString('base64'),
});
const chatText = rows => rows.map(row => JSON.stringify(row)).join('\n');
const chatRows = [
    { chat_metadata: { topic: 'opaque import', extra: { keep: true } } },
    { name: 'Alice', is_user: false, mes: '{{user}} remains literal', swipes: ['first', 'second'], swipe_id: 1, extra: { opaque: ['untouched'] } },
    { extension_row: { value: 7 }, other: 'preserved' },
];

describe('native owned files and raw imports', () => {
    test('returns source strings and real byte-backed Responses, replaces by filename and preserves old data', async () => {
        const f = fixture();
        const unknownFile = path.join(f.directories.files, 'legacy-opaque.bin');
        const oldContainer = path.join(f.directories.files, 'memo.native-file');
        fs.writeFileSync(unknownFile, Buffer.from([1, 2, 3]));
        fs.mkdirSync(oldContainer);
        fs.writeFileSync(path.join(oldContainer, 'document.json'), '{old opaque data');

        await expect(f.api.uploadTavernFile('empty.dat', '')).resolves.toBe('empty.dat');
        const empty = await f.api.getTavernFile('empty.dat');
        expect(empty).toBeInstanceOf(Response);
        expect(empty.ok).toBe(true);
        expect(empty.status).toBe(200);
        expect(empty.statusText).toBe('OK');
        expect(empty.headers).toBeInstanceOf(Headers);
        expect(empty.headers.get('content-length')).toBe('0');
        expect(empty.headers.get('content-type')).toBe('application/octet-stream');
        await expect(empty.clone().text()).resolves.toBe('');
        expect((await empty.arrayBuffer()).byteLength).toBe(0);
        expect(fs.readFileSync(path.join(f.directories.files, 'empty.dat'))).toEqual(Buffer.alloc(0));

        await expect(f.api.uploadTavernFile('memo.txt', Buffer.from('hello 😀').toString('base64'))).resolves.toBe('memo.txt');
        const response = await f.api.getTavernFile('/user/files/memo.txt');
        expect(response.headers.get('content-type')).toBe('text/plain');
        await expect(response.clone().text()).resolves.toBe('hello 😀');
        expect(Buffer.from(await response.arrayBuffer())).toEqual(Buffer.from('hello 😀'));
        expect(response.bodyUsed).toBe(true);
        await expect(response.text()).rejects.toThrow();
        await f.api.uploadTavernFile('memo.txt', Buffer.from('replacement').toString('base64'));
        expect(fs.readFileSync(path.join(f.directories.files, 'memo.txt'), 'utf8')).toBe('replacement');
        await expect(f.api.deleteTavernFile('memo.txt')).resolves.toBe(true);
        await expect(f.api.deleteTavernFile('memo.txt')).resolves.toBe(false);
        const missing = await f.api.getTavernFile('memo.txt');
        expect(missing.status).toBe(404);
        expect(missing.ok).toBe(false);
        await expect(missing.text()).resolves.toBe('');
        await expect(f.api.getTavernFile('https://example.invalid/file.txt')).rejects.toMatchObject({ status: 400, code: 'validation' });
        expect(fs.readFileSync(unknownFile)).toEqual(Buffer.from([1, 2, 3]));
        expect(fs.readFileSync(path.join(oldContainer, 'document.json'), 'utf8')).toBe('{old opaque data');
        await expect(f.api.uploadTavernFile('memo.native-file', '')).rejects.toThrow(/regular file/i);
        await expect(f.api.deleteTavernFile('memo.native-file')).rejects.toThrow(/regular file/i);
    });

    test('reads binary files and owned encoded URLs once while bare names remain literal', async () => {
        const f = fixture();
        const bytes = Buffer.from([0, 0xff, 0xc0, 0x80, 13, 10]);
        const name = '文件 😀.bin';
        await expect(f.api.uploadTavernFile(name, bytes.toString('base64'))).resolves.toBe(name);
        for (const prefix of ['/user/files/', 'user/files/', '/users/files/', 'users/files/']) {
            const response = await f.api.getTavernFile(prefix + encodeURIComponent(name));
            expect(Buffer.from(await response.clone().arrayBuffer())).toEqual(bytes);
            expect(await response.text()).toBe(bytes.toString('utf8'));
        }
        await f.api.uploadTavernFile('%61.bin', bytes.toString('base64'));
        expect(readSourceFile(f.session, '%61.bin')).toMatchObject({ fileName: '%61.bin', dataBase64: bytes.toString('base64'), byteLength: bytes.length });
        expect(readSourceFile(f.session, '/user/files/%2561.bin').fileName).toBe('%61.bin');
        expect(readSourceFile(f.session, '/user/files/%61.bin')).toBeNull();
        expect(writeSourceFile(f.session, 'raw.bin', bytes.toString('base64'), f.host.assertActive)).toBe('raw.bin');
        expect(removeSourceFile(f.session, 'raw.bin', f.host.assertActive)).toBe(true);
        expect(removeSourceFile(f.session, 'raw.bin', f.host.assertActive)).toBe(false);
    });

    test('keeps read and upload bounds while deleting large owned files and rejecting invalid inputs', async () => {
        const f = fixture();
        for (const name of ['', '.', '..', '../settings', 'CON', 'aux.txt', 'COM¹.txt', 'CONIN$.txt', 'CON .txt', 'trailing.', 'trailing ', 'alternate:stream', 'slash\\name', 'a#hash', 'a?query', 'a\u0000b', 'a\ud800b', 'é'.repeat(128), null, 7, {}]) {
            await expect(f.api.uploadTavernFile(name, '')).rejects.toThrow(/File name/);
            await expect(f.api.getTavernFile(name)).rejects.toThrow(/File name/);
            await expect(f.api.deleteTavernFile(name)).rejects.toThrow(/File name/);
        }
        for (const url of ['https://example.invalid/file', '//host/user/files/a', 'data:text/plain,a', 'blob:a', '/other/a', '/user/files/nested/a', '/user/files/%2e%2e%2fa', '/user/files/%5csecret', '/user/files/%', '/user/files/a?x', '/user/files/a#x']) {
            await expect(f.api.getTavernFile(url)).rejects.toThrow(/File name|File URL/);
        }
        for (const data of ['Zh==', 'Zg', 'Zg==\n', 'Zg===', '=g==', '!!!!', null, 7, envelope('x.bin', 'f')]) {
            await expect(f.api.uploadTavernFile('invalid.bin', data)).rejects.toThrow(/canonical base64/);
        }
        expect(fs.readdirSync(f.directories.files)).toEqual([]);
        const maximum = Buffer.alloc(4 * 1024 * 1024);
        await f.api.uploadTavernFile('exact-limit.bin', maximum.toString('base64'));
        expect(Buffer.from(await (await f.api.getTavernFile('exact-limit.bin')).arrayBuffer()).equals(maximum)).toBe(true);
        await expect(f.api.uploadTavernFile('too-large.bin', Buffer.alloc(maximum.length + 1).toString('base64'))).rejects.toThrow(/4 MiB/);
        const oversized = path.join(f.directories.files, 'too-large.bin');
        const descriptor = fs.openSync(oversized, 'wx');
        fs.ftruncateSync(descriptor, maximum.length + 1); fs.closeSync(descriptor);
        await expect(f.api.getTavernFile('too-large.bin')).rejects.toThrow(/4 MiB/);
        await expect(f.api.deleteTavernFile('too-large.bin')).resolves.toBe(true);
        expect(fs.existsSync(oversized)).toBe(false);
        await expect(f.api.deleteTavernFile('too-large.bin')).resolves.toBe(false);
        const outside = path.join(f.root, 'outside.bin'); fs.writeFileSync(outside, 'Foreign bytes');
        await expect(f.api.deleteTavernFile({ directory: f.root, file: outside })).rejects.toThrow(/File name/);
        expect(fs.readFileSync(outside, 'utf8')).toBe('Foreign bytes');
    });

    test('refuses symlink and nonregular targets and unsafe directory chains without changing foreign bytes', async () => {
        const f = fixture();
        const outside = path.join(f.root, 'outside.bin');
        fs.writeFileSync(outside, 'not owned content');
        fs.symlinkSync(outside, path.join(f.directories.files, 'linked.bin'), 'file');
        fs.mkdirSync(path.join(f.directories.files, 'directory.bin'));
        for (const name of ['linked.bin', 'directory.bin']) {
            await expect(f.api.getTavernFile(name)).rejects.toThrow(/regular file/);
            await expect(f.api.uploadTavernFile(name, '')).rejects.toThrow(/regular file/);
            await expect(f.api.deleteTavernFile(name)).rejects.toThrow(/regular file/);
        }
        const original = `${f.directories.files}-original`;
        const external = path.join(f.root, 'external-files');
        fs.mkdirSync(external);
        fs.renameSync(f.directories.files, original);
        fs.symlinkSync(external, f.directories.files, 'junction');
        await expect(f.api.getTavernFile('missing')).rejects.toThrow(/directory|storage/i);
        await expect(f.api.uploadTavernFile('missing', '')).rejects.toThrow(/directory|storage/i);
        await expect(f.api.deleteTavernFile('missing')).rejects.toThrow(/directory|storage/i);
        expect(fs.readFileSync(outside, 'utf8')).toBe('not owned content');
        expect(fs.readdirSync(external)).toEqual([]);
    });

    test('isolates flat files by authenticated account and fences retired owners', async () => {
        const first = fixture('first-user');
        const second = fixture('second-user');
        await first.api.uploadTavernFile('same.txt', Buffer.from('first').toString('base64'));
        await second.api.uploadTavernFile('same.txt', Buffer.from('second').toString('base64'));
        await expect((await first.api.getTavernFile('same.txt')).text()).resolves.toBe('first');
        await expect((await second.api.getTavernFile('same.txt')).text()).resolves.toBe('second');
        first.loseOwner();
        await expect(first.api.getTavernFile('same.txt')).rejects.toThrow(/owner lost/);
        await expect(first.api.uploadTavernFile('same.txt', '')).rejects.toThrow(/owner lost/);
        await expect(first.api.deleteTavernFile('same.txt')).rejects.toThrow(/owner lost/);
        expect(fs.readFileSync(path.join(first.directories.files, 'same.txt'), 'utf8')).toBe('first');
        expect(() => readSourceFile({ ...first.session, directories: { ...first.directories, files: second.directories.files } }, 'same.txt')).toThrow(/storage/i);
    });

    test('imports and replaces source PNG Blobs, returns Responses and fences owner loss', async () => {
        const f = fixture();
        await seedCharacter(f.session, 'original');
        const png = await exportCharacter(f.session, 'original', 'png');
        const content = new Blob([Buffer.from(png.dataBase64, 'base64')]);
        const response = await f.api.importRawCharacter('png-card.png', content);
        expect(response).toBeInstanceOf(Response);
        expect(await response.json()).toEqual({ file_name: 'png-card' });
        expect((await readCharacter(f.session, 'png-card')).raw).toMatchObject({ spec: card.spec, data: card.data, fav: false });
        expect(await (await f.api.importRawCharacter('png-card', content)).json()).toEqual({ file_name: 'png-card' });
        expect(await f.api.importRawCharacter('json-disguised', new Blob([JSON.stringify(card)])).catch(error => error.code)).toBe('validation');
        await expect(f.api.importRawCharacter('envelope', envelope('card.png', 'not a Blob'))).rejects.toThrow(/Blob/);

        const unpublished = f.api.importRawCharacter('unpublished', content);
        f.loseOwner();
        await expect(unpublished).rejects.toThrow(/owner lost/);
        expect(fs.existsSync(path.join(f.directories.characters, 'unpublished.png'))).toBe(false);
    });

    test('source character Blob reads bypass caller properties and drain settings before publication', async () => {
        const f = fixture(); await seedCharacter(f.session, 'original');
        const png = await exportCharacter(f.session, 'original', 'png');
        const content = new Blob([Buffer.from(png.dataBase64, 'base64')]);
        Object.defineProperty(content, 'size', { get() { throw Error('untrusted size getter'); } });
        content.arrayBuffer = () => { throw Error('untrusted arrayBuffer override'); };
        f.host.flushSettings = jest.fn(async () => {});
        const response = await f.api.importRawCharacter('captured', content);
        expect(await response.json()).toEqual({ file_name: 'captured' });
        expect(f.host.flushSettings).toHaveBeenCalledTimes(1);
        await expect(f.api.importRawCharacter('forged', Object.create(Blob.prototype))).rejects.toThrow(/Blob/);
    });

    test.each(['character', 'group', 'chat', 'preset', 'session'])('source character import fences %s changes after Blob reading', async changed => {
        const f = fixture(); await seedCharacter(f.session, 'original');
        const png = await exportCharacter(f.session, 'original', 'png');
        const pending = f.api.importRawCharacter('unpublished', new Blob([Buffer.from(png.dataBase64, 'base64')]));
        if (changed === 'session') f.host.session = () => ({ ...f.session, directories: { ...f.directories, worlds: path.join(f.root, 'foreign-worlds') } });
        else f.select({ characterId: changed === 'character' ? 'other' : 'alice', chatId: changed === 'chat' ? 'other' : 'main', groupId: changed === 'group' ? 'group' : undefined, presetName: changed === 'preset' ? 'other' : undefined });
        await expect(pending).rejects.toThrow(/changed/);
        expect(fs.existsSync(path.join(f.directories.characters, 'unpublished.png'))).toBe(false);
    });

    test.each(['selected', 'group', 'different-avatar', 'no-chat'])('source import refreshes only the explicitly selected pristine character chat: %s', async kind => {
        const f = fixture(); await seedCharacter(f.session);
        createChat(f.session, 'alice', 'main', 'Original greeting', 'Alice');
        if (kind === 'group') f.select({ characterId: 'alice', groupId: 'group', chatId: 'main' });
        if (kind === 'no-chat') f.select({ characterId: 'alice' });
        const png = await exportCharacter(f.session, 'alice', 'png');
        await f.api.importRawCharacter(kind === 'different-avatar' ? 'other' : 'alice', new Blob([Buffer.from(png.dataBase64, 'base64')]));
        expect(readCharacterChatSnapshot(f.session, 'alice', 'main').messages[0].mes).toBe(kind === 'selected' ? 'Hello' : 'Original greeting');
        expect(f.session.settings.extension_settings.character_allowed_regex).toEqual([]);
    });

    test('imports opaque JSONL rows without running macros or modifying an existing chat', async () => {
        const f = fixture();
        await seedCharacter(f.session);
        const result = await f.api.importRawChat('archive.jsonl', chatText(chatRows));
        expect(result).toMatchObject({ characterId: 'alice', chatId: 'archive', fileName: 'archive.jsonl', messageCount: 2 });
        expect(readCharacterChatSnapshot(f.session, 'alice', 'archive').messages).toEqual(chatRows.slice(1));
        expect(readCharacterChatSnapshot(f.session, 'alice', 'archive').chatMetadata).toEqual(chatRows[0].chat_metadata);
        expect(f.applyMacroLike).not.toHaveBeenCalled();

        fs.mkdirSync(path.join(f.directories.chats, 'alice'), { recursive: true });
        const existing = path.join(f.directories.chats, 'alice', 'occupied.jsonl');
        fs.writeFileSync(existing, '{"chat_metadata":{}}\n{"mes":"keep me"}');
        const before = fs.readFileSync(existing);
        await expect(f.api.importRawChat('occupied', chatText(chatRows))).rejects.toThrow(/already exists/i);
        expect(fs.readFileSync(existing)).toEqual(before);
    });

    test('rejects corrupt, headerless, duplicate-header and admitted chat imports without changing files', async () => {
        const f = fixture();
        await seedCharacter(f.session);
        const chatDirectory = path.join(f.directories.chats, 'alice');
        fs.mkdirSync(chatDirectory, { recursive: true });
        const before = fs.readdirSync(chatDirectory).sort();
        const invalid = [
            ['corrupt', '{"chat_metadata":}\n'],
            ['headerless', '{"name":"Alice","mes":"first"}\n'],
            ['duplicate', '{"chat_metadata":{}}\n{"chat_metadata":{}}\n'],
        ];
        invalid.push(['message-header', '{"chat_metadata":{},"mes":"not a header"}']);
        invalid.push(['invalid-surrogate', '{"chat_metadata":{}}\n{"mes":"\ud800"}']);
        invalid.push(['not-object', '{"chat_metadata":{}}\n[]']);
        invalid.push(['too-many', '{"chat_metadata":{}}\n' + Array.from({ length: 10001 }, () => '{"mes":"message"}').join('\n')]);
        for (const [name, content] of invalid) {
            await expect(f.api.importRawChat(name, content)).rejects.toThrow();
            expect(fs.readdirSync(chatDirectory).sort()).toEqual(before);
        }

        createGeneration({
            handle: f.session.handle,
            clientRequestId: 'active-chat-import',
            characterId: 'alice',
            chatId: 'busy',
            type: 'normal',
            directories: f.directories,
            requestIdentity: { characterId: 'alice', chatId: 'busy', type: 'normal' },
        });
        await expect(f.api.importRawChat('busy', chatText(chatRows))).rejects.toThrow(/active generation|unresolved generation/i);
        expect(fs.readdirSync(chatDirectory).sort()).toEqual(before);
        clearGenerations();
        await expect(f.api.importRawChat('busy', chatText(chatRows))).rejects.toThrow(/active generation|unresolved generation/i);
        expect(fs.readdirSync(chatDirectory).sort()).toEqual(before);
    });

    test('preserves corrupt pre-existing targets and fences changed selection or owner', async () => {
        const f = fixture();
        await seedCharacter(f.session);
        const directory = path.join(f.directories.chats, 'alice');
        fs.mkdirSync(directory, { recursive: true });
        const existing = path.join(directory, 'corrupt-existing.jsonl');
        fs.writeFileSync(existing, '{ unreadable existing data');
        const original = fs.readFileSync(existing);
        await expect(f.api.importRawChat('corrupt-existing', chatText(chatRows))).rejects.toThrow(/already exists/i);
        expect(fs.readFileSync(existing)).toEqual(original);

        const selectionLost = f.api.importRawChat('selection-lost', chatText(chatRows));
        f.select({ characterId: 'another', chatId: 'main' });
        await expect(selectionLost).rejects.toThrow(/selected conversation changed/i);
        expect(fs.existsSync(path.join(directory, 'selection-lost.jsonl'))).toBe(false);
        f.select({ characterId: 'alice', chatId: 'main' });

        const ownerLost = f.api.importRawChat('owner-lost', chatText(chatRows));
        f.loseOwner();
        await expect(ownerLost).rejects.toThrow(/owner lost/i);
        expect(fs.existsSync(path.join(directory, 'owner-lost.jsonl'))).toBe(false);
    });

    test('effect-free chat preparation preserves native result metadata and publishes only once', async () => {
        const f = fixture();
        await seedCharacter(f.session);
        const directory = path.join(f.directories.chats, 'alice');
        const prepared = await prepareNativeChatImport(f.session, 'alice', { chatId: 'prepared.JSONL', content: chatText(chatRows) });
        expect(fs.existsSync(directory)).toBe(false);
        prepared.assertCurrent(); expect(fs.existsSync(directory)).toBe(false);
        const result = prepared.publish();
        expect(result).toEqual({ characterId: 'alice', chatId: 'prepared', fileName: 'prepared.jsonl', revision: expect.stringMatching(/^[a-f0-9]{64}$/), messageCount: 2 });
        expect(fs.readFileSync(path.join(directory, 'prepared.jsonl'), 'utf8')).toBe(chatText(chatRows));
        expect(() => prepared.publish()).toThrow(/already been published or attempted/i);
        expect(f.applyMacroLike).not.toHaveBeenCalled();
    });

    test.each(['character', 'owner', 'target', 'admission'])('fences %s changes after native async preparation without creating directories', async kind => {
        const f = fixture();
        await seedCharacter(f.session);
        const directory = path.join(f.directories.chats, 'alice'), target = path.join(directory, 'prepared.jsonl');
        const prepared = await prepareNativeChatImport(f.session, 'alice', { chatId: 'prepared', content: chatText(chatRows) }, f.host.assertActive);
        if (kind === 'character') fs.appendFileSync(path.join(f.directories.characters, 'alice.png'), ' ');
        if (kind === 'owner') f.loseOwner();
        if (kind === 'target') { fs.mkdirSync(directory); fs.writeFileSync(target, 'Foreign bytes'); }
        if (kind === 'admission') createGeneration({ handle: f.session.handle, directories: f.directories, clientRequestId: 'prepared-import-busy', characterId: 'alice', chatId: 'prepared', type: 'normal' });
        expect(() => prepared.publish()).toThrow();
        if (kind === 'target') expect(fs.readFileSync(target, 'utf8')).toBe('Foreign bytes');
        else expect(fs.existsSync(directory)).toBe(false);
    });

    test('native wrapper accepts the exact UTF-8 byte limit and rejects an extra byte without publication', async () => {
        const f = fixture();
        await seedCharacter(f.session);
        const prefix = '{"chat_metadata":{}}\n{"mes":"', suffix = '"}';
        const content = prefix + 'x'.repeat(8 * 1024 * 1024 - Buffer.byteLength(prefix + suffix)) + suffix;
        const imported = await importNativeChat(f.session, 'alice', { chatId: 'exact-limit', content });
        expect(imported).toMatchObject({ chatId: 'exact-limit', messageCount: 1 });
        expect(fs.statSync(path.join(f.directories.chats, 'alice', 'exact-limit.jsonl')).size).toBe(8 * 1024 * 1024);
        await expect(importNativeChat(f.session, 'alice', { chatId: 'overflow', content: content + ' ' })).rejects.toThrow(/8 MiB/);
        expect(fs.existsSync(path.join(f.directories.chats, 'alice', 'overflow.jsonl'))).toBe(false);
    });

    test('rejects snapshots changed during descriptor I/O', async () => {
        const f = fixture();
        const file = path.join(f.directories.files, 'snapshot.bin');
        fs.writeFileSync(file, 'old content');
        const readSync = fs.readSync.bind(fs);
        let changed = false;
        jest.spyOn(fs, 'readSync').mockImplementation((...args) => {
            const result = readSync(...args);
            if (!changed) { changed = true; fs.appendFileSync(file, ' '); }
            return result;
        });
        await expect(f.api.getTavernFile('snapshot.bin')).rejects.toThrow(/changed/i);
    });
});

test('uses exclusive create for JSONL targets even when another writer wins', async () => {
    const f = fixture();
    await seedCharacter(f.session);

    const openSync = fs.openSync.bind(fs);
    const target = path.join(f.directories.chats, 'alice', 'claimed.jsonl');
    const rivalBytes = Buffer.from('the competing writer owns this target');
    jest.spyOn(fs, 'openSync').mockImplementation((file, flags, mode) => {
        if (file === target && flags === 'wx') {
            const descriptor = openSync(file, flags, mode);
            fs.writeFileSync(descriptor, rivalBytes);
            fs.closeSync(descriptor);
        }
        return openSync(file, flags, mode);
    });
    await expect(f.api.importRawChat('claimed', chatText(chatRows))).rejects.toThrow(/already exists/i);
    expect(fs.readFileSync(target)).toEqual(rivalBytes);
});

describe('source file mutation persistence', () => {
    test.each(['create', 'replace'])('preserves a competing writer discovered before %s publication', async mode => {
        const f = fixture();
        const file = path.join(f.directories.files, 'race.bin');
        if (mode === 'replace') fs.writeFileSync(file, 'before');
        const fsyncSync = fs.fsyncSync.bind(fs);
        jest.spyOn(fs, 'fsyncSync').mockImplementation(descriptor => {
            fsyncSync(descriptor);
            fs.writeFileSync(file, 'competing writer');
        });
        await expect(f.api.uploadTavernFile('race.bin', Buffer.from('loser').toString('base64'))).rejects.toThrow(/changed/i);
        expect(fs.readFileSync(file, 'utf8')).toBe('competing writer');
    });

    test('locks cooperating filename writers while exclusive staging is in progress', async () => {
        const f = fixture();
        const fsyncSync = fs.fsyncSync.bind(fs);
        let nestedError;
        jest.spyOn(fs, 'fsyncSync').mockImplementation(descriptor => {
            fsyncSync(descriptor);
            try { writeSourceFile(f.session, 'locked.bin', '', f.host.assertActive); } catch (error) { nestedError = error; }
        });
        await expect(f.api.uploadTavernFile('locked.bin', Buffer.from('winner').toString('base64'))).resolves.toBe('locked.bin');
        expect(nestedError).toMatchObject({ code: 'conflict' });
        expect(fs.readFileSync(path.join(f.directories.files, 'locked.bin'), 'utf8')).toBe('winner');
    });

    test.each(['staging', 'rename'])('surfaces %s failure without replacing an existing file', async phase => {
        const f = fixture();
        const file = path.join(f.directories.files, 'kept.bin');
        fs.writeFileSync(file, 'preserve');
        const failing = phase === 'staging' ? 'fsyncSync' : 'renameSync';
        jest.spyOn(fs, failing).mockImplementation(() => { throw new Error('injected persistence failure'); });
        await expect(f.api.uploadTavernFile('kept.bin', '')).rejects.toMatchObject({ code: 'storage' });
        expect(fs.readFileSync(file, 'utf8')).toBe('preserve');
        expect(fs.readdirSync(f.directories.files)).toEqual(['kept.bin']);
    });

    test('preserves a foreign staging collision rather than deleting it on exclusive-open failure', async () => {
        const f = fixture();
        const openSync = fs.openSync.bind(fs);
        let collision;
        jest.spyOn(fs, 'openSync').mockImplementation((file, flags, mode) => {
            if (typeof file === 'string' && file.endsWith('.tmp') && flags === 'wx') {
                collision = file;
                fs.writeFileSync(file, 'foreign staging file');
            }
            return openSync(file, flags, mode);
        });
        await expect(f.api.uploadTavernFile('unpublished.bin', '')).rejects.toThrow(/staged/i);
        expect(fs.readFileSync(collision, 'utf8')).toBe('foreign staging file');
        expect(fs.existsSync(path.join(f.directories.files, 'unpublished.bin'))).toBe(false);
    });

    test('fences owner loss after staging but before publication', async () => {
        const f = fixture();
        const file = path.join(f.directories.files, 'kept.bin');
        fs.writeFileSync(file, 'before');
        const fsyncSync = fs.fsyncSync.bind(fs);
        jest.spyOn(fs, 'fsyncSync').mockImplementation(descriptor => { fsyncSync(descriptor); f.loseOwner(); });
        await expect(f.api.uploadTavernFile('kept.bin', '')).rejects.toThrow(/owner lost/);
        expect(fs.readFileSync(file, 'utf8')).toBe('before');
    });

    test.each(['upload', 'delete'])('reports unknown when %s changed bytes before owner retirement', async operation => {
        const f = fixture();
        const file = path.join(f.directories.files, 'uncertain.bin');
        fs.writeFileSync(file, 'before');
        const method = operation === 'upload' ? 'renameSync' : 'unlinkSync';
        const original = fs[method].bind(fs);
        jest.spyOn(fs, method).mockImplementation((...args) => {
            const result = original(...args);
            if (operation === 'upload' ? args[1] === file : args[0] === file) f.loseOwner();
            return result;
        });
        const result = operation === 'upload' ? f.api.uploadTavernFile('uncertain.bin', '') : f.api.deleteTavernFile('uncertain.bin');
        await expect(result).rejects.toMatchObject({ code: 'unknown', message: expect.stringMatching(/may already be changed/i) });
        if (operation === 'upload') expect(fs.readFileSync(file)).toEqual(Buffer.alloc(0));
        else expect(fs.existsSync(file)).toBe(false);
    });

    test('does not claim a failed unlink succeeded', async () => {
        const f = fixture();
        const file = path.join(f.directories.files, 'kept.bin');
        fs.writeFileSync(file, 'before');
        const unlinkSync = fs.unlinkSync.bind(fs);
        jest.spyOn(fs, 'unlinkSync').mockImplementation(target => {
            if (target === file) throw new Error('injected unlink failure');
            return unlinkSync(target);
        });
        await expect(f.api.deleteTavernFile('kept.bin')).rejects.toMatchObject({ code: 'storage' });
        expect(fs.readFileSync(file, 'utf8')).toBe('before');
    });

    test('rejects a target changed during delete instead of deleting the competing bytes', () => {
        const f = fixture();
        const file = path.join(f.directories.files, 'race.bin');
        fs.writeFileSync(file, 'before');
        let checks = 0;
        expect(() => removeSourceFile(f.session, 'race.bin', () => {
            if (++checks === 3) fs.writeFileSync(file, 'competing deletion target');
        })).toThrow(/changed/i);
        expect(fs.readFileSync(file, 'utf8')).toBe('competing deletion target');
    });

    test('rejects replaced ancestor identity before publishing staged bytes', async () => {
        const f = fixture();
        const file = path.join(f.directories.files, 'kept.bin');
        fs.writeFileSync(file, 'before');
        const fsyncSync = fs.fsyncSync.bind(fs), lstatSync = fs.lstatSync.bind(fs);
        const ancestor = path.dirname(f.directories.files);
        let staged = false;
        jest.spyOn(fs, 'fsyncSync').mockImplementation(descriptor => { fsyncSync(descriptor); staged = true; });
        jest.spyOn(fs, 'lstatSync').mockImplementation((...args) => {
            const stat = lstatSync(...args);
            return staged && path.resolve(args[0]) === ancestor
                ? Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { ino: stat.ino + (typeof stat.ino === 'bigint' ? 1n : 1) }) : stat;
        });
        await expect(f.api.uploadTavernFile('kept.bin', '')).rejects.toThrow(/directory changed/i);
        expect(fs.readFileSync(file, 'utf8')).toBe('before');
    });

    test('reports unknown for postpublication storage verification failure', async () => {
        const f = fixture();
        const file = path.join(f.directories.files, 'uncertain.bin');
        const renameSync = fs.renameSync.bind(fs), lstatSync = fs.lstatSync.bind(fs);
        let published = false;
        jest.spyOn(fs, 'renameSync').mockImplementation((...args) => {
            const result = renameSync(...args);
            if (args[1] === file) published = true;
            return result;
        });
        jest.spyOn(fs, 'lstatSync').mockImplementation((...args) => {
            if (published && path.resolve(args[0]) === f.directories.files) throw new Error('injected directory storage failure');
            return lstatSync(...args);
        });
        await expect(f.api.uploadTavernFile('uncertain.bin', '')).rejects.toMatchObject({ code: 'unknown' });
        expect(fs.readFileSync(file)).toEqual(Buffer.alloc(0));
    });

    test('rejects a source file replaced before its no-follow descriptor is opened', async () => {
        const f = fixture();
        const file = path.join(f.directories.files, 'race.bin');
        fs.writeFileSync(file, 'before');
        const openSync = fs.openSync.bind(fs);
        let replaced = false;
        jest.spyOn(fs, 'openSync').mockImplementation((target, flags, mode) => {
            if (target === file && !replaced) {
                replaced = true;
                fs.renameSync(file, `${file}.old`);
                fs.writeFileSync(file, 'competing bytes');
            }
            return openSync(target, flags, mode);
        });
        await expect(f.api.getTavernFile('race.bin')).rejects.toThrow(/changed/i);
        expect(fs.readFileSync(file, 'utf8')).toBe('competing bytes');
    });

    test('handles a genuinely absent account files directory without claiming a deletion', async () => {
        const f = fixture();
        fs.rmdirSync(f.directories.files);
        expect(readSourceFile(f.session, 'absent.bin')).toBeNull();
        await expect(f.api.deleteTavernFile('absent.bin')).resolves.toBe(false);
        await expect(f.api.uploadTavernFile('created.bin', '')).resolves.toBe('created.bin');
        expect(fs.readFileSync(path.join(f.directories.files, 'created.bin'))).toEqual(Buffer.alloc(0));
    });
});

describe('source quiet file prefixes', () => {
    const fileLimit = 4 * 1024 * 1024;
    const prefixLimit = 8 * 1024 * 1024;
    const attached = attachment => [{ mes: 'Stored message', extra: { files: [attachment] } }];

    test('preserves whole-chat indexes, current-before-legacy order, literal content and immutable metadata', () => {
        const f = fixture();
        fs.writeFileSync(path.join(f.directories.files, 'current.txt'), 'disk 😀\r\n{{user}}');
        fs.writeFileSync(path.join(f.directories.files, 'legacy.txt'), 'legacy disk');
        fs.writeFileSync(path.join(f.directories.files, 'empty.txt'), '');
        const chat = [
            { chat_metadata: { untouched: true } },
            { mes: 'body is not sliced', extra: { fileLength: 999, files: [
                { text: 'inline {{char}}', url: 'https://foreign.invalid/ignored.txt', size: 999999999 },
                { text: '', url: '/user/files/current.txt', size: 0 },
                { url: '/user/files/empty.txt' },
            ], file: { url: '/user/files/legacy.txt' } } },
            { mes: '', extra: { file: { text: 'legacy only' }, fileLength: 0 } },
            { mes: '', extra: { files: [], file: null } },
            { mes: '', extra: { files: [{ url: '/user/files/empty.txt' }], fileLength: 123 } },
            { mes: '', extra: { files: [], file: { text: ' ' } } },
            { mes: '', extra: { files: null, file: false } },
        ];
        const before = JSON.stringify(chat);
        const freeze = value => {
            if (value && typeof value === 'object') {
                for (const nested of Object.values(value)) freeze(nested);
                Object.freeze(value);
            }
            return value;
        };
        expect(resolveSourceQuietFilePrefixes(f.session, freeze(chat))).toEqual({
            1: 'inline {{char}}\n\ndisk 😀\r\n{{user}}\n\nlegacy disk\n\n',
            2: 'legacy only\n\n',
            4: '\n\n',
            5: ' \n\n',
        });
        expect(JSON.stringify(chat)).toBe(before);
        expect(fs.readFileSync(path.join(f.directories.files, 'current.txt'), 'utf8')).toBe('disk 😀\r\n{{user}}');
        expect(fs.readFileSync(path.join(f.directories.files, 'legacy.txt'), 'utf8')).toBe('legacy disk');
        expect(fs.statSync(path.join(f.directories.files, 'empty.txt')).size).toBe(0);
        expect(resolveSourceQuietFilePrefixes(f.session, [{}, { extra: {} }, { extra: { files: [] } }])).toEqual({});
    });
    test('does not load synthetic headers or hidden system attachments, but includes enabled tool invocation rows', () => {
        const f = fixture();
        const chat = [
            { chat_metadata: {}, extra: { files: 'Header is not history' } },
            { mes: 'Hidden', is_system: true, extra: { files: [{ url: '/user/files/absent.txt' }] } },
            { extra: { file: { url: '/user/files/absent.txt' } } },
            { mes: 'Tool invocation', is_system: true, extra: { tool_invocations: [], file: { text: 'Tool file' } } },
        ];
        expect(resolveSourceQuietFilePrefixes(f.session, chat)).toEqual({});
        f.session.settings.oai_settings = { function_calling: true };
        expect(resolveSourceQuietFilePrefixes(f.session, chat)).toEqual({ 3: 'Tool file\n\n' });
    });

    test.each([false, true])('omits the final eligible source swipe row before loading or validating attachments (tools=%s)', tools => {
        const f = fixture(); f.session.settings.oai_settings = { function_calling: tools };
        const chat = [
            { chat_metadata: {} },
            { mes: 'Retained', extra: { files: [{ text: 'First attachment' }] } },
            { mes: 'Question', is_user: true, extra: { files: [tools ? { text: 'Question attachment' } : { url: '/user/files/missing.txt' }] } },
            { mes: 'Hidden system', is_system: true, extra: { files: 'Never validate' } },
            { mes: 'Tool system', is_system: true, extra: { tool_invocations: [], file: { url: '/user/files/missing.txt' } } },
        ];
        const before = JSON.stringify(chat);
        expect(resolveSourceQuietFilePrefixes(f.session, chat, true)).toEqual(tools ? { 1: 'First attachment\n\n', 2: 'Question attachment\n\n' } : { 1: 'First attachment\n\n' });
        expect(JSON.stringify(chat)).toBe(before);
        expect(resolveSourceQuietFilePrefixes(f.session, [{ chat_metadata: {} }, { mes: 'Hidden', is_system: true, extra: { files: false } }], true)).toEqual({});
        expect(() => resolveSourceQuietFilePrefixes(f.session, chat)).toThrow();
    });

    test.each([
        { files: 'not an array' }, { files: {} }, { files: 1 }, { files: [null] },
        { files: [false] }, { files: ['text'] }, { files: [[]] }, { files: [{}] },
        { files: [{ text: '' }] }, { file: true }, { file: 'legacy text' }, { file: [] },
        { files: [{ text: 'valid first' }], file: {} },
    ])('rejects malformed nonempty declarations in retained history: %j', extra => {
        const f = fixture();
        expect(() => resolveSourceQuietFilePrefixes(f.session, [
            { chat_metadata: {} }, { mes: 'Earlier', extra: { files: [{ text: 'earlier text' }] } }, { mes: 'Retained', extra },
        ])).toThrow(/attachment|File name/i);
    });

    test('falls back to the URL for empty or nonstring inline values', () => {
        const f = fixture();
        fs.writeFileSync(path.join(f.directories.files, 'fallback.txt'), 'fallback');
        const files = ['', false, 0, null, {}, []].map(text => ({ text, url: '/user/files/fallback.txt' }));
        expect(resolveSourceQuietFilePrefixes(f.session, [{ mes: 'Stored', extra: { files } }])).toEqual({ 0: Array(6).fill('fallback').join('\n\n') + '\n\n' });
    });

    test.each([
        'https://example.invalid/user/files/a.txt', '//example.invalid/user/files/a.txt', 'file:///user/files/a.txt',
        '/other/user/files/a.txt', '/user/files-other/a.txt', '/user/files/a.txt?download=1', '/user/files/a.txt#fragment',
        '/user/files/a#fragment.txt',
        '/user/files/%61.txt', '/user/files/%2e%2e%2fa.txt', '/user/files/a%252fb.txt',
        '/user/files/../a.txt', '/user/files/nested/a.txt', '/user/files/..\\a.txt', '/user/files/a.txt:stream.txt',
        '/user/files/CON.txt', '/user/files/aux.txt', '/user/files/COM1.txt', '/user/files/COM¹.txt',
        '/user/files/CONIN$.txt', '/user/files/CON .txt', '/user/files/a.txt.', '/user/files/a.txt ',
        '/user/files/.txt', '/user/files/a.TXT', '/user/files/a.native-file', '/user/files/a\u0000.txt',
        '/user/files/a\ud800.txt', `/user/files/${'é'.repeat(126)}.txt`, '', null, 7,
    ].flatMap(url => typeof url === 'string' && url.startsWith('/user/files/') ? [url, url.replace('/user/files/', '/users/files/')] : [url]))('rejects unsafe or noncanonical source URLs: %j', url => {
        const f = fixture();
        expect(() => resolveSourceQuietFilePrefixes(f.session, attached({ url }))).toThrow(/URL|File name/i);
    });

    test.each(['/user/files/', '/users/files/'])('reads the same real source files written by native helpers while keeping account ownership (%s)', async prefix => {
        const first = fixture('first-source-user');
        const second = fixture('second-source-user');
        await first.api.uploadTavernFile('shared.txt', Buffer.from('first source text').toString('base64'));
        fs.writeFileSync(path.join(second.directories.files, 'shared.txt'), 'second loose text');
        const chat = attached({ url: prefix + 'shared.txt' });
        expect(resolveSourceQuietFilePrefixes(first.session, chat)).toEqual({ 0: 'first source text\n\n' });
        expect(resolveSourceQuietFilePrefixes(second.session, chat)).toEqual({ 0: 'second loose text\n\n' });
        expect(() => resolveSourceQuietFilePrefixes({ ...first.session, directories: { ...first.directories, files: second.directories.files } }, chat)).toThrow(/storage/i);
        await first.api.uploadTavernFile('shared.txt', Buffer.from('replacement').toString('base64'));
        expect(resolveSourceQuietFilePrefixes(first.session, chat)).toEqual({ 0: 'replacement\n\n' });
        await expect(first.api.deleteTavernFile('shared.txt')).resolves.toBe(true);
        expect(() => resolveSourceQuietFilePrefixes(first.session, chat)).toThrow(/inspected|storage/i);
    });

    test.each([
        Buffer.from([0]), Buffer.from('plain\u0000binary'), Buffer.from([0x1b, 0x41]),
        Buffer.from([0xff]), Buffer.from([0xc0, 0xaf]), Buffer.from([0xe2, 0x82]), Buffer.from([0xed, 0xa0, 0x80]),
    ])('rejects binary and invalid UTF-8 file contents: %j', bytes => {
        const f = fixture();
        fs.writeFileSync(path.join(f.directories.files, 'invalid.txt'), bytes);
        expect(() => resolveSourceQuietFilePrefixes(f.session, attached({ url: '/user/files/invalid.txt', size: 0 }))).toThrow(/binary|UTF-8/i);
    });

    test.each(['text\u0000binary', '\u0001', '\u001b', '\ud800', '\udfff'])('rejects binary or malformed inline text: %j', text => {
        const f = fixture();
        expect(() => resolveSourceQuietFilePrefixes(f.session, attached({ text }))).toThrow(/binary|UTF-8/i);
    });

    test('enforces actual 4 MiB file and inline UTF-8 limits instead of claimed sizes', () => {
        const f = fixture();
        const file = path.join(f.directories.files, 'bounded.txt');
        const maximum = 'a'.repeat(fileLimit);
        fs.writeFileSync(file, maximum);
        expect(resolveSourceQuietFilePrefixes(f.session, attached({ url: '/user/files/bounded.txt', size: 1 }))).toEqual({ 0: maximum + '\n\n' });
        expect(resolveSourceQuietFilePrefixes(f.session, attached({ text: maximum, size: 0 }))).toEqual({ 0: maximum + '\n\n' });
        const multibyte = 'é'.repeat(fileLimit / 2);
        expect(resolveSourceQuietFilePrefixes(f.session, attached({ text: multibyte }))).toEqual({ 0: multibyte + '\n\n' });
        expect(() => resolveSourceQuietFilePrefixes(f.session, attached({ text: multibyte + 'x', size: 0 }))).toThrow(/4 MiB/);
        fs.appendFileSync(file, 'x');
        expect(() => resolveSourceQuietFilePrefixes(f.session, attached({ url: '/user/files/bounded.txt', size: 0 }))).toThrow(/4 MiB/);
    });

    test('counts separators and empty prefixes in the aggregate 8 MiB UTF-8 limit across all rows', () => {
        const f = fixture();
        fs.writeFileSync(path.join(f.directories.files, 'empty.txt'), '');
        const first = 'é'.repeat(fileLimit / 2);
        const second = 'b'.repeat(fileLimit - 4);
        const chat = [{ chat_metadata: {} }, { mes: 'First', extra: { files: [{ text: first }] } }, { mes: 'Second', extra: { file: { text: second } } }];
        const prefixes = resolveSourceQuietFilePrefixes(f.session, chat);
        expect(prefixes).toEqual({ 1: first + '\n\n', 2: second + '\n\n' });
        expect(Object.values(prefixes).reduce((total, prefix) => total + Buffer.byteLength(prefix), 0)).toBe(prefixLimit);
        expect(resolveSourceQuietFilePrefixes(f.session, [{ mes: 'Stored', extra: { files: [{ text: first }, { text: second }] } }])).toEqual({ 0: first + '\n\n' + second + '\n\n' });
        expect(() => resolveSourceQuietFilePrefixes(f.session, [...chat, ...attached({ url: '/user/files/empty.txt' })])).toThrow(/8 MiB/);
        expect(() => resolveSourceQuietFilePrefixes(f.session, [{ mes: 'Stored', extra: { files: [{ text: first }, { text: second + 'x' }] } }])).toThrow(/8 MiB/);
    });

    test('rejects symlink files, nonregular attachments and junction directory chains', () => {
        const f = fixture();
        const outside = path.join(f.root, 'outside.txt');
        fs.writeFileSync(outside, 'outside text');
        const link = path.join(f.directories.files, 'linked.txt');
        fs.symlinkSync(outside, link, 'file');
        expect(() => resolveSourceQuietFilePrefixes(f.session, attached({ url: '/user/files/linked.txt' }))).toThrow(/regular file/i);
        fs.mkdirSync(path.join(f.directories.files, 'directory.txt'));
        expect(() => resolveSourceQuietFilePrefixes(f.session, attached({ url: '/user/files/directory.txt' }))).toThrow(/regular file/i);
        const original = `${f.directories.files}-original`;
        const external = path.join(f.root, 'external-files');
        fs.mkdirSync(external);
        fs.writeFileSync(path.join(external, 'foreign.txt'), 'foreign text');
        fs.renameSync(f.directories.files, original);
        fs.symlinkSync(external, f.directories.files, 'junction');
        expect(() => resolveSourceQuietFilePrefixes(f.session, attached({ url: '/user/files/foreign.txt' }))).toThrow(/directory/i);
        expect(fs.readFileSync(outside, 'utf8')).toBe('outside text');
        expect(fs.readFileSync(path.join(external, 'foreign.txt'), 'utf8')).toBe('foreign text');
    });

    test('rejects a file replaced between inspection and descriptor open', () => {
        const f = fixture();
        const file = path.join(f.directories.files, 'racing.txt');
        fs.writeFileSync(file, 'before');
        const openSync = fs.openSync.bind(fs);
        let replaced = false;
        jest.spyOn(fs, 'openSync').mockImplementation((target, flags, mode) => {
            if (target === file && !replaced) {
                replaced = true;
                fs.renameSync(file, `${file}.old`);
                fs.writeFileSync(file, 'after!');
            }
            return openSync(target, flags, mode);
        });
        expect(() => resolveSourceQuietFilePrefixes(f.session, attached({ url: '/user/files/racing.txt' }))).toThrow(/changed/i);
        expect(fs.readFileSync(file, 'utf8')).toBe('after!');
    });

    test.each(['growth', 'replacement', 'deletion', 'short read'])('rejects file changes or incomplete reads during descriptor reading: %s', change => {
        const f = fixture();
        const file = path.join(f.directories.files, 'changing.txt');
        fs.writeFileSync(file, 'before');
        const readSync = fs.readSync.bind(fs);
        let changed = false;
        jest.spyOn(fs, 'readSync').mockImplementation((...args) => {
            const count = readSync(...args);
            if (!changed) {
                changed = true;
                if (change === 'growth') fs.appendFileSync(file, ' grew');
                if (change === 'replacement') {
                    fs.renameSync(file, `${file}.old`);
                    fs.writeFileSync(file, 'after!');
                }
                if (change === 'deletion') fs.unlinkSync(file);
                if (change === 'short read') return 0;
            }
            return count;
        });
        expect(() => resolveSourceQuietFilePrefixes(f.session, attached({ url: '/user/files/changing.txt' }))).toThrow(/changed/i);
    });

    test('rejects a replaced ancestor directory even when the same file and immediate directory survive', () => {
        const f = fixture();
        const file = path.join(f.directories.files, 'ancestor.txt');
        fs.writeFileSync(file, 'unchanged file');
        const readSync = fs.readSync.bind(fs), lstatSync = fs.lstatSync.bind(fs);
        const userDirectory = path.dirname(f.directories.files);
        let changed = false;
        jest.spyOn(fs, 'lstatSync').mockImplementation((...args) => {
            const stat = lstatSync(...args);
            // Model replacement after the descriptor read without Windows refusing
            // an ancestor rename while that descriptor is open.
            return changed && path.resolve(args[0]) === userDirectory
                ? Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { ino: stat.ino + (typeof stat.ino === 'bigint' ? 1n : 1) }) : stat;
        });
        jest.spyOn(fs, 'readSync').mockImplementation((...args) => {
            const count = readSync(...args);
            if (!changed) changed = true;
            return count;
        });
        expect(() => resolveSourceQuietFilePrefixes(f.session, attached({ url: '/user/files/ancestor.txt' }))).toThrow(/directory.*changed/i);
        expect(fs.readFileSync(file, 'utf8')).toBe('unchanged file');
    });
});

function htmlBrowser() {
    const { window } = new JSDOM('<!doctype html><html><body><textarea id="send_textarea"></textarea><form id="file_form"><input id="file_form_input" type="file"></form></body></html>', { url: 'https://extension.invalid/' });
    htmlWindows.push(window);
    window.DOMPurify = createDOMPurify(window);
    Object.assign(window, readability);
    const install = new Function(`return (${installExtensionRuntime.toString()})`)();
    const { utils } = install(window, { unsupported: name => { throw Error(name); }, clean: value => value, diagnostic: error => { throw error; } }, {}, 'en');
    const convert = text => utils.getReadableText(new window.DOMParser().parseFromString(window.DOMPurify.sanitize(text), 'text/html'));
    return { window, utils, convert };
}

describe('ordinary source pending text attachments', () => {
    // Exercise the serialized browser function, not a Node-only module closure.
    const upload = new Function(`return (${uploadSourceTextAttachments.toString()})`)();
    function browser() {
        const reset = jest.fn();
        return { reset, window: { document: { getElementById: () => ({ reset }) }, crypto: { getRandomValues: webcrypto.getRandomValues.bind(webcrypto) }, TextDecoder, TextEncoder, btoa } };
    }
    test('mixed selection cannot partially upload text or run a media converter during ordinary generation', async () => {
        const f = browser(), put = jest.fn(), lookup = jest.fn();
        const files = [new File(['notes'], 'notes.txt'), new File(['bytes'], 'image.txt', { type: 'image/png' })];
        await expect(upload(f.window, files, () => '1', put, undefined, undefined, undefined, false, lookup)).rejects.toThrow('/send');
        expect(put).not.toHaveBeenCalled(); expect(lookup).not.toHaveBeenCalled(); expect(f.reset).toHaveBeenCalledTimes(1);
    });
    test('Data Bank upload keeps exact source filename and converted size without resetting composer or changing ordinary sizes', async () => {
        const f = browser(), put = jest.fn(async name => '/user/files/' + name);
        jest.spyOn(Date, 'now').mockReturnValue(123);
        const file = new File(['  one  two  '], 'original.md', { type: 'text/markdown' });
        const result = await upload(f.window, [file], () => '42', put, undefined, undefined, undefined, true);
        const data = Buffer.from('one two').toString('base64');
        expect(put).toHaveBeenCalledWith('123_42.txt', data);
        expect(result).toEqual([{ url: '/user/files/123_42.txt', name: file.name, size: Math.round(data.length * 0.75), created: 123 }]);
        expect(f.reset).not.toHaveBeenCalled();
    });
    test.each(['application/pdf', 'application/epub+zip', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'application/vnd.oasis.opendocument.text'])('Data Bank refuses unavailable conversion %s when no converter is bound, even with a text filename', async type => {
        const f = browser(), put = jest.fn();
        await expect(upload(f.window, [new File(['not converted'], 'misleading.txt', { type })], () => '42', put, undefined, undefined, undefined, true)).rejects.toThrow('cannot convert');
        expect(put).not.toHaveBeenCalled();
    });
    test('uploads duplicate names without replacing bytes and preserves source metadata', async () => {
        const f = browser(), uploaded = new Map();
        jest.spyOn(Date, 'now').mockReturnValue(123);
        const texts = ['原文😀\n', 'Second text'];
        const files = texts.map(text => new File([text], 'same.txt', { type: 'text/plain' }));
        const result = await upload(f.window, files, () => '42', async (name, data) => { uploaded.set(name, Buffer.from(data, 'base64').toString('utf8')); return '/user/files/' + name; });
        expect([...uploaded.values()]).toEqual(texts);
        expect(result).toEqual(files.map((file, index) => ({ url: '/user/files/' + [...uploaded.keys()][index], size: file.size, name: file.name, created: 123 })));
        expect(sourceAttachmentFiles(result)).toEqual(result);
        expect(f.reset).toHaveBeenCalledTimes(1);
    });
    test.each([
        ['text/markdown', '  one  two\r\n\tthree\u00a0four\n\n\n\n\nlast  ', 'one two\n three four\n\n\n\nlast'],
        ['text/markdown', ' \t\u00a0\r\n \n', ''],
        ['text/markdown', '\n原文😀  **bold**\n  \t\nend\n', '原文😀 **bold**\n\nend'],
        ['text/plain', '  one  two\r\n\tthree\u00a0four\n', '  one  two\r\n\tthree\u00a0four\n'],
        ['', '  unchanged  .md\r\n', '  unchanged  .md\r\n'],
    ])('converts Markdown by MIME only while retaining original metadata (%s, %j)', async (type, text, expected) => {
        const f = browser(), file = new File([text], 'notes.md', { type });
        const put = jest.fn(async (_name, data) => {
            expect(Buffer.from(data, 'base64').toString('utf8')).toBe(expected);
            return '/user/files/notes.txt';
        });
        const result = await upload(f.window, [file], () => '1', put);
        expect(result).toEqual([{ url: '/user/files/notes.txt', name: 'notes.md', size: file.size, created: expect.any(Number) }]);
        expect(sourceAttachmentFiles(result)).toEqual(result);
        expect(put).toHaveBeenCalledTimes(1); expect(f.reset).toHaveBeenCalledTimes(1);
    });
    test.each([
        ['text/html', 'notes.txt', '<body>  one  two\n\tthree&nbsp;&amp; four<script>LEAK</script><img src="https://elsewhere.invalid/leak" onerror="LEAK"></body>', 'one two\nthree & four'],
        ['text/html', 'empty.html', '<body><script>LEAK</script></body>', ''],
        ['text/plain', 'notes.html', '<p>  untouched  </p>', '<p>  untouched  </p>'],
        ['', 'notes.html', '<p>  untouched  </p>', '<p>  untouched  </p>'],
    ])('converts HTML by MIME and sanitizes before extracting text (%s, %s)', async (type, name, text, expected) => {
        const f = browser(), html = htmlBrowser(), file = new File([text], name, { type });
        const put = jest.fn(async (_name, data) => { expect(Buffer.from(data, 'base64').toString('utf8')).toBe(expected); return '/user/files/html.txt'; });
        const result = await upload(f.window, [file], () => '1', put, undefined, html.convert);
        expect(result).toEqual([{ url: '/user/files/html.txt', size: file.size, name, created: expect.any(Number) }]);
        expect(sourceAttachmentFiles(result)).toEqual(result);
        expect(put).toHaveBeenCalledTimes(1); expect(f.reset).toHaveBeenCalledTimes(1);
    });
    test('extracts the readable article instead of including navigation and footer text', async () => {
        const f = browser(), html = htmlBrowser();
        const paragraphs = Array.from({ length: 6 }, (_, index) => `Paragraph ${index}. ` + 'This is the actual article, with useful details and punctuation. '.repeat(12));
        const source = `<html><body><nav>NAVIGATION SECRET</nav><article><h1>Article heading</h1>${paragraphs.map(text => `<p>${text}</p>`).join('\n\n')}</article><footer>FOOTER SECRET</footer></body></html>`;
        const file = new File([source], 'article.html', { type: 'text/html' });
        expect(readability.isProbablyReaderable(new html.window.DOMParser().parseFromString(source, 'text/html'))).toBe(true);
        const put = jest.fn(async (_name, data) => {
            const text = Buffer.from(data, 'base64').toString('utf8');
            for (const paragraph of paragraphs) expect(text).toContain(paragraph.trim());
            expect(text).not.toMatch(/NAVIGATION SECRET|FOOTER SECRET|<article>|<p>/);
            return '/user/files/article.txt';
        });
        await upload(f.window, [file], () => '1', put, undefined, html.convert);
        expect(put).toHaveBeenCalledTimes(1);
    });
    test('source utilities honor a fallback selector and retain Markdown whitespace semantics', async () => {
        const { utils } = htmlBrowser();
        const file = new File(['<body>outside<p class="keep">  one  &amp; two</p><p class="keep">three&nbsp;four</p><script>LEAK</script></body>'], 'notes.html');
        await expect(utils.extractTextFromHTML(file, '.keep')).resolves.toBe('one & two\nthree four');
        await expect(utils.extractTextFromHTML(file, '??invalid')).rejects.toThrow();
        await expect(utils.extractTextFromMarkdown(new File(['  原文😀  **bold**\r\n\tend\n\n\n\n\nlast'], 'notes.md'))).resolves.toBe('原文😀 **bold**\n end\n\n\n\nlast');
    });
    test('missing HTML conversion rejects without uploading raw markup', async () => {
        const f = browser(), put = jest.fn();
        await expect(upload(f.window, [new File(['<p>raw</p>'], 'notes.html', { type: 'text/html' })], () => '1', put)).rejects.toThrow(/converter/);
        expect(put).not.toHaveBeenCalled(); expect(f.reset).toHaveBeenCalledTimes(1);
    });
    test.each(['failure', 'cancel'])('HTML conversion %s never uploads raw input or a late result', async outcome => {
        const f = browser(), put = jest.fn(), controller = new AbortController();
        let release, entered;
        const gate = new Promise(resolve => { release = resolve; }), started = new Promise(resolve => { entered = resolve; });
        const convert = async () => { entered(); await gate; if (outcome === 'failure') throw Error('Conversion refused'); return 'late text'; };
        const pending = upload(f.window, [new File(['<p>raw</p>'], 'notes.html', { type: 'text/html' })], () => '1', put, controller.signal, convert);
        const rejected = expect(pending).rejects.toThrow(outcome === 'failure' ? /Conversion refused/ : /cancelled/);
        await started; if (outcome === 'cancel') controller.abort(); release(); await rejected;
        expect(put).not.toHaveBeenCalled(); expect(f.reset).toHaveBeenCalledTimes(1);
    });
    test.each(['individual', 'aggregate'])('bounds converted HTML %s bytes before the overflowing upload', async boundary => {
        const f = browser(), put = jest.fn(async () => '/user/files/first.txt');
        const count = boundary === 'individual' ? 1 : 2;
        const files = Array.from({ length: count }, () => new File(['<p>input</p>'], 'notes.html', { type: 'text/html' }));
        const convert = async () => 'a'.repeat(boundary === 'individual' ? 4 * 1024 * 1024 + 1 : 3 * 1024 * 1024);
        await expect(upload(f.window, files, () => '1', put, undefined, convert)).rejects.toThrow(/4 MiB/);
        expect(put).toHaveBeenCalledTimes(count - 1); expect(f.reset).toHaveBeenCalledTimes(1);
    });
    test('an HTML conversion failure preserves earlier uploaded files without replaying them', async () => {
        const f = browser(), put = jest.fn(async () => '/user/files/first.txt');
        const convert = jest.fn(async () => { throw Error('HTML refused'); });
        await expect(upload(f.window, [new File(['first'], 'one.txt'), new File(['<p>second</p>'], 'two.html', { type: 'text/html' })], () => '1', put, undefined, convert)).rejects.toThrow('HTML refused');
        expect(put).toHaveBeenCalledTimes(1); expect(convert).toHaveBeenCalledTimes(1); expect(f.reset).toHaveBeenCalledTimes(1);
    });
    test('accepts 100 empty text files without collapsing duplicate names', async () => {
        const f = browser(), put = jest.fn(async name => '/user/files/' + name);
        const result = await upload(f.window, Array.from({ length: 100 }, () => new File([''], 'empty.txt')), () => '1', put);
        expect(put).toHaveBeenCalledTimes(100);
        expect(new Set(result.map(file => file.url)).size).toBe(100);
        expect(sourceAttachmentFiles(result)).toEqual(result);
    });
    test('accepts the exact 4 MiB total boundary without truncating bytes', async () => {
        const f = browser(), size = 4 * 1024 * 1024;
        const put = jest.fn(async (_name, data) => { expect(Buffer.from(data, 'base64').equals(Buffer.alloc(size, 97))).toBe(true); return '/user/files/exact.txt'; });
        const result = await upload(f.window, [new File([Buffer.alloc(size, 97)], 'exact.txt')], () => '1', put);
        expect(result[0].size).toBe(size); expect(put).toHaveBeenCalledTimes(1);
        expect(sourceAttachmentFiles(result)).toEqual(result);
    });
    test.each([
        ['binary media', () => [new File(['binary'], 'picture.png', { type: 'image/png' })]],
        ['invalid UTF-8', () => [new File([new Uint8Array([255])], 'invalid.txt')]],
        ['binary text', () => [new File(['text\u0000binary'], 'invalid.txt')]],
        ['oversized file', () => [new File([Buffer.alloc(4 * 1024 * 1024 + 1)], 'large.txt')]],
        ['excessive count', () => Array.from({ length: 101 }, () => new File([''], 'empty.txt'))],
    ])('rejects %s before upload and clears the attempted file form', async (_case, files) => {
        const f = browser(), put = jest.fn();
        await expect(upload(f.window, files(), () => '1', put)).rejects.toThrow();
        expect(put).not.toHaveBeenCalled(); expect(f.reset).toHaveBeenCalledTimes(1);
    });
    test('rejects aggregate overflow after preserving the already uploaded file without replay', async () => {
        const f = browser(), put = jest.fn(async () => '/user/files/first.txt');
        await expect(upload(f.window, [new File([Buffer.alloc(3 * 1024 * 1024, 97)], 'one.txt'), new File([Buffer.alloc(2 * 1024 * 1024, 97)], 'two.txt')], () => '1', put)).rejects.toThrow(/4 MiB/);
        expect(put).toHaveBeenCalledTimes(1); expect(f.reset).toHaveBeenCalledTimes(1);
    });
    test.each(['read', 'upload'])('cancellation during %s prevents a late upload receipt or replay', async boundary => {
        const f = browser(), controller = new AbortController();
        let release, entered;
        const gate = new Promise(resolve => { release = resolve; }), started = new Promise(resolve => { entered = resolve; });
        const file = new File(['Text'], 'notes.txt');
        const bytes = await file.arrayBuffer();
        if (boundary === 'read') file.arrayBuffer = async () => { entered(); await gate; return bytes; };
        const put = jest.fn(async () => { entered(); await gate; return '/user/files/notes.txt'; });
        const pending = upload(f.window, [file], () => '1', put, controller.signal);
        const rejected = expect(pending).rejects.toThrow(/cancelled/);
        await started; controller.abort(); release(); await rejected;
        expect(put).toHaveBeenCalledTimes(boundary === 'read' ? 0 : 1);
        expect(f.reset).toHaveBeenCalledTimes(1);
    });
    test('upload failure resets input without manufacturing a receipt or retrying', async () => {
        const f = browser(), put = jest.fn(async () => { throw Error('Upload refused'); });
        await expect(upload(f.window, [new File(['Text'], 'notes.txt')], () => '1', put)).rejects.toThrow('Upload refused');
        expect(put).toHaveBeenCalledTimes(1); expect(f.reset).toHaveBeenCalledTimes(1);
    });

    test('uploads mixed text and media in original order with separate receipts and MIME metadata', async () => {
        const f = browser(), events = [], mediaAttachments = [];
        const files = [
            new File(['first'], 'first.txt', { type: 'text/plain' }),
            new File([Buffer.from([1, 2, 3])], 'image.photo.png', { type: 'image/png' }),
            new File(['second'], 'second.txt', { type: 'text/plain' }),
            new File([Buffer.from([4, 5])], 'sound.mp3', { type: 'audio/mpeg' }),
            new File([Buffer.from([6, 7])], 'clip.webm', { type: 'video/webm' }),
        ];
        const uploadFile = jest.fn(async name => { events.push('text'); return `/user/files/${name}`; });
        const uploadMedia = jest.fn(async (base64, folder, name, format) => {
            events.push(`media:${format}`);
            expect(Buffer.from(base64, 'base64').length).toBeGreaterThan(0);
            expect(folder).toBe('chat-1');
            expect(name).toMatch(/^\d+_42_[a-f\d]{32}$/);
            return `/user/images/${folder}/${name}.${format}`;
        });
        const result = await upload(f.window, files, () => '42', uploadFile, undefined, undefined, { upload: uploadMedia, subFolder: 'chat-1', attachments: mediaAttachments });
        expect(events).toEqual(['text', 'media:png', 'text', 'media:mp3', 'media:webm']);
        expect(uploadFile).toHaveBeenCalledTimes(2);
        expect(uploadMedia).toHaveBeenCalledTimes(3);
        expect(result).toHaveLength(2);
        expect(result.map(file => file.name)).toEqual(['first.txt', 'second.txt']);
        expect(mediaAttachments).toEqual([
            expect.objectContaining({ url: expect.stringMatching(/^\/user\/images\/chat-1\/.*\.png$/), type: 'image', title: 'image.photo.png', source: 'upload' }),
            expect.objectContaining({ url: expect.stringMatching(/^\/user\/images\/chat-1\/.*\.mp3$/), type: 'audio', title: 'sound.mp3', source: 'upload' }),
            expect.objectContaining({ url: expect.stringMatching(/^\/user\/images\/chat-1\/.*\.webm$/), type: 'video', title: 'clip.webm', source: 'upload' }),
        ]);
        expect(f.reset).toHaveBeenCalledTimes(1);
    });

    test('media cancellation does not publish a late attachment receipt', async () => {
        const f = browser(), controller = new AbortController(), attachments = [];
        let release, entered;
        const gate = new Promise(resolve => { release = resolve; }), started = new Promise(resolve => { entered = resolve; });
        const mediaUpload = jest.fn(async () => { entered(); await gate; return '/user/images/chat/late.png'; });
        const pending = upload(f.window, [new File([Buffer.from([1, 2, 3])], 'late.png', { type: 'image/png' })], () => '1', jest.fn(), controller.signal, undefined, { upload: mediaUpload, subFolder: 'chat', attachments });
        const rejected = expect(pending).rejects.toThrow(/cancelled/);
        await started; controller.abort(); release(); await rejected;
        expect(mediaUpload).toHaveBeenCalledTimes(1);
        expect(attachments).toEqual([]);
        expect(f.reset).toHaveBeenCalledTimes(1);
    });
    test.each([
        null, [{}], [{ url: 'https://elsewhere.invalid/notes.txt', name: 'notes.txt', size: 1, created: 1 }],
        [{ url: '/user/files/../notes.txt', name: 'notes.txt', size: 1, created: 1 }],
        [{ url: '/user/files/notes.txt', name: '../notes.txt', size: 1, created: 1 }],
        [{ url: '/user/files/notes.txt', name: 'notes.txt', size: 4 * 1024 * 1024 + 1, created: 1 }],
        [{ url: '/user/files/notes.txt', name: 'notes.txt', size: 1, created: -1 }],
    ].map(value => ({ value })))('rejects invalid source attachment receipts: %j', ({ value }) => {
        expect(() => sourceAttachmentFiles(value)).toThrow();
    });
});

describe('source composer validated file ownership', () => {
    async function composer() {
        const dom = new JSDOM('<html><body><div id="chat"></div><div id="form_sheld"><form id="send_form"><textarea id="send_textarea"></textarea></form></div></body></html>', { url: 'https://extension.invalid/' });
        const window = dom.window; htmlWindows.push(window);
        window.TextDecoder = TextDecoder;
        // JSDOM has no native file chooser/DataTransfer. The Chrome workflow
        // exercises the same control with real browser FileList instances.
        const selections = new WeakMap();
        Object.defineProperty(window.HTMLInputElement.prototype, 'files', { configurable: true, get() { return selections.get(this) ?? []; }, set(files) { selections.set(this, files); } });
        window.document.addEventListener('reset', event => { event.target.querySelector('input').files = []; }, true);
        window.DataTransfer = class { files = []; items = { add: file => this.files.push(file) }; };
        const core = installExtensionRuntime(window, { unsupported: name => { throw Error(name); }, diagnostic: error => { throw error; }, clean: value => value }, {}, 'en');
        const upload = jest.fn(), warning = jest.fn(); window.toastr = { warning };
        let take;
        const fileAttachments = {};
        const script = installExtensionScript(window, {
            ...core, browserDataEnabled: true, filesEnabled: true, uploadTextAttachments: upload,
            fileAttachments, uploadMessageAttachments: upload, setComposerUpload: callback => { take = callback; },
            unsupported: name => { throw Error(name); }, cleanup: { async initialize() {} }, browserDisplay: { async initialize() {} },
            request: async operation => {
                if (operation === 'attachments.snapshot') return { global: [], disabled: [], character: {} };
                if (operation === 'characters.snapshot') return { characters: [], chatId: 'main' };
                if (operation === 'chat.snapshot') return { bound: true, chat: [], chatMetadata: {} };
                if (operation === 'provider.status') return 'no_connection';
                if (operation === 'enums.snapshot') return { tags: [], tagMap: {} };
                throw Error(`Unexpected operation: ${operation}`);
            },
        });
        await script.initialize();
        const input = window.document.getElementById('file_form_input');
        const choose = files => { input.files = files; input.dispatchEvent(new window.Event('change')); };
        const drain = async () => { for (let index = 0; index < 24; index++) await Promise.resolve(); };
        return { window, script, input, upload, warning, choose, drain, take, fileAttachments };
    }
    test('manual send waits for validation and claims the selection only once', async () => {
        const f = await composer(), file = new File(['Notes'], 'notes.txt', { type: 'text/plain' });
        let release;
        file.arrayBuffer = () => new Promise(resolve => { release = () => resolve(new TextEncoder().encode('Notes').buffer); });
        f.upload.mockResolvedValue({ files: [{ name: file.name }], media: [] });
        f.choose([file]);
        const send = f.take(new AbortController().signal, false);
        await f.drain(); expect(f.upload).not.toHaveBeenCalled();
        await expect(f.take(new AbortController().signal, false)).rejects.toThrow('Another message');
        release();
        await expect(send).resolves.toEqual({ files: [{ name: 'notes.txt' }], media: [] });
        expect(f.upload.mock.calls.map(([files]) => [...files])).toEqual([[file]]);
        expect(f.input.files).toEqual([]); expect(f.input.form.hidden).toBe(true);
        f.window.dispatchEvent(new f.window.Event('pagehide'));
    });
    test.each(['reset', 'generation'])('%s releases a send before its file read settles', async mode => {
        const f = await composer(), original = new File(['Keep'], 'keep.txt', { type: 'text/plain' });
        f.choose([original]); await f.drain();
        let release;
        const stalled = new File(['Old'], 'old.txt', { type: 'text/plain' });
        stalled.arrayBuffer = () => new Promise(resolve => { release = () => resolve(new TextEncoder().encode('Old').buffer); });
        f.choose([stalled]);
        const rejected = expect(f.take(new AbortController().signal, false)).rejects.toThrow('cancelled');
        await f.drain();
        if (mode === 'reset') f.input.form.reset();
        else f.script.updateGenerationState({ isSendPress: true, isGroupGenerating: false });
        f.upload.mockResolvedValueOnce([{ name: original.name }]);
        const handoff = f.take(new AbortController().signal, true);
        await rejected;
        if (mode === 'reset') await expect(handoff).resolves.toBeUndefined();
        else {
            const prepared = await handoff;
            expect(prepared).toMatchObject({ files: [{ name: original.name }], media: [] });
            prepared.finish(true);
            f.script.updateGenerationState({ isSendPress: false, isGroupGenerating: false });
        }
        const next = new File(['New'], 'new.txt', { type: 'text/plain' });
        f.choose([next]); await f.drain();
        expect(f.input.files).toEqual([next]);
        release(); await f.drain();
        expect(f.input.files).toEqual([next]); expect(f.warning).not.toHaveBeenCalled();
        expect(f.upload.mock.calls.map(([files]) => [...files])).toEqual(mode === 'reset' ? [] : [[original]]);
        f.window.dispatchEvent(new f.window.Event('pagehide'));
    });
    test.each(['reset', 'new selection', 'cancel', 'generation', 'clear chat', 'pagehide'])('rejects a late manual upload after %s without resetting a newer draft', async reason => {
        const f = await composer(), controller = new AbortController();
        const newer = new File(['New'], 'new.txt', { type: 'text/plain' });
        let release;
        f.upload.mockImplementation(() => new Promise(resolve => { release = () => resolve({ files: [{ name: 'old.txt' }], media: [] }); }));
        f.choose([new File(['Old'], 'old.txt', { type: 'text/plain' })]); await f.drain();
        const pending = f.take(controller.signal, false);
        await f.drain();
        await expect(f.take(new AbortController().signal, true)).rejects.toThrow('Another message');
        await expect(f.fileAttachments.populateFileAttachment({ mes: 'Other' })).rejects.toThrow('Another message');
        if (reason === 'reset') f.input.form.reset();
        if (reason === 'new selection' || reason === 'reset') { f.choose([newer]); await f.drain(); }
        if (reason === 'cancel') controller.abort();
        if (reason === 'generation') await f.script.deactivateSendButtons();
        if (reason === 'clear chat') await f.script.clearChat();
        if (reason === 'pagehide') f.window.dispatchEvent(new f.window.Event('pagehide'));
        expect(f.upload.mock.calls[0][2].aborted).toBe(true);
        await expect(pending).rejects.toThrow('cancelled');
        release(); await f.drain();
        expect(f.upload).toHaveBeenCalledTimes(1);
        if (reason === 'new selection' || reason === 'reset') {
            expect(f.input.files).toEqual([newer]); expect(f.input.form.hidden).toBe(false);
            expect(f.input.form.querySelector('.file_name').textContent).toBe('new.txt');
        }
        if (reason === 'cancel') expect(f.input.files).toEqual([]);
        f.window.dispatchEvent(new f.window.Event('pagehide'));
    });
    test('failed validation does not silently send text without the selected file', async () => {
        const f = await composer();
        f.choose([new File([Uint8Array.of(0)], 'invalid.txt', { type: 'text/plain' })]);
        await expect(f.take(new AbortController().signal, false)).rejects.toThrow('cancelled');
        expect(f.warning).toHaveBeenCalledTimes(1); expect(f.upload).not.toHaveBeenCalled();
        f.window.dispatchEvent(new f.window.Event('pagehide'));
    });
    test.each(['upload error', 'cancel before receipt', 'deny after preparation'])('generation preserves its validated selection after %s', async mode => {
        const f = await composer(), file = new File(['Notes'], 'notes.txt', { type: 'text/plain' }), controller = new AbortController();
        f.choose([file]); await f.drain();
        if (mode === 'upload error') f.upload.mockRejectedValue(Error('Upload failed'));
        else if (mode === 'cancel before receipt') f.upload.mockImplementation(async () => { controller.abort(); return [{ name: file.name }]; });
        else f.upload.mockResolvedValue([{ name: file.name }]);
        if (mode === 'deny after preparation') {
            const prepared = await f.take(controller.signal, true);
            await expect(f.take(new AbortController().signal, true)).rejects.toThrow('Another message');
            prepared.finish(false); prepared.finish(true);
        } else await expect(f.take(controller.signal, true)).rejects.toThrow(/Upload failed|cancelled/);
        expect(f.input.files).toEqual([file]); expect(f.input.form.hidden).toBe(false);
        expect(f.upload).toHaveBeenCalledTimes(1);
        f.window.dispatchEvent(new f.window.Event('pagehide'));
    });
    test('authorized generation consumes its prepared selection once and a late receipt cannot clear a replacement', async () => {
        const f = await composer(), file = new File(['Notes'], 'notes.txt', { type: 'text/plain' });
        f.choose([file]); await f.drain(); f.upload.mockResolvedValue([{ name: file.name }]);
        const prepared = await f.take(new AbortController().signal, true);
        expect(f.input.files).toEqual([file]); prepared.finish(true);
        expect(f.input.files).toEqual([]); expect(f.input.form.hidden).toBe(true);
        const newer = new File(['New'], 'new.txt', { type: 'text/plain' }); f.choose([newer]); await f.drain();
        prepared.finish(true); expect(f.input.files).toEqual([newer]); expect(f.upload).toHaveBeenCalledTimes(1);
        f.window.dispatchEvent(new f.window.Event('pagehide'));
    });
    test.each(['source UI', 'managed turn', 'managed group'])('%s lock never hands off an unvalidated picker replacement', async mode => {
        const f = await composer(), original = new File(['Original'], 'original.txt', { type: 'text/plain' });
        f.choose([original]); await f.drain(); expect(f.input.files).toEqual([original]);
        let release, entered;
        const started = new Promise(resolve => { entered = resolve; });
        const candidate = new File(['Candidate'], 'candidate.txt', { type: 'text/plain' });
        candidate.arrayBuffer = () => new Promise(resolve => { release = () => resolve(new TextEncoder().encode('Candidate').buffer); entered(); });
        f.choose([candidate]);
        expect(f.input.files).toEqual([original]);
        await started;
        // A chooser can replace the native FileList before its change handler.
        f.input.files = [candidate];
        if (mode === 'source UI') await f.script.deactivateSendButtons();
        else f.script.updateGenerationState({ isSendPress: mode === 'managed turn', isGroupGenerating: mode === 'managed group' });
        expect(f.input.files).toEqual([original]);
        f.choose([new File(['Blocked'], 'blocked.txt', { type: 'text/plain' })]);
        expect(f.input.files).toEqual([original]);
        if (mode === 'source UI') await f.script.activateSendButtons();
        else f.script.updateGenerationState({ isSendPress: false, isGroupGenerating: false });
        release(); await f.drain();
        expect(f.input.files).toEqual([original]); expect(f.warning).not.toHaveBeenCalled(); expect(f.upload).not.toHaveBeenCalled();
        const next = new File(['Next'], 'next.txt', { type: 'text/plain' });
        f.choose([next]); await f.drain();
        expect(f.input.files).toEqual([original, next]);
        f.window.dispatchEvent(new f.window.Event('pagehide'));
    });
});

describe('actual source host pending-input ownership', () => {
    function inputHost(upload, onEvent = async () => {}, options = {}) {
        const window = options.window ?? parseHTML('<html><body><textarea id="send_textarea"></textarea><form id="file_form"><input id="file_form_input" type="file"></form></body></html>').window;
        const document = window.document;
        const input = document.querySelector('textarea'), fileInput = document.querySelector('input'), form = document.querySelector('form');
        // LinkeDOM lacks the browser's native input.form association.
        if (!options.window) Object.defineProperty(fileInput, 'form', { value: form });
        Object.defineProperty(fileInput, 'files', { value: [options.file ?? new File(['Notes'], 'notes.txt', { type: 'text/plain' })], writable: true });
        form.reset = jest.fn(() => { fileInput.files = []; });
        window.Handlebars = Handlebars;
        window.TextDecoder = TextDecoder;
        window.TextEncoder = TextEncoder;
        window.btoa = btoa;
        window.fflate = fflate;
        window.__loadSourcePdf = () => import('pdfjs-dist/legacy/build/pdf.mjs');
        Object.defineProperty(window, 'crypto', { value: { getRandomValues: webcrypto.getRandomValues.bind(webcrypto) }, configurable: true });
        const resourceCalls = [];
        if (options.resources) {
            let receive;
            window.__extensionEmbedding = {
                onMessage(handler) { receive = handler; },
                postMessage(message) {
                    if (message.type !== 'resource') return;
                    const handler = options.resources[message.operation];
                    resourceCalls.push([message.operation, message.args]);
                    if (!handler) return receive({ channel: message.channel, type: 'result', id: message.id, error: 'Unexpected resource request.' });
                    try { receive({ channel: message.channel, type: 'result', id: message.id, value: handler(message.args) }); }
                    catch (error) { receive({ channel: message.channel, type: 'result', id: message.id, error: error.message }); }
                },
            };
        }
        const put = jest.fn(upload ?? (async name => '/user/files/' + name));
        const modules = Object.fromEntries(['/scripts/power-user.js', '/scripts/reasoning.js', '/scripts/macros.js', '/scripts/RossAscends-mods.js', '/scripts/tokenizers.js', '/scripts/tags.js'].map(name => [name, {}]));
        modules['/scripts/power-user.js'].power_user = { message_token_count_enabled: false };
        modules['/scripts/RossAscends-mods.js'].getMessageTimeStamp = () => 'Today';
        const captured = Error('Source generation boundary captured');
        let source, attachments;
        const install = runInNewContext(`(${installServerExtensionHost.toString()})`, { window, document, parent: window, setTimeout, clearTimeout });
        const args = [
            { bundle: { name: 'test', extensionId: 'test/source-input', namespace: 'test', version: '1', isTavernHelper: false, base: '/', entries: [], modules: {}, templates: {}, css: [], html: '', libraries: {}, activate: null },
                channel: 'source-input', settings: {}, readOnly: false, locale: 'en', events: {}, hostModules: [], startupModules: [], presetSettingKeys: {},
                generationState: { isSendPress: false, isGroupGenerating: false }, promptInjectionEnabled: false, browserContext: true, dataEnabled: true, filesEnabled: true, browserGenerationEnabled: true, liveChatEnabled: options.live === true },
            () => ({ eventSource: { emit: onEvent }, events: {}, utils: { ...options.utils, getStringHash: () => '42' }, i18n: {}, popup: {} }),
            () => modules, () => ({}), () => ({}),
            () => ({ '/scripts/extensions/regex/engine.js': { getRegexedString: value => value, regex_placement: { USER_INPUT: 1 } } }),
            (w, host) => {
                attachments = host;
                // Keep source bias parsing real; isolate unrelated character/macro state.
                const result = {
                    extractMessageBias: installExtensionScript(w, host).extractMessageBias,
                    getBiasStrings: () => ({ messageBias: '', promptBias: '', isUserPromptBias: false }),
                    substituteParams: value => value,
                    setGroupCharacter() {},
                    chat: [],
                    appendGroupUserMessage() {},
                    addOneMessage() {},
                };
                modules.sourceScript = result;
                return result;
            },
            () => ({}),
            (_window, options) => { source = options.source; throw captured; },
            () => ({}), () => ({}), undefined, undefined, undefined, undefined, undefined, undefined,
            () => ({ uploadFileAttachment: put }), undefined, undefined, undefined, undefined,
            () => ({}), () => ({}), () => ({}), function TimedEffects() {},
            new Function(`return (${uploadSourceTextAttachments.toString()})`)(),
            undefined, undefined, new Function(`return (${extractSourceEpub.toString()})`)(), new Function(`return (${extractSourcePdf.toString()})`)(),
        ];
        expect(() => install(...args)).toThrow(captured);
        const changes = jest.fn(); input.addEventListener('input', changes);
        return { source, script: modules.sourceScript, input, fileInput, form, put, changes, window, attachments, resourceCalls, register: attachments.fileAttachments.registerFileConverter };
    }
    test.each(['application/x-article', 'application/vnd.oasis.opendocument.graphics', 'application/vnd.openxmlformats-officedocument.custom'].flatMap(type =>
        ['ordinary', 'group', 'message', 'bank'].map(kind => ({ type, kind }))))('uses the first matching converter once with the original file for $kind ($type)', async ({ type, kind }) => {
        const file = new File([Uint8Array.of(255)], 'article.bin', { type });
        const f = inputHost(undefined, undefined, { file });
        const convert = jest.fn(async () => '转换'), shadowed = jest.fn(() => 'wrong');
        expect(f.register(type.slice(0, type.lastIndexOf('/') + 1) + '*', convert)).toBeUndefined();
        f.register(file.type, shadowed);
        const signal = new AbortController().signal;
        if (kind === 'bank') await f.attachments.uploadDataBankAttachment(file, signal);
        else if (kind === 'message') await f.attachments.uploadMessageAttachments([file], 'Ada', signal);
        else if (kind === 'group') await f.source.prepareGroupUserInput(signal);
        else await f.source.takeInput('normal', false, signal);
        expect(convert.mock.calls).toEqual([[file]]); expect(convert.mock.calls[0][0]).toBe(file);
        expect(shadowed).not.toHaveBeenCalled();
        expect(f.put.mock.calls).toEqual([[expect.stringMatching(/\.txt$/), Buffer.from('转换').toString('base64')]]);
    });
    test('rejects invalid or duplicate converters and keeps built-in MIME precedence over wildcards', async () => {
        const file = new File(['  a  b '], 'article.md', { type: 'text/markdown' });
        const f = inputHost(undefined, undefined, { file }), convert = jest.fn(() => 'wrong');
        const error = jest.spyOn(f.window.console, 'error').mockImplementation(() => {});
        try {
            f.register(null, convert); f.register('text/*', null);
            f.register('text/*', convert); f.register('text/*', convert);
            f.register(file.type, convert); f.register('application/pdf', convert);
            expect(error.mock.calls).toEqual([['Invalid converter registration'], ['Invalid converter registration'], ...Array(3).fill(['Converter already registered'])]);
        } finally { error.mockRestore(); }
        await f.source.takeInput('normal', false, new AbortController().signal);
        expect(f.put.mock.calls[0][1]).toBe(btoa('a b')); expect(convert).not.toHaveBeenCalled();
    });
    test('uses the server Office plugin before registered converters and normalized text', async () => {
        const bytes = Uint8Array.of(0x50, 0x4b, 0x03, 0x04);
        const file = new File([bytes], 'article.docx', { type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' });
        const resources = {
            'office.probe': () => ({ ok: true }),
            'office.parse': ({ data }) => {
                expect(data).toBe(`data:${file.type};base64,${Buffer.from(bytes).toString('base64')}`);
                return { ok: true, text: ' Office\ttext\r\n\n\n\n\n\n' };
            },
        };
        const f = inputHost(undefined, undefined, { file, resources }), convert = jest.fn(() => 'wrong');
        f.register('application/*', convert);
        await f.source.takeInput('normal', false, new AbortController().signal);
        expect(convert).not.toHaveBeenCalled();
        expect(f.resourceCalls.map(call => call[0])).toEqual(['office.probe', 'office.parse']);
        expect(f.put.mock.calls).toEqual([[expect.stringMatching(/\.txt$/), Buffer.from('Office text').toString('base64')]]);
    });
    test('rejects Office upload when the server plugin probe is unavailable', async () => {
        const file = new File([Uint8Array.of(1)], 'article.odt', { type: 'application/vnd.oasis.opendocument.text' });
        const f = inputHost(undefined, undefined, { file, resources: { 'office.probe': () => ({ ok: false }) } });
        await expect(f.source.takeInput('normal', false, new AbortController().signal)).rejects.toThrow('Importing Office documents requires a server plugin.');
        expect(f.resourceCalls.map(call => call[0])).toEqual(['office.probe']);
        expect(f.put).not.toHaveBeenCalled();
    });
    test.each(['failure', 'binary', 'non-string', 'oversize', 'cancel', 'pagehide', 'freeze'])('never uploads a raw file or late converter result after %s', async reason => {
        const file = new File(['original'], 'note.bin', { type: 'application/vnd.oasis.opendocument.graphics' });
        const f = inputHost(undefined, undefined, { file }), controller = new AbortController();
        f.register(file.type, async () => {
            if (reason === 'failure') throw Error('conversion failed');
            if (reason === 'binary') return 'a\0b';
            if (reason === 'non-string') return 12;
            if (reason === 'oversize') return '汉'.repeat(1500000);
            if (reason === 'cancel') controller.abort();
            else f.window.dispatchEvent(new f.window.Event(reason));
            return 'late';
        });
        await expect(f.source.takeInput('normal', false, controller.signal)).rejects.toThrow(/conversion failed|valid UTF-8|4 MiB|cancelled|realm stopped/);
        expect(f.put).not.toHaveBeenCalled();
        if (reason === 'freeze' || reason === 'pagehide') expect(() => f.register('text/*', () => 'late')).toThrow(/realm stopped/);
    });
    function epubFile() {
        const entries = {
            'META-INF/container.xml': '<container xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OPS/package.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
            'OPS/package.opf': '<package xmlns="http://www.idpf.org/2007/opf" version="3.0"><manifest><item id="a" href="a.xhtml" media-type="application/xhtml+xml"/><item id="b" href="b.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="b"/><itemref idref="a"/><itemref idref="b"/></spine></package>',
            'OPS/a.xhtml': '<html xmlns="http://www.w3.org/1999/xhtml"><body><p> First   章 </p></body></html>',
            'OPS/b.xhtml': '<html xmlns="http://www.w3.org/1999/xhtml"><body><p> Second &amp; 章 </p></body></html>',
        };
        return new File([fflate.zipSync(Object.fromEntries(Object.entries(entries).map(([name, text]) => [name, fflate.strToU8(text)])))], 'chapters.epub', { type: 'application/epub+zip' });
    }
    test.each(['ordinary', 'group', 'message', 'bank'])('extracts EPUB spine text from the original File once for %s uploads', async kind => {
        const file = epubFile(), read = jest.spyOn(file, 'arrayBuffer');
        const dom = new JSDOM('<html><body><textarea id="send_textarea"></textarea><form id="file_form"><input id="file_form_input" type="file"></form></body></html>');
        htmlWindows.push(dom.window);
        const f = inputHost(undefined, undefined, { window: dom.window, file });
        const custom = jest.fn(() => 'incorrect fallback');
        f.register('application/*', custom);
        const signal = new AbortController().signal;
        let result;
        if (kind === 'bank') result = [await f.attachments.uploadDataBankAttachment(file, signal)];
        else if (kind === 'message') result = (await f.attachments.uploadMessageAttachments([file], 'Ada', signal)).files;
        else result = (await (kind === 'group' ? f.source.prepareGroupUserInput(signal) : f.source.takeInput('normal', false, signal))).files;
        expect(read).toHaveBeenCalledTimes(1); expect(read.mock.contexts[0]).toBe(file);
        expect(custom).not.toHaveBeenCalled();
        expect(f.put).toHaveBeenCalledTimes(1);
        expect(Buffer.from(f.put.mock.calls[0][1], 'base64').toString('utf8')).toBe('Second & 章\nFirst 章\nSecond & 章');
        if (kind !== 'bank') expect(result).toEqual([{ url: expect.stringContaining('/user/files/'), name: file.name, size: file.size, created: expect.any(Number) }]);
    });
    test.each(['ordinary', 'group', 'message', 'bank'])('extracts PDF pages from the original File once for %s uploads', async kind => {
        const fixture = createSourcePdfFixture();
        const file = new File([Buffer.from(fixture.base64, 'base64')], fixture.name, { type: 'application/pdf' }), read = jest.spyOn(file, 'arrayBuffer');
        const dom = new JSDOM('<html><body><textarea id="send_textarea"></textarea><form id="file_form"><input id="file_form_input" type="file"></form></body></html>');
        htmlWindows.push(dom.window);
        const f = inputHost(undefined, undefined, { window: dom.window, file }), custom = jest.fn(() => 'wrong');
        f.register('application/*', custom);
        const signal = new AbortController().signal;
        let result;
        if (kind === 'bank') result = [await f.attachments.uploadDataBankAttachment(file, signal)];
        else if (kind === 'message') result = (await f.attachments.uploadMessageAttachments([file], 'Ada', signal)).files;
        else result = (await (kind === 'group' ? f.source.prepareGroupUserInput(signal) : f.source.takeInput('normal', false, signal))).files;
        expect(read).toHaveBeenCalledTimes(1); expect(read.mock.contexts[0]).toBe(file);
        expect(custom).not.toHaveBeenCalled(); expect(f.put).toHaveBeenCalledTimes(1);
        expect(Buffer.from(f.put.mock.calls[0][1], 'base64').toString('utf8')).toBe(fixture.expected);
        if (kind !== 'bank') expect(result).toEqual([{ url: expect.stringContaining('/user/files/'), name: file.name, size: file.size, created: expect.any(Number) }]);
    });
    test.each(['invalid', 'cancel', 'pagehide', 'freeze'])('never uploads binary EPUB or late extracted text after %s', async reason => {
        const file = reason === 'invalid' ? new File(['not a ZIP'], 'broken.epub', { type: 'application/epub+zip' }) : epubFile();
        const dom = new JSDOM('<html><body><textarea id="send_textarea"></textarea><form id="file_form"><input id="file_form_input" type="file"></form></body></html>');
        htmlWindows.push(dom.window);
        const f = inputHost(undefined, undefined, { window: dom.window, file }), controller = new AbortController();
        const read = file.arrayBuffer.bind(file);
        jest.spyOn(file, 'arrayBuffer').mockImplementation(async () => {
            const data = await read();
            if (reason === 'cancel') controller.abort();
            else if (reason !== 'invalid') f.window.dispatchEvent(new f.window.Event(reason));
            return data;
        });
        await expect(f.source.takeInput('normal', false, controller.signal)).rejects.toThrow(/EPUB|cancelled|realm stopped/);
        expect(f.put).not.toHaveBeenCalled();
    });
    test.each(['invalid', 'cancel', 'pagehide', 'freeze'])('never uploads binary PDF or late extracted text after %s', async reason => {
        const fixture = createSourcePdfFixture();
        const file = new File([reason === 'invalid' ? 'not a PDF' : Buffer.from(fixture.base64, 'base64')], fixture.name, { type: 'application/pdf' });
        const dom = new JSDOM('<html><body><textarea id="send_textarea"></textarea><form id="file_form"><input id="file_form_input" type="file"></form></body></html>');
        htmlWindows.push(dom.window);
        const f = inputHost(undefined, undefined, { window: dom.window, file }), controller = new AbortController(), read = file.arrayBuffer.bind(file);
        jest.spyOn(file, 'arrayBuffer').mockImplementation(async () => {
            const data = await read();
            if (reason === 'cancel') controller.abort();
            else if (reason !== 'invalid') f.window.dispatchEvent(new f.window.Event(reason));
            return data;
        });
        await expect(f.source.takeInput('normal', false, controller.signal)).rejects.toThrow(/PDF|cancelled|realm stopped|realm retired/);
        expect(f.put).not.toHaveBeenCalled();
    });
    test.each(['ordinary', 'group'])('actual source host converts HTML before uploading %s pending input', async kind => {
        const html = htmlBrowser(), file = new File(['<body><p>原文 &amp; text</p><script>LEAK</script></body>'], 'notes.html', { type: 'text/html' });
        const f = inputHost(async (_name, data) => {
            expect(Buffer.from(data, 'base64').toString('utf8')).toBe('原文 & text');
            return '/user/files/html.txt';
        }, undefined, { ...html, file });
        f.input.value = 'Question';
        const signal = new AbortController().signal;
        const result = await (kind === 'ordinary' ? f.source.takeInput('normal', false, signal) : f.source.prepareGroupUserInput(signal));
        expect(result.files).toEqual([{ url: '/user/files/html.txt', name: 'notes.html', size: file.size, created: expect.any(Number) }]);
        expect(f.put).toHaveBeenCalledTimes(1); expect(f.form.reset).not.toHaveBeenCalled();
        f.source.commitInput(signal); expect(f.form.reset).toHaveBeenCalledTimes(1);
    });
    test.each([
        ['normal', false, '{{bias "Only bias"}}', false],
        ['normal', false, '{{bias ""}} {{getvar::unexecuted}}', false],
        ['normal', false, '{{bias "Only bias"}} literal text', true],
        ['normal', false, '{{bias', true],
        ['continue', false, '{{bias "Only bias"}}', true],
        ['continue', false, '', false],
        ['normal', true, 'Automatic draft', false],
        ['normal', false, '', true],
    ])('prepares only source-eligible attachments and consumes after consent (%s, automatic=%s, input=%j)', async (type, automatic, text, attaches) => {
        const f = inputHost(); f.input.value = text;
        const signal = new AbortController().signal;
        const result = await f.source.takeInput(type, automatic, signal);
        expect(attaches ? result.input : result).toBe(text);
        if (attaches) expect(result.files).toEqual([{ url: expect.stringMatching(/^\/user\/files\/\d+_42_[a-f\d]{32}\.txt$/), name: 'notes.txt', size: 5, created: expect.any(Number) }]);
        expect(f.put).toHaveBeenCalledTimes(attaches ? 1 : 0);
        expect(f.input.value).toBe(text); expect(f.form.reset).not.toHaveBeenCalled(); expect(f.changes).not.toHaveBeenCalled();
        f.source.commitInput(signal); f.source.commitInput(signal);
        expect(f.form.reset).toHaveBeenCalledTimes(attaches ? 1 : 0);
        expect(f.fileInput.files).toHaveLength(attaches ? 0 : 1);
        expect(f.input.value).toBe(''); expect(f.changes).toHaveBeenCalledTimes(1);
    });
    test.each(['upload error', 'denied', 'new draft'])('ordinary preparation preserves unconsumed input for %s', async mode => {
        const f = inputHost(mode === 'upload error' ? async () => { throw Error('Upload failed'); } : undefined);
        const controller = new AbortController(); f.input.value = 'Captured input';
        if (mode === 'upload error') await expect(f.source.takeInput('normal', false, controller.signal)).rejects.toThrow('Upload failed');
        else {
            await expect(f.source.takeInput('normal', false, controller.signal)).resolves.toMatchObject({ input: 'Captured input', files: [{ name: 'notes.txt' }] });
            await expect(f.source.takeInput('normal', false, controller.signal)).rejects.toThrow('already prepared');
            if (mode === 'new draft') { f.input.value = 'New draft'; f.source.commitInput(controller.signal); }
            else { controller.abort(); f.source.commitInput(controller.signal); }
        }
        expect(f.input.value).toBe(mode === 'new draft' ? 'New draft' : 'Captured input');
        expect(f.changes).not.toHaveBeenCalled(); expect(f.put).toHaveBeenCalledTimes(1);
        expect(f.form.reset).toHaveBeenCalledTimes(mode === 'new draft' ? 1 : 0);
        expect(f.fileInput.files).toHaveLength(mode === 'new draft' ? 0 : 1);
    });
    test('only the authorized input clear dispatches a bubbling event and preserves a listener replacement', async () => {
        const f = inputHost(), signal = new AbortController().signal; f.input.value = 'Captured input';
        f.input.addEventListener('input', () => { f.input.value = 'New synchronous draft'; });
        await f.source.takeInput('normal', false, signal);
        expect(f.input.value).toBe('Captured input'); expect(f.changes).not.toHaveBeenCalled();
        f.source.commitInput(signal); expect(f.input.value).toBe('New synchronous draft'); expect(f.changes).toHaveBeenCalledTimes(1);
    });
    test('a concurrently retyped equal-text draft is not consumed by the original consent', async () => {
        const f = inputHost(), signal = new AbortController().signal; f.input.value = 'Same text';
        await f.source.takeInput('normal', false, signal);
        f.input.value = 'Edited'; f.input.dispatchEvent(new f.window.Event('input', { bubbles: true }));
        f.input.value = 'Same text'; f.input.dispatchEvent(new f.window.Event('input', { bubbles: true }));
        f.source.commitInput(signal);
        expect(f.input.value).toBe('Same text'); expect(f.changes).toHaveBeenCalledTimes(2); expect(f.put).toHaveBeenCalledTimes(1);
    });
    test.each(['ordinary', 'group'])('an awaited %s upload retains its captured input without erasing a newer draft', async kind => {
        let entered, release;
        const started = new Promise(resolve => { entered = resolve; }), gate = new Promise(resolve => { release = resolve; });
        const f = inputHost(async name => { entered(); await gate; return '/user/files/' + name; });
        f.input.value = 'Captured input';
        const signal = new AbortController().signal;
        const pending = kind === 'ordinary' ? f.source.takeInput('normal', false, signal) : f.source.prepareGroupUserInput(signal);
        await started;
        expect(f.input.value).toBe('Captured input');
        expect(f.changes).not.toHaveBeenCalled();
        f.input.value = 'Newer unsent draft'; release();
        expect(await pending).toMatchObject({ input: 'Captured input', files: [{ name: 'notes.txt' }] });
        f.source.commitInput(signal);
        expect(f.input.value).toBe('Newer unsent draft'); expect(f.changes).not.toHaveBeenCalled(); expect(f.put).toHaveBeenCalledTimes(1);
    });
    test.each(['ordinary', 'group'])('cancellation during %s upload preserves the unconsumed draft and returns no late handoff', async kind => {
        let entered, release;
        const started = new Promise(resolve => { entered = resolve; }), gate = new Promise(resolve => { release = resolve; });
        const f = inputHost(async name => { entered(); await gate; return '/user/files/' + name; });
        f.input.value = 'Retained draft'; const controller = new AbortController();
        const pending = kind === 'ordinary' ? f.source.takeInput('normal', false, controller.signal) : f.source.prepareGroupUserInput(controller.signal);
        const rejected = expect(pending).rejects.toThrow(/cancelled/);
        await started;
        expect(f.input.value).toBe('Retained draft');
        expect(f.changes).not.toHaveBeenCalled();
        controller.abort(); release(); await rejected;
        expect(f.input.value).toBe('Retained draft'); expect(f.changes).not.toHaveBeenCalled(); expect(f.put).toHaveBeenCalledTimes(1);
    });
    test.each(['unchanged', 'edited', 'cancelled'])('group publication clears only its own draft after rendering (%s)', async mode => {
        const seen = [], controller = new AbortController();
        const f = inputHost(undefined, async () => {
            seen.push(f.input.value);
            if (seen.length === 2 && mode === 'edited') f.input.value = 'New draft';
            if (seen.length === 2 && mode === 'cancelled') controller.abort();
        }, { live: true });
        f.input.value = 'Original';
        await f.source.prepareGroupUserInput(controller.signal);
        const message = { name: 'User', mes: 'Already committed input', is_user: true };
        // The canonical projection and renderer have separate behavior suites;
        // this boundary owns only awaited hooks and the pending input draft.
        f.script.chat.push(message);
        await f.source.publishGroupUserMessage({ messageIndex: 0, message }, async () => {}, controller.signal);
        expect(seen).toEqual(['Original', 'Original']);
        expect(f.input.value).toBe(mode === 'edited' ? 'New draft' : mode === 'cancelled' ? 'Original' : '');
        expect(f.changes).toHaveBeenCalledTimes(mode === 'unchanged' ? 1 : 0);
    });
});

describe('native source media writes', () => {
    async function png() {
        return new SourceImageJimp({ width: 8, height: 4, color: 0x4b8fdfff }).getBuffer('image/png');
    }

    test('stores real validated media bytes beneath a sanitized safe folder', async () => {
        const f = fixture(), bytes = await png(), requestedFolder = '../safe album', folder = sanitize(requestedFolder);
        const url = writeSourceMedia(f.session, { dataBase64: bytes.toString('base64'), format: 'png', subFolder: requestedFolder, fileName: 'user_image' }, f.host.assertActive);
        const target = path.join(f.directories.userImages, folder, 'user_image.png');
        expect(url).toBe(`/user/images/${encodeURIComponent(folder)}/user_image.png`);
        expect(fs.readFileSync(target)).toEqual(bytes);
        expect(fs.existsSync(path.join(f.directories.userImages, '..', 'safe album'))).toBe(false);
    });

    test.each(['extended', 'to-end'])('stores MP4 media boxes with %s length without rewriting bytes', mode => {
        const f = fixture(), ftyp = Buffer.alloc(16), media = Buffer.alloc(mode === 'extended' ? 17 : 9);
        ftyp.writeUInt32BE(16, 0); ftyp.write('ftypisom', 4, 'ascii');
        media.writeUInt32BE(mode === 'extended' ? 1 : 0, 0); media.write('mdat', 4, 'ascii');
        if (mode === 'extended') media.writeBigUInt64BE(BigInt(media.length), 8);
        media[media.length - 1] = 1;
        const bytes = Buffer.concat([ftyp, media]);
        const url = writeSourceMedia(f.session, { dataBase64: bytes.toString('base64'), format: 'mp4', subFolder: '', fileName: 'sized-media' }, f.host.assertActive);
        expect(url).toBe('/user/images/sized-media.mp4');
        expect(fs.readFileSync(path.join(f.directories.userImages, 'sized-media.mp4'))).toEqual(bytes);
    });

    test('rejects media bytes whose detected type disagrees with the declared format', async () => {
        const f = fixture(), bytes = await png();
        expect(() => writeSourceMedia(f.session, { dataBase64: bytes.toString('base64'), format: 'mp3', subFolder: '', fileName: 'wrong-type' }, f.host.assertActive)).toThrow();
        expect(fs.existsSync(path.join(f.directories.userImages, 'wrong-type.mp3'))).toBe(false);
    });

    test('enforces the 4 MiB media byte bound before publishing', async () => {
        const f = fixture(), bytes = Buffer.alloc(4 * 1024 * 1024 + 1, 1);
        expect(() => writeSourceMedia(f.session, { dataBase64: bytes.toString('base64'), format: 'png', subFolder: '', fileName: 'oversized' }, f.host.assertActive)).toThrow(/4 MiB|bounded/i);
        expect(fs.existsSync(path.join(f.directories.userImages, 'oversized.png'))).toBe(false);
    });

    test('rechecks ownership after staging and removes an unpublished file on owner loss', async () => {
        const f = fixture(), bytes = await png(), fsync = fs.fsyncSync.bind(fs);
        jest.spyOn(fs, 'fsyncSync').mockImplementation(descriptor => { fsync(descriptor); f.loseOwner(); });
        expect(() => writeSourceMedia(f.session, { dataBase64: bytes.toString('base64'), format: 'png', subFolder: 'chat', fileName: 'lost-owner' }, f.host.assertActive)).toThrow(/owner lost/);
        expect(fs.existsSync(path.join(f.directories.userImages, 'chat', 'lost-owner.png'))).toBe(false);
    });
});
