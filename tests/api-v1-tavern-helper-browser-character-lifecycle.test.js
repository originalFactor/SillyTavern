import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import extractPngChunks from 'png-chunks-extract';
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { write as writeCard } from '../dist/src/character-card-parser.js';
import encodePngChunks from '../dist/src/png/encode.js';
import { USER_DIRECTORY_TEMPLATE } from '../dist/src/constants.js';
import { ApiError } from '../dist/src/headless/contract.js';
import { deleteCharacter, saveCharacter } from '../dist/src/headless/character-management.js';
import { listCharactersSync, readCharacterSync, readSettings, writeSettings } from '../dist/src/headless/session.js';
import { clearGenerations, createGeneration } from '../dist/src/headless/generation-store.js';
import { createBrowserCharacterService } from '../dist/src/headless/tavern-helper-browser-character.js';
import {
    admitBrowserExecution, admitBrowserExecutionOperation, readBrowserExecutionGrant, saveBrowserExecutionGrant, stopBrowserExecution,
} from '../dist/src/headless/tavern-helper-browser-owner.js';

const sha = value => crypto.createHash('sha256').update(value).digest('hex');
let root, session, owner, identity, selection, controller, service, previousDataRoot, sequence;
const cardFile = id => path.join(session.directories.characters, `${id}.png`);
const chatFile = id => path.join(session.directories.chats, id, 'Retained.jsonl');
const image = () => fs.readFileSync(path.join(process.cwd(), 'default/content/companion-user.png'));
const blob = bytes => ({ $browserBlob: { encoding: 'base64', data: bytes.toString('base64') } });
const imageChunks = bytes => extractPngChunks(bytes).filter(chunk => chunk.name !== 'tEXt');
const original = () => ({
    spec: 'chara_card_v3', spec_version: '3.0', vendor_top: { opaque: ['retain'] },
    data: {
        name: 'Ada Display', description: 'Original', first_mes: 'Hello', alternate_greetings: ['Hi'],
        personality: 'Original personality', scenario: 'Original scenario', tags: ['retained'],
        extensions: { fav: true, vendor: { api_key: 'private-original', public: 'before' }, regex_scripts: [], tavern_helper: { scripts: [], variables: {} } },
    },
});
function newService(overrides = {}) {
    return createBrowserCharacterService({
        session, identity, selection: { ...selection }, selectionNow: () => selection, signal: controller.signal,
        assertActive() {}, async beforeCommit() {}, ...overrides,
    });
}
function approve(capabilities = ['dom', 'data']) {
    const plan = { bundleDigest: sha('installed source bundle'), bridgeVersion: 'character-lifecycle-test', selection: { ...selection }, scripts: [] };
    const grant = saveBrowserExecutionGrant(session, { expectedRevision: readBrowserExecutionGrant(session).revision, confirmExecution: true, capabilities, plan });
    owner = admitBrowserExecution(session, { admissionId: crypto.randomUUID(), expectedGrantRevision: grant.revision, plan }).owner;
    identity = { ownerId: owner.ownerId, executionId: owner.executionId, grantRevision: owner.grantRevision };
}
function restart(nextSelection = selection, capabilities) {
    stopBrowserExecution(session, { ownerId: owner.ownerId, executionId: owner.executionId, realmDestroyed: true });
    selection = { ...nextSelection };
    approve(capabilities);
    service = newService();
}
function dispatch(operation, args, requestId = `request-${++sequence}`) {
    return service.dispatch(operation, args, requestId);
}
const create = (name, character = {}, mode = 'create', extra = {}, requestId) => dispatch('characters.create', { name, character, mode, ...extra }, requestId);
const remove = (name, deleteChats, requestId) => dispatch('characters.delete', { name, deleteChats }, requestId);
function chats(id = 'Ada') {
    fs.mkdirSync(path.dirname(chatFile(id)), { recursive: true });
    fs.writeFileSync(chatFile(id), '{"retained":true}\n');
}
function deferred() {
    let resolve;
    const promise = new Promise(done => { resolve = done; });
    return { promise, resolve };
}
beforeEach(async () => {
    previousDataRoot = globalThis.DATA_ROOT;
    delete globalThis.DATA_ROOT;
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-character-lifecycle-'));
    const directories = Object.fromEntries(Object.entries(USER_DIRECTORY_TEMPLATE).map(([key, value]) => [key, path.join(root, value)]));
    for (const directory of Object.values(directories)) fs.mkdirSync(directory, { recursive: true });
    writeSettings(directories, { username: 'Reader', extension_settings: { untouched: true }, oai_settings: { openai_api_key: 'private-provider' }, power_user: { retained: true } });
    const settings = readSettings(directories);
    session = { handle: 'character-lifecycle', directories, settings, extensionSettings: settings.extension_settings, userName: 'Reader', characterAvatar: '' };
    await saveCharacter(session, { characterId: 'Ada', card: original() });
    await saveCharacter(session, { characterId: 'Other', card: { name: 'Other', description: 'Other original' } });
    selection = { characterId: 'Ada', chatId: 'ApprovedChat' };
    approve();
    controller = new AbortController();
    sequence = 0;
    service = newService();
});
afterEach(() => {
    controller.abort();
    clearGenerations();
    jest.restoreAllMocks();
    if (previousDataRoot === undefined) delete globalThis.DATA_ROOT; else globalThis.DATA_ROOT = previousDataRoot;
    fs.rmSync(root, { recursive: true, force: true });
});

