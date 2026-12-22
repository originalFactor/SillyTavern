import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { USER_DIRECTORY_TEMPLATE } from '../dist/src/constants.js';
import { readSettings, writeSettings } from '../dist/src/headless/session.js';
import { listPersonas, readPersonaSourceSnapshot } from '../dist/src/headless/persona-management.js';
import { write as writeCard } from '../dist/src/character-card-parser.js';
import { createBrowserPersonaService } from '../dist/src/headless/tavern-helper-browser-personas.js';
import { installBrowserPersonas } from '../dist/src/headless/tavern-helper-browser-personas-bootstrap.js';
import {
    admitBrowserExecution, readBrowserExecutionGrant, saveBrowserExecutionGrant, stopBrowserExecution,
} from '../dist/src/headless/tavern-helper-browser-owner.js';

const sha = value => crypto.createHash('sha256').update(value).digest('hex');
let root, session, selection, identity, owner, controller, service, previousDataRoot;
let requestCounter = 0;
const png = () => fs.readFileSync(path.join(process.cwd(), 'default/content/companion-user.png'));
const replacementPng = () => fs.readFileSync(path.join(process.cwd(), 'default/content/default_Seraphina.png'));
const settingsFile = () => path.join(session.directories.root, 'settings.json');
const avatarFile = id => path.join(session.directories.avatars, id);
const settingsBytes = () => fs.readFileSync(settingsFile());
const avatarBytes = id => fs.readFileSync(avatarFile(id));
function newService(overrides = {}) {
    return createBrowserPersonaService({
        session, identity, selection: { ...selection }, selectionNow: () => selection, signal: controller.signal,
        assertActive() {}, async beforeCommit() {}, ...overrides,
    });
}
function nextRequest(prefix) { return `${prefix}-${++requestCounter}`; }
async function inspect(name, requestId = nextRequest('inspect')) {
    return service.dispatch('personas.inspect', { name }, requestId);
}
function commitArgs(observed, persona, mode = 'replace', render) {
    const args = {
        readId: observed.readId, name: observed.name, expectedRevision: observed.revision, persona, mode,
    };
    if (render !== undefined) args.render = render;
    return JSON.parse(JSON.stringify(args));
}
async function commit(observed, persona, mode = 'replace', requestId = nextRequest('commit'), render) {
    return service.dispatch('personas.commit', commitArgs(observed, persona, mode, render), requestId);
}
function approvedOwner() {
    const plan = { bundleDigest: sha('persona browser test bundle'), bridgeVersion: 'browser-personas-test', selection, scripts: [] };
    const grant = saveBrowserExecutionGrant(session, {
        expectedRevision: readBrowserExecutionGrant(session).revision,
        confirmExecution: true,
        capabilities: ['dom', 'data'],
        plan,
    });
    owner = admitBrowserExecution(session, { admissionId: crypto.randomUUID(), expectedGrantRevision: grant.revision, plan }).owner;
    identity = { ownerId: owner.ownerId, executionId: owner.executionId, grantRevision: owner.grantRevision };
}

beforeEach(() => {
    previousDataRoot = globalThis.DATA_ROOT;
    delete globalThis.DATA_ROOT;
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-personas-'));
    const directories = Object.fromEntries(Object.entries(USER_DIRECTORY_TEMPLATE).map(([key, value]) => [key, path.join(root, value)]));
    for (const directory of Object.values(directories)) fs.mkdirSync(directory, { recursive: true });
    writeSettings(directories, {
        username: 'Reader', user_avatar: 'reader.png', future_setting: { keep: true },
        oai_settings: { openai_api_key: 'private-provider-key', unrelated: { retained: true } },
        extension_settings: { tavern_helper: { retained: true } },
        power_user: {
            default_persona: 'reader.png',
            personas: { 'reader.png': 'Reader', 'other.png': 'Other' },
            persona_descriptions: {
                'reader.png': {
                    title: 'Reader title', description: 'Original description', position: 0, depth: 2, role: 0, lorebook: '',
                    connections: [{ type: 'character', id: 'Ada', opaque: { preserve: true }, api_key: 'private-connection-key' }],
                    private_descriptor: { access_token: 'private-descriptor-token', retain: true },
                },
                'other.png': { title: 'Other title', description: 'Other description', connections: [] },
            },
            opaque_power_user: { preserve: true },
        },
    });
    fs.writeFileSync(path.join(directories.avatars, 'reader.png'), png());
    fs.writeFileSync(path.join(directories.avatars, 'other.png'), png());
    const settings = readSettings(directories);
    session = { handle: 'browser-personas', directories, settings, extensionSettings: settings.extension_settings, userName: 'Test', characterAvatar: '' };
    selection = { presetName: 'Blue', characterId: 'Ada', chatId: 'ApprovedChat' };
    approvedOwner();
    controller = new AbortController();
    requestCounter = 0;
    service = newService();
});

afterEach(() => {
    controller.abort();
    jest.restoreAllMocks();
    if (previousDataRoot === undefined) delete globalThis.DATA_ROOT; else globalThis.DATA_ROOT = previousDataRoot;
    fs.rmSync(root, { recursive: true, force: true });
});

