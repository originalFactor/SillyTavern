import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, jest, test } from '@jest/globals';
import extract from 'png-chunks-extract';
import PNGtext from 'png-chunk-text';
import encode from '../dist/src/png/encode.js';
import { USER_DIRECTORY_TEMPLATE } from '../dist/src/constants.js';
import { write as writeCard } from '../dist/src/character-card-parser.js';
import { importSourceCharacter } from '../dist/src/headless/source-character-import.js';
import { readCharacterSync, readSettings, writeSettings } from '../dist/src/headless/session.js';
import { getWorldBook, saveWorldBook } from '../dist/src/headless/world-info-management.js';
import { clearGenerations, createGeneration } from '../dist/src/headless/generation-store.js';

const roots = [];
const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAX+XDSwAAAABJRU5ErkJggg==', 'base64');
const png = card => writeCard(image, JSON.stringify(card), { preserveSpec: true });
const v2 = (data = {}) => ({ spec: 'chara_card_v2', spec_version: '2.0', data: { name: 'Imported', description: 'New description', ...data } });
const embedded = (name = 'New embedded') => ({ name, opaque: { keep: true }, entries: [{ keys: ['needle'], content: 'Embedded content', enabled: true, insertion_order: 17, extensions: { ignore_budget: true, vendor: { opaque: 7 } } }] });
afterEach(() => {
    clearGenerations(); jest.restoreAllMocks();
    for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});
function fixture() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'source-character-import-')); roots.push(root);
    const directories = Object.fromEntries(Object.entries(USER_DIRECTORY_TEMPLATE).map(([key, value]) => [key, path.join(root, value)]));
    for (const directory of Object.values(directories)) fs.mkdirSync(directory, { recursive: true });
    writeSettings(directories, { username: 'Reader', main_api: 'openai', extension_settings: {} });
    const session = { handle: 'source-character-import', directories, settings: readSettings(directories), userName: 'Reader', extensionSettings: {} };
    let active = true;
    const options = { selection: {}, assertActive() { if (!active) throw Error('owner lost'); } };
    return {
        root, directories, session, options, stop() { active = false; },
        seed(id, raw) { fs.writeFileSync(path.join(directories.characters, `${id}.png`), png(raw)); },
        card(id) { return readCharacterSync(session, id); },
        import(name, raw = v2(), extra = {}) { return importSourceCharacter(session, { name, dataBase64: png(raw).toString('base64') }, { ...options, ...extra }); },
    };
}
function link(f, id = 'target', name = 'target', world = 'Old linked') {
    f.seed(id, v2({ name, extensions: { world } }));
    saveWorldBook(f.session, world, { book: { entries: {} } });
}

test('creates and revision-replaces PNG cards with source response and sanitized flattened public fields', async () => {
    const f = fixture();
    const first = await f.import('target.png', v2({ name: 'Unsafe:/Name', fav: 'opaque', extensions: { fav: true, talkativeness: 0, future: { keep: true } } }));
    expect(first).toEqual({ id: 'target', revision: expect.stringMatching(/^[a-f0-9]{64}$/), requestedAvatar: 'target.png', requiresReview: true,
        response: { status: 200, statusText: 'OK', headers: { 'Content-Type': 'application/json' }, body: '{"file_name":"target"}' } });
    expect(f.card('target').raw).toMatchObject({ name: 'UnsafeName', description: 'New description', fav: false, talkativeness: 0,
        data: { name: 'UnsafeName', extensions: { fav: false, future: { keep: true } } }, chat: expect.stringMatching(/^UnsafeName - /), create_date: expect.any(String) });
    const next = await f.import('target', v2({ description: 'Replacement' }));
    expect(next.revision).not.toBe(first.revision);
    expect(f.card('target').raw.description).toBe('Replacement');
    expect(fs.readdirSync(f.directories.characters)).toEqual(['target.png']);
});

test.each([
    ['A.json.png', 'A', 'A.json.png'], ['A.png.json', 'A', 'A.png.png'], ['A.PNG', 'A', 'A.PNG.png'],
    ['A.json', 'A', 'A.png'], ['A', 'A', 'A.png'],
])('keeps helper and backend suffix removal separate for %s', async (name, id, requestedAvatar) => {
    const f = fixture(), result = await f.import(name);
    expect(result).toMatchObject({ id, requestedAvatar });
    expect(fs.existsSync(path.join(f.directories.characters, `${id}.png`))).toBe(true);
    expect(JSON.parse(result.response.body)).toEqual({ file_name: id });
});