describe('owner-bound source raw character PNG imports', () => {
    const rawBytes = card => writeCard(image(), JSON.stringify(card), { preserveSpec: true }).toString('base64');
    test('replaces the actual filename, retains private leaves and opaque raw fields, and observes one durable receipt', async () => {
        restart({ characterId: 'Ada' });
        const card = original();
        card.vendor_top = { imported: ['raw', 3] };
        card.data.description = 'Raw imported description';
        card.data.extensions.vendor = { public: 'after' };
        const args = { name: 'Ada.png', dataBase64: rawBytes(card) };
        const result = await dispatch('characters.import-raw', args, 'raw-once');
        expect(result).toMatchObject({ status: 'done', result: { id: 'Ada', requestedAvatar: 'Ada.png', fresh: true, requiresReview: true,
            response: { status: 200, statusText: 'OK', headers: { 'Content-Type': 'application/json' }, body: '{"file_name":"Ada"}' } } });
        const saved = readCharacterSync(session, 'Ada');
        expect(saved.raw.vendor_top).toEqual(card.vendor_top);
        expect(saved.raw.data).toMatchObject({ description: 'Raw imported description', extensions: { vendor: { api_key: 'private-original', public: 'after' } } });
        expect(JSON.stringify(result)).not.toContain('private-original');
        const published = fs.readFileSync(cardFile('Ada'));
        expect(await dispatch('characters.import-raw', args, 'raw-once')).toMatchObject({ status: 'done', result: { fresh: false, revision: saved.revision } });
        expect(fs.readFileSync(cardFile('Ada'))).toEqual(published);
        expect(await dispatch('characters.read', { name: 'Ada' })).toMatchObject({ error: { code: 'conflict' } });
    });
    test('keeps requested post-import avatar distinct from the backend destination filename', async () => {
        const result = await dispatch('characters.import-raw', { name: 'Imported.v1.png', dataBase64: rawBytes({ name: 'Imported', first_mes: 'Hello', opaque: { retained: true } }) });
        expect(result).toMatchObject({ status: 'done', result: { id: 'Imported', requestedAvatar: 'Imported.v1.png', requiresReview: true } });
        expect(readCharacterSync(session, 'Imported').raw.opaque).toEqual({ retained: true });
        expect(fs.existsSync(cardFile('Imported.v1'))).toBe(false);
    });
    test('fences a changed group selection before any native publication', async () => {
        const entered = deferred(), resume = deferred();
        service = newService({ async beforeCommit() { entered.resolve(); await resume.promise; } });
        const pending = dispatch('characters.import-raw', { name: 'New', dataBase64: rawBytes({ name: 'New' }) });
        await entered.promise; selection = { ...selection, groupId: 'Changed-group' }; resume.resolve();
        expect(await pending).toMatchObject({ error: { code: 'conflict' } });
        expect(fs.existsSync(cardFile('New'))).toBe(false);
    });
    test('requires independent account-data approval and rejects imported credentials before effects', async () => {
        restart({}, ['dom']);
        const args = { name: 'New', dataBase64: rawBytes({ name: 'New' }) };
        await expect(dispatch('characters.import-raw', args)).rejects.toMatchObject({ code: 'confirmation_required' });
        expect(fs.existsSync(cardFile('New'))).toBe(false);
        restart({});
        expect(await dispatch('characters.import-raw', { name: 'New', dataBase64: rawBytes({ name: 'New', extensions: { api_key: 'untrusted-secret' } }) })).toMatchObject({ error: { code: 'unsupported' } });
        expect(fs.existsSync(cardFile('New'))).toBe(false);
    });
});

