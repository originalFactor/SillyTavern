import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, jest, test } from '@jest/globals';
import { SETTINGS_FILE, USER_DIRECTORY_TEMPLATE } from '../dist/src/constants.js';
import { readCharacter, readSettings, writeSettings } from '../dist/src/headless/session.js';
import { saveCharacter } from '../dist/src/headless/character-management.js';
import { listPersonas } from '../dist/src/headless/persona-management.js';
import { createNativeAvatarApi, prepareSourcePersonaAvatar, readCharacterAvatar, readPersonaAvatar, readPersonaAvatarNames, savePersonaAvatar } from '../dist/src/headless/tavern-helper-avatars.js';

const temporaryRoots = [];
afterEach(() => {
    jest.restoreAllMocks();
    for (const root of temporaryRoots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function fixture({ personas = [], selectedPersona = '' } = {}) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'native-helper-avatars-'));
    temporaryRoots.push(root);
    const directories = Object.fromEntries(Object.entries(USER_DIRECTORY_TEMPLATE).map(([key, value]) => [key, path.join(root, value)]));
    for (const directory of Object.values(directories)) fs.mkdirSync(directory, { recursive: true });
    const personaNames = Object.fromEntries(personas.map(([id, name]) => [id, name]));
    const personaDescriptions = Object.fromEntries(personas.map(([id]) => [id, { description: `bio:${id}`, title: 'kept title', connections: [{ provider: 'unchanged' }] }]));
    writeSettings(directories, {
        username: 'Avatar test user', user_avatar: selectedPersona,
        oai_settings: { chat_completion_source: 'openai', openai_model: 'private-provider-setting' },
        power_user: { personas: personaNames, persona_descriptions: personaDescriptions, default_persona: personas[0]?.[0] ?? null },
    });
    const session = { handle: 'native-helper-avatar-test', directories, settings: readSettings(directories), extensionSettings: {}, userName: 'Avatar test user', characterAvatar: '' };
    let active = true;
    let selection = { characterId: null, chatId: null };
    const host = {
        session: () => session,
        selection: () => selection,
        assertActive: () => { if (!active) throw new Error('owner lost'); },
        emit: async () => {},
        diagnostic: () => {},
        applyMacroLike: text => text,
    };
    return {
        root, directories, session, host,
        api: createNativeAvatarApi(host),
        selectCharacter(id) { selection = { ...selection, characterId: id }; },
        loseOwner() { active = false; },
    };
}

function packagedPng() {
    return fs.readFileSync(path.join(process.cwd(), 'default', 'content', 'default_Seraphina.png'));
}