test.each([1, 2, 3])('preserves V%s schema, versions and opaque data without helper conversion', async spec => {
    const f = fixture();
    const raw = spec === 1
        ? { name: 'Legacy', creator_notes: "Creator's notes go here.Real notes", tags: 'a, b', talkativeness: 0, first_mes: 'Hello', future: { nested: ['retained'] }, extensions: { opaque: false }, fav: true, chat: 'old', json_data: 'recursive' }
        : { ...v2({ name: 'Modern', future: [false, null, { x: 1 }], extensions: { future: { x: 1 }, fav: true }, character_book: embedded() }), spec: `chara_card_v${spec}`, spec_version: `${spec}.7`, opaque: { exact: true }, chat: 'old', json_data: 'recursive' };
    await f.import('target', raw);
    const saved = f.card('target').raw;
    expect(saved).not.toHaveProperty('json_data');
    expect(saved.fav).toBe(false); expect(saved.chat).not.toBe('old');
    if (spec === 1) {
        expect(saved).not.toHaveProperty('spec'); expect(saved).not.toHaveProperty('data');
        expect(saved).toMatchObject({ future: raw.future, extensions: raw.extensions, creator_notes: 'Real notes', creatorcomment: 'Real notes', tags: ['a', 'b'], avatar: 'none', talkativeness: 0.5 });
    } else {
        expect(saved).toMatchObject({ spec: raw.spec, spec_version: raw.spec_version, opaque: raw.opaque, data: { future: raw.data.future, extensions: { future: raw.data.extensions.future, fav: false }, character_book: raw.data.character_book } });
        expect(saved.data.character_book.entries[0]).not.toHaveProperty('id');
    }
});

test('uses ccv3 metadata ahead of conflicting chara metadata', async () => {
    const f = fixture(), chunks = extract(new Uint8Array(png(v2({ name: 'Wrong v2' }))));
    chunks.splice(-1, 0, PNGtext.encode('ccv3', Buffer.from(JSON.stringify({ ...v2({ name: 'Correct v3' }), spec: 'chara_card_v3', spec_version: '3.0' })).toString('base64')));
    await importSourceCharacter(f.session, { name: 'target', dataBase64: Buffer.from(encode(chunks)).toString('base64') }, f.options);
    expect(f.card('target').raw).toMatchObject({ spec: 'chara_card_v3', data: { name: 'Correct v3' } });
});

test('gates WI using first display/avatar source match, not destination, then saves the NEW embedded name after rendering', async () => {
    const f = fixture();
    link(f, 'a-first', 'target');
    f.seed('target', v2({ name: 'Destination', extensions: { world: 'Missing destination link' } }));
    const old = getWorldBook(f.session, 'Old linked');
    const order = [];
    const result = await f.import('target', v2({ character_book: embedded() }), {
        beforePublish: async () => { expect(f.card('target').name).toBe('Destination'); expect(() => getWorldBook(f.session, 'New embedded')).toThrow(); order.push('prepared'); },
        afterCard: async saved => { expect(f.card(saved.id).name).toBe('Imported'); expect(() => getWorldBook(f.session, 'New embedded')).toThrow(); order.push('card'); },
    });
    expect(order).toEqual(['prepared', 'card']);
    expect(result.requiresReview).toBe(true);
    const book = getWorldBook(f.session, 'New embedded').book;
    expect(book).toMatchObject({ entries: { 0: { uid: 0, key: ['needle'], content: 'Embedded content', ignoreBudget: true, extensions: { vendor: { opaque: 7 } } } }, originalData: { name: 'New embedded', opaque: { keep: true }, entries: [{ id: 0 }] } });
    expect(f.card('target').raw.data.character_book.entries[0]).not.toHaveProperty('id');
    expect(getWorldBook(f.session, 'Old linked').revision).toBe(old.revision);
});