describe('browser Slash character forms', () => {
    const inspect = async () => {
        const { readId, id, revision } = (await dispatch('characters.read', { avatar: 'Ada.png', expectedName: 'Ada Display' })).result;
        return { readId, id, expectedRevision: revision };
    };
    test.each(['Ada.png', '/characters/Ada.png', 'characters/Ada.png'])('previews only pixels of %s and never publishes the source card', async avatar => {
        const before = fs.readFileSync(cardFile('Ada'));
        const result = await dispatch('characters.source-avatar', { avatar });
        expect(result.result).toMatchObject({ fresh: true, image: expect.stringMatching(/^data:image[/]png;base64,/) });
        const chunks = extractPngChunks(Buffer.from(result.result.image.split(',')[1], 'base64'));
        expect(chunks.filter(c => c.name === 'IDAT')).toEqual(extractPngChunks(before).filter(c => c.name === 'IDAT'));
        expect(chunks.every(c => ['IHDR', 'PLTE', 'tRNS', 'IDAT', 'IEND'].includes(c.name))).toBe(true);
        expect(fs.readFileSync(cardFile('Ada'))).toEqual(before);
    });
    test('a forged inline avatar cannot partially update a card', async () => {
        const before = fs.readFileSync(cardFile('Ada'));
        const fields = { name: 'Wrong', avatar: 'data:image/jpeg;base64,' + image().toString('base64'), avatarPromptResize: 'false' };
        expect(await dispatch('characters.source-update', { ...await inspect(), fields })).toMatchObject({ error: { code: 'validation' } });
        expect(fs.readFileSync(cardFile('Ada'))).toEqual(before);
    });
    test('creation uses a free filename, copies only pixels, and observes a repeated request without creating again', async () => {
        const fields = { name: ' Ada ', tags: 'one,, two ', world: 'Absent', firstMessage: 'Hello!', favorite: 'on', avatar: 'characters/Ada.png', avatarPromptResize: 'false' };
        const publish = () => dispatch('characters.source-create', { fields, select: false }, 'create-form');
        const result = await publish();
        expect(result).toMatchObject({ result: { avatar: 'Ada1.png', warnings: [expect.stringContaining('Absent')], fresh: true, requiresReview: true } });
        expect(readCharacterSync(session, 'Ada1').raw).toMatchObject({ spec: 'chara_card_v2', data: { name: 'Ada', tags: ['one', 'two'], first_mes: 'Hello!', extensions: { fav: true, world: 'Absent' } } });
        expect(imageChunks(fs.readFileSync(cardFile('Ada1')))).toEqual(imageChunks(fs.readFileSync(cardFile('Ada'))));
        expect(JSON.stringify(readCharacterSync(session, 'Ada1').raw)).not.toContain('private-original');
        expect(await publish()).toMatchObject({ result: { avatar: 'Ada1.png', fresh: false } });
        expect(fs.existsSync(cardFile('Ada2'))).toBe(false);
    });
    test('editing mirrors fields, preserves private opaque data and emits only a public projection', async () => {
        const fields = { name: 'Edited', tags: 'X, Y', creatorNotes: '', talkativeness: '0.7', depthPrompt: 'Depth', depthPromptDepth: '3', favorite: 'false' };
        const args = { ...await inspect(), fields };
        const result = await dispatch('characters.source-update', args);
        expect(result).toMatchObject({ result: { avatar: 'Ada.png', requiresReview: true, fresh: true, character: { chat: 'ApprovedChat', name: 'Edited',
            data: { extensions: { vendor: { api_key: '[redacted]' } } } } } });
        expect(JSON.stringify(result)).not.toContain('private-original');
        expect(readCharacterSync(session, 'Ada').raw).toMatchObject({ spec: 'chara_card_v3', vendor_top: original().vendor_top, name: 'Edited', tags: ['X', 'Y'], fav: false,
            data: { name: 'Edited', creator_notes: '', alternate_greetings: ['Hi'], extensions: { vendor: original().data.extensions.vendor, talkativeness: 0.7, depth_prompt: { prompt: 'Depth', depth: 3 } } } });
    });
    test('rejects inconsistent selectors and keeps the owner for a repeated selection', async () => {
        const catalog = listCharactersSync(session), index = catalog.findIndex(item => item.id === 'Ada');
        service = newService({ characterAt: slot => catalog[slot] });
        const select = args => dispatch('characters.select', args);
        for (const args of [{ index: String(index), avatar: 'Ada.png' }, { index, avatar: 'Ada.png', chatId: 'forbidden' }]) {
            expect(await select(args)).toMatchObject({ error: { code: 'validation' } });
        }
        expect(await select({ index, avatar: 'Other.png' })).toMatchObject({ error: { code: 'conflict' } });
        expect(await select({ index, avatar: 'Ada.png' })).toMatchObject({ result: { requiresReview: false } });
        expect(await select({ index: catalog.findIndex(item => item.id === 'Other'), avatar: 'Other.png' })).toMatchObject({ result: { requiresReview: true } });
    });
    test.each(['source-create', 'duplicate'])('%s pins selection to the saved PNG, not a later replacement', async operation => {
        const creating = operation === 'source-create';
        const args = creating ? { fields: { name: 'Ada' }, select: true } : { avatar: 'Ada.png', select: true };
        const publish = () => dispatch('characters.' + operation, args, 'select-created');
        const id = creating ? 'Ada1' : 'Ada_1';
        const first = await publish();
        const revision = readCharacterSync(session, id).revision;
        expect(first).toMatchObject({ result: { [creating ? 'avatar' : 'newAvatar']: id + '.png', selectRevision: revision, fresh: true, requiresReview: true } });
        fs.unlinkSync(cardFile(id));
        expect(await publish()).toMatchObject({ result: { selectRevision: revision, fresh: false } });
        expect(fs.existsSync(cardFile(id))).toBe(false);
    });
    test.each([{ select: 'true' }, {}, { select: false, fields: { name: 'New', avatar: 'prompt' } }, { select: false, fields: { name: 'New', extensions: '{}' } },
        { select: false, fields: { name: 'New', avatar: 'characters/Ada.png' } }, { select: false, fields: { name: 'New', tags: [] } }])('rejects invalid forms before creating: %j', async args => {
        expect(await dispatch('characters.source-create', { fields: { name: 'New' }, ...args })).toMatchObject({ error: { code: 'validation' } });
        expect(fs.existsSync(cardFile('New'))).toBe(false);
    });
    test('a concurrent writer wins and the consumed revision cannot edit the newer card', async () => {
        const args = { ...await inspect(), fields: { description: 'Wrong' } };
        await saveCharacter(session, { characterId: 'Ada', create: false, expectedRevision: args.expectedRevision, card: { name: 'Concurrent' } });
        expect(await dispatch('characters.source-update', args)).toMatchObject({ error: { code: 'conflict' } });
        expect(readCharacterSync(session, 'Ada').name).toBe('Concurrent');
    });
});

