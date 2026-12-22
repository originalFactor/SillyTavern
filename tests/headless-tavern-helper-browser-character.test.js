import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import extractPngChunks from 'png-chunks-extract';
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import encodePngChunks from '../dist/src/png/encode.js';
import { USER_DIRECTORY_TEMPLATE } from '../dist/src/constants.js';
import { saveCharacter } from '../dist/src/headless/character-management.js';
import { readCharacterSync } from '../dist/src/headless/session.js';
import { createBrowserCharacterService } from '../dist/src/headless/tavern-helper-browser-character.js';
import { characterToSource } from '../dist/src/headless/tavern-helper-resource-api.js';
import { publicConfiguration } from '../dist/src/headless/redaction.js';
import { clearGenerations, createGeneration } from '../dist/src/headless/generation-store.js';
import { admitBrowserExecution, admitBrowserExecutionOperation, readBrowserExecutionGrant, saveBrowserExecutionGrant, stopBrowserExecution } from '../dist/src/headless/tavern-helper-browser-owner.js';

const implementation = {};
const source = fs.readFileSync(new URL('../src/headless/tavern-helper-browser-character-bootstrap.ts', import.meta.url), 'utf8');
new Function('exports', ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText)(implementation);
const { installBrowserCharacter } = implementation;
let root, session, owner, identity, selection, controller, service, boundary, previousDataRoot;
const sha = value => crypto.createHash('sha256').update(value).digest('hex');
const originalCard = () => ({
    spec: 'chara_card_v3', spec_version: '3.0', vendor_top: { untouched: [1, { value: 'opaque' }] },
    data: { name: 'Ada Display', description: 'Before', first_mes: 'First', alternate_greetings: ['Second'], character_version: '1', creator: 'Author',
        personality: 'Keep personality', scenario: 'Keep scenario', tags: ['tag'], assets: [{ type: 'icon', uri: 'embed://opaque', ext: 'png' }],
        extensions: { world: 'World', fav: true, depth_prompt: { prompt: 'Opaque depth', depth: 4 }, vendor: { nested: ['keep'] },
            tavern_helper: [['scripts', []], ['variables', { retained: 1 }]], regex_scripts: [] } },
});
function newService() {
    return createBrowserCharacterService({ session, identity, selection: { ...selection }, selectionNow: () => selection, signal: controller.signal, assertActive() { boundary?.(); }, async beforeCommit() {} });
}
beforeEach(async () => {
    previousDataRoot = globalThis.DATA_ROOT; delete globalThis.DATA_ROOT;
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-character-'));
    const directories = Object.fromEntries(Object.entries(USER_DIRECTORY_TEMPLATE).map(([key, value]) => [key, path.join(root, value)]));
    for (const directory of Object.values(directories)) fs.mkdirSync(directory, { recursive: true });
    session = { handle: 'browser-character', directories, settings: {}, extensionSettings: {}, userName: 'Test', characterAvatar: '' };
    await saveCharacter(session, { characterId: 'Ada', card: originalCard() });
    await saveCharacter(session, { characterId: 'Other', card: { name: 'Other', description: 'Unchanged' } });
    const file = path.join(directories.characters, 'Ada.png');
    const chunks = extractPngChunks(fs.readFileSync(file));
    chunks.splice(-1, 0, { name: 'vpAg', data: new Uint8Array([7, 3, 1, 9]) });
    fs.writeFileSync(file, Buffer.from(encodePngChunks(chunks)));
    selection = { characterId: 'Ada', chatId: 'ApprovedChat' };
    const plan = { bundleDigest: sha('source bundle'), bridgeVersion: 'browser-character-test', selection, scripts: [] };
    const grant = saveBrowserExecutionGrant(session, { expectedRevision: readBrowserExecutionGrant(session).revision, confirmExecution: true, capabilities: ['dom', 'data'], plan });
    owner = admitBrowserExecution(session, { admissionId: crypto.randomUUID(), expectedGrantRevision: grant.revision, plan }).owner;
    identity = { ownerId: owner.ownerId, executionId: owner.executionId, grantRevision: owner.grantRevision };
    controller = new AbortController(); boundary = undefined; service = newService();
});
afterEach(() => {
    controller.abort(); clearGenerations(); jest.restoreAllMocks();
    if (previousDataRoot === undefined) delete globalThis.DATA_ROOT; else globalThis.DATA_ROOT = previousDataRoot;
    fs.rmSync(root, { recursive: true, force: true });
});
const read = (requestId = 'read-one', name = 'current') => service.dispatch('characters.read', { name }, requestId);
const argsFor = (snapshot, character, render = 'debounced') => ({ readId: snapshot.readId, id: snapshot.id, expectedRevision: snapshot.revision, character, render });
const commit = (snapshot, character, requestId = 'commit-one', render) => service.dispatch('characters.commit', argsFor(snapshot, character, render), requestId);
function sourceRealm(requestIdFor = (_operation, sequence) => `adapter-${sequence}`) {
    let sequence = 0;
    const calls = [], listeners = new Map();
    const window = { TavernHelper: { untouched: true }, addEventListener(name, fn) { listeners.set(name, fn); } };
    const adapter = installBrowserCharacter(window, { enabled: true, async request(operation, args) {
        calls.push({ operation, args });
        const receipt = await service.dispatch(operation, JSON.parse(JSON.stringify(args)), requestIdFor(operation, ++sequence));
        if (receipt.status !== 'done' || receipt.error) throw new Error(receipt.error?.message ?? 'Unknown operation outcome. Do not replay.');
        return receipt.result;
    } });
    return { window, calls, adapter, listeners };
}
function deferred() { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; }