function crc32(bytes) {
    let crc = 0xffffffff;
    for (const byte of bytes) {
        crc ^= byte;
        for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
    return (crc ^ 0xffffffff) >>> 0;
}

function customPng(source = packagedPng()) {
    const type = Buffer.from('tEXt', 'ascii');
    const data = Buffer.from('native-helper\\0custom', 'latin1');
    const chunk = Buffer.alloc(4 + type.length + data.length + 4);
    chunk.writeUInt32BE(data.length, 0);
    type.copy(chunk, 4);
    data.copy(chunk, 4 + type.length);
    chunk.writeUInt32BE(crc32(Buffer.concat([type, data])), 4 + type.length + data.length);
    return Buffer.concat([source.subarray(0, source.length - 12), chunk, source.subarray(source.length - 12)]);
}

function registerAvatarFiles(f, ids, png = packagedPng()) {
    for (const id of ids) fs.writeFileSync(path.join(f.directories.avatars, id), png);
}

async function createCharacter(f, id = 'alice', name = 'Alice') {
    await saveCharacter(f.session, {
        characterId: id,
        card: { name, description: 'card data preserved', spec: 'chara_card_v2', data: { name, description: 'card data preserved' } },
    });
}

describe('source Persona avatar filename inventory', () => {
    test('reads real image files including unregistered and non-PNG images, never absent named Personas or pixels', () => {
        const f = fixture({ personas: [['missing.png', 'Missing']] });
        const names = ['用户 #1%.png', 'z.png', 'A.JPG', 'orphan.webp', 'drawing.svg', 'space name.gif'];
        for (const name of names) fs.writeFileSync(path.join(f.directories.avatars, name), 'Filename inventory never decodes pixels');
        fs.writeFileSync(path.join(f.directories.avatars, 'notes.txt'), 'Ignore');
        fs.mkdirSync(path.join(f.directories.avatars, 'directory.png'));
        const settings = fs.readFileSync(path.join(f.root, 'settings.json'));
        const read = jest.spyOn(fs, 'readFileSync');
        expect(readPersonaAvatarNames(f.session)).toEqual([...names].sort(Intl.Collator().compare));
        expect(read).not.toHaveBeenCalled(); read.mockRestore();
        expect(fs.readFileSync(path.join(f.root, 'settings.json'))).toEqual(settings);
    });
    test('returns an empty directory without inventing the selected or packaged avatar', () => {
        const f = fixture({ personas: [['missing.png', 'Missing']], selectedPersona: 'missing.png' });
        expect(readPersonaAvatarNames(f.session)).toEqual([]);
    });
    test.each([true, false])('accepts the exact image or scan budget without truncation (images=%s)', images => {
        const f = fixture(); let index = 0;
        const limit = images ? 512 : 10_000, closeSync = jest.fn();
        jest.spyOn(fs, 'opendirSync').mockReturnValue({ closeSync, readSync: () => index < limit ? { name: `${index++}.${images ? 'png' : 'txt'}`, isFile: () => true } : null });
        expect(readPersonaAvatarNames(f.session)).toEqual(images ? Array.from({ length: 512 }, (_, n) => `${n}.png`).sort(Intl.Collator().compare) : []);
        expect(closeSync).toHaveBeenCalledTimes(1);
    });
    test('rejects a linked directory even when its target remains inside the account', () => {
        const f = fixture(), target = f.directories.avatars + '-real';
        fs.renameSync(f.directories.avatars, target);
        fs.symlinkSync(target, f.directories.avatars, 'junction');
        expect(() => readPersonaAvatarNames(f.session)).toThrow('not a regular directory');
    });
    test('ignores nonregular image entries and rejects a directory changed during scanning', () => {
        const f = fixture(); let returned = false;
        const original = fs.statSync(f.directories.avatars);
        jest.spyOn(fs, 'opendirSync').mockReturnValue({ closeSync() {}, readSync: () => {
            if (returned) return null;
            returned = true; fs.utimesSync(f.directories.avatars, original.atime, new Date(original.mtimeMs + 5000));
            return { name: 'linked.png', isFile: () => false };
        } });
        expect(() => readPersonaAvatarNames(f.session)).toThrow('directory changed during inventory');
    });
    test('rejects image and directory entry overflows instead of returning a partial list', () => {
        const f = fixture();
        const closeSync = jest.fn();
        const open = jest.spyOn(fs, 'opendirSync');
        for (const images of [true, false]) {
            let index = 0;
            open.mockReturnValue({ closeSync, readSync: () => ({ name: `${index++}.${images ? 'png' : 'txt'}`, isFile: () => true }) });
            expect(() => readPersonaAvatarNames(f.session)).toThrow(images ? '512 images' : '10000 entries');
        }
        expect(closeSync).toHaveBeenCalledTimes(2); open.mockRestore();
    });
    test('rejects missing or out-of-account avatar directories and replacement during inventory', () => {
        const f = fixture();
        expect(() => readPersonaAvatarNames({ ...f.session, directories: { ...f.directories, avatars: path.join(f.root, 'absent') } })).toThrow('not found');
        expect(() => readPersonaAvatarNames({ ...f.session, directories: { ...f.directories, avatars: path.dirname(f.root) } })).toThrow('outside');
        const original = fs.opendirSync;
        const open = jest.spyOn(fs, 'opendirSync').mockImplementation(directory => {
            const result = original(directory);
            fs.renameSync(directory, directory + '-retired'); fs.mkdirSync(directory);
            return result;
        });
        expect(() => readPersonaAvatarNames(f.session)).toThrow('directory changed'); open.mockRestore();
    });
});

describe('prepared source Persona images', () => {
    test('reuses existing image bytes, defaults missing images, and consumes each publication once', async () => {
        const f = fixture();
        const original = Buffer.from('legacy avatar bytes are not a new upload'); registerAvatarFiles(f, ['existing.png'], original);
        const existing = path.join(f.directories.avatars, 'existing.png'), before = fs.statSync(existing);
        const reuse = await prepareSourcePersonaAvatar(f.session, 'existing.png', undefined, f.host.assertActive);
        expect(reuse()).toBe(false);
        expect(fs.statSync(existing).mtimeMs).toBe(before.mtimeMs);
        expect(fs.readFileSync(existing)).toEqual(original);
        expect(() => reuse()).toThrow(/cannot be replayed/);
        const publish = await prepareSourcePersonaAvatar(f.session, 'fresh.png', undefined, f.host.assertActive);
        expect(fs.existsSync(path.join(f.directories.avatars, 'fresh.png'))).toBe(false);
        expect(publish()).toBe(true);
        expect(fs.readFileSync(path.join(f.directories.avatars, 'fresh.png'))).toEqual(fs.readFileSync(path.join(process.cwd(), 'default/content/companion-user.png')));
        expect(() => publish()).toThrow(/cannot be replayed/);
        await expect(prepareSourcePersonaAvatar(f.session, 'missing.png', 'missing.png', f.host.assertActive)).rejects.toMatchObject({ status: 404 });
    });

    test.each(['target', 'source', 'owner', 'directory', 'creation'])('does not publish a prepared copy after its %s changes', async kind => {
        const f = fixture(), small = fs.readFileSync(path.join(process.cwd(), 'default/content/companion-user.png'));
        if (kind !== 'creation') registerAvatarFiles(f, ['target.png'], small);
        registerAvatarFiles(f, ['source.png'], customPng(small));
        const commit = await prepareSourcePersonaAvatar(f.session, 'target.png', 'source.png', f.host.assertActive);
        if (kind === 'target' || kind === 'creation') registerAvatarFiles(f, ['target.png'], customPng(small));
        else if (kind === 'source') registerAvatarFiles(f, ['source.png'], small);
        else if (kind === 'owner') f.loseOwner();
        else {
            fs.renameSync(f.directories.avatars, path.join(f.root, 'old-avatars'));
            fs.mkdirSync(f.directories.avatars);
            registerAvatarFiles(f, ['target.png', 'source.png'], small);
        }
        const before = fs.readFileSync(path.join(f.directories.avatars, 'target.png'));
        expect(() => commit()).toThrow(/changed|owner lost/i);
        expect(fs.readFileSync(path.join(f.directories.avatars, 'target.png'))).toEqual(before);
        expect(fs.readdirSync(f.directories.avatars).sort()).toEqual(['source.png', 'target.png']);
    });

    test('rejects symlinked image inputs before copying or publishing metadata', async () => {
        const f = fixture(), small = fs.readFileSync(path.join(process.cwd(), 'default/content/companion-user.png'));
        const outside = path.join(f.root, 'outside.png'), source = path.join(f.directories.avatars, 'source.png');
        fs.writeFileSync(outside, small);
        try { fs.symlinkSync(outside, source); }
        catch (error) { if (['EPERM', 'EACCES', 'ENOTSUP'].includes(error.code)) return; throw error; }
        await expect(prepareSourcePersonaAvatar(f.session, 'new.png', 'source.png', f.host.assertActive)).rejects.toMatchObject({ status: 400 });
        await expect(prepareSourcePersonaAvatar(f.session, 'source.png', undefined, f.host.assertActive)).rejects.toMatchObject({ status: 400 });
        expect(fs.existsSync(path.join(f.directories.avatars, 'new.png'))).toBe(false);
        expect(fs.readFileSync(outside)).toEqual(small);
    });
});

describe('native avatar services', () => {
    test('returns the exact character PNG bytes and card revision', async () => {
        const f = fixture();
        await createCharacter(f);
        const card = await readCharacter(f.session, 'alice');
        const source = fs.readFileSync(path.join(f.directories.characters, 'alice.png'));
        const avatar = await readCharacterAvatar(f.session, 'alice');

        expect(avatar).toMatchObject({ id: 'alice', fileName: 'alice.png', mimeType: 'image/png', byteLength: source.length, revision: card.revision });
        expect(avatar.bytes).toEqual(source);
        expect(avatar.revision).toBe(crypto.createHash('sha256').update(source).digest('hex'));
    });

    test('reads default and custom persona PNGs but not unregistered owned files', async () => {
        const f = fixture({ personas: [['reader.png', 'Reader'], ['custom.png', 'Custom']], selectedPersona: 'reader.png' });
        const defaultBytes = packagedPng();
        const customBytes = await customPng();
        registerAvatarFiles(f, ['reader.png'], defaultBytes);
        registerAvatarFiles(f, ['custom.png', 'private.png'], customBytes);

        expect((await readPersonaAvatar(f.session, 'reader.png')).bytes).toEqual(defaultBytes);
        expect((await readPersonaAvatar(f.session, 'custom.png')).bytes).toEqual(customBytes);
        await expect(readPersonaAvatar(f.session, 'private.png')).rejects.toMatchObject({ status: 404 });
        const avatarPath = f.api.getPersonaAvatarPath('Reader');
        expect(avatarPath).toBe('./User Avatars/reader.png');
        expect(f.api.getPersonaAvatarPath()).toBe(avatarPath);
        expect(f.api.getPersonaAvatarPath('private.png')).toBeNull();
    });

    test('replaces only the persona image and rejects stale image or catalog revisions', async () => {
        const f = fixture({ personas: [['reader.png', 'Reader']], selectedPersona: 'reader.png' });
        const original = packagedPng();
        const replacement = await customPng();
        registerAvatarFiles(f, ['reader.png'], original);
        const catalog = listPersonas(f.session);
        const originalRevision = crypto.createHash('sha256').update(original).digest('hex');
        const settingsFile = path.join(f.directories.root, SETTINGS_FILE);
        const settingsBefore = fs.readFileSync(settingsFile);
        const saved = await savePersonaAvatar(f.session, 'reader.png', {
            expectedRevision: originalRevision,
            expectedPersonaRevision: catalog.revision,
            dataBase64: replacement.toString('base64'),
        });

        expect(saved.bytes).toEqual(replacement);
        expect(saved.revision).toBe(crypto.createHash('sha256').update(replacement).digest('hex'));
        expect(fs.readFileSync(settingsFile)).toEqual(settingsBefore);
        expect(readSettings(f.directories).power_user.persona_descriptions['reader.png']).toMatchObject({ description: 'bio:reader.png', title: 'kept title', connections: [{ provider: 'unchanged' }] });
        await expect(savePersonaAvatar(f.session, 'reader.png', {
            expectedRevision: originalRevision,
            expectedPersonaRevision: catalog.revision,
            dataBase64: original.toString('base64'),
        })).rejects.toMatchObject({ status: 409 });

        const current = listPersonas(f.session);
        const changedSettings = readSettings(f.directories);
        changedSettings.power_user.persona_descriptions['reader.png'].title = 'newer title';
        writeSettings(f.directories, changedSettings);
        await expect(savePersonaAvatar(f.session, 'reader.png', {
            expectedRevision: saved.revision,
            expectedPersonaRevision: current.revision,
            dataBase64: original.toString('base64'),
        })).rejects.toMatchObject({ status: 409 });
        expect(fs.readFileSync(path.join(f.directories.avatars, 'reader.png'))).toEqual(replacement);
    });

    test('keeps source character catalog order distinct from exact-ID pixel lookups and Persona paths', async () => {
        const f = fixture({ personas: [['one.png', 'Twin'], ['two.png', 'Twin']], selectedPersona: 'one.png' });
        registerAvatarFiles(f, ['one.png', 'two.png']);
        await createCharacter(f, 'alice', 'Zed');
        await createCharacter(f, 'zed', 'Zed');
        await createCharacter(f, 'first', 'Shared');
        await createCharacter(f, 'second', 'Shared');
        expect(f.api.getCharAvatarPath('Zed')).toBe('/characters/alice.png');
        expect(f.api.getCharAvatarPath('zed.png')).toBe('/characters/zed.png');
        expect(f.api.getCharAvatarPath('Shared')).toBe('/characters/first.png');
        expect((await f.api.getCharacterAvatar('Zed')).id).toBe('zed');
        await expect(f.api.getCharacterAvatar('Shared')).rejects.toThrow(/ambiguous/i);
        expect(f.api.getPersonaAvatarPath('Twin')).toBeNull();
        expect(f.api.getPersonaAvatarPath('one.png')).toBe('./User Avatars/one.png');
        expect(f.api.getCharAvatarPath('missing')).toBeNull();
        expect(f.api.getPersonaAvatarPath('missing')).toBeNull();
        expect(f.api.getCharAvatarPath('current')).toBeNull();
        f.selectCharacter('deleted');
        expect(f.api.getCharAvatarPath('current')).toBeNull();
        fs.unlinkSync(path.join(f.directories.avatars, 'one.png'));
        expect(f.api.getPersonaAvatarPath('current')).toBe('./User Avatars/one.png');
    });

    test('matches Persona avatar names with the same locale-independent casing as Persona details', async () => {
        const f = fixture({ personas: [['latin-i.png', 'I'], ['dotless-i.png', 'ı']] });
        registerAvatarFiles(f, ['latin-i.png', 'dotless-i.png']);
        const localeLowerCase = String.prototype.toLocaleLowerCase;
        try {
            String.prototype.toLocaleLowerCase = function (locales) { return localeLowerCase.call(this, locales ?? 'tr'); };
            expect(f.api.getPersonaAvatarPath('I')).toBe('./User Avatars/latin-i.png');
            expect(f.api.getPersonaAvatarPath('i')).toBe('./User Avatars/latin-i.png');
            expect(f.api.getPersonaAvatarPath('ı')).toBe('./User Avatars/dotless-i.png');
        } finally {
            String.prototype.toLocaleLowerCase = localeLowerCase;
        }
    });

    test('rechecks file and catalog revisions after asynchronous image validation', async () => {
        const f = fixture({ personas: [['reader.png', 'Reader']], selectedPersona: 'reader.png' });
        const original = packagedPng();
        const newer = await customPng();
        registerAvatarFiles(f, ['reader.png'], original);
        const avatarPath = path.join(f.directories.avatars, 'reader.png');
        const originalRevision = crypto.createHash('sha256').update(original).digest('hex');
        const input = { expectedRevision: originalRevision, expectedPersonaRevision: listPersonas(f.session).revision, dataBase64: original.toString('base64') };
        const pendingFile = savePersonaAvatar(f.session, 'reader.png', input);
        fs.writeFileSync(avatarPath, newer);
        await expect(pendingFile).rejects.toMatchObject({ status: 409 });
        expect(fs.readFileSync(avatarPath)).toEqual(newer);
        fs.writeFileSync(avatarPath, original);
        const pendingCatalog = savePersonaAvatar(f.session, 'reader.png', input);
        const settings = readSettings(f.directories);
        settings.power_user.persona_descriptions['reader.png'].title = 'changed during validation';
        writeSettings(f.directories, settings);
        await expect(pendingCatalog).rejects.toMatchObject({ status: 409 });
        expect(fs.readFileSync(avatarPath)).toEqual(original);
        expect(fs.readdirSync(f.directories.avatars)).toEqual(['reader.png']);
    });

    test('rejects a symlinked avatar parent directory', async () => {
        const f = fixture({ personas: [['reader.png', 'Reader']], selectedPersona: 'reader.png' });
        const original = packagedPng();
        registerAvatarFiles(f, ['reader.png'], original);
        const moved = path.join(f.root, 'original-avatars');
        fs.renameSync(f.directories.avatars, moved);
        try { fs.symlinkSync(moved, f.directories.avatars, 'junction'); } catch (error) {
            fs.renameSync(moved, f.directories.avatars);
            if (['EPERM', 'EACCES', 'ENOTSUP'].includes(error.code)) return;
            throw error;
        }
        await expect(readPersonaAvatar(f.session, 'reader.png')).rejects.toMatchObject({ status: 400 });
        expect(f.api.getPersonaAvatarPath('current')).toBe('./User Avatars/reader.png');
        await expect(savePersonaAvatar(f.session, 'reader.png', {
            expectedRevision: crypto.createHash('sha256').update(original).digest('hex'),
            expectedPersonaRevision: listPersonas(f.session).revision,
            dataBase64: original.toString('base64'),
        })).rejects.toMatchObject({ status: 400 });
        expect(fs.readFileSync(path.join(moved, 'reader.png'))).toEqual(original);
    });

    test('rejects missing fences, invalid base64, truncated PNGs, and oversized replacement payloads', async () => {
        const f = fixture({ personas: [['reader.png', 'Reader']], selectedPersona: 'reader.png' });
        const original = packagedPng();
        registerAvatarFiles(f, ['reader.png'], original);
        const avatarPath = path.join(f.directories.avatars, 'reader.png');
        const input = {
            expectedRevision: crypto.createHash('sha256').update(original).digest('hex'),
            expectedPersonaRevision: listPersonas(f.session).revision,
            dataBase64: original.toString('base64'),
        };
        for (const invalid of [
            { ...input, expectedRevision: '' },
            { ...input, expectedPersonaRevision: '' },
            { ...input, dataBase64: 'Zg=' },
            { ...input, dataBase64: 'Zh==' },
            { ...input, dataBase64: 'A'.repeat(Math.ceil(4 * 1024 * 1024 / 3) * 4 + 4) },
        ]) {
            await expect(savePersonaAvatar(f.session, 'reader.png', invalid)).rejects.toMatchObject({ status: 400 });
        }
        await expect(savePersonaAvatar(f.session, 'reader.png', { ...input, dataBase64: original.subarray(0, 33).toString('base64') })).rejects.toMatchObject({ status: 422 });
        expect(fs.readFileSync(avatarPath)).toEqual(original);
        expect(fs.readdirSync(f.directories.avatars)).toEqual(['reader.png']);
    });

    test('keeps synchronous source paths, asynchronous pixel reads and pixel-write ownership fences distinct', async () => {
        const f = fixture({ personas: [['reader.png', 'Reader'], ['other.png', 'Other']], selectedPersona: 'reader.png' });
        registerAvatarFiles(f, ['reader.png', 'other.png']);
        await createCharacter(f);
        f.selectCharacter('alice');
        expect(f.api.getCharAvatarPath('Alice')).toBe('/characters/alice.png');
        expect(f.api.getCharAvatarPath('current')).toBe('/characters/alice.png');

        const characterRead = f.api.getCharacterAvatar('current');
        f.selectCharacter(null);
        await expect(characterRead).rejects.toThrow(/selected character changed/i);

        const settings = readSettings(f.directories);
        settings.power_user.personas = { 'other.png': 'Other' };
        delete settings.power_user.persona_descriptions['reader.png'];
        settings.user_avatar = 'other.png';
        writeSettings(f.directories, settings);
        expect(f.api.getPersonaAvatarPath('current')).toBe('./User Avatars/other.png');

        const f2 = fixture({ personas: [['reader.png', 'Reader']], selectedPersona: 'reader.png' });
        registerAvatarFiles(f2, ['reader.png']);
        const original = fs.readFileSync(path.join(f2.directories.avatars, 'reader.png'));
        const avatar = await readPersonaAvatar(f2.session, 'reader.png');
        const pending = f2.api.savePersonaAvatar('current', {
            expectedRevision: avatar.revision,
            expectedPersonaRevision: listPersonas(f2.session).revision,
            dataBase64: (await customPng()).toString('base64'),
        });
        f2.loseOwner();
        await expect(pending).rejects.toThrow('owner lost');
        expect(() => f2.api.getPersonaAvatarPath('current')).toThrow('owner lost');
        expect(() => f2.api.getCharAvatarPath('current')).toThrow('owner lost');
        expect(fs.readFileSync(path.join(f2.directories.avatars, 'reader.png'))).toEqual(original);
    });

    test('encodes source character filenames once and never substitutes a pixel endpoint', async () => {
        const f = fixture(), id = '角色 Space (1)';
        await createCharacter(f, id, 'Encoded');
        f.selectCharacter(id);
        const file = path.join(f.directories.characters, `${id}.png`), original = fs.readFileSync(file);
        const expected = `/characters/${encodeURIComponent(`${id}.png`)}`;
        for (const name of [undefined, '', null, false, 0, 'current', 'Encoded', `${id}.png`]) expect(f.api.getCharAvatarPath(name)).toBe(expected);
        expect(f.api.getCharAvatarPath(id)).toBeNull();
        expect(fs.readFileSync(file)).toEqual(original);
        fs.unlinkSync(file);
        expect(f.api.getCharAvatarPath('Encoded')).toBeNull();
        expect(f.api.getCharAvatarPath()).toBeNull();
        return expect(f.api.getCharacterAvatar('current')).rejects.toMatchObject({ status: 404 });
    });

    test('returns literal Persona paths without checking image files while pixel reads still reject unsafe resources', async () => {
        const f = fixture({ personas: [['reader.png', 'Reader'], ['../escape.png', 'Unsafe']], selectedPersona: 'reader.png' });
        registerAvatarFiles(f, ['reader.png']);
        expect(f.api.getPersonaAvatarPath('Unsafe')).toBe('./User Avatars/../escape.png');
        expect(f.api.getPersonaAvatarPath('../escape.png')).toBe('./User Avatars/../escape.png');
        await expect(readPersonaAvatar(f.session, '../escape.png')).rejects.toMatchObject({ status: 400 });
        const avatarPath = path.join(f.directories.avatars, 'reader.png');
        fs.writeFileSync(avatarPath, packagedPng().subarray(0, 33));
        expect(f.api.getPersonaAvatarPath('current')).toBe('./User Avatars/reader.png');
        await expect(readPersonaAvatar(f.session, 'reader.png')).rejects.toMatchObject({ status: 422 });
        fs.writeFileSync(avatarPath, Buffer.alloc(0));
        expect(f.api.getPersonaAvatarPath('current')).toBe('./User Avatars/reader.png');
        fs.unlinkSync(avatarPath);
        fs.rmdirSync(f.directories.avatars);
        expect(f.api.getPersonaAvatarPath('current')).toBe('./User Avatars/reader.png');
        const unselected = fixture({ personas: [['reader.png', 'Reader']] });
        registerAvatarFiles(unselected, ['reader.png']);
        expect(unselected.api.getPersonaAvatarPath('current')).toBeNull();
    });

    test('source Persona paths preserve unregistered selection and exact IDs without trimming or URL encoding', async () => {
        const selected = 'unregistered %2F avatar.png';
        const f = fixture({ personas: [['Exact %.png', 'Other.png'], ['Other.png', 'Name'], ['space.png', '  Spaced  ']], selectedPersona: selected });
        expect(f.api.getPersonaAvatarPath()).toBe(`./User Avatars/${selected}`);
        expect(f.api.getPersonaAvatarPath('')).toBe(`./User Avatars/${selected}`);
        expect(f.api.getPersonaAvatarPath('Other.png')).toBe('./User Avatars/Other.png');
        expect(f.api.getPersonaAvatarPath('Exact %.png')).toBe('./User Avatars/Exact %.png');
        expect(f.api.getPersonaAvatarPath('  sPaCeD  ')).toBe('./User Avatars/space.png');
        expect(f.api.getPersonaAvatarPath('Spaced')).toBeNull();
        expect(f.api.getPersonaAvatarPath('exact %.png')).toBeNull();
        await expect(readPersonaAvatar(f.session, selected)).rejects.toMatchObject({ status: 400 });
    });

    test('rejects traversal, symlinks, oversized files, and non-PNG replacements without changing data', async () => {
        const f = fixture({ personas: [['reader.png', 'Reader']], selectedPersona: 'reader.png' });
        const original = packagedPng();
        registerAvatarFiles(f, ['reader.png'], original);
        await createCharacter(f);
        await expect(readCharacterAvatar(f.session, '../escape')).rejects.toMatchObject({ status: 400 });
        await expect(readPersonaAvatar(f.session, '../escape.png')).rejects.toMatchObject({ status: 400 });

        const outside = path.join(f.root, 'outside.png');
        fs.writeFileSync(outside, original);
        const avatarPath = path.join(f.directories.avatars, 'reader.png');
        fs.unlinkSync(avatarPath);
        try {
            fs.symlinkSync(outside, avatarPath);
        } catch (error) {
            if (!['EPERM', 'EACCES', 'ENOTSUP'].includes(error.code)) throw error;
            fs.writeFileSync(avatarPath, original);
        }
        const catalog = listPersonas(f.session);
        if (fs.lstatSync(avatarPath).isSymbolicLink()) {
            await expect(readPersonaAvatar(f.session, 'reader.png')).rejects.toMatchObject({ status: 400 });
            expect(f.api.getPersonaAvatarPath('current')).toBe('./User Avatars/reader.png');
            await expect(savePersonaAvatar(f.session, 'reader.png', {
                expectedRevision: crypto.createHash('sha256').update(original).digest('hex'),
                expectedPersonaRevision: catalog.revision,
                dataBase64: original.toString('base64'),
            })).rejects.toMatchObject({ status: 400 });
            expect(fs.lstatSync(avatarPath).isSymbolicLink()).toBe(true);
            expect(fs.readFileSync(outside)).toEqual(original);
            fs.unlinkSync(avatarPath);
        }
        const oversized = Buffer.alloc(4 * 1024 * 1024 + 1, 0x41);
        fs.writeFileSync(avatarPath, oversized);
        await expect(readPersonaAvatar(f.session, 'reader.png')).rejects.toMatchObject({ status: 413 });
        expect(f.api.getPersonaAvatarPath('current')).toBe('./User Avatars/reader.png');
        expect(fs.readFileSync(avatarPath)).toEqual(oversized);

        fs.writeFileSync(avatarPath, original);
        const before = fs.readFileSync(avatarPath);
        const revision = crypto.createHash('sha256').update(before).digest('hex');
        await expect(savePersonaAvatar(f.session, 'reader.png', {
            expectedRevision: revision,
            expectedPersonaRevision: catalog.revision,
            dataBase64: Buffer.from('not a png').toString('base64'),
        })).rejects.toMatchObject({ status: 422 });
        expect(fs.readFileSync(avatarPath)).toEqual(before);
    });
});