describe('owner-bound character PNG duplication', () => {
    const duplicate = (avatar = 'Ada.png', requestId) => dispatch('characters.duplicate', { avatar }, requestId);

    test('copies every opaque PNG byte once and exposes only avatar names, never card data or chat state', async () => {
        const chunks = extractPngChunks(fs.readFileSync(cardFile('Ada')));
        chunks.splice(1, 0, { name: 'vpAg', data: Buffer.from([0xff, 0, 1, 2]) });
        const bytes = Buffer.from(encodePngChunks(chunks));
        fs.writeFileSync(cardFile('Ada'), bytes);
        chats();
        const settings = fs.readFileSync(path.join(session.directories.root, 'settings.json'));
        const resume = deferred();
        service = newService({ async beforeCommit() { await resume.promise; } });
        const pending = duplicate('Ada.png', 'duplicate-once');
        expect(await duplicate('Ada.png', 'duplicate-once')).toMatchObject({ status: 'pending', dispatchAuthorized: false });
        expect(fs.existsSync(cardFile('Ada_1'))).toBe(false);
        resume.resolve();
        const receipt = await pending;
        expect(receipt.status).toBe('done');
        expect(receipt.result).toEqual({ oldAvatar: 'Ada.png', newAvatar: 'Ada_1.png', requiresReview: true, fresh: true });
        expect(fs.readFileSync(cardFile('Ada_1')).equals(bytes)).toBe(true);
        expect(fs.readFileSync(cardFile('Ada')).equals(bytes)).toBe(true);
        expect(readCharacterSync(session, 'Ada_1').raw).toMatchObject(original());
        expect(fs.readFileSync(chatFile('Ada'), 'utf8')).toBe('{"retained":true}\n');
        expect(fs.existsSync(path.dirname(chatFile('Ada_1')))).toBe(false);
        expect(fs.readFileSync(path.join(session.directories.root, 'settings.json'))).toEqual(settings);
        expect(selection).toEqual({ characterId: 'Ada', chatId: 'ApprovedChat' });
        expect(await duplicate()).toMatchObject({ error: { code: 'conflict' } });
        service = newService();
        expect(await duplicate('Ada.png', 'duplicate-once')).toEqual({ ...receipt, result: { ...receipt.result, fresh: false } });
        await expect(duplicate('Other.png', 'duplicate-once')).rejects.toMatchObject({ code: 'conflict' });
        expect(fs.existsSync(cardFile('Ada_2'))).toBe(false);
    });

    test('uses the exact unselected avatar despite a colliding display name and skips occupied numeric suffixes', async () => {
        await saveCharacter(session, { characterId: 'A-first', card: { name: 'Other_4.png' } });
        fs.copyFileSync(cardFile('Other'), cardFile('Other_4'));
        fs.copyFileSync(cardFile('Ada'), cardFile('Other_5'));
        expect(await duplicate('Other_4.png')).toMatchObject({ result: { oldAvatar: 'Other_4.png', newAvatar: 'Other_6.png', fresh: true } });
        expect(fs.readFileSync(cardFile('Other_6')).equals(fs.readFileSync(cardFile('Other')))).toBe(true);
        expect(fs.readFileSync(cardFile('Other_5')).equals(fs.readFileSync(cardFile('Ada')))).toBe(true);
    });

    test('requires a single exact catalog avatar, not a path, alias, display name, upload or non-boolean selection request', async () => {
        const before = listCharactersSync(session);
        for (const args of [{}, { avatar: 1 }, { avatar: '../Ada.png' }, { avatar: 'current' }, { avatar: 'Ada Display' }, { avatar: 'Ada.PNG' }, { avatar: 'Ada.png', select: 'true' }, { avatar: 'Ada.png', dataBase64: 'YQ==' }]) {
            expect(await dispatch('characters.duplicate', args)).toMatchObject({ error: { code: 'validation' } });
        }
        for (const avatar of ['ada.png', 'Missing.png']) expect(await duplicate(avatar)).toMatchObject({ error: { code: 'not_found' } });
        expect(listCharactersSync(session)).toEqual(before);
    });

    test('requires data approval before admission and checks cancellation immediately after reading the avatar', async () => {
        restart(selection, ['dom']);
        await expect(duplicate()).rejects.toMatchObject({ code: 'confirmation_required' });
        restart();
        const beforeCommit = jest.fn();
        service = newService({ beforeCommit });
        const pending = duplicate();
        controller.abort();
        expect(await pending).toMatchObject({ error: { code: 'conflict' } });
        expect(beforeCommit).not.toHaveBeenCalled();
        expect(fs.existsSync(cardFile('Ada_1'))).toBe(false);
    });

    test.each(['PNG', 'catalog', 'selection', 'owner', 'abort', 'plan'])('fences %s drift across the awaited plan check', async drift => {
        service = newService({ async beforeCommit() {
            await Promise.resolve();
            if (drift === 'PNG') fs.copyFileSync(cardFile('Other'), cardFile('Ada'));
            if (drift === 'catalog') fs.copyFileSync(cardFile('Other'), cardFile('Added'));
            if (drift === 'selection') selection = { ...selection, chatId: 'Different' };
            if (drift === 'owner') stopBrowserExecution(session, { ownerId: owner.ownerId, executionId: owner.executionId, realmDestroyed: true });
            if (drift === 'abort') controller.abort();
            if (drift === 'plan') throw new ApiError(409, 'conflict', 'Approved plan changed');
        } });
        if (drift === 'owner') await expect(duplicate()).rejects.toMatchObject({ code: 'conflict' });
        else expect(await duplicate()).toMatchObject({ error: { code: 'conflict' } });
        expect(fs.existsSync(cardFile('Ada_1'))).toBe(false);
        expect(readCharacterSync(session, 'Ada').data.description).toBe(drift === 'PNG' ? 'Other original' : 'Original');
    });

    test.each(['Ada', 'Ada_1'])('honors generation admission for %s before exclusive creation', async characterId => {
        service = newService({ async beforeCommit() {
            createGeneration({ handle: session.handle, directories: session.directories, clientRequestId: 'duplicate-fence', characterId, chatId: 'ApprovedChat', type: 'normal' });
        } });
        expect(await duplicate()).toMatchObject({ error: { code: 'conflict', message: expect.stringContaining('active generation') } });
        expect(fs.existsSync(cardFile('Ada_1'))).toBe(false);
    });

    test('never overwrites or retries a concurrent destination claim, including on repeat observation', async () => {
        const open = fs.openSync;
        jest.spyOn(fs, 'openSync').mockImplementation((file, flags, ...args) => {
            if (file === cardFile('Ada_1') && flags === 'wx') fs.copyFileSync(cardFile('Other'), file);
            return open(file, flags, ...args);
        });
        const receipt = await duplicate('Ada.png', 'claimed');
        expect(receipt).toMatchObject({ error: { code: 'conflict', message: expect.stringContaining('claimed concurrently') } });
        service = newService();
        expect(await duplicate('Ada.png', 'claimed')).toEqual(receipt);
        expect(fs.readFileSync(cardFile('Ada_1')).equals(fs.readFileSync(cardFile('Other')))).toBe(true);
        expect(fs.existsSync(cardFile('Ada_2'))).toBe(false);
    });

    test('a lost acknowledgement after writing the exact copy retires the service without authorizing a retry', async () => {
        const open = fs.openSync, close = fs.closeSync;
        let destination;
        jest.spyOn(fs, 'openSync').mockImplementation((file, flags, ...args) => {
            const descriptor = open(file, flags, ...args);
            if (file === cardFile('Ada_1') && flags === 'wx') destination = descriptor;
            return descriptor;
        });
        jest.spyOn(fs, 'closeSync').mockImplementation(descriptor => {
            close(descriptor);
            if (descriptor === destination) {
                destination = undefined;
                throw new Error('Lost character copy acknowledgement');
            }
        });
        const receipt = await duplicate('Ada.png', 'uncertain-copy');
        expect(receipt).toMatchObject({ error: { code: 'unknown' } });
        expect(fs.readFileSync(cardFile('Ada_1')).equals(fs.readFileSync(cardFile('Ada')))).toBe(true);
        expect(await duplicate()).toMatchObject({ error: { code: 'conflict' } });
        service = newService();
        expect(await duplicate('Ada.png', 'uncertain-copy')).toEqual(receipt);
        expect(fs.existsSync(cardFile('Ada_2'))).toBe(false);
    });
});