test.each(['missing-link', 'missing-old-book', 'no-embedded', 'suffix-avatar-miss'])('does not save embedded WI when the source gate is %s', async kind => {
    const f = fixture();
    if (kind === 'missing-link') f.seed('target', v2({ name: 'target' }));
    else {
        link(f, 'target', kind === 'suffix-avatar-miss' ? 'target.json' : 'target');
        if (kind === 'missing-old-book') fs.unlinkSync(path.join(f.directories.worlds, 'Old linked.json'));
    }
    const before = fs.readdirSync(f.directories.worlds);
    await f.import(kind === 'suffix-avatar-miss' ? 'target.json.png' : 'target', v2(kind === 'no-embedded' ? {} : { character_book: embedded() }));
    expect(fs.readdirSync(f.directories.worlds)).toEqual(before);
});

test('current is special only at the old-card lookup and WI destination can replace the old linked book', async () => {
    const f = fixture(); link(f, 'selected', 'Unrelated');
    f.options.selection = { characterId: 'selected' };
    await f.import('current', v2({ character_book: embedded('Old linked') }));
    expect(f.card('current').name).toBe('Imported');
    expect(getWorldBook(f.session, 'Old linked').book.entries['0'].content).toBe('Embedded content');
});

test('extracts sprites before PNG and rendering, skips existing exact labels with any extension, and retains opaque extensions', async () => {
    const f = fixture(), directory = path.join(f.directories.characters, 'Imported');
    fs.mkdirSync(directory); fs.writeFileSync(path.join(directory, 'joy.webp'), 'Existing bytes');
    const raw = v2({ extensions: { risuai: { opaque: { untouched: true }, additionalAssets: [['joy', 'source deliberately skips invalid payload'], ['new', image.toString('base64')]], emotions: [['sad', image.toString('base64')]] } } });
    await f.import('target', raw, {
        beforePublish: async () => { expect(fs.readdirSync(directory)).toEqual(['joy.webp']); expect(fs.existsSync(path.join(f.directories.characters, 'target.png'))).toBe(false); },
        afterCard: async () => { expect(fs.readdirSync(directory).sort()).toEqual(['joy.webp', 'new.png', 'sad.png']); expect(fs.readFileSync(path.join(directory, 'new.png'))).toEqual(image); },
    });
    expect(fs.readFileSync(path.join(directory, 'joy.webp'), 'utf8')).toBe('Existing bytes');
    expect(f.card('target').raw.data.extensions.risuai).toEqual({ opaque: { untouched: true } });
});

test.each(['unsafe-label', 'corrupt-sprite', 'oversized-sprite', 'bad-book', 'corrupt-old', 'corrupt-destination'])('rejects %s before any import side effects', async kind => {
    const f = fixture(); link(f);
    const raw = v2({ character_book: embedded() });
    if (kind.includes('sprite') || kind === 'unsafe-label') raw.data.extensions = { risuai: { emotions: [[kind === 'unsafe-label' ? '../escape' : 'joy', kind === 'oversized-sprite' ? Buffer.alloc(4 * 1024 * 1024 + 1).toString('base64') : 'not an image']] } };
    if (kind === 'bad-book') raw.data.character_book.entries[0].content = false;
    if (kind === 'corrupt-old') fs.writeFileSync(path.join(f.directories.worlds, 'Old linked.json'), '{ corrupt');
    if (kind === 'corrupt-destination') fs.writeFileSync(path.join(f.directories.worlds, 'New embedded.json'), '{ corrupt');
    const cardBefore = fs.readFileSync(path.join(f.directories.characters, 'target.png')), worldsBefore = fs.readdirSync(f.directories.worlds);
    await expect(f.import('target', raw)).rejects.toMatchObject({ retryable: false });
    expect(fs.readFileSync(path.join(f.directories.characters, 'target.png'))).toEqual(cardBefore);
    expect(fs.readdirSync(f.directories.worlds)).toEqual(worldsBefore);
    expect(fs.existsSync(path.join(f.directories.characters, 'Imported'))).toBe(false);
});