describe('owner-bound source character resources with real PNG storage', () => {
    test('source settings replace only the selected Helper namespace and preserve the complete raw card and PNG chunks', async () => {
        const before = readCharacterSync(session, 'Ada'), other = readCharacterSync(session, 'Other');
        const chunks = extractPngChunks(fs.readFileSync(path.join(session.directories.characters, 'Ada.png'))).filter(chunk => chunk.name !== 'tEXt');
        const settings = { scripts: [{ type: 'script', id: 'source-editor', name: 'Literal <b>😀</b>', enabled: false, content: 'console.info("review me")', info: '' }], variables: { retained: 1 } };
        const f = sourceRealm();
        await f.adapter.writeSettings('Ada.png', settings);
        const saved = readCharacterSync(session, 'Ada');
        const expected = structuredClone(before.raw); expected.data.extensions.tavern_helper = settings;
        expect(saved.raw).toEqual(expected); expect(saved.revision).not.toBe(before.revision);
        expect(readCharacterSync(session, 'Other').revision).toBe(other.revision);
        expect(extractPngChunks(fs.readFileSync(path.join(session.directories.characters, 'Ada.png'))).filter(chunk => chunk.name !== 'tEXt')).toEqual(chunks);
        await expect(f.adapter.writeSettings('Ada.png', settings)).rejects.toThrow(/approval/);
        const duplicate = await service.dispatch('characters.source-settings', { avatar: 'Ada.png', settings }, 'adapter-1');
        expect(duplicate).toMatchObject({ status: 'done', result: { revision: saved.revision, requiresReview: true, fresh: false } });
        expect(readCharacterSync(session, 'Ada').revision).toBe(saved.revision);
    });
    test.each([
        ['sibling', { avatar: 'Other.png', settings: { scripts: [] } }],
        ['invalid tree', { avatar: 'Ada.png', settings: { scripts: [{ type: 'script', id: 'invalid', name: 'Invalid', content: null }] } }],
        ['full card payload', { avatar: 'Ada.png', settings: { scripts: [] }, description: 'Overwrite' }],
        ['credential injection', { avatar: 'Ada.png', settings: { scripts: [], api_key: 'must-not-store' } }],
    ])('rejects source settings %s without touching either character', async (_name, args) => {
        const before = ['Ada', 'Other'].map(id => readCharacterSync(session, id).revision);
        expect(await service.dispatch('characters.source-settings', args, 'invalid-source-settings')).toHaveProperty('error');
        expect(['Ada', 'Other'].map(id => readCharacterSync(session, id).revision)).toEqual(before);
    });
    test.each(['abort', 'generation', 'external edit'])('source settings retain the final publication fence for %s', async cause => {
        const before = readCharacterSync(session, 'Ada'); let injected = false;
        boundary = () => {
            if (injected || !fs.readdirSync(session.directories.characters).some(file => file.startsWith('.native-character-'))) return;
            injected = true;
            if (cause === 'abort') controller.abort();
            else if (cause === 'generation') createGeneration({ handle: session.handle, directories: session.directories, clientRequestId: 'source-save-generation', characterId: 'Ada', chatId: 'ApprovedChat', type: 'normal' });
            else {
                const filename = path.join(session.directories.characters, 'Ada.png');
                const bytes = fs.readFileSync(filename); fs.writeFileSync(filename, Buffer.concat([bytes, Buffer.from('external edit')]));
            }
        };
        expect(await service.dispatch('characters.source-settings', { avatar: 'Ada.png', settings: { scripts: [] } }, 'fenced-source-save')).toHaveProperty('error');
        expect(injected).toBe(true);
        if (cause !== 'external edit') expect(readCharacterSync(session, 'Ada').revision).toBe(before.revision);
        else expect(fs.readFileSync(path.join(session.directories.characters, 'Ada.png')).subarray(-13).toString()).toBe('external edit');
    });
    test('browser character worldbook projection retains detached source truthy fields without normalizing storage', async () => {
        const before = readCharacterSync(session, 'Ada');
        await saveCharacter(session, { characterId: 'Ada', expectedRevision: before.revision, create: false, card: {
            ...before.raw, data: { ...before.raw.data, extensions: { ...before.raw.data.extensions, world: { opaque: ['Book'] } } },
        } });
        const file = path.join(session.directories.characters, 'Ada.png'), bytes = fs.readFileSync(file), f = sourceRealm();
        const value = await f.window.TavernHelper.getCharacter('current');
        expect(value.worldbook).toEqual({ opaque: ['Book'] }); value.worldbook.opaque.push('Local');
        await expect(f.window.TavernHelper.updateCharacterWith('current', input => {
            expect(input.worldbook).toEqual({ opaque: ['Book'] });
            throw new Error('Read bindings only');
        })).rejects.toThrow('Read bindings only');
        expect(fs.readFileSync(file)).toEqual(bytes);
    });
    test.each(['top', 'empty', 'null', 'missing'])('reads source character %s aliases through the browser adapter and updater without writes', async mode => {
        const before = readCharacterSync(session, 'Ada');
        const aliases = mode === 'missing' ? {} : Object.fromEntries(['description', 'first_mes', 'creatorcomment'].map(key => [key, mode === 'null' ? null : mode === 'empty' ? '' : `Top ${key}`]));
        await saveCharacter(session, { characterId: 'Ada', expectedRevision: before.revision, create: false, card: {
            ...before.raw, ...aliases, creator_notes: 'Not the source notes alias',
            data: { ...before.raw.data, creator_notes: 'Nested notes', character_version: null, creator: null, alternate_greetings: ['Second', null, { opaque: ['kept'] }] },
        } });
        const file = path.join(session.directories.characters, 'Ada.png'), bytes = fs.readFileSync(file);
        const expected = { creator_notes: aliases.creatorcomment ?? 'Nested notes', description: aliases.description ?? 'Before', first_messages: [aliases.first_mes ?? 'First', 'Second', null, { opaque: ['kept'] }], version: '', creator: '' };
        const f = sourceRealm();
        const value = await f.window.TavernHelper.getCharacter('current');
        expect(value).toMatchObject(expected);
        value.first_messages[3].opaque.push('Only local');
        await expect(f.window.TavernHelper.updateCharacterWith('current', input => {
            expect(input).toMatchObject(expected);
            throw new Error('Inspect source fields only');
        })).rejects.toThrow('Inspect source fields only');
        expect(fs.readFileSync(file)).toEqual(bytes);
        await f.window.TavernHelper.replaceCharacter('current', { creator_notes: 'Edited notes', description: 'Edited description', first_messages: ['Edited greeting'] });
        expect(readCharacterSync(session, 'Ada').data).toMatchObject({ creator_notes: 'Edited notes', description: 'Edited description', first_mes: 'Edited greeting' });
        const receipt = f.calls.find(call => call.operation === 'characters.commit');
        expect(receipt.args.character).toEqual({ creator_notes: 'Edited notes', description: 'Edited description', first_messages: ['Edited greeting'] });
        const raw = readCharacterSync(session, 'Ada').raw;
        for (const key of Object.keys(aliases)) expect(raw[key]).toBe(key === 'creatorcomment' ? 'Edited notes' : key === 'first_mes' ? 'Edited greeting' : 'Edited description');
    });
    test.each([
        ['null fields', { description: null, version: null, creator: null, creator_notes: null, first_messages: null }, 'Before', '1', 'Author', ['First', 'Second']],
        ['empty greetings', { first_messages: [] }, 'Before', '1', 'Author', ['First']],
        ['null first', { first_messages: [null, 'Changed alternate'] }, 'Before', '1', 'Author', ['First', 'Changed alternate']],
        ['empty text', { description: '', version: '', creator: '', creator_notes: '', first_messages: [''] }, '', '', '', ['']],
    ])('browser character patch applies source %s fallback through the serialized bridge', async (_label, patch, description, version, creator, first_messages) => {
        const f = sourceRealm();
        await f.window.TavernHelper.replaceCharacter('current', patch);
        const saved = readCharacterSync(session, 'Ada');
        expect(characterToSource(saved)).toMatchObject({ description, version, creator, first_messages, creator_notes: '' });
        expect(saved.raw).toMatchObject({ spec: 'chara_card_v3', spec_version: '3.0', vendor_top: originalCard().vendor_top });
        expect(saved.raw.data.extensions).toMatchObject({ fav: true, vendor: { nested: ['keep'] }, world: 'World' });
    });

    test('serialized adapter releases ordinary reads and recovers from local updater and encoding failures', async () => {
        const f = sourceRealm();
        for (let index = 0; index < 130; index++) {
            const value = await f.window.TavernHelper.getCharacter('current');
            expect(value.description).toBe('Before');
        }
        await expect(f.window.TavernHelper.updateCharacterWith('current', () => { throw new Error('Local updater failure'); })).rejects.toThrow('Local updater failure');
        await expect(f.window.TavernHelper.replaceCharacter('current', { description: undefined })).rejects.toThrow('lossless JSON');
        await expect(f.window.TavernHelper.updateCharacterWith('current', () => ({ description: undefined }))).rejects.toThrow('lossless JSON');
        await expect(f.window.TavernHelper.updateCharacterWith('current', value => ({ ...value, description: 'Still editable' }))).resolves.toMatchObject({ description: 'Still editable' });
        expect(readCharacterSync(session, 'Ada').data.description).toBe('Still editable');
    });
    test('large real-card pure reads release retained snapshots before the service byte budget is exhausted', async () => {
        const before = readCharacterSync(session, 'Ada');
        const description = 'x'.repeat(970 * 1024);
        await saveCharacter(session, { characterId: 'Ada', expectedRevision: before.revision, create: false, card: { ...before.raw, data: { ...before.raw.data, description } } });
        const f = sourceRealm();
        for (let index = 0; index < 18; index++) {
            const value = await f.window.TavernHelper.getCharacter('current');
            expect(value.description).toBe(description);
        }
        const updated = await f.window.TavernHelper.updateCharacterWith('current', value => ({ ...value, description: 'Large-card edit succeeded' }));
        expect(updated.description).toBe('Large-card edit succeeded');
        expect(readCharacterSync(session, 'Ada').data.description).toBe('Large-card edit succeeded');
    });
    test('release is service-local, idempotent only as an observation, and removes write authority', async () => {
        const snapshot = (await read('release-source')).result;
        const foreign = newService();
        expect(await foreign.dispatch('characters.release', { readId: snapshot.readId }, 'foreign-release')).toMatchObject({ result: { released: false, fresh: true } });
        const released = await service.dispatch('characters.release', { readId: snapshot.readId }, 'release-once');
        expect(released).toMatchObject({ result: { released: true, fresh: true } });
        expect(await service.dispatch('characters.release', { readId: snapshot.readId }, 'release-once')).toMatchObject({ result: { released: true, fresh: false } });
        expect(await commit(snapshot, { description: 'Cannot use released binding' }, 'released-commit')).toMatchObject({ error: { code: 'conflict' } });
        const unknown = await service.dispatch('characters.release', { readId: 'not-owned' }, 'release-unknown');
        expect(unknown).toMatchObject({ result: { released: false, fresh: true } });
        const guarded = (await read('strict-release-shape')).result;
        expect(await service.dispatch('characters.release', { readId: guarded.readId, extra: true }, 'release-extra-field')).toMatchObject({ error: { code: 'validation' } });
        expect(await commit(guarded, { description: 'Invalid release did not consume binding' }, 'commit-after-invalid-release')).toMatchObject({ result: { requiresReview: true } });
    });
    test('keeps the 128-live-binding cap while allowing a released slot to be reused', async () => {
        const snapshots = [];
        for (let index = 0; index < 128; index++) snapshots.push((await read(`pending-binding-${index}`)).result);
        expect(await read('pending-binding-overflow')).toMatchObject({ status: 'done', error: { code: 'validation' } });
        expect(await service.dispatch('characters.release', { readId: snapshots[0].readId }, 'release-capacity')).toMatchObject({ result: { released: true } });
        expect(await read('pending-binding-after-release')).toMatchObject({ status: 'done', result: { fresh: true } });
    });
    test('shares the native source projection, CAS-saves exactly the read role and requires fresh approval without inventing render', async () => {
        const before = readCharacterSync(session, 'Ada');
        const observed = await read();
        expect(observed).toMatchObject({ status: 'done', result: { fresh: true, id: 'Ada', revision: before.revision, scope: selection } });
        expect(observed.result.data).toEqual(publicConfiguration(characterToSource(before)));
        expect(observed.result.data.extensions.tavern_helper).toEqual({ scripts: [], variables: { retained: 1 } });
        expect(observed.result.data.extensions).not.toHaveProperty('fav');
        const value = { ...observed.result.data, description: 'After', first_messages: ['New first', 'New alternate'], extensions: { ...observed.result.data.extensions, vendor_added: { keep: true } } };
        const receipt = await commit(observed.result, value, 'save', 'immediate');
        expect(receipt).toMatchObject({ status: 'done', result: { id: 'Ada', fresh: true, requiresReview: true, render: { requested: 'immediate', performed: false, reason: 'approval-required' } } });
        const saved = readCharacterSync(session, 'Ada');
        expect(saved.revision).not.toBe(before.revision);
        expect(saved.raw).toMatchObject({ spec: 'chara_card_v3', spec_version: '3.0', vendor_top: before.raw.vendor_top, data: {
            description: 'After', first_mes: 'New first', alternate_greetings: ['New alternate'], personality: 'Keep personality', scenario: 'Keep scenario', assets: before.raw.data.assets,
            extensions: { fav: true, depth_prompt: before.raw.data.extensions.depth_prompt, world: 'World', vendor: { nested: ['keep'] }, vendor_added: { keep: true } },
        } });
        expect(extractPngChunks(fs.readFileSync(path.join(session.directories.characters, 'Ada.png'))).find(chunk => chunk.name === 'vpAg').data).toEqual(new Uint8Array([7, 3, 1, 9]));
        expect(readCharacterSync(session, 'Other').data.description).toBe('Unchanged');
        const duplicate = await commit(observed.result, value, 'save', 'immediate');
        expect(duplicate).toMatchObject({ status: 'done', result: { fresh: false, requiresReview: true, revision: saved.revision } });
        expect(readCharacterSync(session, 'Ada').revision).toBe(saved.revision);
        expect(await read('after-save')).toMatchObject({ status: 'done', error: { code: 'conflict' } });
    });
    test('CAS rejects intervening writes, stores failure receipts and consumes the binding even after failure', async () => {
        const observed = (await read()).result;
        const original = readCharacterSync(session, 'Ada');
        const external = await saveCharacter(session, { characterId: 'Ada', card: { ...original.raw, data: { ...original.raw.data, description: 'External edit' } }, expectedRevision: original.revision, create: false });
        const failed = await commit(observed, { description: 'Must not win' });
        expect(failed).toMatchObject({ status: 'done', error: { code: 'conflict', message: expect.stringContaining('changed') } });
        expect(await commit(observed, { description: 'Must not win' })).toEqual(failed);
        expect(await commit(observed, { description: 'Must not win' }, 'new-id')).toMatchObject({ error: { code: 'conflict', message: expect.stringContaining('approval') } });
        expect(readCharacterSync(session, 'Ada').revision).toBe(external.revision);
    });
    test('a storage failure after publication fences the bridge and never republishes a duplicate request', async () => {
        const observed = (await read()).result;
        const rename = fs.renameSync;
        let publications = 0;
        jest.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
            rename(from, to);
            if (String(to) === path.join(session.directories.characters, 'Ada.png')) {
                publications++;
                throw new Error('Injected acknowledgement failure after publication');
            }
        });
        const receipt = await commit(observed, { description: 'Published once' });
        expect(receipt).toMatchObject({ status: 'done', error: { code: 'unknown' } });
        expect(readCharacterSync(session, 'Ada').data.description).toBe('Published once');
        expect(await commit(observed, { description: 'Published once' })).toEqual(receipt);
        expect(await read('after-uncertain')).toMatchObject({ error: { code: 'conflict' } });
        expect(publications).toBe(1);
    });
    test.each(['id', 'expectedRevision', 'readId'])('refuses a forged %s rather than resolving the character name again', async field => {
        const observed = (await read()).result;
        const args = argsFor(observed, { description: 'Forged' });
        args[field] = field === 'id' ? 'Other' : 'not-the-read-value';
        expect(await service.dispatch('characters.commit', args, 'forged')).toMatchObject({ error: { code: 'conflict' } });
        expect(readCharacterSync(session, 'Ada').data.description).toBe('Before');
        expect(readCharacterSync(session, 'Other').data.description).toBe('Unchanged');
    });
    test('pins current selection throughout an asynchronous updater and rejects external edits', async () => {
        const f = sourceRealm(), entered = deferred(), resume = deferred();
        const updater = jest.fn(async value => { entered.resolve(); await resume.promise; return { ...value, description: 'Async overwrite' }; });
        const pending = f.window.TavernHelper.updateCharacterWith('current', updater);
        await entered.promise;
        const before = readCharacterSync(session, 'Ada');
        await saveCharacter(session, { characterId: 'Ada', card: { ...before.raw, data: { ...before.raw.data, description: 'While updater awaited' } }, expectedRevision: before.revision, create: false });
        resume.resolve();
        await expect(pending).rejects.toThrow('changed');
        expect(updater).toHaveBeenCalledTimes(1);
        expect(f.calls.map(call => call.operation)).toEqual(['characters.read', 'characters.commit']);
        expect(readCharacterSync(session, 'Ada').data.description).toBe('While updater awaited');
    });
    test('stop cancels a pending updater before it can publish', async () => {
        const f = sourceRealm(), entered = deferred(), resume = deferred();
        const pending = f.window.TavernHelper.updateCharacterWith('current', async value => { entered.resolve(); await resume.promise; return { ...value, description: 'Stopped write' }; });
        await entered.promise; controller.abort(); resume.resolve();
        await expect(pending).rejects.toThrow(/stopped|approval/);
        expect(readCharacterSync(session, 'Ada').data.description).toBe('Before');
    });
    test('selection and owner fences reject commits using the previous current binding', async () => {
        const observed = (await read()).result;
        selection = { ...selection, characterId: 'Other' };
        expect(await commit(observed, { description: 'Wrong current' })).toMatchObject({ error: { code: 'conflict' } });
        selection = { ...selection, characterId: 'Ada' };
        stopBrowserExecution(session, { ownerId: owner.ownerId, executionId: owner.executionId, realmDestroyed: true });
        await expect(commit(observed, { description: 'Stopped owner' }, 'stopped-owner')).rejects.toMatchObject({ code: 'conflict' });
        expect(readCharacterSync(session, 'Ada').data.description).toBe('Before');
    });
    test('active generation admission at the final save fence prevents publication', async () => {
        const observed = (await read()).result;
        let injected = false;
        boundary = () => {
            if (injected || !fs.readdirSync(session.directories.characters).some(file => file.startsWith('.native-character-'))) return;
            injected = true;
            createGeneration({ handle: session.handle, directories: session.directories, clientRequestId: 'boundary-generation', characterId: 'Ada', chatId: 'ApprovedChat', type: 'normal' });
        };
        expect(await commit(observed, { description: 'Must not publish' })).toMatchObject({ error: { code: 'conflict', message: expect.stringContaining('active generation') } });
        expect(injected).toBe(true);
        expect(readCharacterSync(session, 'Ada').data.description).toBe('Before');
    });
    test('abort at the final publication fence prevents publication', async () => {
        const observed = (await read()).result;
        boundary = () => { if (fs.readdirSync(session.directories.characters).some(file => file.startsWith('.native-character-'))) controller.abort(); };
        expect(await commit(observed, { description: 'Too late' })).toMatchObject({ error: { code: 'conflict' } });
        expect(readCharacterSync(session, 'Ada').data.description).toBe('Before');
    });
    test('duplicate or pending read receipts are observation-only, even after process-local bindings are lost', async () => {
        const observed = await read();
        expect((await read()).result).toMatchObject({ readId: observed.result.readId, fresh: false });
        service = newService();
        expect((await read()).result).toMatchObject({ readId: observed.result.readId, fresh: false });
        expect(await commit(observed.result, { description: 'Lost binding' })).toMatchObject({ error: { code: 'conflict' } });
        admitBrowserExecutionOperation(session, identity, { requestId: 'pending-read', operation: 'characters.read', args: { name: 'current' } });
        expect(await read('pending-read')).toMatchObject({ status: 'pending', dispatchAuthorized: false });
        expect(readCharacterSync(session, 'Ada').data.description).toBe('Before');
    });
    test('does not leak or overwrite credential-bearing opaque extensions', async () => {
        const before = readCharacterSync(session, 'Ada');
        await saveCharacter(session, { characterId: 'Ada', card: { ...before.raw, data: { ...before.raw.data, extensions: { ...before.raw.data.extensions, private_vendor: { api_key: 'private-original' } } } }, expectedRevision: before.revision, create: false });
        const observed = (await read()).result;
        expect(JSON.stringify(observed)).not.toContain('private-original');
        expect(observed.data.extensions.private_vendor.api_key).toBe('[redacted]');
        expect(await commit(observed, { ...observed.data, description: 'Public edit' })).toMatchObject({ result: { requiresReview: true } });
        expect(readCharacterSync(session, 'Ada').raw.data.extensions.private_vendor.api_key).toBe('private-original');
    });
    test('rejects malformed Blob avatars rather than silently dropping their data', async () => {
        const observed = (await read()).result;
        expect(await commit(observed, { avatar: { type: 'image/png', data: 'not-an-avatar-bridge' } })).toMatchObject({ error: { code: 'unsupported', message: expect.stringContaining('Blob') } });
        expect(readCharacterSync(session, 'Ada').data.description).toBe('Before');
    });
    test('the adapter returns the exact async updater value after the real save, and replace returns void', async () => {
        const f = sourceRealm(); let returned;
        const result = await f.window.TavernHelper.updateCharacterWith('aDa DiSpLaY', async value => { returned = { ...value, description: 'Source value' }; return returned; });
        expect(result).toBe(returned);
        expect(readCharacterSync(session, 'Ada').data.description).toBe('Source value');
        await expect(f.window.TavernHelper.getCharacter('current')).rejects.toThrow('approval');
        // A separately approved realm can replace; emulate that approval by creating a new scoped service only after stopping the owner.
        stopBrowserExecution(session, { ownerId: owner.ownerId, executionId: owner.executionId, realmDestroyed: true });
        const grant = readBrowserExecutionGrant(session);
        owner = admitBrowserExecution(session, { admissionId: crypto.randomUUID(), expectedGrantRevision: grant.revision, plan: grant.plan }).owner;
        identity = { ownerId: owner.ownerId, executionId: owner.executionId, grantRevision: owner.grantRevision };
        service = newService();
        const next = sourceRealm();
        await expect(next.window.TavernHelper.replaceCharacter('Ada.png', { description: 'Replacement' }, { render: 'none' })).resolves.toBeUndefined();
        expect(readCharacterSync(session, 'Ada').data.description).toBe('Replacement');
    });
    test('a duplicate browser read cannot invoke a callback a second time', async () => {
        await read('same-read');
        const f = sourceRealm(() => 'same-read');
        const updater = jest.fn(value => value);
        await expect(f.window.TavernHelper.updateCharacterWith('current', updater)).rejects.toThrow('duplicate');
        expect(updater).not.toHaveBeenCalled();
        expect(f.calls.map(call => call.operation)).toEqual(['characters.read']);
    });
    test('bounds retained opaque card snapshots without losing an earlier CAS-bound update', async () => {
        const before = readCharacterSync(session, 'Ada');
        const opaque = 'x'.repeat(512 * 1024);
        await saveCharacter(session, { characterId: 'Ada', expectedRevision: before.revision, create: false, card: { ...before.raw, vendor_padding: opaque } });
        const first = (await read('retained-first')).result;
        let blocked, last;
        for (let index = 0; index < 100; index++) {
            const receipt = await read(`retained-${index}`);
            if (receipt.error) { blocked = receipt; break; }
            last = receipt.result;
        }
        expect(blocked).toMatchObject({ status: 'done', error: { code: 'validation', message: expect.stringContaining('32 MiB') } });
        expect(await service.dispatch('characters.release', { readId: last.readId }, 'release-retained-bytes')).toMatchObject({ result: { released: true } });
        expect(await read('read-after-release')).toMatchObject({ status: 'done', result: { fresh: true } });
        expect(await commit(first, { ...first.data, description: 'Saved from bounded read' })).toMatchObject({ result: { requiresReview: true } });
        const saved = readCharacterSync(session, 'Ada');
        expect(saved.data.description).toBe('Saved from bounded read');
        expect(saved.raw.vendor_padding).toBe(opaque);
    });
    test.each(['replaceCharacter', 'updateCharacterWith'])('%s uploads a real Blob avatar without losing private card metadata', async method => {
        const png = fs.readFileSync(new URL('../default/content/default_Seraphina.png', import.meta.url));
        const blob = new Blob([png], { type: 'image/png' });
        const f = sourceRealm();
        const character = { ...characterToSource(readCharacterSync(session, 'Ada')), avatar: blob, description: 'Avatar uploaded' };
        const result = method === 'updateCharacterWith'
            ? await f.window.TavernHelper.updateCharacterWith('Ada.png', () => character)
            : await f.window.TavernHelper.replaceCharacter('Ada.png', character);
        expect(result).toBe(method === 'updateCharacterWith' ? character : undefined);
        expect(character.avatar).toBe(blob);
        const saved = readCharacterSync(session, 'Ada');
        expect(saved.data.description).toBe('Avatar uploaded');
        expect(saved.raw.vendor_top).toEqual(originalCard().vendor_top);
        expect(saved.raw.data.personality).toBe(originalCard().data.personality);
        const imageData = bytes => Buffer.concat(extractPngChunks(bytes).filter(chunk => chunk.name === 'IDAT').map(chunk => Buffer.from(chunk.data)));
        expect(imageData(fs.readFileSync(path.join(session.directories.characters, 'Ada.png')))).toEqual(imageData(png));
        await expect(f.window.TavernHelper.getCharacter('Ada')).rejects.toThrow('approval');
    });

    test.each(['replaceCharacter', 'updateCharacterWith'])('%s rejects invalid uploaded PNG bytes natively without changing the card', async method => {
        const before = fs.readFileSync(path.join(session.directories.characters, 'Ada.png'));
        const f = sourceRealm(), character = { avatar: new Blob(['not a PNG']), description: 'Must not publish' };
        const pending = method === 'updateCharacterWith'
            ? f.window.TavernHelper.updateCharacterWith('Ada.png', () => character)
            : f.window.TavernHelper.replaceCharacter('Ada.png', character);
        await expect(pending).rejects.toThrow('PNG');
        expect(f.calls.map(call => call.operation)).toEqual(['characters.read', 'characters.commit']);
        expect(f.calls[1].args.character.avatar).toEqual({ $browserBlob: { encoding: 'base64', data: Buffer.from('not a PNG').toString('base64') } });
        expect(fs.readFileSync(path.join(session.directories.characters, 'Ada.png'))).toEqual(before);
        await expect(f.window.TavernHelper.replaceCharacter('Ada.png', {})).rejects.toThrow('approval');
        expect(f.calls).toHaveLength(2);
    });
});