describe('source character lifecycle with durable owners and native PNGs', () => {
    test.each([
        ['New Person', 'New Person', 'New Person'],
        ['Lower.png', 'Lower', 'Lower'],
        ['Upper.PNG', 'Upper.PNG', 'Upper.PNG'],
        ['First.png.Last.png', 'First.png.Last', 'First.Last.png'],
    ])('creates %s with source display and immutable filename derivation', async (name, id, displayName) => {
        const settings = fs.readFileSync(path.join(session.directories.root, 'settings.json'));
        const receipt = await create(name, { description: 'Created', first_messages: ['One', 'Two'] }, 'create', { render: 'none' }, 'create-once');
        expect(receipt).toMatchObject({ status: 'done', result: { value: true, id, fresh: true, requiresReview: true, render: { requested: 'immediate', performed: false, reason: 'approval-required' } } });
        const saved = readCharacterSync(session, id);
        expect(receipt.result.revision).toBe(saved.revision);
        expect(saved).toMatchObject({ avatar: `${id}.png`, name: displayName, data: { description: 'Created', first_mes: 'One', alternate_greetings: ['Two'] } });
        expect(await create(name, { description: 'Created', first_messages: ['One', 'Two'] }, 'create', { render: 'none' }, 'create-once')).toMatchObject({ result: { fresh: false, revision: saved.revision } });
        expect(readCharacterSync(session, id).revision).toBe(saved.revision);
        expect(fs.readFileSync(path.join(session.directories.root, 'settings.json'))).toEqual(settings);
        expect(await create('Second write')).toMatchObject({ error: { code: 'conflict' } });
    });
    test('duplicate names, IDs and exact lowercase current are create no-ops without retiring the owner', async () => {
        const before = fs.readFileSync(cardFile('Ada'));
        for (const name of ['aDa dIsPlAy', 'ADA.PNG', 'current']) {
            expect(await create(name)).toMatchObject({ result: { value: false, id: 'Ada', requiresReview: false, fresh: true, render: { requested: 'immediate' } } });
        }
        expect(fs.readFileSync(cardFile('Ada'))).toEqual(before);
        expect(await create('CURRENT')).toMatchObject({ result: { value: true, id: 'CURRENT', requiresReview: true } });
    });
    test('missing-current upsert returns source true without creating anything', async () => {
        restart({});
        const before = listCharactersSync(session);
        expect(await create('current')).toMatchObject({ result: { value: false, id: null, revision: null, requiresReview: false } });
        expect(await create('current', {}, 'upsert', { render: 'none' })).toMatchObject({ result: { value: true, id: null, revision: null, requiresReview: false, render: { requested: 'immediate' } } });
        expect(await remove('current', true)).toMatchObject({ result: { value: false, requiresReview: false } });
        expect(listCharactersSync(session)).toEqual(before);
    });
    test('first catalog match wins across colliding case-insensitive names and avatar IDs', async () => {
        await saveCharacter(session, { characterId: 'A-first', card: { name: 'Other.png', description: 'First catalog match' } });
        const items = listCharactersSync(session);
        const expected = items.find(item => item.name.toLowerCase() === 'other.png' || item.avatar.toLowerCase() === 'other.png');
        expect(await create('OTHER.PNG', { description: 'Changed first only' }, 'upsert')).toMatchObject({ result: { value: false, id: expected.id, requiresReview: true, render: { requested: 'debounced' } } });
        expect(readCharacterSync(session, expected.id).data.description).toBe('Changed first only');
        const untouched = items.find(item => item.id !== expected.id && (item.name.toLowerCase() === 'other.png' || item.avatar.toLowerCase() === 'other.png'));
        expect(readCharacterSync(session, untouched.id).data.description).toBe(untouched.id === 'Other' ? 'Other original' : 'First catalog match');
    });
    test.each(['none', 'immediate', 'debounced'])('upsert returns false after replacing current, preserving private data, schema and image (%s)', async render => {
        const before = readCharacterSync(session, 'Ada');
        const pixels = imageChunks(fs.readFileSync(cardFile('Ada')));
        const observed = (await dispatch('characters.read', { name: 'current' })).result;
        expect(JSON.stringify(observed)).not.toContain('private-original');
        observed.data.extensions.vendor.public = 'after';
        const receipt = await create('current', { ...observed.data, description: 'Replacement' }, 'upsert', { render });
        expect(receipt).toMatchObject({ result: { value: false, id: 'Ada', requiresReview: true, render: { requested: render } } });
        expect(JSON.stringify(receipt)).not.toContain('private-original');
        const saved = readCharacterSync(session, 'Ada');
        expect(saved.raw).toMatchObject({ spec: before.raw.spec, spec_version: before.raw.spec_version, vendor_top: before.raw.vendor_top, data: {
            name: 'Ada Display', description: 'Replacement', personality: 'Original personality', scenario: 'Original scenario', tags: ['retained'],
            extensions: { fav: true, vendor: { api_key: 'private-original', public: 'after' } },
        } });
        expect(imageChunks(fs.readFileSync(cardFile('Ada')))).toEqual(pixels);
    });
    test('copying a public card to a new card omits credential placeholders without rebinding private data', async () => {
        const publicCard = (await dispatch('characters.read', { name: 'Ada.png' })).result.data;
        expect(await create('Public Copy', publicCard)).toMatchObject({ result: { value: true, id: 'Public Copy' } });
        const copied = readCharacterSync(session, 'Public Copy');
        expect(copied.raw.data.extensions.vendor).toEqual({ public: 'before' });
        expect(JSON.stringify(copied.raw)).not.toMatch(/private-original|\[redacted\]/);
        expect(readCharacterSync(session, 'Ada').raw.data.extensions.vendor.api_key).toBe('private-original');
    });
    test.each(['create', 'upsert'])('publishes supplied Blob image chunks for %s', async mode => {
        const bytes = image();
        const name = mode === 'create' ? 'Blob New' : 'current';
        const receipt = await create(name, { avatar: blob(bytes), description: 'Blob pixels' }, mode);
        expect(receipt).toMatchObject({ result: { value: mode === 'create', requiresReview: true } });
        expect(imageChunks(fs.readFileSync(cardFile(receipt.result.id)))).toEqual(imageChunks(bytes));
    });
    test('original read-bound commits accept APNG image bytes without discarding animation chunks', async () => {
        const chunks = extractPngChunks(image());
        const animation = Buffer.alloc(8);
        animation.writeUInt32BE(1, 0);
        const frame = Buffer.alloc(26);
        frame.writeUInt32BE(Buffer.from(chunks[0].data).readUInt32BE(0), 4);
        frame.writeUInt32BE(Buffer.from(chunks[0].data).readUInt32BE(4), 8);
        frame.writeUInt16BE(1, 20);
        frame.writeUInt16BE(10, 22);
        chunks.splice(1, 0, { name: 'acTL', data: animation }, { name: 'fcTL', data: frame });
        const bytes = Buffer.from(encodePngChunks(chunks));
        const observed = (await dispatch('characters.read', { name: 'current' })).result;
        const receipt = await dispatch('characters.commit', {
            readId: observed.readId, id: observed.id, expectedRevision: observed.revision,
            character: { avatar: blob(bytes), description: 'Animated original commit' },
        });
        expect(receipt).toMatchObject({ result: { id: 'Ada', requiresReview: true } });
        expect(imageChunks(fs.readFileSync(cardFile('Ada')))).toEqual(imageChunks(bytes));
        expect(readCharacterSync(session, 'Ada').raw.data.extensions.vendor.api_key).toBe('private-original');
    });
    test('a replacement cannot replace a hidden credential with a new value', async () => {
        const observed = (await dispatch('characters.read', { name: 'current' })).result;
        observed.data.extensions.vendor.api_key = 'forged-credential';
        expect(await create('current', observed.data, 'upsert')).toMatchObject({ error: { code: 'unsupported' } });
        expect(readCharacterSync(session, 'Ada').raw.data.extensions.vendor.api_key).toBe('private-original');
    });
    test.each([
        ['URL', { avatar: 'https://example.invalid/avatar.png' }],
        ['path', { avatar: '../private.png' }],
        ['bad base64', { avatar: { $browserBlob: { encoding: 'base64', data: '!!!!' } } }],
        ['noncanonical base64', { avatar: { $browserBlob: { encoding: 'base64', data: 'Zh==' } } }],
        ['wrong bytes', { avatar: blob(Buffer.from('not a PNG')) }],
        ['oversize', { avatar: blob(Buffer.alloc(4 * 1024 * 1024 + 1)) }],
        ['extra envelope key', { avatar: { ...blob(Buffer.from('x')), forged: true } }],
        ['extra Blob key', { avatar: { $browserBlob: { encoding: 'base64', data: 'eA==', type: 'image/png' } } }],
        ['nested envelope', { extensions: { forged: blob(Buffer.from('x')) } }],
        ['unknown source field', { name: 'Forged rename' }],
        ['real credential', { extensions: { api_key: 'must-not-persist' } }],
    ])('rejects %s without publishing', async (_label, character) => {
        const receipt = await create('Rejected', character);
        expect(receipt.error).toBeDefined();
        expect(fs.existsSync(cardFile('Rejected'))).toBe(false);
        expect(readCharacterSync(session, 'Ada').data.description).toBe('Original');
    });
    test('a filename avatar is not an uploaded image or a request to read a different native PNG', async () => {
        const expected = imageChunks(fs.readFileSync(cardFile('Ada')));
        expect(await create('Ada.png', { avatar: 'Other.png', description: 'Filename ignored' }, 'upsert')).toMatchObject({ result: { id: 'Ada', value: false } });
        expect(imageChunks(fs.readFileSync(cardFile('Ada')))).toEqual(expected);
    });
    test.each(['create', 'upsert', 'commit', 'delete'])('beforeCommit is an awaited abort fence for %s', async operation => {
        const entered = deferred(), resume = deferred();
        service = newService({ async beforeCommit() { entered.resolve(); await resume.promise; } });
        const before = fs.readFileSync(cardFile('Ada'));
        let pending;
        if (operation === 'delete') pending = remove('current', true);
        else if (operation === 'commit') {
            const observed = (await dispatch('characters.read', { name: 'current' })).result;
            pending = dispatch('characters.commit', { readId: observed.readId, id: observed.id, expectedRevision: observed.revision, character: { description: 'Forbidden' } });
        } else pending = create(operation === 'create' ? 'Aborted New' : 'current', { description: 'Forbidden' }, operation === 'create' ? 'create' : 'upsert');
        await entered.promise;
        controller.abort();
        resume.resolve();
        expect(await pending).toMatchObject({ error: { code: 'conflict' } });
        expect(fs.readFileSync(cardFile('Ada'))).toEqual(before);
        expect(fs.existsSync(cardFile('Aborted New'))).toBe(false);
    });
    test.each(['plan', 'selection', 'catalog', 'PNG', 'absence', 'owner'])('rejects %s drift across beforeCommit without resolving another target', async drift => {
        const entered = deferred(), resume = deferred();
        service = newService({ async beforeCommit() { entered.resolve(); await resume.promise; if (drift === 'plan') throw new ApiError(409, 'conflict', 'Approved plan changed'); } });
        const pending = create(drift === 'absence' ? 'Reserved New' : 'current', { description: 'Must not publish' }, 'upsert');
        await entered.promise;
        if (drift === 'selection') selection = { ...selection, characterId: 'Other' };
        if (drift === 'catalog' || drift === 'absence') await saveCharacter(session, { characterId: drift === 'absence' ? 'Reserved New' : 'Added', card: { name: 'External', description: 'External' } });
        if (drift === 'PNG') {
            const before = readCharacterSync(session, 'Ada');
            await saveCharacter(session, { characterId: 'Ada', expectedRevision: before.revision, create: false, card: { ...before.raw, data: { ...before.raw.data, description: 'External' } } });
        }
        if (drift === 'owner') stopBrowserExecution(session, { ownerId: owner.ownerId, executionId: owner.executionId, realmDestroyed: true });
        resume.resolve();
        if (drift === 'owner') await expect(pending).rejects.toMatchObject({ code: 'conflict' });
        else expect(await pending).toMatchObject({ error: { code: 'conflict' } });
        expect(readCharacterSync(session, 'Ada').data.description).toBe(drift === 'PNG' ? 'External' : 'Original');
        expect(readCharacterSync(session, 'Other').data.description).toBe('Other original');
        if (drift === 'absence') expect(readCharacterSync(session, 'Reserved New').data.description).toBe('External');
    });
    test.each(['create', 'upsert', 'delete'])('native generation admission after beforeCommit preparation fences %s', async operation => {
        service = newService({ async beforeCommit() {
            createGeneration({ handle: session.handle, directories: session.directories, clientRequestId: 'generation-fence', characterId: operation === 'create' ? 'Busy New' : 'Ada', chatId: 'ApprovedChat', type: 'normal' });
        } });
        const result = operation === 'delete' ? await remove('current', true) : await create(operation === 'create' ? 'Busy New' : 'current', { description: 'Blocked' }, operation === 'create' ? 'create' : 'upsert');
        expect(result).toMatchObject({ error: { code: 'conflict', message: expect.stringContaining('active generation') } });
        expect(fs.existsSync(cardFile('Busy New'))).toBe(false);
        expect(readCharacterSync(session, 'Ada').data.description).toBe('Original');
    });
    test('durable unresolved generation fences deletion after the process-local record is cleared', async () => {
        createGeneration({ handle: session.handle, directories: session.directories, clientRequestId: 'unresolved', characterId: 'Ada', chatId: 'ApprovedChat', type: 'normal' });
        clearGenerations();
        expect(await remove('current', true)).toMatchObject({ error: { code: 'conflict', message: expect.stringContaining('unresolved generation') } });
        expect(fs.existsSync(cardFile('Ada'))).toBe(true);
    });
    test('requires both dom and data before durable request admission', async () => {
        restart(selection, ['dom']);
        await expect(create('No Data', {}, 'create', {}, 'not-admitted')).rejects.toMatchObject({ code: 'confirmation_required' });
        const admitted = admitBrowserExecutionOperation(session, identity, { requestId: 'not-admitted', operation: 'characters.create', args: { name: 'No Data', character: {}, mode: 'create' } });
        expect(admitted.dispatchAuthorized).toBe(true);
        expect(fs.existsSync(cardFile('No Data'))).toBe(false);
    });
    test('durable pending and completed receipts never reexecute after service-local state is lost', async () => {
        const args = { name: 'Pending New', character: {}, mode: 'create' };
        admitBrowserExecutionOperation(session, identity, { requestId: 'pending', operation: 'characters.create', args });
        service = newService();
        expect(await dispatch('characters.create', args, 'pending')).toMatchObject({ status: 'pending', dispatchAuthorized: false });
        expect(fs.existsSync(cardFile('Pending New'))).toBe(false);
        const receipt = await create('Durable New', {}, 'create', {}, 'durable');
        service = newService({ beforeCommit() { throw new Error('Must never run'); } });
        expect(await create('Durable New', {}, 'create', {}, 'durable')).toMatchObject({ result: { ...receipt.result, fresh: false } });
        expect(readCharacterSync(session, 'Durable New').revision).toBe(receipt.result.revision);
    });
    test('lost publication acknowledgement returns unknown, retires writes and preserves the no-replay receipt', async () => {
        const rename = fs.renameSync;
        let publications = 0;
        jest.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
            rename(from, to);
            if (String(to) === cardFile('Ada')) { publications++; throw new Error('Lost publication acknowledgement'); }
        });
        const receipt = await create('current', { description: 'Published once' }, 'upsert', {}, 'uncertain-save');
        expect(receipt).toMatchObject({ error: { code: 'unknown' } });
        expect(readCharacterSync(session, 'Ada').data.description).toBe('Published once');
        expect(await create('current', { description: 'Published once' }, 'upsert', {}, 'uncertain-save')).toEqual(receipt);
        expect(await remove('current', true)).toMatchObject({ error: { code: 'conflict' } });
        expect(publications).toBe(1);
    });
    test.each([true, false])('Slash removal uses the exact inspected PNG and removes only its assignments (deleteChats=%s)', async deleteChats => {
        chats();
        fs.copyFileSync(chatFile('Ada'), path.join(path.dirname(chatFile('Ada')), 'Another.jsonl'));
        writeSettings(session.directories, { ...readSettings(session.directories), tag_map: { 'Ada.png': ['a'], 'Other.png': ['b'] } });
        expect(await dispatch('characters.read', { avatar: 'Ada.png', expectedName: 'Old name' })).toMatchObject({ error: { code: 'conflict' } });
        expect(await dispatch('characters.read', { avatar: 'ada.png', expectedName: 'Ada Display' })).toMatchObject({ error: { code: 'not_found' } });
        const { readId, id, revision } = (await dispatch('characters.read', { avatar: 'Ada.png', expectedName: 'Ada Display' })).result;
        const args = { readId, id, expectedRevision: revision, deleteChats };
        const result = await dispatch('characters.source-delete', args, 'delete-once');
        expect(result.result).toEqual({ avatar: 'Ada.png', deletedChats: deleteChats ? ['Retained', 'Another'] : [], requiresReview: true, fresh: true });
        expect(fs.existsSync(cardFile('Ada'))).toBe(false);
        expect(fs.existsSync(chatFile('Ada'))).toBe(!deleteChats);
        expect(readSettings(session.directories)).toMatchObject({ oai_settings: { openai_api_key: 'private-provider' } });
        expect(readSettings(session.directories).tag_map).toEqual({ 'Other.png': ['b'] });
        await saveCharacter(session, { characterId: 'Ada', card: original() });
        expect(await dispatch('characters.source-delete', args, 'delete-once')).toMatchObject({ result: { fresh: false } });
        expect(fs.existsSync(cardFile('Ada'))).toBe(true);
    });
    test.each(['released', 'retargeted', 'changed', 'no-flag'])('cannot authorize a Slash deletion after %s', async mode => {
        chats();
        const { readId, id, revision } = (await dispatch('characters.read', { avatar: 'Ada.png', expectedName: 'Ada Display' })).result;
        const args = { readId, id, expectedRevision: revision, deleteChats: true };
        if (mode === 'released') await dispatch('characters.release', { readId });
        if (mode === 'retargeted') args.id = 'Other';
        if (mode === 'changed') await saveCharacter(session, { characterId: 'Ada', card: { name: 'Updated' }, create: false, expectedRevision: revision });
        if (mode === 'no-flag') delete args.deleteChats;
        expect(await dispatch('characters.source-delete', args)).toMatchObject({ error: { code: mode === 'no-flag' ? 'validation' : 'conflict' } });
        expect(fs.existsSync(cardFile('Ada')) && fs.existsSync(cardFile('Other')) && fs.existsSync(chatFile('Ada'))).toBe(true);
    });
    test.each(['current', 'oThEr.PnG'])('deletes the pinned %s card with an immediate render intent', async name => {
        const id = name === 'current' ? 'Ada' : 'Other';
        expect(await remove(name, true)).toMatchObject({ result: { value: true, fresh: true, requiresReview: true, render: { requested: 'immediate', performed: false, reason: 'approval-required' } } });
        expect(fs.existsSync(cardFile(id))).toBe(false);
        expect(fs.existsSync(cardFile(id === 'Ada' ? 'Other' : 'Ada'))).toBe(true);
    });
    test('missing deletion is false without review and never defaults the wire chat boolean', async () => {
        expect(await dispatch('characters.delete', { name: 'Ada' })).toMatchObject({ error: { code: 'validation' } });
        expect(await dispatch('characters.delete', { name: 'Ada', deleteChats: 'true' })).toMatchObject({ error: { code: 'validation' } });
        expect(await remove('Absent', true)).toMatchObject({ result: { value: false, requiresReview: false, render: { requested: 'immediate' } } });
        expect(fs.existsSync(cardFile('Ada'))).toBe(true);
    });
    test.each([true, false])('deleteChats:%s controls source chat preservation without changing the native HTTP contract', async deleteChats => {
        chats();
        if (!deleteChats) expect(() => deleteCharacter(session, 'Ada', readCharacterSync(session, 'Ada').revision, false)).toThrow('Explicit chat deletion');
        const receipt = await remove('current', deleteChats, 'delete-once');
        expect(receipt).toMatchObject({ result: { value: true, requiresReview: true } });
        expect(fs.existsSync(cardFile('Ada'))).toBe(false);
        expect(fs.existsSync(chatFile('Ada'))).toBe(!deleteChats);
        if (!deleteChats) expect(fs.readFileSync(chatFile('Ada'), 'utf8')).toBe('{"retained":true}\n');
        service = newService({ beforeCommit() { throw new Error('Must not delete twice'); } });
        expect(await remove('current', deleteChats, 'delete-once')).toMatchObject({ result: { fresh: false, value: true } });
    });
    test('losing the durable completion acknowledgement fences the owner without replaying the created card', async () => {
        const rename = fs.renameSync;
        let lost = false;
        jest.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
            rename(from, to);
            if (!lost && path.basename(path.dirname(String(to))) === 'operations') {
                const ledger = JSON.parse(fs.readFileSync(to, 'utf8'));
                if (Object.values(ledger.requests).some(receipt => receipt.status === 'done')) {
                    lost = true;
                    throw new Error('Lost durable completion acknowledgement');
                }
            }
        });
        await expect(create('Receipt Lost', {}, 'create', {}, 'lost-receipt')).rejects.toMatchObject({ code: 'storage' });
        const saved = readCharacterSync(session, 'Receipt Lost');
        expect(lost).toBe(true);
        service = newService();
        await expect(create('Receipt Lost', {}, 'create', {}, 'lost-receipt')).rejects.toMatchObject({ code: 'conflict' });
        expect(readCharacterSync(session, 'Receipt Lost').revision).toBe(saved.revision);
    });
    test.each(['selection', 'catalog', 'PNG'])('deletion refuses %s drift during beforeCommit without deleting a rebound card', async drift => {
        const entered = deferred(), resume = deferred();
        service = newService({ async beforeCommit() { entered.resolve(); await resume.promise; } });
        const pending = remove('current', true);
        await entered.promise;
        if (drift === 'selection') selection = { ...selection, characterId: 'Other' };
        else if (drift === 'catalog') await saveCharacter(session, { characterId: 'New External', card: { name: 'New External' } });
        else {
            const before = readCharacterSync(session, 'Ada');
            await saveCharacter(session, { characterId: 'Ada', card: { ...before.raw, vendor_top: { changed: true } }, create: false, expectedRevision: before.revision });
        }
        resume.resolve();
        expect(await pending).toMatchObject({ error: { code: 'conflict' } });
        expect(fs.existsSync(cardFile('Ada'))).toBe(true);
        expect(fs.existsSync(cardFile('Other'))).toBe(true);
    });
    test.each(['partial chats', 'unconfirmed card unlink'])('classifies %s as unknown and never retries deletion', async failure => {
        chats();
        const unlink = fs.unlinkSync, rm = fs.rmSync;
        let effects = 0;
        if (failure === 'partial chats') jest.spyOn(fs, 'rmSync').mockImplementation((file, options) => {
            if (String(file) === path.dirname(chatFile('Ada'))) { unlink(chatFile('Ada')); effects++; throw new Error('Partial chat deletion'); }
            return rm(file, options);
        });
        else jest.spyOn(fs, 'unlinkSync').mockImplementation(file => {
            unlink(file);
            if (String(file) === cardFile('Ada')) { effects++; throw new Error('Card removed before acknowledgement'); }
        });
        const receipt = await remove('current', true, 'uncertain-delete');
        expect(receipt).toMatchObject({ error: { code: 'unknown' } });
        expect(fs.existsSync(chatFile('Ada'))).toBe(false);
        expect(fs.existsSync(cardFile('Ada'))).toBe(failure === 'partial chats');
        expect(await remove('current', true, 'uncertain-delete')).toEqual(receipt);
        expect(await create('After Uncertain')).toMatchObject({ error: { code: 'conflict' } });
        expect(effects).toBe(1);
    });
});