test.each(['owner', 'catalog', 'card', 'book', 'sprite', 'admission'])('fences %s drift during beforePublish without publishing prepared state', async kind => {
    const f = fixture(); link(f);
    const directory = path.join(f.directories.characters, 'Imported'); fs.mkdirSync(directory);
    fs.writeFileSync(path.join(directory, 'keep.webp'), 'Keep');
    const target = path.join(f.directories.characters, 'target.png'), before = fs.readFileSync(target);
    await expect(f.import('target', v2({ character_book: embedded(), extensions: { risuai: { emotions: [['new', image.toString('base64')]] } } }), {
        beforePublish: async () => {
            if (kind === 'owner') f.stop();
            if (kind === 'catalog') f.seed('other', v2({ name: 'Other' }));
            if (kind === 'card') fs.appendFileSync(target, 'foreign change');
            if (kind === 'book') fs.appendFileSync(path.join(f.directories.worlds, 'Old linked.json'), ' ');
            if (kind === 'sprite') fs.writeFileSync(path.join(directory, 'keep.webp'), 'Foreign change');
            if (kind === 'admission') createGeneration({ handle: f.session.handle, directories: f.directories, clientRequestId: 'import-drift', characterId: 'target', chatId: 'main', type: 'normal' });
        },
    })).rejects.toThrow();
    expect(fs.existsSync(path.join(directory, 'new.png'))).toBe(false);
    expect(fs.existsSync(path.join(f.directories.worlds, 'New embedded.json'))).toBe(false);
    if (kind !== 'card') expect(fs.readFileSync(target)).toEqual(before);
});

test('card protection receives detached source-normalized raw schema and exact destination before preparation', async () => {
    const f = fixture(); f.seed('target', { name: 'Old', private: { token: 'original' } });
    await f.import('target', { name: 'New', private: { token: 'new' }, future: 7 }, { protectCard(card, previous) {
        expect(card).toMatchObject({ name: 'New', fav: false, future: 7 }); expect(card).not.toHaveProperty('data');
        expect(previous.private.token).toBe('original'); return { ...card, private: previous.private };
    } });
    expect(f.card('target').raw.private).toEqual({ token: 'original' });
});

test('after-card failure stays unknown, does not save WI or automatically replay card/render', async () => {
    const f = fixture(); link(f);
    const render = jest.fn(async () => { throw Error('render failed'); });
    await expect(f.import('target', v2({ character_book: embedded() }), { afterCard: render })).rejects.toMatchObject({ code: 'unknown', retryable: false });
    expect(render).toHaveBeenCalledTimes(1);
    expect(f.card('target').name).toBe('Imported');
    expect(fs.existsSync(path.join(f.directories.worlds, 'New embedded.json'))).toBe(false);
});

test('sprite publication failure is unknown and never advances to PNG', async () => {
    const f = fixture();
    const open = fs.openSync.bind(fs);
    jest.spyOn(fs, 'openSync').mockImplementation((file, ...args) => {
        if (String(file).endsWith(`${path.sep}joy.png`)) throw Error('storage unavailable');
        return open(file, ...args);
    });
    await expect(f.import('target', v2({ extensions: { risuai: { emotions: [['joy', image.toString('base64')]] } } }))).rejects.toMatchObject({ code: 'unknown', retryable: false });
    expect(fs.existsSync(path.join(f.directories.characters, 'target.png'))).toBe(false);
});

test.each(['noncanonical', 'oversized', 'json', 'unsafe-name'])('rejects %s card inputs without directories or files', async kind => {
    const f = fixture();
    const dataBase64 = kind === 'noncanonical' ? `${png(v2()).toString('base64')}\n` : kind === 'oversized' ? Buffer.alloc(4 * 1024 * 1024 + 1).toString('base64') : kind === 'json' ? Buffer.from(JSON.stringify(v2())).toString('base64') : png(v2()).toString('base64');
    await expect(importSourceCharacter(f.session, { name: kind === 'unsafe-name' ? '../escape' : 'target', dataBase64 }, f.options)).rejects.toThrow();
    expect(fs.readdirSync(f.directories.characters)).toEqual([]);
    expect(fs.readdirSync(f.directories.worlds)).toEqual([]);
});

test('suffix-divergent requested avatar uses its existing embedded book rather than the backend destination book', async () => {
    const f = fixture(); link(f, 'target', 'target.json');
    f.seed('target.json', v2({ name: 'Other avatar', character_book: embedded('Existing avatar book') }));
    const result = await f.import('target.json.png', v2({ character_book: embedded('Not the requested avatar book') }));
    expect(result).toMatchObject({ id: 'target', requestedAvatar: 'target.json.png' });
    expect(getWorldBook(f.session, 'Existing avatar book').book.originalData.name).toBe('Existing avatar book');
    expect(fs.existsSync(path.join(f.directories.worlds, 'Not the requested avatar book.json'))).toBe(false);
});