describe('owner-bound browser Persona resources', () => {
    test('rejects a bound Persona write when only the selected group changes across a shared chat', async () => {
        stopBrowserExecution(session, { ownerId: owner.ownerId, executionId: owner.executionId, realmDestroyed: true });
        selection = { presetName: 'Blue', groupId: 'Group A', chatId: 'SharedChat' };
        approvedOwner(); service = newService();
        const observed = (await inspect('Reader')).result, before = settingsBytes(), avatar = avatarBytes('reader.png');
        selection = { ...selection, groupId: 'Group B' };
        await expect(commit(observed, { description: 'Must not cross group identity' })).rejects.toMatchObject({ code: 'conflict' });
        expect(settingsBytes()).toEqual(before);
        expect(avatarBytes('reader.png')).toEqual(avatar);
    });

    test('rejects a pending Persona deletion when its selected group changes but its shared chat does not', async () => {
        stopBrowserExecution(session, { ownerId: owner.ownerId, executionId: owner.executionId, realmDestroyed: true });
        selection = { presetName: 'Blue', groupId: 'Group A', chatId: 'SharedChat' };
        approvedOwner();
        service = newService({ beforeCommit: async () => { selection = { ...selection, groupId: 'Group B' }; } });
        const before = settingsBytes(), avatar = avatarBytes('reader.png');
        expect(await service.dispatch('personas.delete', { name: 'current' }, nextRequest('shared-group-delete'))).toMatchObject({ status: 'done', error: { code: 'conflict' } });
        expect(settingsBytes()).toEqual(before);
        expect(avatarBytes('reader.png')).toEqual(avatar);
    });

    test('completed no-ops, missing targets and local updater failures do not exhaust real server read bindings', async () => {
        const before = settingsBytes(), window = { TavernHelper: {}, addEventListener() {} };
        installBrowserPersonas(window, { enabled: true, request: async (operation, args) => {
            const receipt = await service.dispatch(operation, args, nextRequest('source-call'));
            if (receipt.error) throw new Error(receipt.error.message);
            if (receipt.status !== 'done') throw new Error('Persona operation did not finish.');
            return receipt.result;
        } });
        for (let index = 0; index < 130; index++) {
            switch (index % 4) {
                case 0: await expect(window.TavernHelper.createPersona('Reader')).resolves.toBe(false); break;
                case 1: await expect(window.TavernHelper.replacePersona('Missing', {})).rejects.toThrow(/does not exist/); break;
                case 2: await expect(window.TavernHelper.updatePersonaWith('Reader', () => { throw new Error('Local updater failed'); })).rejects.toThrow('Local updater failed'); break;
                default: await expect(window.TavernHelper.replacePersona('Reader', { title: Symbol('invalid') })).rejects.toThrow(/JSON/); break;
            }
        }
        expect(settingsBytes()).toEqual(before);
        await expect(window.TavernHelper.replacePersona('Reader', { title: 'After released reads' })).resolves.toBeUndefined();
        expect(readSettings(session.directories).power_user.persona_descriptions['reader.png'].title).toBe('After released reads');
        expect(readSettings(session.directories).oai_settings.openai_api_key).toBe('private-provider-key');
    });

    test('source null connections retain the private descriptor through a real browser commit', async () => {
        const before = readSettings(session.directories).power_user.persona_descriptions['reader.png'];
        const window = { TavernHelper: {}, addEventListener() {} };
        installBrowserPersonas(window, { enabled: true, request: async (operation, args) => {
            const receipt = await service.dispatch(operation, args, nextRequest('nullish-patch'));
            if (receipt.error) throw new Error(receipt.error.message);
            return receipt.result;
        } });
        const patch = { title: 'New title', connections: null, description: undefined };
        await expect(window.TavernHelper.updatePersonaWith('Reader', () => patch)).resolves.toBe(patch);
        expect(readSettings(session.directories).power_user.persona_descriptions['reader.png']).toEqual({ ...before, title: 'New title' });
    });

    test.each(['current', ''])('replaces only the inspected unregistered current Persona with selector %j', async name => {
        const settings = readSettings(session.directories);
        delete settings.power_user.personas['reader.png'];
        writeSettings(session.directories, settings);
        const before = settingsBytes();
        expect((await inspect('reader.png')).result.persona).toBeNull();
        const observed = (await inspect(name)).result;
        expect(observed.persona).toMatchObject({ avatar_id: 'reader.png', name: '', title: 'Reader title', is_default: true });
        expect(JSON.stringify(observed)).not.toContain('private-connection-key');
        expect(settingsBytes()).toEqual(before);
        const patch = { avatar_id: 'other.png', description: 'Bound bio', connections: observed.persona.connections };
        expect(await commit(observed, patch, 'upsert')).toMatchObject({ error: { code: 'not_found' } });
        expect(settingsBytes()).toEqual(before);
        expect(await commit((await inspect(name)).result, patch)).toMatchObject({ result: { value: null, requiresReview: true } });
        const saved = readSettings(session.directories);
        expect(saved.username).toBe('reader.png');
        expect(saved.power_user.personas).toEqual({ 'reader.png': 'reader.png', 'other.png': 'Other' });
        expect(saved.power_user.persona_descriptions['reader.png']).toEqual({ ...settings.power_user.persona_descriptions['reader.png'], description: 'Bound bio' });
    });

    test.each(['image', 'selection', 'private connection'])('rejects %s drift when registering an inspected current avatar', async mode => {
        const settings = readSettings(session.directories);
        delete settings.power_user.personas['reader.png'];
        writeSettings(session.directories, settings);
        const observed = (await inspect('current')).result;
        if (mode === 'image') fs.writeFileSync(avatarFile('reader.png'), replacementPng());
        if (mode === 'selection') writeSettings(session.directories, { ...settings, user_avatar: 'other.png' });
        const before = settingsBytes();
        const patch = mode === 'private connection' ? { connections: [] } : { name: 'Changed' };
        expect(await commit(observed, patch)).toMatchObject({ error: { code: mode === 'private connection' ? 'unsupported' : 'conflict' } });
        expect(settingsBytes()).toEqual(before);
        expect(avatarBytes('reader.png')).toEqual(mode === 'image' ? replacementPng() : png());
    });

    test('inspects raw source descriptors and lets an updater repair them without coercing or writing during inspection', async () => {
        const settings = readSettings(session.directories);
        const descriptor = { title: null, description: 42, position: 1, depth: '7', role: '2', lorebook: false, connections: null };
        settings.power_user.personas['reader.png'] = 17;
        settings.power_user.persona_descriptions['reader.png'] = descriptor;
        settings.power_user.persona_descriptions['other.png'] = {};
        writeSettings(session.directories, settings);
        const before = settingsBytes(), image = avatarBytes('reader.png');
        const expected = { avatar_id: 'reader.png', avatar: 'reader.png', name: '17', ...descriptor, is_default: true };
        const snapshot = readPersonaSourceSnapshot(session);
        expect(snapshot.powerUser.personas['reader.png']).toBe(17);
        expect(snapshot.personas.find(item => item.id === 'reader.png').name).toBe('17');
        const observed = (await inspect('reader.png')).result;
        expect(observed.persona).toEqual(expected);
        observed.persona.title = 'Detached';
        expect((await inspect('reader.png')).result.persona).toEqual(expected);
        expect((await inspect('Other')).result.persona).toEqual({ avatar_id: 'other.png', avatar: 'other.png', name: 'Other', title: '', description: '', position: 0, depth: 2, role: 0, lorebook: '', connections: [], is_default: false });
        const window = { TavernHelper: {}, addEventListener() {} };
        installBrowserPersonas(window, { enabled: true, request: async (operation, args) => {
            const receipt = await service.dispatch(operation, args, nextRequest('raw-descriptor'));
            if (receipt.error) throw new Error(receipt.error.message);
            if (receipt.status !== 'done') throw new Error('Persona operation did not finish.');
            return receipt.result;
        } });
        await expect(window.TavernHelper.updatePersonaWith('current', value => {
            expect(value).toEqual(expected);
            throw new Error('inspect only');
        })).rejects.toThrow('inspect only');
        expect(settingsBytes()).toEqual(before);
        expect(avatarBytes('reader.png')).toEqual(image);
        const repaired = { title: 'Repaired', description: 'Valid description', position: 1, depth: 7, role: 2, lorebook: '', connections: [] };
        await expect(window.TavernHelper.updatePersonaWith('current', value => {
            expect(value).toEqual(expected);
            return repaired;
        })).resolves.toBe(repaired);
        expect(readSettings(session.directories).power_user.persona_descriptions['reader.png']).toEqual(repaired);
        expect(readSettings(session.directories).oai_settings).toEqual(settings.oai_settings);
        expect(avatarBytes('reader.png')).toEqual(image);
    });

    test('bounds registered and orphan source Persona descriptors together without pruning or writing them', () => {
        const settings = readSettings(session.directories);
        settings.power_user.persona_descriptions = Object.fromEntries(Array.from({ length: 128 }, (_, index) => [`orphan-${index}.png`, { connections: [{ type: 'group', id: 'unselected' }] }]));
        writeSettings(session.directories, settings);
        const before = settingsBytes();
        expect(readPersonaSourceSnapshot(session).powerUser.persona_descriptions).toEqual(settings.power_user.persona_descriptions);
        expect(settingsBytes()).toEqual(before);
        settings.power_user.persona_descriptions['overflow.png'] = {};
        writeSettings(session.directories, settings);
        const oversized = settingsBytes();
        expect(() => readPersonaSourceSnapshot(session)).toThrow('Invalid source Persona settings.');
        expect(settingsBytes()).toEqual(oversized);
    });

    test.each(['create', 'replace'])('rejects browser Persona %s beyond the descriptor capacity before publishing prepared avatar bytes', async mode => {
        const settings = readSettings(session.directories);
        settings.power_user.persona_descriptions = Object.fromEntries(Array.from({ length: 128 }, (_, index) => [`orphan-${index}.png`, { connections: [], vendor: index }]));
        writeSettings(session.directories, settings);
        const name = mode === 'create' ? 'Capacity' : 'Other', observed = (await inspect(name)).result;
        const before = settingsBytes(), avatars = fs.readdirSync(session.directories.avatars), image = avatarBytes('other.png');
        const receipt = await commit(observed, { name, avatar_id: mode === 'create' ? 'capacity.png' : 'other.png', description: 'Must not publish', avatar: { $browserBlob: { encoding: 'base64', data: replacementPng().toString('base64') } } }, mode);
        expect(receipt).toMatchObject({ status: 'done', error: { code: 'validation' } });
        expect(settingsBytes()).toEqual(before); expect(fs.readdirSync(session.directories.avatars)).toEqual(avatars); expect(avatarBytes('other.png')).toEqual(image);
        expect(readPersonaSourceSnapshot(session).powerUser.persona_descriptions).toEqual(Object.fromEntries(Object.keys(settings.power_user.persona_descriptions).map(id => [id, { connections: [] }])));
    });

    test('stored legacy connections reach the updater and local failures release reads while leaving other Personas editable', async () => {
        const settings = readSettings(session.directories);
        settings.power_user.persona_descriptions['reader.png'].connections.push({ type: 'legacy', id: 'Old connection' });
        writeSettings(session.directories, settings);
        const before = settingsBytes(), original = readSettings(session.directories);
        const window = { TavernHelper: {}, addEventListener() {} }, updater = jest.fn(value => {
            expect(value.connections.at(-1)).toEqual({ type: 'legacy', id: 'Old connection' });
            throw new Error('inspect legacy connection');
        });
        installBrowserPersonas(window, { enabled: true, request: async (operation, args) => {
            const receipt = await service.dispatch(operation, args, nextRequest('rejected-projection'));
            if (receipt.error) throw new Error(receipt.error.message);
            if (receipt.status !== 'done') throw new Error('Persona operation did not finish.');
            return receipt.result;
        } });
        for (let index = 0; index < 130; index++) {
            await expect(window.TavernHelper.updatePersonaWith('Reader', updater)).rejects.toThrow('inspect legacy connection');
        }
        expect(updater).toHaveBeenCalledTimes(130);
        expect(settingsBytes()).toEqual(before);
        await expect(window.TavernHelper.replacePersona('Other', { title: 'Still editable' })).resolves.toBeUndefined();
        const after = readSettings(session.directories);
        expect(after.power_user.persona_descriptions['other.png'].title).toBe('Still editable');
        expect(after.power_user.persona_descriptions['reader.png']).toEqual(original.power_user.persona_descriptions['reader.png']);
        expect(after.oai_settings).toEqual(original.oai_settings);
    });

    test('keeps the live binding cap, releases only an owned read, and never reauthorizes a released commit', async () => {
        const held = [], before = settingsBytes();
        for (let index = 0; index < 128; index++) held.push((await service.dispatch('personas.inspect', { name: `Pending ${index}`, intent: 'create' }, nextRequest('held'))).result);
        expect(await inspect('Reader')).toMatchObject({ error: { code: 'validation', message: expect.stringContaining('bounded budget') } });
        expect(await newService().dispatch('personas.release', { readId: held[0].readId }, nextRequest('foreign-release'))).toMatchObject({ result: { released: false, fresh: true } });
        const args = { readId: held[0].readId }, requestId = nextRequest('release');
        expect(await service.dispatch('personas.release', args, requestId)).toMatchObject({ result: { released: true, fresh: true } });
        expect(await service.dispatch('personas.release', args, requestId)).toMatchObject({ result: { released: true, fresh: false } });
        expect(await service.dispatch('personas.release', args, nextRequest('release-again'))).toMatchObject({ result: { released: false, fresh: true } });
        expect(await commit(held[0], { avatar_id: 'released.png' }, 'create')).toMatchObject({ error: { code: 'conflict' } });
        expect(settingsBytes()).toEqual(before);
        const observed = (await inspect('Reader')).result;
        expect(await commit(observed, { title: 'Retained capacity restored' })).toMatchObject({ result: { requiresReview: true } });
        expect(readSettings(session.directories).power_user.persona_descriptions['reader.png'].title).toBe('Retained capacity restored');
    });

    test.each([{}, { readId: '' }, { readId: 42 }, { readId: 'bound', name: 'Reader' }])('rejects malformed release arguments without writes: %j', async args => {
        const before = settingsBytes();
        expect(await service.dispatch('personas.release', args, nextRequest('invalid-release'))).toMatchObject({ dispatchAuthorized: false, error: { code: 'validation' } });
        expect(settingsBytes()).toEqual(before);
    });

    test('creates metadata and a Blob avatar, then reports a durable review-required receipt', async () => {
        const before = settingsBytes();
        const observed = (await inspect('New Person')).result;
        expect(observed).toMatchObject({ name: 'New Person', persona: null, fresh: true });
        const image = replacementPng();
        const saved = await commit(observed, {
            name: 'New Person', title: 'New title', description: 'Created description', position: 2, depth: 5, role: 1,
            lorebook: '', connections: [{ type: 'group', id: 'Group A', api_key: '[redacted]', vendor: { publicExtra: true, secret: '[redacted]' } }],
            is_default: true, avatar_id: 'new-person.png',
            avatar: { $browserBlob: { encoding: 'base64', data: image.toString('base64') } },
        }, 'create', 'create-persona', 'immediate');
        expect(saved).toMatchObject({
            status: 'done', result: {
                value: true, requiresReview: true, fresh: true,
                review: { revision: listPersonas(session).revision, avatarId: 'new-person.png' },
                render: { requested: 'immediate', performed: false, reason: 'approval-required' },
            },
        });
        expect(listPersonas(session).personas.find(item => item.id === 'new-person.png')).toMatchObject({
            name: 'New Person', description: 'Created description', title: 'New title', position: 2, depth: 5, role: 1,
            connections: [{ type: 'group', id: 'Group A', vendor: { publicExtra: true } }],
        });
        expect(avatarBytes('new-person.png')).toEqual(image);
        expect(readSettings(session.directories).power_user.default_persona).toBe('new-person.png');
        const settings = readSettings(session.directories);
        expect(settings.future_setting).toEqual({ keep: true });
        expect(settings.oai_settings.openai_api_key).toBe('private-provider-key');
        expect(settings.power_user.persona_descriptions['reader.png'].private_descriptor).toEqual({ access_token: 'private-descriptor-token', retain: true });
        expect(settings.power_user.opaque_power_user).toEqual({ preserve: true });
        expect(settingsBytes()).not.toEqual(before);
    });

    test('upsert replaces the bound ID, ignores avatar_id redirection, and preserves private source connections', async () => {
        const originalOtherAvatar = avatarBytes('other.png');
        const observedReceipt = await inspect('rEaDeR');
        expect(observedReceipt.result.persona).toMatchObject({ avatar_id: 'reader.png', avatar: 'reader.png', name: 'Reader' });
        expect(observedReceipt.result.persona.connections[0]).toMatchObject({
            type: 'character', id: 'Ada', opaque: { preserve: true }, api_key: '[redacted]',
        });
        expect(JSON.stringify(observedReceipt.result)).not.toContain('private-connection-key');
        const persona = structuredClone(observedReceipt.result.persona);
        persona.description = 'Updated description';
        persona.avatar_id = 'other.png';
        persona.avatar = { $browserBlob: { encoding: 'base64', data: replacementPng().toString('base64') } };
        const saved = await commit(observedReceipt.result, persona, 'upsert', 'upsert-persona');
        expect(saved).toMatchObject({ status: 'done', result: { value: false, requiresReview: true, fresh: true } });
        expect(avatarBytes('reader.png')).toEqual(replacementPng());
        expect(avatarBytes('other.png')).toEqual(originalOtherAvatar);
        const settings = readSettings(session.directories);
        expect(settings.power_user.persona_descriptions['reader.png'].connections).toEqual([
            { type: 'character', id: 'Ada', opaque: { preserve: true }, api_key: 'private-connection-key' },
        ]);
        expect(settings.power_user.persona_descriptions['reader.png'].private_descriptor).toEqual({ access_token: 'private-descriptor-token', retain: true });
        expect(settings.power_user.persona_descriptions['reader.png'].description).toBe('Updated description');
    });

    test('replace returns null, while create collisions and upsert ID collisions are no-op receipts', async () => {
        const observed = (await inspect('reader.png')).result;
        const updated = { ...observed.persona, description: 'Replaced description' };
        expect(await commit(observed, updated, 'replace', 'replace-persona')).toMatchObject({ result: { value: null, requiresReview: true, fresh: true } });

        // A distinct owner is needed after the committed change requires this realm to stop.
        stopBrowserExecution(session, { ownerId: owner.ownerId, executionId: owner.executionId, realmDestroyed: true });
        approvedOwner(); controller = new AbortController(); service = newService();
        const existing = (await inspect('Reader')).result;
        const noCreate = await commit(existing, existing.persona, 'create', 'no-create');
        expect(noCreate).toMatchObject({ result: { value: false, requiresReview: false, fresh: true, render: { performed: false } } });
        const missing = (await inspect('New')).result;
        const noUpsert = await commit(missing, { name: 'New', avatar_id: 'other.png' }, 'upsert', 'id-collision');
        expect(noUpsert).toMatchObject({ result: { value: false, requiresReview: false, fresh: true, render: { performed: false } } });
        expect(listPersonas(session).personas).toHaveLength(2);
    });

    test('resolves current, exact IDs, and unique case-insensitive names but rejects ambiguity', async () => {
        expect((await inspect('current')).result.persona.avatar_id).toBe('reader.png');
        expect((await inspect('other.png')).result.persona.name).toBe('Other');
        expect((await inspect('oThEr')).result.persona.avatar_id).toBe('other.png');
        expect((await inspect('missing-name')).result).toMatchObject({ name: 'missing-name', persona: null });
        const settings = readSettings(session.directories);
        settings.power_user.personas['third.png'] = 'reader';
        settings.power_user.persona_descriptions['third.png'] = { connections: [] };
        writeSettings(session.directories, settings);
        await expect(inspect('READER')).resolves.toMatchObject({ error: { code: 'conflict' } });
    });

    test.each(['catalog', 'selection', 'owner'])('%s drift prevents a bound Persona write', async kind => {
        const observed = (await inspect('reader.png')).result;
        const beforeSettings = settingsBytes(), beforeAvatar = avatarBytes('reader.png');
        if (kind === 'catalog') {
            const settings = readSettings(session.directories);
            settings.power_user.persona_descriptions['reader.png'].title = 'Changed elsewhere';
            writeSettings(session.directories, settings);
        } else if (kind === 'selection') selection = { ...selection, chatId: 'OtherChat' };
        else stopBrowserExecution(session, { ownerId: owner.ownerId, executionId: owner.executionId, realmDestroyed: true });
        if (kind === 'owner' || kind === 'selection') {
            await expect(commit(observed, { ...observed.persona, description: 'Forbidden' }, 'replace', `${kind}-drift`)).rejects.toMatchObject({ code: 'conflict' });
        } else {
            expect(await commit(observed, { ...observed.persona, description: 'Forbidden' }, 'replace', `drift-${kind}`)).toMatchObject({ error: { code: 'conflict' } });
        }
        expect(avatarBytes('reader.png')).toEqual(beforeAvatar);
        if (kind !== 'catalog') expect(settingsBytes()).toEqual(beforeSettings);
    });

    test('rechecks cancellation after prepared avatar bytes await and before publication', async () => {
        let enter;
        let release;
        const gate = new Promise(resolve => { release = resolve; });
        service = newService({ async beforeCommit() { enter(); await gate; } });
        const observed = (await inspect('reader.png')).result;
        const beforeSettings = settingsBytes(), beforeAvatar = avatarBytes('reader.png');
        const waiting = new Promise(resolve => { enter = resolve; });
        const pending = commit(observed, {
            ...observed.persona, description: 'Must not publish',
            avatar: { $browserBlob: { encoding: 'base64', data: replacementPng().toString('base64') } },
        }, 'replace', 'cancel-after-prepare');
        await waiting;
        selection = { ...selection, chatId: 'NotApproved' };
        release();
        expect(await pending).toMatchObject({ error: { code: 'conflict' } });
        expect(settingsBytes()).toEqual(beforeSettings);
        expect(avatarBytes('reader.png')).toEqual(beforeAvatar);
    });

    test('replayed durable mutation returns its receipt without a second publication', async () => {
        const observed = (await inspect('reader.png')).result;
        const args = commitArgs(observed, { ...observed.persona, description: 'Exactly once' });
        const saved = await service.dispatch('personas.commit', args, 'same-persona-mutation');
        expect(saved).toMatchObject({ result: { requiresReview: true, fresh: true } });
        const after = settingsBytes(), avatarAfter = avatarBytes('reader.png');
        const stat = fs.statSync(settingsFile(), { bigint: true });
        service = newService();
        const repeated = await service.dispatch('personas.commit', args, 'same-persona-mutation');
        expect(repeated).toEqual({ ...saved, result: { ...saved.result, fresh: false } });
        expect(settingsBytes()).toEqual(after);
        expect(avatarBytes('reader.png')).toEqual(avatarAfter);
        expect(fs.statSync(settingsFile(), { bigint: true }).mtimeNs).toBe(stat.mtimeNs);
    });

    test('rejects malformed Blob, URL, credential and unknown fields without durable admission or storage changes', async () => {
        const observed = (await inspect('New')).result;
        const before = settingsBytes();
        const invalidValues = [
            { name: 'New', avatar_id: 'new.png', avatar: { $browserBlob: { encoding: 'base64', data: '!!!=' } } },
            { name: 'New', avatar_id: 'new.png', avatar: { $browserBlob: { encoding: 'base64', data: Buffer.alloc(4 * 1024 * 1024 + 1).toString('base64') } } },
            { name: 'New', avatar_id: 'new.png', avatar: 'https://example.invalid/avatar.png' },
            { name: 'New', avatar_id: 'new.png', api_key: 'must-not-persist' },
        ];
        for (const persona of invalidValues) {
            const receipt = await service.dispatch('personas.commit', commitArgs(observed, persona, 'create'), nextRequest('invalid'));
            expect(receipt).toMatchObject({ status: 'done', error: { code: 'validation' } });
            expect(settingsBytes()).toEqual(before);
            expect(fs.existsSync(avatarFile('new.png'))).toBe(false);
        }
        const args = commitArgs(observed, { name: 'New', avatar_id: 'new.png', description: 'Valid retry' }, 'create');
        const accepted = await service.dispatch('personas.commit', args, 'reusable-after-invalid-shape');
        expect(accepted).toMatchObject({ result: { value: true, requiresReview: true } });
    });

    test.each([
        { api_key: 'not-a-placeholder' }, { vendor: { password: 'not-a-placeholder' } },
        { vendor: { endpoint: 'https://user:password@example.invalid/path' } },
    ])('rejects real connection credentials on new Persona creation: %j', async extra => {
        const observed = (await inspect('New')).result;
        const original = settingsBytes();
        const receipt = await commit(observed, { avatar_id: 'new.png', connections: [{ type: 'character', id: 'Ada', ...extra }] }, 'create');
        expect(receipt).toMatchObject({ error: { code: 'unsupported' } });
        expect(settingsBytes()).toEqual(original);
        expect(fs.existsSync(avatarFile('new.png'))).toBe(false);
    });

    test('rejects edits to private connection arrays but keeps unchanged projected opaque fields intact', async () => {
        const observed = (await inspect('reader.png')).result;
        const original = settingsBytes();
        const changed = structuredClone(observed.persona);
        changed.description = 'Should not save';
        changed.connections[0].id = 'Different character';
        const receipt = await commit(observed, changed, 'replace', 'private-connections-edit');
        expect(receipt).toMatchObject({ error: { code: 'unsupported' } });
        expect(settingsBytes()).toEqual(original);
        const fresh = (await inspect('reader.png')).result;
        const accepted = await commit(fresh, { ...fresh.persona, description: 'Public update' }, 'replace', 'keep-private-connections');
        expect(accepted).toMatchObject({ result: { requiresReview: true } });
        expect(readSettings(session.directories).power_user.persona_descriptions['reader.png'].connections[0]).toEqual({
            type: 'character', id: 'Ada', opaque: { preserve: true }, api_key: 'private-connection-key',
        });
    });

    test('a creation display name may equal an existing avatar ID without replacing or inheriting it', async () => {
        const before = readSettings(session.directories), originalAvatar = avatarBytes('reader.png');
        expect((await inspect('reader.png')).result.persona.avatar_id).toBe('reader.png');
        const observed = (await service.dispatch('personas.inspect', { name: 'reader.png', intent: 'create' }, nextRequest('creation'))).result;
        expect(observed).toMatchObject({ name: 'reader.png', persona: null, fresh: true });
        const saved = await commit(observed, { avatar_id: 'literal-name.png', description: 'An independent Persona' }, 'create');
        expect(saved).toMatchObject({ result: { value: true, requiresReview: true } });
        const settings = readSettings(session.directories);
        expect(settings.power_user.personas['literal-name.png']).toBe('reader.png');
        expect(settings.power_user.persona_descriptions['literal-name.png']).toMatchObject({ description: 'An independent Persona' });
        expect(settings.power_user.persona_descriptions['literal-name.png']).not.toHaveProperty('private_descriptor');
        expect(listPersonas(session).personas.find(item => item.id === 'literal-name.png').connections).toEqual([]);
        expect(settings.power_user.personas['reader.png']).toBe('Reader');
        expect(settings.power_user.persona_descriptions['reader.png']).toEqual(before.power_user.persona_descriptions['reader.png']);
        expect(avatarBytes('reader.png')).toEqual(originalAvatar);
        expect(settings.user_avatar).toBe('reader.png'); expect(settings.oai_settings).toEqual(before.oai_settings);
    });

    test('ambiguous existing creation names remain false even when their avatar files are unavailable', async () => {
        const settings = readSettings(session.directories);
        settings.power_user.personas['other.png'] = 'rEaDeR'; writeSettings(session.directories, settings);
        fs.unlinkSync(avatarFile('reader.png')); fs.unlinkSync(avatarFile('other.png'));
        const before = settingsBytes();
        expect(await inspect('READER')).toMatchObject({ error: { code: 'conflict' } });
        const observed = (await service.dispatch('personas.inspect', { name: 'READER', intent: 'create' }, nextRequest('creation'))).result;
        expect(observed).toMatchObject({ persona: { avatar_id: 'reader.png', name: 'Reader' }, fresh: true });
        expect(observed.persona).not.toHaveProperty('connections');
        expect(await commit(observed, { avatar_id: 'unused.png' }, 'create')).toMatchObject({ result: { value: false, requiresReview: false } });
        expect(settingsBytes()).toEqual(before); expect(fs.readdirSync(session.directories.avatars)).toEqual([]);
        expect(await service.dispatch('personas.inspect', { name: 'New', intent: 'create' }, nextRequest('after-noop'))).toMatchObject({ result: { persona: null, fresh: true } });
    });

    test.each(['replace', 'upsert'])('a creation-only binding cannot authorize %s of an existing Persona', async mode => {
        const before = settingsBytes();
        const observed = (await service.dispatch('personas.inspect', { name: 'Reader', intent: 'create' }, nextRequest('creation'))).result;
        expect(await commit(observed, { description: 'Must not overwrite' }, mode)).toMatchObject({ error: { code: 'conflict' } });
        expect(settingsBytes()).toEqual(before);
        expect((await inspect('Reader')).result.persona.description).toBe('Original description');
    });

    test.each([
        ['personas.inspect', 'replace'], ['personas.inspect', 'upsert'], ['personas.inspect', true], ['personas.delete', 'create'],
    ])('rejects unsupported %s intent %s without admitting or mutating storage', async (operation, intent) => {
        const before = settingsBytes();
        expect(await service.dispatch(operation, { name: 'Reader', intent }, nextRequest('invalid-intent'))).toMatchObject({ dispatchAuthorized: false, error: { code: 'validation' } });
        expect(settingsBytes()).toEqual(before);
    });
});