test('converted source entry IDs remain own keys and never leak into the PNG', async () => {
    const f = fixture(); link(f);
    const book = embedded(); book.entries[0].id = '__proto__';
    book.entries.push({ keys: ['second'], content: 'Second', enabled: true });
    await f.import('target', v2({ character_book: book }));
    const saved = getWorldBook(f.session, 'New embedded').book;
    expect(Object.hasOwn(saved.entries, '__proto__')).toBe(true);
    expect(saved.entries.__proto__.content).toBe('Embedded content');
    expect(saved.entries['1'].content).toBe('Second');
    expect(f.card('target').raw.data.character_book.entries[1]).not.toHaveProperty('id');
});

test.each(['root', 'sprite-directory'])('rejects linked %s storage without touching its destination', async kind => {
    const f = fixture(), other = fs.mkdtempSync(path.join(os.tmpdir(), 'source-character-import-outside-')); roots.push(other);
    fs.writeFileSync(path.join(other, 'sentinel'), 'Keep');
    const directory = kind === 'root' ? f.directories.characters : path.join(f.directories.characters, 'Imported');
    if (kind === 'root') fs.rmdirSync(directory);
    fs.symlinkSync(other, directory, process.platform === 'win32' ? 'junction' : 'dir');
    await expect(f.import('target', v2({ extensions: { risuai: { emotions: [['joy', image.toString('base64')]] } } }))).rejects.toMatchObject({ code: 'storage' });
    expect(fs.readdirSync(other)).toEqual(['sentinel']);
});

test('new sprite and character directories are owned transitions, not stale catalog conflicts', async () => {
    const f = fixture(); fs.rmdirSync(f.directories.characters);
    await f.import('target', v2({ extensions: { risuai: { emotions: [['joy', image.toString('base64')]] } } }));
    expect(f.card('target').name).toBe('Imported');
    expect(fs.readFileSync(path.join(f.directories.characters, 'Imported', 'joy.png'))).toEqual(image);
});

test('a competing sprite directory creation is unknown and never adopts its files', async () => {
    const f = fixture(), directory = path.join(f.directories.characters, 'Imported');
    const mkdir = fs.mkdirSync.bind(fs);
    jest.spyOn(fs, 'mkdirSync').mockImplementation((name, ...args) => {
        if (name === directory) { mkdir(name, ...args); fs.writeFileSync(path.join(directory, 'foreign.png'), image); }
        return mkdir(name, ...args);
    });
    await expect(f.import('target', v2({ extensions: { risuai: { emotions: [['joy', image.toString('base64')]] } } }))).rejects.toMatchObject({ code: 'unknown', retryable: false });
    expect(fs.readdirSync(directory)).toEqual(['foreign.png']);
    expect(fs.existsSync(path.join(f.directories.characters, 'target.png'))).toBe(false);
});

test('catalog drift after the card save is unknown and prevents the prepared WI save', async () => {
    const f = fixture(); link(f);
    await expect(f.import('target', v2({ character_book: embedded() }), { afterCard: async () => { f.seed('foreign', v2({ name: 'Foreign' })); } })).rejects.toMatchObject({ code: 'unknown', retryable: false });
    expect(f.card('target').name).toBe('Imported');
    expect(fs.existsSync(path.join(f.directories.worlds, 'New embedded.json'))).toBe(false);
});

test('World Info write failure remains unknown after the one completed render', async () => {
    const f = fixture(); link(f);
    const render = jest.fn(async () => {}), rename = fs.renameSync.bind(fs);
    jest.spyOn(fs, 'renameSync').mockImplementation((source, target) => {
        if (target === path.join(f.directories.worlds, 'New embedded.json')) throw Error('World Info publication failed');
        return rename(source, target);
    });
    await expect(f.import('target', v2({ character_book: embedded() }), { afterCard: render })).rejects.toMatchObject({ code: 'unknown', retryable: false });
    expect(render).toHaveBeenCalledTimes(1);
    expect(f.card('target').name).toBe('Imported');
});