describe('owner-bound source Persona deletion', () => {
    function chatFixture(pristine = false, autoLock = true) {
        const settings = readSettings(session.directories);
        settings.power_user.persona_auto_lock = autoLock;
        settings.power_user.experimental_macro_engine = true;
        writeSettings(session.directories, settings);
        const directory = path.join(session.directories.chats, selection.characterId);
        fs.mkdirSync(directory, { recursive: true });
        const file = path.join(directory, `${selection.chatId}.jsonl`);
        const rows = [
            { user_name: 'Historical user', vendorHeader: { keep: true }, chat_metadata: { persona: 'reader.png', vendor: { keep: true }, variables: { runs: 0 } } },
            ...(!pristine ? [{ name: 'Historical user', is_user: true, mes: 'Keep historical text', extra: { keep: true } }] : []),
            { name: 'Ada', is_user: false, is_system: false, mes: 'Before greeting', extra: {} },
        ];
        fs.writeFileSync(file, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
        fs.writeFileSync(path.join(session.directories.characters, `${selection.characterId}.png`), writeCard(png(), JSON.stringify({ name: 'Ada', first_mes: 'Hello {{user}}: {{persona}}{{incvar::runs}}' })));
        const unrelated = path.join(directory, 'Unrelated.jsonl');
        fs.writeFileSync(unrelated, fs.readFileSync(file));
        return { file, rows, unrelated, unrelatedBytes: fs.readFileSync(unrelated) };
    }
    test.each(['current', '', 'reader.png', 'rEaDeR'])('deletes %s once and selects the source-ordered successor', async name => {
        const { file, rows, unrelated, unrelatedBytes } = chatFixture();
        const before = readSettings(session.directories), successor = avatarBytes('other.png');
        const requestId = nextRequest('delete');
        const result = await service.dispatch('personas.delete', { name }, requestId);
        expect(result).toMatchObject({ status: 'done', result: { value: true, requiresReview: true, fresh: true,
            review: { revision: listPersonas(session).revision },
            render: { requested: 'immediate', performed: false, reason: 'approval-required' } } });
        const after = readSettings(session.directories);
        expect(after).toMatchObject({ user_avatar: 'other.png', username: 'Other', power_user: { default_persona: null, persona_description: 'Other description' } });
        expect(after.power_user.personas).toEqual({ 'other.png': 'Other' });
        expect(after.power_user.persona_descriptions['reader.png']).toBeUndefined();
        expect(after.oai_settings).toEqual(before.oai_settings);
        expect(after.extension_settings).toEqual(before.extension_settings);
        expect(fs.existsSync(avatarFile('reader.png'))).toBe(false);
        expect(avatarBytes('other.png')).toEqual(successor);
        const stored = fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
        expect(stored).toEqual([{ ...rows[0], chat_metadata: { ...rows[0].chat_metadata, persona: 'other.png' } }, ...rows.slice(1)]);
        expect(fs.readFileSync(unrelated)).toEqual(unrelatedBytes);
        const settings = settingsBytes(), chat = fs.readFileSync(file);
        expect((await service.dispatch('personas.delete', { name }, requestId)).result).toEqual({ ...result.result, fresh: false });
        expect(settingsBytes()).toEqual(settings); expect(fs.readFileSync(file)).toEqual(chat);
        expect(JSON.stringify(result)).not.toMatch(/private-provider-key|private-connection-key|private-descriptor-token/);
    });
    test('refreshes one pristine greeting with the successor and persists its macro effects once', async () => {
        const { file, rows, unrelated, unrelatedBytes } = chatFixture(true, false);
        const result = await service.dispatch('personas.delete', { name: 'current' }, 'delete-greeting');
        expect(result).toMatchObject({ status: 'done', result: { value: true, requiresReview: true } });
        const stored = fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
        expect(stored).toHaveLength(2);
        expect(stored[0]).toMatchObject({ vendorHeader: rows[0].vendorHeader, chat_metadata: { vendor: { keep: true }, variables: { runs: 1 } } });
        expect(stored[0].chat_metadata).not.toHaveProperty('persona');
        expect(stored[1].mes).toContain('Hello Other: Other description');
        expect(fs.readFileSync(unrelated)).toEqual(unrelatedBytes);
        const bytes = fs.readFileSync(file);
        await service.dispatch('personas.delete', { name: 'current' }, 'delete-greeting');
        expect(fs.readFileSync(file)).toEqual(bytes);
    });
    test.each([false, true])('deleting the final Persona preserves active identity and clears its chat lock without auto-lock=%s resurrection', async autoLock => {
        const { file, rows } = chatFixture(true, autoLock);
        const settings = readSettings(session.directories);
        delete settings.power_user.personas['other.png']; delete settings.power_user.persona_descriptions['other.png'];
        settings.username = 'Visible alias';
        Object.assign(settings.power_user, { persona_description: 'Active bio', persona_description_position: 3, persona_description_depth: 7, persona_description_role: 2, persona_description_lorebook: 'Active book' });
        writeSettings(session.directories, settings);
        const result = await service.dispatch('personas.delete', { name: 'current' }, 'delete-final');
        expect(result).toMatchObject({ status: 'done', result: { value: true, requiresReview: true, fresh: true } });
        expect(readSettings(session.directories)).toEqual({ ...settings, power_user: { ...settings.power_user, personas: {}, persona_descriptions: {}, default_persona: null } });
        const { persona: _removed, ...metadata } = rows[0].chat_metadata;
        expect(fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse)).toEqual([{ ...rows[0], chat_metadata: metadata }, ...rows.slice(1)]);
        expect(fs.existsSync(avatarFile('reader.png'))).toBe(false);
        const before = settingsBytes(), chat = fs.readFileSync(file);
        expect(await service.dispatch('personas.delete', { name: 'current' }, 'delete-final')).toMatchObject({ result: { value: true, fresh: false } });
        expect(settingsBytes()).toEqual(before); expect(fs.readFileSync(file)).toEqual(chat);
    });
    test('deletes an unselected default without changing the current Persona, chat or private fields', async () => {
        const { file } = chatFixture();
        const settings = readSettings(session.directories); settings.power_user.default_persona = 'other.png'; writeSettings(session.directories, settings);
        const before = readSettings(session.directories), chat = fs.readFileSync(file), activeAvatar = avatarBytes('reader.png');
        const result = await service.dispatch('personas.delete', { name: 'oThEr' }, 'delete-other');
        expect(result).toMatchObject({ status: 'done', result: { value: true, requiresReview: true } });
        const after = readSettings(session.directories);
        expect(after).toMatchObject({ user_avatar: 'reader.png', username: 'Reader', power_user: { default_persona: null } });
        expect(after.power_user.persona_descriptions['reader.png']).toEqual(before.power_user.persona_descriptions['reader.png']);
        expect(fs.readFileSync(file)).toEqual(chat); expect(avatarBytes('reader.png')).toEqual(activeAvatar);
        expect(fs.existsSync(avatarFile('other.png'))).toBe(false);
    });
    test('missing and ambiguous names return false without writes or consuming approval', async () => {
        const settings = readSettings(session.directories); settings.power_user.personas['other.png'] = 'READER'; writeSettings(session.directories, settings);
        const before = settingsBytes();
        for (const name of ['Missing', 'rEaDeR']) {
            expect(await service.dispatch('personas.delete', { name }, nextRequest('missing-delete'))).toMatchObject({ result: { value: false, requiresReview: false, fresh: true } });
        }
        expect(settingsBytes()).toEqual(before);
        expect((await inspect('reader.png')).result.persona.avatar_id).toBe('reader.png');
    });
    test.each(['current', ''])('deletes an unregistered current avatar using %j and clears only its matching chat lock', async name => {
        const { file, rows, unrelated, unrelatedBytes } = chatFixture(false, false);
        const settings = readSettings(session.directories);
        delete settings.power_user.personas['reader.png'];
        writeSettings(session.directories, settings);
        expect(await service.dispatch('personas.delete', { name: 'reader.png' }, 'literal-unbound')).toMatchObject({ result: { value: false, requiresReview: false } });
        expect(await service.dispatch('personas.delete', { name }, 'current-unbound')).toMatchObject({ result: { value: true, requiresReview: true } });
        const after = readSettings(session.directories);
        expect(after).toMatchObject({ user_avatar: 'other.png', username: 'Other', power_user: { default_persona: null } });
        expect(after.power_user.persona_descriptions['reader.png']).toBeUndefined();
        expect(fs.existsSync(avatarFile('reader.png'))).toBe(false);
        delete rows[0].chat_metadata.persona;
        expect(fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse)).toEqual(rows);
        expect(fs.readFileSync(unrelated)).toEqual(unrelatedBytes);
    });

    test.each(['abort', 'selection', 'catalog', 'image'])('fences a pending deletion after %s drift without deleting its target', async kind => {
        const { file } = chatFixture();
        const before = avatarBytes('reader.png'), chat = fs.readFileSync(file);
        service = newService({ beforeCommit: async () => {
            await Promise.resolve();
            if (kind === 'abort') controller.abort();
            else if (kind === 'selection') selection = { ...selection, chatId: 'AnotherChat' };
            else if (kind === 'image') fs.writeFileSync(avatarFile('reader.png'), replacementPng());
            else { const settings = readSettings(session.directories); settings.power_user.personas['other.png'] = 'Externally renamed'; writeSettings(session.directories, settings); }
        } });
        expect(await service.dispatch('personas.delete', { name: 'current' }, 'fenced-delete')).toMatchObject({ error: { code: 'conflict' } });
        expect(readSettings(session.directories).power_user.personas['reader.png']).toBe('Reader');
        expect(avatarBytes('reader.png')).toEqual(kind === 'image' ? replacementPng() : before); expect(fs.readFileSync(file)).toEqual(chat);
    });
    test('a missing avatar rejects before metadata or chat publication', async () => {
        const { file } = chatFixture();
        fs.unlinkSync(avatarFile('reader.png'));
        const before = settingsBytes(), chat = fs.readFileSync(file);
        expect(await service.dispatch('personas.delete', { name: 'current' }, 'missing-avatar-delete')).toMatchObject({ error: { code: 'not_found' } });
        expect(settingsBytes()).toEqual(before); expect(fs.readFileSync(file)).toEqual(chat);
    });
    test('avatar removal failure preserves all Persona state and a duplicate receipt never retries it', async () => {
        const { file } = chatFixture();
        const before = settingsBytes(), chat = fs.readFileSync(file), unlink = fs.unlinkSync;
        const spy = jest.spyOn(fs, 'unlinkSync').mockImplementation(file => {
            if (file === avatarFile('reader.png')) throw new Error('Simulated avatar removal failure');
            return unlink(file);
        });
        const result = await service.dispatch('personas.delete', { name: 'current' }, 'uncertain-delete');
        expect(result).toMatchObject({ error: { code: 'unknown' } });
        expect(settingsBytes()).toEqual(before);
        expect(fs.existsSync(avatarFile('reader.png'))).toBe(true);
        expect(fs.readFileSync(file)).toEqual(chat);
        const attempts = spy.mock.calls.length;
        expect(await service.dispatch('personas.delete', { name: 'current' }, 'uncertain-delete')).toMatchObject({ error: result.error });
        expect(settingsBytes()).toEqual(before); expect(spy).toHaveBeenCalledTimes(attempts);
    });
    test('settings publication failure after avatar removal remains unknown without replaying deletion', async () => {
        const { file } = chatFixture(), before = settingsBytes(), chat = fs.readFileSync(file), rename = fs.renameSync;
        const spy = jest.spyOn(fs, 'renameSync').mockImplementation((source, destination) => {
            if (destination === settingsFile()) throw Object.assign(new Error('Simulated settings publication failure'), { code: 'EIO' });
            return rename(source, destination);
        });
        const result = await service.dispatch('personas.delete', { name: 'current' }, 'unconfirmed-metadata-delete');
        expect(result).toMatchObject({ error: { code: 'unknown' } });
        expect(settingsBytes()).toEqual(before); expect(fs.readFileSync(file)).toEqual(chat);
        expect(fs.existsSync(avatarFile('reader.png'))).toBe(false);
        const attempts = spy.mock.calls.length;
        expect(await service.dispatch('personas.delete', { name: 'current' }, 'unconfirmed-metadata-delete')).toMatchObject({ error: result.error });
        expect(spy).toHaveBeenCalledTimes(attempts); expect(settingsBytes()).toEqual(before); expect(fs.readFileSync(file)).toEqual(chat);
    });
});
