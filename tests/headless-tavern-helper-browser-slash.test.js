import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runInNewContext } from 'node:vm';
import { afterEach, beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { USER_DIRECTORY_TEMPLATE } from '../dist/src/constants.js';
import { serverDirectory } from '../dist/src/server-directory.js';
import { setConfigFilePath } from '../dist/src/util.js';
import { write as writePng } from '../dist/src/character-card-parser.js';
import { ApiError } from '../dist/src/headless/contract.js';
import { createSession, readChat, readSettings, writeChat, writeSettings } from '../dist/src/headless/session.js';
import { readGlobalMacros, readLocalMacros, saveGlobalMacros } from '../dist/src/headless/macro-management.js';
import { captureHelperMacroConversation } from '../dist/src/headless/tavern-helper-context.js';
import { createMacroContext } from '../dist/src/headless/macros.js';
import { listPresets, getPreset, activeTavernHelperSourcePreset } from '../dist/src/headless/presets.js';
import { saveGroup } from '../dist/src/headless/group-management.js';
import { admitBrowserExecution, assertBrowserExecutionOwner, readBrowserExecutionGrant, saveBrowserExecutionGrant, stopBrowserExecution } from '../dist/src/headless/tavern-helper-browser-owner.js';
import { createBrowserSlashService, MAX_BROWSER_SLASH_ACTIVE, MAX_BROWSER_SLASH_ARGUMENT_BYTES } from '../dist/src/headless/tavern-helper-browser-slash.js';

const sha = value => crypto.createHash('sha256').update(value).digest('hex');
const marker = '__browserSlash';
const undefinedValue = { [marker]: 'undefined' };
const selection = () => ({ characterId: 'Aria', chatId: 'Chat' });
const initial = [{ chat_metadata: { variables: {} } }, { name: 'Aria', is_user: false, mes: 'Greeting' }];
const command = (name, overrides = {}) => ({ commandId: name, names: [name], name, ...overrides });
const start = (text, commands = [], extras = {}) => ({ invocationId: crypto.randomUUID(), command: text, commands, ...extras });
const graph = value => ({ revision: value.revision, scopes: JSON.parse(JSON.stringify(value.scopes ?? [])), closures: JSON.parse(JSON.stringify(value.closures ?? [])), ...(value.breakControllers === undefined ? {} : { breakControllers: JSON.parse(JSON.stringify(value.breakControllers)) }) });
let root, directories, session, request, owner, identity, services, chatFile;

beforeAll(() => setConfigFilePath(path.join(serverDirectory, 'default/config.yaml')));
beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-browser-slash-'));
    directories = Object.fromEntries(Object.entries(USER_DIRECTORY_TEMPLATE).map(([key, value]) => [key, path.join(root, value)]));
    for (const directory of Object.values(directories)) fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(path.join(directories.characters, 'Aria.png'), writePng(fs.readFileSync(path.join(serverDirectory, 'default/content/default_Seraphina.png')), JSON.stringify({ name: 'Aria', description: 'Native Slash fixture' })));
    fs.mkdirSync(path.join(directories.chats, 'Aria'), { recursive: true });
    chatFile = path.join(directories.chats, 'Aria', 'Chat.jsonl');
    writeChat(chatFile, initial);
    writeSettings(directories, {
        main_api: 'openai', power_user: { experimental_macro_engine: true },
        oai_settings: { custom_url: 'https://trusted-parent-provider.invalid/v1', custom_include_headers: 'Authorization: Bearer trusted-parent-only-credential', custom_model: 'fixture-model' },
        extension_settings: { variables: { global: { count: 0 } } },
    });
    request = { user: { directories, profile: { handle: 'browser-slash-account', admin: false } }, headers: {} };
    session = createSession(request);
    services = [];
    grant(['dom', 'data']);
});
afterEach(async () => {
    for (const { service } of services) service.dispose();
    // Let real cancellation continuations settle before deleting their native account.
    await new Promise(resolve => setTimeout(resolve, 10));
    jest.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
});
function grant(capabilities, selected = selection(), file = chatFile) {
    const plan = { bundleDigest: sha('reviewed helper bundle'), bridgeVersion: 'browser-bridge-v4', selection: selected, chat: { revision: sha(fs.readFileSync(file)), contentDigest: sha('reviewed exact HTML') }, scripts: [{ scope: 'global', source: 'global', id: 'reviewed-script', contentDigest: sha('reviewed script') }] };
    const approved = saveBrowserExecutionGrant(session, { expectedRevision: readBrowserExecutionGrant(session).revision, plan, capabilities, confirmExecution: true });
    owner = admitBrowserExecution(session, { admissionId: crypto.randomUUID(), expectedGrantRevision: approved.revision, plan }).owner;
    identity = { ownerId: owner.ownerId, executionId: owner.executionId, grantRevision: owner.grantRevision };
}
function service(overrides = {}) {
    const abort = new AbortController();
    const instance = createBrowserSlashService({ session, request, identity, selection: selection(), signal: abort.signal, assertActive() { assertBrowserExecutionOwner(session, identity, 'data'); }, withRetiringWrite: publish => publish(), ...overrides });
    services.push({ service: instance, abort });
    return instance;
}
async function observe(instance, invocationId, taskId) {
    return instance.dispatch('slash.poll', { invocationId, ...(taskId ? { taskId } : {}) });
}
async function untilReceiptFailure(instance, invocationId) {
    for (let attempt = 0; attempt < 750; attempt++) {
        const failure = instance.observeFailure(invocationId);
        if (failure) return failure;
        await new Promise(resolve => setTimeout(resolve, 2));
    }
    throw Error('Native mutation receipt failure did not settle within the bounded fixture deadline.');
}
async function until(instance, invocationId, taskId, predicate = value => value.state !== 'pending') {
    for (let attempt = 0; attempt < 750; attempt++) {
        const value = await observe(instance, invocationId, taskId);
        if (predicate(value)) return value;
        await new Promise(resolve => setTimeout(resolve, 2));
    }
    throw Error('Native browser Slash did not settle within the bounded fixture deadline.');
}
async function ack(instance, input, callback, result = undefinedValue, latest = callback) {
    return instance.dispatch('slash.ack', { invocationId: input.invocationId, callbackId: callback.callbackId, result, ...graph(latest) });
}
async function drive(instance, input, onCallback) {
    await instance.dispatch('slash.start', input);
    for (let attempt = 0; attempt < 750; attempt++) {
        const value = await until(instance, input.invocationId);
        if (value.state !== 'callback') return value;
        const result = onCallback ? await onCallback(value) : undefinedValue;
        await ack(instance, input, value, result === undefined ? undefinedValue : result);
    }
    throw Error('Native browser Slash exceeded the fixture callback budget.');
}
async function driveComposer(instance, input, { draft = '', onWrite } = {}) {
    const callbacks = [];
    let composerId;
    const result = await drive(instance, input, async callback => {
        if (callback.kind !== 'composer') throw Error('Expected a source composer callback.');
        if (composerId === undefined) composerId = callback.composerId;
        else if (callback.composerId !== composerId) throw Error('A composer operation changed its invocation-scoped ID.');
        callbacks.push(callback);
        if (callback.action === 'open') return { opened: true };
        if (callback.action === 'read') return draft;
        if (callback.action === 'substitute') {
            const current = createSession(request);
            const source = captureHelperMacroConversation(current, selection());
            const macros = createMacroContext(current, source.character, source.chat, { ...source.options, input: draft });
            const expanded = macros.expand(callback.text);
            source.publish(macros.effects());
            return expanded;
        }
        if (callback.action === 'write') {
            await onWrite?.(callback);
            return { written: true };
        }
        throw Error(`Unexpected composer action: ${callback.action}`);
    });
    return { result, callbacks };
}
async function driveComposerFault(instance, input, failAction, response) {
    await instance.dispatch('slash.start', input);
    const callbacks = [];
    for (let attempt = 0; attempt < 750; attempt++) {
        const observation = await until(instance, input.invocationId);
        if (observation.state !== 'callback') return { result: observation, callbacks };
        if (observation.kind !== 'composer') throw Error('Expected a source composer callback.');
        callbacks.push(observation);
        if (observation.action === failAction && response !== null && typeof response === 'object' && Object.hasOwn(response, 'error')) {
            await instance.dispatch('slash.ack', { invocationId: input.invocationId, callbackId: observation.callbackId, error: { message: response.error }, ...graph(observation) });
        } else {
            const result = observation.action === failAction ? response : observation.action === 'open' ? { opened: true } : observation.action === 'read' ? 'source draft' : observation.action === 'substitute' ? observation.text : { written: true };
            await ack(instance, input, observation, result);
        }
    }
    throw Error('Native browser Slash exceeded the composer callback budget.');
}
function variables() { return { global: readGlobalMacros(session).variables, chat: readLocalMacros(session, 'Aria', 'Chat').variables }; }
function ledger() {
    const account = sha(JSON.stringify([path.resolve(root), session.handle]));
    return JSON.parse(fs.readFileSync(path.join(root, 'api-v1-tavern-helper-browser', account, 'operations', `${owner.ownerId}.json`), 'utf8'));
}

describe('owner-bound managed tokenizer selection', () => {
    const input = (name = 'Llama 3') => ({ invocationId: crypto.randomUUID(), name });
    async function run(instance, args) {
        await instance.dispatch('tokenizer.select', args);
        for (let attempt = 0; attempt < 750; attempt++) {
            const value = instance.observeFailure(args.invocationId) ?? await observe(instance, args.invocationId);
            if (value.state === 'pending') await new Promise(resolve => setTimeout(resolve, 2));
            else if (value.state === 'callback') await ack(instance, args, value);
            else return value;
        }
        throw Error('Tokenizer selection did not settle within the bounded fixture deadline');
    }
    test('persists only the selected tokenizer, restores duplicate receipts and retires pending callbacks', async () => {
        const before = readSettings(directories), instance = service(), args = input();
        const held = start('/hold | /incglobalvar count', [command('hold')]);
        await instance.dispatch('slash.start', held);
        const callback = await until(instance, held.invocationId), chat = fs.readFileSync(chatFile);
        const done = await run(instance, args);
        expect(done).toMatchObject({ state: 'done', result: 'llama3', requiresReview: true });
        expect(readSettings(directories)).toEqual({ ...before, power_user: { ...before.power_user, tokenizer: 12 } });
        expect(fs.readFileSync(chatFile)).toEqual(chat);
        expect(await instance.dispatch('tokenizer.select', args)).toEqual(done);
        const restored = service();
        expect(await restored.dispatch('tokenizer.select', args)).toEqual(done);
        await expect(restored.dispatch('tokenizer.select', { ...args, name: 'gpt2' })).rejects.toMatchObject({ code: 'conflict' });
        await expect(restored.dispatch('slash.start', start('/pass stale'))).rejects.toMatchObject({ code: 'conflict', details: { requiresReview: true } });
        expect(await until(instance, held.invocationId)).toMatchObject({ state: 'error', requiresReview: true });
        await expect(ack(instance, held, callback)).rejects.toMatchObject({ code: 'conflict' });
        expect(readGlobalMacros(session).variables.count).toBe(0);
    });
    test.each([['', 'best_match'], ['best_match', 'best_match'], ['zzzzzzzzzzzzzzzzzz', '']])('current/no-op/missing %p preserves settings and approval', async (name, expected) => {
        const before = fs.readFileSync(path.join(root, 'settings.json')), instance = service(), args = input(name);
        const done = await run(instance, args);
        expect(done).toMatchObject({ state: 'done', result: expected });
        expect(done.requiresReview).toBeUndefined();
        expect(await instance.dispatch('tokenizer.select', args)).toEqual(done);
        await expect(instance.dispatch('tokenizer.select', { ...args, name: `${name}other` })).rejects.toMatchObject({ code: 'conflict' });
        expect(await drive(instance, start('/pass approved'))).toMatchObject({ state: 'done', result: { pipe: 'approved' } });
        expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(before);
    });
    test.each([null, 2, '12', 999])('strict unknown current id %p is a read-only empty result', async tokenizer => {
        const settings = readSettings(directories);
        writeSettings(directories, { ...settings, power_user: { ...settings.power_user, tokenizer } });
        const before = fs.readFileSync(path.join(root, 'settings.json'));
        expect(await run(service(), input(''))).toMatchObject({ state: 'done', result: '' });
        expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(before);
    });
    test('requires data before admission or plan inspection', async () => {
        stopBrowserExecution(session, { ownerId: owner.ownerId, executionId: owner.executionId, realmDestroyed: true });
        grant(['dom']);
        const before = fs.readFileSync(path.join(root, 'settings.json')), checkPlan = jest.fn();
        await expect(service({ checkPlan }).dispatch('tokenizer.select', input())).rejects.toMatchObject({ code: 'confirmation_required' });
        expect(checkPlan).not.toHaveBeenCalled(); expect(ledger().requests).toEqual({});
        expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(before);
    });
    test.each(['cancel', 'dispose', 'owner', 'plan'])('suspended publication fences %s without late writes', async mode => {
        const before = fs.readFileSync(path.join(root, 'settings.json'));
        let enter, release;
        const entered = new Promise(resolve => { enter = resolve; }), blocked = new Promise(resolve => { release = resolve; });
        const instance = service({ checkPlan: async () => { enter(); await blocked; if (mode === 'plan') throw new ApiError(409, 'conflict', 'Reviewed plan changed'); } });
        const args = input();
        await instance.dispatch('tokenizer.select', args); await entered;
        expect(await instance.dispatch('tokenizer.select', args)).toMatchObject({ state: 'pending' });
        await expect(instance.dispatch('tokenizer.select', { ...args, name: 'gpt2' })).rejects.toMatchObject({ code: 'conflict' });
        if (mode === 'cancel') await instance.dispatch('slash.cancel', { invocationId: args.invocationId });
        if (mode === 'dispose') instance.dispose();
        if (mode === 'owner') stopBrowserExecution(session, { ownerId: owner.ownerId, executionId: owner.executionId, realmDestroyed: true });
        release(); await new Promise(setImmediate);
        expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(before);
    });
    test.each([{ invocationId: 'invalid' }, { name: null }, { name: 12 }, { name: [] }, { name: 'a\0b' }, { settings: { power_user: { tokenizer: 12 } } }, { connection: { custom_url: 'https://untrusted.invalid' } }])('rejects unknown or nonscalar envelope before admission %#', async fields => {
        const before = fs.readFileSync(path.join(root, 'settings.json'));
        await expect(service().dispatch('tokenizer.select', { ...input(), ...fields })).rejects.toMatchObject({ code: 'validation' });
        expect(ledger().requests).toEqual({});
        expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(before);
    });
    test.each(['', ' Llama 3'])('raw /tokenizer%s cannot use the native fallback, even for reads', async name => {
        const before = fs.readFileSync(path.join(root, 'settings.json'));
        expect(await drive(service(), start(`/tokenizer${name}`))).toMatchObject({ state: 'error' });
        expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(before);
    });
});

describe('owner-bound managed tag mutations', () => {
    const input = (action = 'add', tagName = 'New') => ({ invocationId: crypto.randomUUID(), action, name: 'Aria', tagName });
    function seed(assigned = ['old']) {
        const settings = { ...readSettings(directories), tags: [{ id: 'old', name: 'Old', opaque: { keep: true } }, { id: 'new', name: 'New' }], tag_map: { 'Aria.png': assigned, unrelated: ['old'] }, opaque: { keep: true } };
        writeSettings(directories, settings);
        return settings;
    }
    async function run(instance, args) {
        await instance.dispatch('tags.mutate', args);
        for (let attempt = 0; attempt < 750; attempt++) {
            // The trusted resource broker observes retained unknown failures before
            // authorizing another poll against an owner fenced by receipt failure.
            const value = instance.observeFailure(args.invocationId) ?? await observe(instance, args.invocationId);
            if (value.state === 'pending') await new Promise(resolve => setTimeout(resolve, 2));
            else if (value.state === 'callback') await ack(instance, args, value);
            else return value;
        }
        throw Error('Tag mutation did not settle within the bounded fixture deadline');
    }
    test.each(['add', 'remove'])('%s publishes only tag assignments, restores once-only receipts and retires pending callbacks', async action => {
        const settings = seed(), instance = service(), args = input(action, action === 'add' ? 'New' : 'Old');
        const held = start('/hold | /incglobalvar count', [command('hold')]);
        await instance.dispatch('slash.start', held);
        const callback = await until(instance, held.invocationId);
        const chat = fs.readFileSync(chatFile), done = await run(instance, args);
        expect(done).toMatchObject({ state: 'done', result: 'true', requiresReview: true });
        expect(readSettings(directories)).toEqual({ ...settings, tag_map: { ...settings.tag_map, 'Aria.png': action === 'add' ? ['old', 'new'] : [] } });
        expect(fs.readFileSync(chatFile)).toEqual(chat);
        expect(await instance.dispatch('tags.mutate', args)).toEqual(done);
        const recreated = service();
        expect(await recreated.dispatch('tags.mutate', args)).toEqual(done);
        await expect(recreated.dispatch('tags.mutate', { ...args, tagName: 'Other' })).rejects.toMatchObject({ code: 'conflict' });
        await expect(recreated.dispatch('slash.start', start('/incglobalvar count'))).rejects.toMatchObject({ code: 'conflict', details: { requiresReview: true } });
        expect(await until(instance, held.invocationId)).toMatchObject({ state: 'error', requiresReview: true });
        await expect(ack(instance, held, callback)).rejects.toMatchObject({ code: 'conflict' });
        expect(readGlobalMacros(session).variables.count).toBe(0);
    });
    test.each([['add', 'Old'], ['remove', 'New']])('%s absent/duplicate assignment is byte-preserving false and does not retire', async (action, tagName) => {
        seed();
        const before = fs.readFileSync(path.join(root, 'settings.json')), instance = service(), args = input(action, tagName);
        const done = await run(instance, args);
        expect(done).toMatchObject({ state: 'done', result: 'false' });
        expect(done.requiresReview).toBeUndefined();
        expect(await instance.dispatch('tags.mutate', args)).toEqual(done);
        const recreated = service();
        expect(await recreated.dispatch('tags.mutate', args)).toEqual(done);
        expect(await drive(recreated, start('/pass approved'))).toMatchObject({ state: 'done', result: { pipe: 'approved' } });
        expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(before);
        await expect(recreated.dispatch('messages.system', { invocationId: args.invocationId, text: 'Never' })).rejects.toMatchObject({ code: 'conflict' });
    });
    test('requires data before preflight or admission', async () => {
        seed();
        stopBrowserExecution(session, { ownerId: owner.ownerId, executionId: owner.executionId, realmDestroyed: true });
        grant(['dom']);
        const checkPlan = jest.fn(), instance = service({ checkPlan });
        await expect(instance.dispatch('tags.mutate', input())).rejects.toMatchObject({ code: 'confirmation_required' });
        expect(checkPlan).not.toHaveBeenCalled();
        expect(ledger().requests).toEqual({});
    });
    test.each(['cancel', 'dispose', 'restore'])('suspended admission fences %s and never writes late', async mode => {
        seed();
        const before = fs.readFileSync(path.join(root, 'settings.json'));
        let enter, release;
        const entered = new Promise(resolve => { enter = resolve; }), blocked = new Promise(resolve => { release = resolve; });
        const instance = service({ checkPlan: async () => { enter(); await blocked; } }), args = input();
        await instance.dispatch('tags.mutate', args); await entered;
        if (mode === 'restore') {
            const restored = service();
            const result = await restored.dispatch('tags.mutate', args);
            expect(result).toMatchObject({ state: 'error', requiresReview: true, error: { code: 'unknown' } });
            expect(await restored.dispatch('tags.mutate', args)).toEqual(result);
        }
        if (mode === 'cancel') await instance.dispatch('slash.cancel', { invocationId: args.invocationId });
        else instance.dispose();
        release(); await new Promise(setImmediate);
        expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(before);
    });
    test.each(['settings', 'receipt'])('%s publication failure is review-required and never replays', async phase => {
        seed();
        const file = path.join(root, 'settings.json'), before = fs.readFileSync(file), instance = service(), args = input();
        const account = sha(JSON.stringify([path.resolve(root), session.handle]));
        const operations = path.join(root, 'api-v1-tavern-helper-browser', account, 'operations', `${owner.ownerId}.json`), rename = fs.renameSync;
        const fault = jest.spyOn(fs, 'renameSync').mockImplementation((source, destination) => {
            if (phase === 'settings' && destination === file || phase === 'receipt' && destination === operations && !fs.readFileSync(file).equals(before)) throw Object.assign(Error('Publication failed'), { code: 'EIO' });
            return rename(source, destination);
        });
        const done = await run(instance, args);
        fault.mockRestore();
        expect(done).toMatchObject({ state: 'error', requiresReview: true, error: { code: 'unknown', retryable: false } });
        const saved = fs.readFileSync(file);
        await expect(instance.dispatch('tags.mutate', input())).rejects.toMatchObject({ code: 'conflict' });
        expect(fs.readFileSync(file)).toEqual(saved);
    });
    test.each([{ invocationId: 'invalid' }, { action: 'ADD' }, { name: null }, { tagName: [] }, { tagName: 'a\0b' }, { extra: true }])('validates exact input before durable admission %#', async fields => {
        seed();
        await expect(service().dispatch('tags.mutate', { ...input(), ...fields })).rejects.toMatchObject({ code: 'validation' });
        expect(ledger().requests).toEqual({});
    });
    test.each(['tag-add', 'tag-remove', 'tag-import'])('raw /%s cannot inherit settings mutation authority', async name => {
        seed();
        const before = fs.readFileSync(path.join(root, 'settings.json'));
        expect(await drive(service(), start(`/${name} name=Aria New`))).toMatchObject({ state: 'error' });
        expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(before);
    });
});

describe('owner-bound two-phase tag imports', () => {
    function seed() {
        fs.writeFileSync(path.join(directories.characters, 'Aria.png'), writePng(fs.readFileSync(path.join(serverDirectory, 'default/content/default_Seraphina.png')), JSON.stringify({ name: 'Aria', tags: ['Old', 'New', 'New'] })));
        writeSettings(directories, { ...readSettings(directories), tags: [{ id: 'old', name: 'Old' }], tag_map: {}, power_user: { tag_import_setting: 1 }, opaque: 'keep' });
    }
    async function run(instance, args) {
        await instance.dispatch('tags.import', args);
        for (let attempt = 0; attempt < 750; attempt++) {
            const reply = instance.observeFailure(args.invocationId) ?? await observe(instance, args.invocationId);
            if (reply.state === 'pending') await new Promise(resolve => setTimeout(resolve, 2));
            else if (reply.state === 'callback') await ack(instance, args, reply);
            else return reply;
        }
        throw Error('Tag import did not settle within the bounded fixture deadline.');
    }
    const input = (preview, decision = { action: 'selected', selected: [0, 2], remember: false }) => ({ invocationId: crypto.randomUUID(), name: 'Aria', mode: 'ask', revision: preview.revision, decision });
    test('preview is read-only; selected duplicate candidates publish once, retire pending work and restore the durable receipt', async () => {
        seed();
        const instance = service(), before = fs.readFileSync(path.join(root, 'settings.json'));
        const preview = await instance.dispatch('tags.import.preview', { name: 'Aria', mode: 'ask' });
        expect(preview).toEqual({ revision: expect.stringMatching(/^[0-9a-f]{64}$/), characterName: 'Aria', mode: 'ask', candidates: [
            { kind: 'existing', name: 'Old' }, { kind: 'new', name: 'New' }, { kind: 'new', name: 'New' },
        ] });
        expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(before);
        expect(ledger().requests).toEqual({});
        const held = start('/hold | /incglobalvar count', [command('hold')]);
        await instance.dispatch('slash.start', held); const callback = await until(instance, held.invocationId);
        const args = input(preview), done = await run(instance, args);
        expect(done).toMatchObject({ state: 'done', result: 'true', requiresReview: true });
        const settings = readSettings(directories);
        expect(settings.opaque).toBe('keep');
        expect(settings.tags.map(tag => tag.name)).toEqual(['Old', 'New']);
        expect(settings.tag_map['Aria.png']).toEqual(settings.tags.map(tag => tag.id));
        expect(await instance.dispatch('tags.import', args)).toEqual(done);
        const restored = service();
        expect(await restored.dispatch('tags.import', args)).toEqual(done);
        await expect(restored.dispatch('tags.import', { ...args, decision: { ...args.decision, selected: [0] } })).rejects.toMatchObject({ code: 'conflict' });
        await expect(ack(instance, held, callback)).rejects.toMatchObject({ code: 'conflict' });
        expect(readGlobalMacros(session).variables.count).toBe(0);
    });
    test.each([false, true])('none with remember=%s distinguishes a no-op from a remember-only write', async remember => {
        seed(); const instance = service();
        const preview = await instance.dispatch('tags.import.preview', { name: 'Aria', mode: 'ask' });
        const before = fs.readFileSync(path.join(root, 'settings.json'));
        const args = input(preview, { action: 'none', selected: [], remember });
        const done = await run(instance, args);
        expect(done).toMatchObject({ state: 'done', result: 'false' });
        expect(done.requiresReview).toBe(remember ? true : undefined);
        if (remember) {
            expect(readSettings(directories).power_user.tag_import_setting).toBe(2);
            await expect(instance.dispatch('tags.import.preview', {})).rejects.toMatchObject({ code: 'conflict' });
        } else {
            expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(before);
            expect(await drive(instance, start('/pass alive'))).toMatchObject({ state: 'done', result: { pipe: 'alive' } });
        }
    });
    test('cancel cannot remember; changed relevant state cannot apply a stale preview', async () => {
        seed(); const instance = service();
        const preview = await instance.dispatch('tags.import.preview', { name: 'Aria', mode: 'ask' });
        const before = fs.readFileSync(path.join(root, 'settings.json'));
        expect(await run(instance, input(preview, { action: 'cancel', selected: [0], remember: true }))).toMatchObject({ state: 'done', result: 'false' });
        expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(before);
        writeSettings(directories, { ...readSettings(directories), tag_map: { 'Aria.png': ['old'] } });
        const changed = fs.readFileSync(path.join(root, 'settings.json'));
        expect(await run(instance, input(preview))).toMatchObject({ state: 'error', error: { code: 'conflict' } });
        expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(changed);
    });
    test.each(['tags.import.preview', 'tags.import'])('%s denies data before reading caller getters or journaling', async operation => {
        seed(); stopBrowserExecution(session, { ownerId: owner.ownerId, executionId: owner.executionId, realmDestroyed: true }); grant(['dom']);
        const getter = jest.fn(() => 'Aria'), args = Object.defineProperty({}, 'name', { enumerable: true, get: getter });
        await expect(service().dispatch(operation, args)).rejects.toMatchObject({ code: 'confirmation_required' });
        expect(getter).not.toHaveBeenCalled(); expect(ledger().requests).toEqual({});
    });
    test.each([{ revision: 'A'.repeat(64) }, { invocationId: crypto.randomUUID().toUpperCase() }, { decision: { action: 'selected', selected: [0, 0], remember: false } },
        { decision: { action: 'selected', selected: [100], remember: false } }, { decision: { action: 'none', selected: [], remember: 1 } }, { extra: true }])('rejects malformed import before admission %#', async fields => {
        seed(); const instance = service(), preview = await instance.dispatch('tags.import.preview', {});
        await expect(instance.dispatch('tags.import', { ...input(preview), ...fields })).rejects.toMatchObject({ code: 'validation' });
        expect(ledger().requests).toEqual({});
    });
    test('decision accessors are rejected without invocation and late preview cannot escape a disposed owner', async () => {
        seed(); const getter = jest.fn(() => 'selected'), instance = service();
        const preview = await instance.dispatch('tags.import.preview', {}), args = input(preview);
        Object.defineProperty(args.decision, 'action', { enumerable: true, get: getter });
        await expect(instance.dispatch('tags.import', args)).rejects.toMatchObject({ code: 'validation' });
        expect(getter).not.toHaveBeenCalled(); expect(ledger().requests).toEqual({});
        let enter, release;
        const entered = new Promise(resolve => { enter = resolve; }), blocked = new Promise(resolve => { release = resolve; });
        const delayed = service({ checkPlan: async () => { enter(); await blocked; } });
        const pending = delayed.dispatch('tags.import.preview', {}); await entered; delayed.dispose(); release();
        await expect(pending).rejects.toMatchObject({ code: 'conflict' });
    });
    test('restored pending imports are observation-only and cancellation fences the suspended original', async () => {
        seed(); let enter, release;
        const entered = new Promise(resolve => { enter = resolve; }), blocked = new Promise(resolve => { release = resolve; });
        const preview = await service().dispatch('tags.import.preview', {}), before = fs.readFileSync(path.join(root, 'settings.json'));
        const instance = service({ checkPlan: async () => { enter(); await blocked; } }), args = input(preview);
        await instance.dispatch('tags.import', args); await entered;
        const restored = service(), unknown = await restored.dispatch('tags.import', args);
        expect(unknown).toMatchObject({ state: 'error', requiresReview: true, error: { code: 'unknown' } });
        expect(await restored.dispatch('tags.import', args)).toEqual(unknown);
        await instance.dispatch('slash.cancel', { invocationId: args.invocationId }); release(); await new Promise(setImmediate);
        expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(before);
    });
    test.each(['settings', 'receipt'])('%s publication failure retains review-required uncertainty without replay', async phase => {
        seed(); const instance = service(), preview = await instance.dispatch('tags.import.preview', {}), args = input(preview);
        const settingsFile = path.join(root, 'settings.json'), before = fs.readFileSync(settingsFile), rename = fs.renameSync;
        const account = sha(JSON.stringify([path.resolve(root), session.handle]));
        const operationsFile = path.join(root, 'api-v1-tavern-helper-browser', account, 'operations', `${owner.ownerId}.json`);
        const fault = jest.spyOn(fs, 'renameSync').mockImplementation((source, destination) => {
            if (phase === 'settings' && destination === settingsFile || phase === 'receipt' && destination === operationsFile && !fs.readFileSync(settingsFile).equals(before)) throw Object.assign(Error('Import publication failed'), { code: 'EIO' });
            return rename(source, destination);
        });
        const done = await run(instance, args); fault.mockRestore();
        expect(done).toMatchObject({ state: 'error', requiresReview: true, error: { code: 'unknown', retryable: false } });
        const saved = fs.readFileSync(settingsFile);
        await expect(instance.dispatch('tags.import', input(preview))).rejects.toMatchObject({ code: 'conflict' });
        expect(fs.readFileSync(settingsFile)).toEqual(saved);
    });
});

describe('real native parser and native persistence', () => {
    test.each([true, false])('acknowledges a saved prompt order before continuing the pipe (accepted=%s)', async accepted => {
        const settings = readSettings(directories);
        settings.oai_settings.prompts = [{ identifier: 'rule', name: 'Shared' }];
        settings.oai_settings.prompt_order = [{ character_id: 100001, order: [{ identifier: 'rule', enabled: true }] }];
        writeSettings(directories, settings);
        const instance = service({ async withPromptOrderWrite(publish) {
            if (publish()) return readSettings(directories).oai_settings.prompt_order;
        } });
        const input = start('/setpromptentries identifier=rule name=Shared toggle | /getpromptentry identifier=rule');
        const callbacks = [];
        const result = await drive(instance, input, callback => {
            callbacks.push(callback.kind);
            expect(callback.order).toEqual([{ character_id: 100001, order: [{ identifier: 'rule', enabled: false }] }]);
            expect(JSON.stringify(callback)).not.toContain('trusted-parent');
            return accepted;
        });
        expect(callbacks).toEqual(['prompt-order']);
        expect(result).toMatchObject(accepted ? { state: 'done', result: { pipe: 'false' } } : { state: 'error', requiresReview: true });
        expect(instance.isRetired()).toBe(!accepted);
        expect((await instance.dispatch('slash.start', input)).state).toBe(result.state);
        expect(readSettings(directories).oai_settings.prompt_order[0].order[0].enabled).toBe(false);
    });
    test('skips missing prompt selectors and fences cancellation before prompt publication', async () => {
        const settings = readSettings(directories);
        settings.oai_settings.prompts = [{ identifier: 'rule', enabled: true }];
        writeSettings(directories, settings);
        let release, ready;
        const entered = new Promise(resolve => { ready = resolve; });
        const instance = service({ async withPromptOrderWrite(publish) {
            await new Promise(resolve => { release = resolve; ready(); });
            publish();
        } });
        const input = start('/setpromptentry identifier=rule off');
        await instance.dispatch('slash.start', input);
        await entered;
        await instance.dispatch('slash.cancel', { invocationId: input.invocationId });
        release();
        await until(instance, input.invocationId);
        const missing = service({ async withPromptOrderWrite(publish) { expect(publish()).toBe(false); } });
        expect(await drive(missing, start('/setpromptentry identifier=absent toggle'))).toMatchObject({ state: 'done' });
        expect(readSettings(directories).oai_settings).toEqual(settings.oai_settings);
    });
    test.each(['catalog', 'settings', 'chat', 'unrelated'])('background publication rechecks the %s after awaiting review', async changed => {
        const file = path.join(directories.backgrounds, 'Day.png');
        fs.writeFileSync(file, '');
        const instance = service({ async withRetiringWrite(publish) {
            if (changed === 'catalog') fs.renameSync(file, path.join(directories.backgrounds, 'Dawn.png'));
            if (changed === 'chat') fs.appendFileSync(chatFile, '\n');
            const latest = readSettings(directories);
            if (changed === 'settings') latest.background = { name: 'Other.png', url: 'url("backgrounds/Other.png")' };
            latest.concurrentSetting = 'keep';
            writeSettings(directories, latest);
            publish();
        } });
        const result = await drive(instance, start('/background Day'));
        expect(readSettings(directories).concurrentSetting).toBe('keep');
        if (changed === 'unrelated') {
            expect(result).toMatchObject({ state: 'done', requiresReview: true });
            expect(readSettings(directories).background.name).toBe('Day.png');
        } else {
            expect(result).toMatchObject({ state: 'error', error: { code: 'conflict' } });
            expect(readSettings(directories).background?.name).toBe(changed === 'settings' ? 'Other.png' : undefined);
        }
    });

    test('source-browser /setinput never falls through to native client composer authority', async () => {
        const result = await drive(service(), start('/setinput forbidden | /setglobalvar key=count forbidden'));
        expect(result).toMatchObject({ state: 'error', error: { code: 'unsupported', retryable: false } });
        expect(variables().global.count).toBe(0);
        const approved = await drive(service(), start('/setinput source', [command('setinput')]), callback => {
            expect(callback).toMatchObject({ commandId: 'setinput', value: 'source' });
            return 'source';
        });
        expect(approved).toMatchObject({ state: 'done', result: { pipe: 'source' } });
    });

    test.each(['/run Draft.go', '/call Draft.go', '/exec Draft.go', '/qr 0'])('QuickReply composer %s uses only reviewed source input callbacks', async commandText => {
        fs.writeFileSync(path.join(directories.quickreplies, 'Draft.json'), JSON.stringify({ version: 2, name: 'Draft', disableSend: true, injectInput: true, qrList: [{ label: 'go', message: '/setglobalvar key=count forbidden' }] }));
        const settings = readSettings(directories);
        settings.extension_settings.quickReplyV2 = { config: { setList: [{ set: 'Draft' }] } };
        writeSettings(directories, settings);
        const actions = [], writes = [];
        const result = await drive(service(), start(commandText), callback => {
            expect(callback.kind).toBe('composer');
            actions.push(callback.action);
            if (callback.action === 'open') return { opened: true };
            if (callback.action === 'read') return 'source draft';
            if (callback.action === 'substitute') return callback.text;
            expect(callback).toMatchObject({ action: 'write', focus: true });
            writes.push(callback.text);
            return { written: true };
        });
        expect(result).toMatchObject({ state: 'done' });
        expect(actions).toEqual(commandText === '/qr 0' ? ['open', 'read', 'substitute', 'write'] : ['open', 'substitute', 'write']);
        expect(writes).toEqual([commandText === '/qr 0' ? 'source draft /setglobalvar key=count forbidden' : '/setglobalvar key=count forbidden ']);
        expect(variables().global.count).toBe(0);
        expect(fs.readFileSync(chatFile, 'utf8')).not.toContain('forbidden');
    });

    test('named and indexed QuickReplies compose source input and persist macro effects before writing once', async () => {
        fs.writeFileSync(path.join(directories.quickreplies, 'Composer.json'), JSON.stringify({
            version: 2, name: 'Composer', disableSend: true, injectInput: true, placeBeforeInput: true,
            qrList: [
                { label: 'named', message: 'Hello {{input}} {{incglobalvar::qr_composer_count}} {{incvar::qr_composer_local}}' },
                { label: 'indexed', message: 'Indexed {{incglobalvar::qr_composer_count}} {{incvar::qr_composer_local}}' },
            ],
        }));
        const settings = readSettings(directories);
        settings.extension_settings.quickReplyV2 = { config: { setList: [{ set: 'Composer' }] } };
        writeSettings(directories, settings);

        const named = await driveComposer(service(), start('/run Composer.named'), {
            draft: 'live draft',
            onWrite(callback) {
                expect(callback).toMatchObject({ action: 'write', text: 'Hello live draft 1 1 ', focus: true });
                expect(variables().global.qr_composer_count).toBe(1);
                expect(variables().chat.qr_composer_local).toBe(1);
            },
        });
        expect(named.result).toMatchObject({ state: 'done' });
        expect(named.callbacks.map(callback => callback.action)).toEqual(['open', 'substitute', 'write']);

        const indexed = await driveComposer(service(), start('/qr 1'), {
            draft: 'existing source draft',
            onWrite(callback) {
                expect(callback).toMatchObject({ action: 'write', text: 'Indexed 2 2 existing source draft', focus: true });
                expect(variables().global.qr_composer_count).toBe(2);
                expect(variables().chat.qr_composer_local).toBe(2);
            },
        });
        expect(indexed.result).toMatchObject({ state: 'done' });
        expect(indexed.callbacks.map(callback => callback.action)).toEqual(['open', 'read', 'substitute', 'write']);
        expect(indexed.callbacks.every(callback => callback.composerId === named.callbacks[0].composerId)).toBe(false);
        expect(variables()).toMatchObject({ global: { qr_composer_count: 2 }, chat: { qr_composer_local: 2 } });
    });

    test('QuickReply slash execution stays native unless disableSend selects literal source writing', async () => {
        const file = path.join(directories.quickreplies, 'Branch.json');
        const library = { version: 2, name: 'Branch', disableSend: false, qrList: [{ label: 'go', message: '/incglobalvar count' }] };
        fs.writeFileSync(file, JSON.stringify(library));
        const settings = readSettings(directories);
        settings.extension_settings.quickReplyV2 = { config: { setList: [{ set: 'Branch' }] } };
        writeSettings(directories, settings);
        const native = await drive(service(), start('/run Branch.go'), callback => {
            throw Error(`Unexpected browser callback: ${callback.kind}`);
        });
        expect(native).toMatchObject({ state: 'done', result: { pipe: '1' } });
        expect(variables().global.count).toBe(1);

        library.disableSend = true;
        fs.writeFileSync(file, JSON.stringify(library));
        const source = await driveComposer(service(), start('/run Branch.go'), {
            onWrite(callback) { expect(callback).toMatchObject({ text: '/incglobalvar count ', focus: true }); },
        });
        expect(source.result).toMatchObject({ state: 'done' });
        expect(source.callbacks.map(callback => callback.action)).toEqual(['open', 'substitute', 'write']);
        expect(variables().global.count).toBe(1);
    });

    test.each(['/run Sending.go', '/qr 0'])('source QuickReply %s cannot inherit native display sending or apply unapproved draft/macros', async commandText => {
        fs.writeFileSync(path.join(directories.quickreplies, 'Sending.json'), JSON.stringify({ version: 2, name: 'Sending', disableSend: false, qrList: [{ label: 'go', message: 'Hello {{incglobalvar::forbidden_send}}' }] }));
        const settings = readSettings(directories); settings.extension_settings.quickReplyV2 = { config: { setList: [{ set: 'Sending' }] } }; writeSettings(directories, settings);
        const callbacks = [];
        const result = await drive(service(), start(commandText), callback => {
            callbacks.push(callback.action);
            if (callback.kind === 'composer' && callback.action === 'open') return { opened: true };
            throw Error('Source sending has no approved callback and must not write or dispatch.');
        });
        expect(result).toMatchObject({ state: 'error', error: { code: 'unsupported', retryable: false } });
        expect(callbacks).toEqual(['open']);
        expect(variables().global).not.toHaveProperty('forbidden_send');
    });

    test.each([
        ['open', 'source open failed', ['open']],
        ['read', 'source read failed', ['open', 'read']],
        ['substitute', 'macro callback failed', ['open', 'read', 'substitute']],
        ['write', 'source write failed', ['open', 'read', 'substitute', 'write']],
    ])('source composer %s failures remain visible without retries', async (action, message, expectedActions) => {
        fs.writeFileSync(path.join(directories.quickreplies, 'Fault.json'), JSON.stringify({ version: 2, name: 'Fault', disableSend: true, injectInput: true, qrList: [{ label: 'go', message: 'draft' }] }));
        const settings = readSettings(directories);
        settings.extension_settings.quickReplyV2 = { config: { setList: [{ set: 'Fault' }] } };
        writeSettings(directories, settings);
        const { result, callbacks } = await driveComposerFault(service(), start('/qr 0'), action, { error: message });
        expect(result).toMatchObject({ state: 'error', error: { retryable: false } });
        expect(result.error.message).toContain(message);
        expect(callbacks.map(callback => callback.action)).toEqual(expectedActions);
        expect(variables().global.count).toBe(0);
    });

    test.each([
        ['open', { opened: true, unexpected: true }, ['open']],
        ['read', null, ['open', 'read']],
        ['read', 'invalid\0input', ['open', 'read']],
        ['read', 'x'.repeat(65537), ['open', 'read']],
        ['substitute', 'bad\0text', ['open', 'read', 'substitute']],
        ['substitute', 'x'.repeat(65537), ['open', 'read', 'substitute']],
        ['write', { written: true, unexpected: true }, ['open', 'read', 'substitute', 'write']],
    ])('source composer rejects invalid %s responses without replay', async (action, response, expectedActions) => {
        fs.writeFileSync(path.join(directories.quickreplies, 'Invalid.json'), JSON.stringify({ version: 2, name: 'Invalid', disableSend: true, injectInput: true, qrList: [{ label: 'go', message: 'draft' }] }));
        const settings = readSettings(directories);
        settings.extension_settings.quickReplyV2 = { config: { setList: [{ set: 'Invalid' }] } };
        writeSettings(directories, settings);
        const { result, callbacks } = await driveComposerFault(service(), start('/qr 0'), action, response);
        expect(result).toMatchObject({ state: 'error', error: { retryable: false } });
        expect(callbacks.map(callback => callback.action)).toEqual(expectedActions);
    });

    test('cancelling a pending source composer callback stops the operation without write or replay', async () => {
        fs.writeFileSync(path.join(directories.quickreplies, 'Cancelled.json'), JSON.stringify({ version: 2, name: 'Cancelled', disableSend: true, injectInput: true, qrList: [{ label: 'go', message: 'draft' }] }));
        const settings = readSettings(directories);
        settings.extension_settings.quickReplyV2 = { config: { setList: [{ set: 'Cancelled' }] } };
        writeSettings(directories, settings);
        const instance = service(), input = start('/qr 0');
        await instance.dispatch('slash.start', input);
        const callback = await until(instance, input.invocationId);
        expect(callback).toMatchObject({ state: 'callback', kind: 'composer', action: 'open' });
        await instance.dispatch('slash.cancel', { invocationId: input.invocationId });
        const result = await until(instance, input.invocationId);
        expect(result).toMatchObject({ state: 'error', error: { retryable: false } });
        await expect(ack(instance, input, callback, { opened: true })).rejects.toMatchObject({ code: 'conflict' });
        expect(await observe(instance, input.invocationId)).toMatchObject({ state: 'error', error: { code: 'conflict', retryable: false } });
        expect(variables().global.count).toBe(0);
    });

    test('duplicate composer receipts and invocation starts never repeat a source write', async () => {
        fs.writeFileSync(path.join(directories.quickreplies, 'Receipt.json'), JSON.stringify({ version: 2, name: 'Receipt', disableSend: true, qrList: [{ label: 'once', message: 'only once' }] }));
        const settings = readSettings(directories);
        settings.extension_settings.quickReplyV2 = { config: { setList: [{ set: 'Receipt' }] } };
        writeSettings(directories, settings);
        const instance = service(), input = start('/run Receipt.once'), callbacks = [];
        await instance.dispatch('slash.start', input);
        let completed;
        for (let attempt = 0; attempt < 750; attempt++) {
            const observation = await until(instance, input.invocationId);
            if (observation.state !== 'callback') { completed = observation; break; }
            expect(observation.kind).toBe('composer');
            callbacks.push(observation);
            const result = observation.action === 'open' ? { opened: true } : observation.action === 'substitute' ? observation.text : { written: true };
            await ack(instance, input, observation, result);
            await expect(ack(instance, input, observation, result)).resolves.toMatchObject({ acknowledged: true });
        }
        expect(completed).toMatchObject({ state: 'done' });
        expect(callbacks.map(callback => callback.action)).toEqual(['open', 'substitute', 'write']);
        expect(callbacks.every(callback => callback.composerId === callbacks[0].composerId)).toBe(true);
        expect(await instance.dispatch('slash.start', input)).toEqual(completed);
    });

    test.each(['char-create', 'char-update', 'char-duplicate', 'dupe', 'char-delete'])('%s cannot inherit native character-write authority in an isolated browser realm', async name => {
        const file = path.join(directories.characters, 'Aria.png'), before = fs.readFileSync(file);
        const result = await drive(service(), start(`/${name} name=Forbidden select=false silent=true deleteChats=true description=Forbidden | /setglobalvar key=count forbidden`));
        expect(result).toMatchObject({ state: 'error', error: { retryable: false } });
        expect(result.error.message).toContain(name === 'dupe' ? 'char-duplicate' : name);
        expect(fs.readFileSync(file).equals(before)).toBe(true);
        expect(fs.readdirSync(directories.characters)).toEqual(['Aria.png']);
        expect(variables()).toEqual({ global: { count: 0 }, chat: {} });
    });

    test.each(['member-enable', 'enable', 'enablemember', 'memberenable', 'member-disable', 'disable', 'disablemember', 'memberdisable', 'member-up', 'upmember', 'memberup', 'member-down', 'downmember', 'memberdown', 'member-add', 'addmember', 'memberadd', 'member-remove', 'removemember', 'memberremove'])('managed member alias /%s cannot inherit native group-write authority in an isolated browser realm', async name => {
        saveGroup(session, { groupId: 'Readers', group: { name: 'Readers', members: ['Aria.png'], chats: ['shared'], chat_id: 'shared' } });
        const groupFile = path.join(directories.groups, 'Readers.json');
        const file = path.join(directories.groupChats, 'shared.jsonl');
        writeChat(file, initial);
        const selected = { groupId: 'Readers', chatId: 'shared' };
        stopBrowserExecution(session, { ownerId: owner.ownerId, executionId: owner.executionId, realmDestroyed: true });
        grant(['dom', 'data'], selected, file);
        const before = fs.readFileSync(groupFile), transcript = fs.readFileSync(file);
        const settings = fs.readFileSync(path.join(directories.root, 'settings.json'));
        const result = await drive(service({ selection: selected }), start(`/${name} 0 | /setglobalvar key=count forbidden`));
        expect(result).toMatchObject({ state: 'error', error: { retryable: false } });
        expect(result.error.message).toContain('managed group mutation');
        expect(fs.readFileSync(groupFile)).toEqual(before);
        expect(fs.readFileSync(file)).toEqual(transcript);
        expect(fs.readFileSync(path.join(directories.root, 'settings.json'))).toEqual(settings);
    });

    test.each(['reasoning-set', 'set-reasoning'])('%s cannot inherit native transcript-write authority in an isolated browser realm', async name => {
        const before = fs.readFileSync(chatFile);
        const result = await drive(service(), start(`/${name} at=0 Forbidden | /setglobalvar key=count forbidden`));
        expect(result).toMatchObject({ state: 'error', error: { retryable: false } });
        expect(result.error.message).toContain('managed transcript mutation');
        expect(fs.readFileSync(chatFile).equals(before)).toBe(true);
        expect(variables()).toEqual({ global: { count: 0 }, chat: {} });
    });

    test.each(['reasoning-template', 'reasoning-formatting', 'reasoning-preset'])('%s cannot inherit native template-selection authority in an isolated browser realm', async name => {
        const before = fs.readFileSync(path.join(directories.root, 'settings.json'));
        const result = await drive(service(), start(`/${name} Think XML | /setglobalvar key=count forbidden`));
        expect(result).toMatchObject({ state: 'error', error: { retryable: false } });
        expect(result.error.message).toContain('managed settings mutation');
        expect(fs.readFileSync(path.join(directories.root, 'settings.json'))).toEqual(before);
        expect(variables()).toEqual({ global: { count: 0 }, chat: {} });
    });
    test('runs aliases, captured scoped closures, and a pipeline without a native script runtime', async () => {
        const instance = service();
        const input = start('/let outer blue | /let task {: /let inner green | /return {{var::outer}}-{{var::inner}} :} | /run task | /return {{pipe}}!');
        expect(await drive(instance, input)).toMatchObject({ state: 'done', result: { pipe: 'blue-green!', isError: false, isAborted: false } });
        expect(variables()).toEqual({ global: { count: 0 }, chat: {} });
    });
    test('named QuickReply fallback preserves browser CAS barriers, reviewed callbacks and duplicate receipts', async () => {
        const configuration = readSettings(directories);
        configuration.extension_settings.quickReplyV2 = { isEnabled: false, config: { setList: [{ set: 'Fixture', isVisible: false }] }, characterConfigs: {} };
        writeSettings(directories, configuration);
        const file = path.join(directories.quickreplies, 'fixture.json');
        const library = { version: 2, name: 'Fixture', qrList: [{ label: 'named', message: '/setglobalvar key=quick_arg {{arg::who}} | /inspect | /incglobalvar count | /pass {{arg::who}}:{{arg::missing}}' }] };
        fs.writeFileSync(file, JSON.stringify(library));
        const instance = service(), callbacks = [];
        const input = start('/call who=realm Fixture.named', [command('inspect')]);
        const transcript = fs.readFileSync(chatFile);
        const completed = await drive(instance, input, callback => {
            callbacks.push(callback);
            expect(callback).toMatchObject({ kind: 'command', commandId: 'inspect' });
            expect(variables()).toEqual({ global: { count: 0, quick_arg: 'realm' }, chat: {} });
            return 'observed';
        });
        expect(callbacks).toHaveLength(1);
        expect(completed).toMatchObject({ state: 'done', result: { pipe: 'realm:', isError: false } });
        library.qrList[0].message = '/setglobalvar key=count forbidden';
        const changedLibrary = JSON.stringify(library);
        fs.writeFileSync(file, changedLibrary);
        expect(await instance.dispatch('slash.start', input)).toEqual(completed);
        expect(variables()).toEqual({ global: { count: 1, quick_arg: 'realm' }, chat: {} });
        expect(fs.readFileSync(chatFile)).toEqual(transcript);
        expect(fs.readFileSync(file, 'utf8')).toBe(changedLibrary);
        expect(readSettings(directories).oai_settings.custom_include_headers).toContain('trusted-parent-only-credential');
    });
    test('indexed QuickReply retains reviewed browser callbacks, persistence and immutable receipts', async () => {
        const configuration = readSettings(directories);
        configuration.extension_settings.quickReplyV2 = { config: { setList: [{ set: 'Index', isVisible: false }] } }; writeSettings(directories, configuration);
        const file = path.join(directories.quickreplies, 'index.json');
        const library = { version: 2, name: 'Index', qrList: [{ label: 'hidden', isHidden: true, message: '/inspect | /incglobalvar count' }] };
        fs.writeFileSync(file, JSON.stringify(library));
        const instance = service(), input = start('/qr 0', [command('inspect')]), callbacks = [];
        const completed = await drive(instance, input, callback => {
            callbacks.push(callback.action ?? callback.kind);
            return callback.kind === 'chat-input' ? true : 'reviewed';
        });
        expect(callbacks).toEqual(['begin', 'command', 'end']);
        expect(completed).toMatchObject({ state: 'done', result: { pipe: '1' } });
        library.qrList[0].message = '/setglobalvar key=count forbidden'; fs.writeFileSync(file, JSON.stringify(library));
        expect(await instance.dispatch('slash.start', input)).toEqual(completed);
        expect(variables().global.count).toBe(1);
    });

    test.each([false, true, 'invalid'])('QuickReply promoted script requires chat-input admission (%s) before clearing or executing', async started => {
        fs.writeFileSync(path.join(directories.quickreplies, 'Promoted.json'), JSON.stringify({ version: 2, name: 'Promoted', qrList: [{ label: 'go', message: '{{input}}' }] }));
        const actions = [];
        const result = await drive(service({ allowSend: true, allowGeneration: true }), start('/run Promoted.go'), callback => {
            actions.push(callback.action);
            switch (callback.action) {
                case 'open': return { opened: true };
                case 'substitute': return ' /incglobalvar count';
                case 'write': case 'clear': return { written: true };
                case 'begin': return started;
                case 'end': return true;
                default: throw Error('Unexpected callback: ' + callback.action);
            }
        });
        expect(actions).toEqual(['open', 'substitute', 'write', 'begin', ...(started === true ? ['clear', 'end'] : [])]);
        expect(result.state).toBe(started === 'invalid' ? 'error' : 'done');
        expect(variables().global.count).toBe(started === true ? 1 : 0);
    });

    test.each(['char-update', 'member-add'])('named QuickReply cannot inherit native-only /%s mutation authority in an approved browser', async name => {
        fs.writeFileSync(path.join(directories.quickreplies, 'fixture.json'), JSON.stringify({ version: 2, name: 'Fixture', qrList: [{ label: 'forbidden', message: `/${name} description=Forbidden Aria | /setglobalvar key=count forbidden` }] }));
        const characterFile = path.join(directories.characters, 'Aria.png');
        const character = fs.readFileSync(characterFile), transcript = fs.readFileSync(chatFile);
        const result = await drive(service(), start('/run Fixture.forbidden'));
        expect(result).toMatchObject({ state: 'error', error: { retryable: false } });
        expect(result.error.message).toContain('isolated browser realm');
        expect(fs.readFileSync(characterFile)).toEqual(character);
        expect(fs.readFileSync(chatFile)).toEqual(transcript);
        expect(variables()).toEqual({ global: { count: 0 }, chat: {} });
    });
    test('QuickReply static imports preserve approved-browser callbacks and CAS without running top-level library code', async () => {
        const file = path.join(directories.quickreplies, 'library.json');
        const library = { version: 2, name: 'Library', disableSend: true, qrList: [{ label: 'functions', message: '/setglobalvar key=quick_import_top forbidden | /let first {: /qr-arg who realm | /setglobalvar key=quick_import_arg {{arg::who}} | /inspect | /incglobalvar count | /pass {{arg::who}} :}' }] };
        const bytes = JSON.stringify(library);
        fs.writeFileSync(file, bytes);
        const instance = service(), callbacks = [];
        const input = start('/import from=Library.functions first as action | /run action', [command('inspect')]);
        const transcript = fs.readFileSync(chatFile);
        const completed = await drive(instance, input, callback => {
            callbacks.push(callback);
            expect(callback).toMatchObject({ kind: 'command', commandId: 'inspect' });
            expect(variables().global).toEqual({ count: 0, quick_import_arg: 'realm' });
            return 'observed';
        });
        expect(completed).toMatchObject({ state: 'done', result: { pipe: 'realm', isError: false } });
        expect(callbacks).toHaveLength(1);
        expect(await instance.dispatch('slash.start', input)).toEqual(completed);
        expect(variables().global).toEqual({ count: 1, quick_import_arg: 'realm' });
        expect(fs.readFileSync(file, 'utf8')).toBe(bytes);
        expect(fs.readFileSync(chatFile)).toEqual(transcript);
        expect(readSettings(directories).oai_settings.custom_include_headers).toContain('trusted-parent-only-credential');
    });
    test.each(['char-update', 'member-add'])('QuickReply imported closures cannot inherit native-only /%s browser authority', async name => {
        const file = path.join(directories.quickreplies, 'library.json');
        fs.writeFileSync(file, JSON.stringify({ version: 2, name: 'Library', qrList: [{ label: 'functions', message: `/let forbidden {: /${name} description=Forbidden Aria | /setglobalvar key=count forbidden :}` }] }));
        const characterFile = path.join(directories.characters, 'Aria.png');
        const character = fs.readFileSync(characterFile), transcript = fs.readFileSync(chatFile);
        const result = await drive(service(), start('/import from=Library.functions forbidden | /run forbidden'));
        expect(result).toMatchObject({ state: 'error', error: { retryable: false } });
        expect(result.error.message).toContain('isolated browser realm');
        expect(fs.readFileSync(characterFile)).toEqual(character);
        expect(fs.readFileSync(chatFile)).toEqual(transcript);
        expect(variables()).toEqual({ global: { count: 0 }, chat: {} });
    });
    test('QuickReply browser catalog queries observe duplicates and immutable receipts without executing stored code', async () => {
        const file = path.join(directories.quickreplies, 'catalog.json');
        const library = { version: 2, name: 'Catalog', qrList: [{ label: 'same', isHidden: true, message: '/setglobalvar key=count forbidden' }, { label: 'same', message: '{{setglobalvar::count::forbidden}}' }] };
        fs.writeFileSync(file, JSON.stringify(library));
        const instance = service(), input = start('/qr-list Catalog');
        const transcript = fs.readFileSync(chatFile);
        expect(await drive(instance, start('/qr-set-list'))).toMatchObject({ state: 'done', result: { pipe: '["Catalog"]', isError: false } });
        const completed = await drive(instance, input);
        expect(completed).toMatchObject({ state: 'done', result: { pipe: '["same","same"]', isError: false } });
        library.qrList.push({ label: 'new', message: '/pass new' });
        const bytes = JSON.stringify(library);
        fs.writeFileSync(file, bytes);
        expect(await instance.dispatch('slash.start', input)).toEqual(completed);
        expect(await drive(instance, start('/qr-list Catalog'))).toMatchObject({ state: 'done', result: { pipe: '["same","same","new"]', isError: false } });
        expect(variables()).toEqual({ global: { count: 0 }, chat: {} });
        expect(fs.readFileSync(file, 'utf8')).toBe(bytes);
        expect(fs.readFileSync(chatFile)).toEqual(transcript);
    });

    test('approved-browser /profile-list returns names only and retains immutable receipts', async () => {
        const settings = readSettings(directories);
        settings.extension_settings.connectionManager = { profiles: [
            { name: 'Z', id: 'private-id', api_key: 'private-secret', url: 'https://private.invalid' },
            { name: '{{incvar::notRun}}' }, { name: 'A' }, { name: 'A' },
        ] };
        writeSettings(directories, settings);
        const settingsPath = path.join(directories.root, 'settings.json');
        const initialSettings = fs.readFileSync(settingsPath);
        const transcript = fs.readFileSync(chatFile);
        const instance = service(), input = start('/profile-list');
        const completed = await drive(instance, input);
        expect(completed).toMatchObject({ state: 'done', result: { pipe: '["Z","{{incvar::notRun}}","A","A"]', isError: false } });
        expect(completed.result.pipe).not.toContain('private');
        expect(fs.readFileSync(settingsPath)).toEqual(initialSettings);
        settings.extension_settings.connectionManager.profiles = [{ name: 'Fresh', api_key: 'new-private-secret' }];
        writeSettings(directories, settings);
        const updatedSettings = fs.readFileSync(settingsPath);
        expect(await instance.dispatch('slash.start', input)).toEqual(completed);
        expect(await drive(instance, start('/profile-list'))).toMatchObject({ state: 'done', result: { pipe: '["Fresh"]', isError: false } });
        expect(variables()).toEqual({ global: { count: 0 }, chat: {} });
        expect(fs.readFileSync(settingsPath)).toEqual(updatedSettings);
        expect(fs.readFileSync(chatFile)).toEqual(transcript);
    });
    test('QuickReply browser set toggles publish only admitted links and duplicate receipts cannot toggle them again', async () => {
        const file = path.join(directories.quickreplies, 'links.json');
        const library = JSON.stringify({ version: 2, name: 'Links', qrList: [{ label: 'active', message: '/pass active' }, { label: 'automatic', message: '/setglobalvar key=count forbidden', executeOnStartup: true }] });
        fs.writeFileSync(file, library);
        const before = fs.readFileSync(chatFile, 'utf8'), body = before.slice(before.indexOf('\n') + 1);
        const instance = service();
        const input = start('/qr-set visible=false Links | /qr-chat-set visible=false Links | /qr-set-list global | /let global {{pipe}} | /qr-set-list chat | /pass {{var::global}}:{{pipe}}');
        const completed = await drive(instance, input);
        expect(completed).toMatchObject({ state: 'done', result: { pipe: '["Links"]:["Links"]', isError: false } });
        expect(await instance.dispatch('slash.start', input)).toEqual(completed);
        expect(readSettings(directories).extension_settings.quickReplyV2.config.setList).toEqual([{ set: 'Links', isVisible: false }]);
        const updated = fs.readFileSync(chatFile, 'utf8');
        expect(JSON.parse(updated.split('\n')[0]).chat_metadata.quickReply.setList).toEqual([{ set: 'Links', isVisible: false }]);
        expect(updated.slice(updated.indexOf('\n') + 1)).toBe(body);
        expect(await drive(instance, start('/run active'))).toMatchObject({ state: 'done', result: { pipe: 'active', isError: false } });
        expect(variables()).toEqual({ global: { count: 0 }, chat: {} });
        expect(fs.readFileSync(file, 'utf8')).toBe(library);
        expect(readSettings(directories).oai_settings.custom_include_headers).toContain('trusted-parent-only-credential');
    });
    test('QuickReply browser property reads preserve source fields without execution and duplicate receipts do not reread', async () => {
        const file = path.join(directories.quickreplies, 'properties.json');
        const library = { version: 2, name: 'Props', qrList: [{ id: 7, label: 'go', message: '/incglobalvar count', title: 'original', executeOnStartup: true, contextList: [{ set: 'Missing', isChained: true }] }] };
        fs.writeFileSync(file, JSON.stringify(library));
        const before = fs.readFileSync(chatFile), instance = service(), input = start('/qr-get set=Props id=7');
        const completed = await drive(instance, input);
        expect(completed.state).toBe('done');
        const properties = JSON.parse(completed.result.pipe);
        expect(properties).toMatchObject({ id: 7, label: 'go', title: 'original', message: '/incglobalvar count', contextList: [{ isChained: true }] });
        library.qrList[0].title = 'changed'; fs.writeFileSync(file, JSON.stringify(library));
        expect(await instance.dispatch('slash.start', input)).toEqual(completed);
        expect(JSON.parse((await drive(instance, start('/qr-get set=Props label=go'))).result.pipe).title).toBe('changed');
        expect(variables()).toEqual({ global: { count: 0 }, chat: {} });
        expect(fs.readFileSync(chatFile).equals(before)).toBe(true);
        expect(readSettings(directories).oai_settings.custom_include_headers).toContain('trusted-parent-only-credential');
    });
    test('QuickReply browser management publishes once per invocation without executing stored code or private account effects', async () => {
        const file = path.join(directories.quickreplies, 'managed.json');
        fs.writeFileSync(file, JSON.stringify({ version: 2, name: 'Managed', idIndex: 0, qrList: [] }));
        const before = [chatFile, path.join(directories.root, 'settings.json')].map(file => [file, fs.readFileSync(file)]);
        const instance = service(), read = () => JSON.parse(fs.readFileSync(file, 'utf8'));
        const create = start('/qr-create set=Managed label=go startup=true title=created "/incglobalvar count"');
        const created = await drive(instance, create);
        expect(created).toMatchObject({ state: 'done', result: { pipe: '' } });
        expect(read()).toMatchObject({ idIndex: 2, qrList: [{ id: 2, label: 'go', message: '/incglobalvar count', executeOnStartup: true }] });
        expect(await instance.dispatch('slash.start', create)).toEqual(created);
        expect(read().qrList.map(reply => reply.id)).toEqual([2]);
        const update = start('/qr-update set=Managed id=2 newlabel=renamed title=updated');
        const updated = await drive(instance, update);
        expect(updated.state).toBe('done');
        expect(read().qrList[0]).toMatchObject({ label: 'renamed', title: 'updated', executeOnStartup: false });
        const externallyEdited = read(); externallyEdited.qrList[0].title = 'external'; fs.writeFileSync(file, JSON.stringify(externallyEdited));
        expect(await instance.dispatch('slash.start', update)).toEqual(updated);
        expect(read().qrList[0].title).toBe('external');
        const remove = start('/qr-delete set=Managed renamed'), removed = await drive(instance, remove);
        expect(removed.state).toBe('done'); expect(read().qrList).toEqual([]);
        externallyEdited.qrList[0].title = 'replacement'; fs.writeFileSync(file, JSON.stringify(externallyEdited));
        expect(await instance.dispatch('slash.start', remove)).toEqual(removed);
        expect(read().qrList[0].title).toBe('replacement');
        expect(variables()).toEqual({ global: { count: 0 }, chat: {} });
        for (const [file, bytes] of before) expect(fs.readFileSync(file).equals(bytes)).toBe(true);
    });
    test('QuickReply browser context edits retain first-duplicate rules and immutable mutation receipts', async () => {
        const file = path.join(directories.quickreplies, 'context.json');
        fs.writeFileSync(file, JSON.stringify({ version: 2, name: 'Context', qrList: [{ id: 1, label: 'go', message: '/incglobalvar count', executeOnStartup: true }] }));
        const instance = service(), read = () => JSON.parse(fs.readFileSync(file, 'utf8'));
        const addition = start('/qr-contextadd set=Context id=1 chain=true Context');
        const added = await drive(instance, addition);
        expect(added.state).toBe('done');
        expect(await instance.dispatch('slash.start', addition)).toEqual(added);
        expect(read().qrList[0].contextList).toEqual([{ set: 'Context', isChained: true }]);
        expect((await drive(instance, start('/qr-contextadd set=Context id=1 Context'))).state).toBe('done');
        const deletion = start('/qr-contextdel set=Context id=1 Context'), deleted = await drive(instance, deletion);
        expect(deleted.state).toBe('done');
        expect(await instance.dispatch('slash.start', deletion)).toEqual(deleted);
        expect(read().qrList[0].contextList).toEqual([{ set: 'Context', isChained: false }]);
        const clearing = start('/qr-contextclear set=Context go'), cleared = await drive(instance, clearing);
        expect(cleared.state).toBe('done'); expect(read().qrList[0].contextList).toEqual([]);
        const modified = read(); modified.qrList[0].contextList = [{ set: 'Context', isChained: true }]; fs.writeFileSync(file, JSON.stringify(modified));
        expect(await instance.dispatch('slash.start', clearing)).toEqual(cleared);
        expect(read().qrList[0]).toMatchObject({ contextList: [{ set: 'Context', isChained: true }], executeOnStartup: true });
        expect(variables()).toEqual({ global: { count: 0 }, chat: {} });
    });
    test('QuickReply browser set lifecycle never resets, reapplies or deletes again for duplicate invocation IDs', async () => {
        const instance = service(), file = path.join(directories.quickreplies, 'Managed.json');
        const read = () => JSON.parse(fs.readFileSync(file, 'utf8'));
        const create = start('/qr-presetadd nosend=true Managed'), created = await drive(instance, create);
        expect(created.state).toBe('done'); expect(read()).toMatchObject({ qrList: [], disableSend: true });
        const edited = read(); edited.qrList.push({ id: 2, label: 'go', message: '/incglobalvar count' }); fs.writeFileSync(file, JSON.stringify(edited));
        expect(await instance.dispatch('slash.start', create)).toEqual(created);
        expect(read().qrList[0].label).toBe('go');
        const update = start('/qr-presetupdate before=true Managed'), updated = await drive(instance, update);
        expect(updated.state).toBe('done'); expect(read()).toMatchObject({ disableSend: false, placeBeforeInput: true, injectInput: false });
        const changed = read(); changed.injectInput = true; fs.writeFileSync(file, JSON.stringify(changed));
        expect(await instance.dispatch('slash.start', update)).toEqual(updated); expect(read().injectInput).toBe(true);
        const remove = start('/qr-presetdelete Managed'), removed = await drive(instance, remove);
        expect(removed.state).toBe('done'); expect(fs.existsSync(file)).toBe(false);
        fs.writeFileSync(file, JSON.stringify(changed));
        expect(await instance.dispatch('slash.start', remove)).toEqual(removed); expect(read()).toEqual(changed);
        expect(variables()).toEqual({ global: { count: 0 }, chat: {} });
    });
    test('preserves native abort results and explicitly rejects UI-only command modes', async () => {
        const instance = service();
        expect(await drive(instance, start('/abort quiet=off requested-stop | /setglobalvar key=late forbidden'))).toMatchObject({ state: 'done', result: { isAborted: true, isQuietlyAborted: false, abortReason: 'requested-stop' } });
        expect(variables().global).toEqual({ count: 0 });
        const unsupported = await drive(instance, start('/listvar'));
        expect(unsupported).toMatchObject({ state: 'error', error: { code: 'unsupported', retryable: false } });
    });
    test('awaits native diagnostic delivery instead of silently discarding echo output', async () => {
        const callbacks = [];
        const output = await drive(service(), start('/echo Native console output | /pass finished'), callback => {
            callbacks.push(callback);
            expect(callback).toMatchObject({ kind: 'diagnostic', message: '[slash echo:info] Native console output' });
        });
        expect(callbacks).toHaveLength(1);
        expect(output).toMatchObject({ state: 'done', result: { pipe: 'finished' } });
    });
    test('admits retained UI closures separately after completion without changing or replaying the root receipt', async () => {
        const instance = service(), input = start('/let counter 2 | /hold action={: /setglobalvar key=count {{var::counter}} | /var counter 3 | /return clicked :}', [command('hold', { namedArgumentList: [{ name: 'action', typeList: ['closure'] }] })]);
        let target;
        const completed = await drive(instance, input, callback => { target = callback.args.action.id; return 'shown'; });
        expect(completed).toMatchObject({ state: 'done', result: { pipe: 'shown' } });
        const invoke = latest => ({ invocationId: input.invocationId, callId: crypto.randomUUID(), method: 'closure.execute', target, args: [], ...graph(latest) });
        const first = invoke(completed);
        await instance.dispatch('slash.call', first);
        const clicked = await until(instance, input.invocationId, first.callId);
        expect(clicked).toMatchObject({ state: 'done', result: { pipe: 'clicked' } });
        expect(variables().global.count).toBe('2');
        expect(await instance.dispatch('slash.call', first)).toEqual(clicked);
        expect(variables().global.count).toBe('2');
        const second = invoke(clicked);
        await instance.dispatch('slash.call', second);
        const next = await until(instance, input.invocationId, second.callId);
        expect(next).toMatchObject({ state: 'done', result: { pipe: 'clicked' } });
        expect(variables().global.count).toBe('3');
        expect(await observe(instance, input.invocationId)).toEqual(completed);
        instance.dispose();
        await expect(instance.dispatch('slash.call', invoke(next))).rejects.toMatchObject({ code: 'conflict' });
        expect(variables().global.count).toBe('3');
    });
    test('a completed abort result cannot reopen captured closures or publish their writes', async () => {
        const instance = service(), input = start('/hold action={: /setglobalvar key=count forbidden :} | /abort quiet=off stop', [command('hold', { namedArgumentList: [{ name: 'action', typeList: ['closure'] }] })]);
        let target;
        const completed = await drive(instance, input, callback => { target = callback.args.action.id; });
        expect(completed).toMatchObject({ state: 'done', result: { isAborted: true } });
        const call = { invocationId: input.invocationId, callId: crypto.randomUUID(), method: 'closure.execute', target, args: [], ...graph(completed) };
        expect(await instance.dispatch('slash.call', call)).toMatchObject({ state: 'error', error: { code: 'conflict' } });
        expect(variables().global.count).toBe(0);
    });
    test('overrides the native event-emit with the actual helper callback and acceptsMultiple metadata', async () => {
        const callbacks = [];
        const input = start('/pass seed | /event-emit event=fixture data=one data=two | /pass {{pipe}}', [command('event-emit', { commandId: 'real-helper-event-emit', namedArgumentList: [{ name: 'event' }, { name: 'data', acceptsMultiple: true }] })]);
        const output = await drive(service(), input, callback => {
            callbacks.push(callback);
            expect(callback).toMatchObject({ kind: 'command', commandId: 'real-helper-event-emit', args: { event: 'fixture', data: ['one', 'two'] }, value: 'seed' });
            return callback.args.event;
        });
        expect(callbacks).toHaveLength(1);
        expect(output).toMatchObject({ state: 'done', result: { pipe: 'fixture' } });
    });
    test('persists global/chat variables through awaited CAS barriers before the next callback', async () => {
        const publications = [];
        const instance = service({ async withVariableEffects(publish, expectedChatVariables) { await Promise.resolve(); publish(); publications.push(expectedChatVariables); } });
        const input = start('/setglobalvar key=count 4 | /incglobalvar count | /setchatvar key=topic sample | /inspect | /getglobalvar count', [command('inspect')]);
        const output = await drive(instance, input, callback => {
            expect(callback.kind).toBe('command');
            expect(variables()).toEqual({ global: { count: 5 }, chat: { topic: 'sample' } });
            return 'observed';
        });
        expect(output).toMatchObject({ state: 'done', result: { pipe: '5' } });
        expect(publications).toHaveLength(3);
        expect(publications.at(-1)).toEqual({ topic: 'sample' });
        expect(readSettings(directories).oai_settings.custom_include_headers).toContain('trusted-parent-only-credential');
    });
    test('publishes native macro effects instead of dropping a synchronous macro write', async () => {
        const instance = service();
        const output = await drive(instance, start('/pass {{setvar::macro_local::yes}}{{setglobalvar::macro_global::ok}}{{getvar::macro_local}} | /getvar macro_local'));
        expect(output).toMatchObject({ state: 'done', result: { pipe: 'yes' } });
        expect(variables()).toEqual({ global: { count: 0, macro_global: 'ok' }, chat: { macro_local: 'yes' } });
    });
    test('makes a real native JSONL transcript write and forwards its native events', async () => {
        const events = [];
        const output = await drive(service(), start('/send return=pipe native-message'), callback => { expect(callback.kind).toBe('event'); events.push(callback.event); });
        expect(output).toMatchObject({ state: 'done', result: { pipe: 'native-message' } });
        const messages = readChat(chatFile).filter(row => typeof row.mes === 'string');
        expect(messages).toHaveLength(2);
        expect(messages.at(-1)).toMatchObject({ mes: 'native-message', is_user: true });
        expect(events.length).toBeGreaterThan(0);
    });
    test('does not overwrite a competing native variable CAS', async () => {
        const instance = service({ async withVariableEffects(publish) { const current = readGlobalMacros(session); saveGlobalMacros(session, { expectedRevision: current.revision, experimental: current.experimental, variables: { winner: true } }); publish(); } });
        const output = await drive(instance, start('/setglobalvar key=loser lost'));
        expect(output).toMatchObject({ state: 'error', error: { code: 'conflict', retryable: false } });
        expect(variables().global).toEqual({ winner: true });
    });
});

describe('reviewed native preset lifecycle capability', () => {
    const secrets = ['trusted-parent-provider.invalid', 'trusted-parent-only-credential', 'preset-only-key-sentinel', 'nested-provider.invalid', 'nested-private-sentinel', 'unreviewed-private-provider.invalid'];
    function fixture() {
        const settings = readSettings(directories);
        settings.oai_settings.chat_completion_source = 'custom';
        settings.oai_settings.temp_openai = 0.5;
        settings.oai_settings.seed = 17;
        settings.oai_settings.bind_preset_to_connection = true;
        writeSettings(directories, settings);
        const file = path.join(directories.openAI_Settings, 'BrowserPreset.json');
        fs.writeFileSync(file, JSON.stringify({ temperature: 0.5, chat_completion_source: 'custom', custom_model: 'fixture-model', custom_url: settings.oai_settings.custom_url, custom_include_headers: settings.oai_settings.custom_include_headers, api_key: 'preset-only-key-sentinel', extensions: { ordinary: 'keep', plugin: { endpoint_url: 'https://nested-provider.invalid/v1', api_key: 'nested-private-sentinel', visible: 'yes' } } }));
        return file;
    }
    function noPrivateTransport(...values) {
        const text = JSON.stringify(values);
        for (const secret of secrets) expect(text).not.toContain(secret);
    }
    async function settleSavedPreset(instance, input, taskId) {
        for (const event of ['oai_preset_changed_after', 'preset_changed']) {
            const callback = await until(instance, input.invocationId, taskId);
            expect(callback).toMatchObject({ state: 'callback', kind: 'event', event, afterPublication: true });
            await ack(instance, input, callback, undefinedValue);
        }
        return until(instance, input.invocationId, taskId);
    }
    test('filters provider configuration, saves once, applies public ACK additions and edits, and preserves native private fields', async () => {
        const file = fixture(), instance = service(), input = start('/preset BrowserPreset');
        await instance.dispatch('slash.start', input);
        const callback = await until(instance, input.invocationId);
        expect(callback).toMatchObject({ state: 'callback', kind: 'event', event: 'oai_preset_changed_before' });
        const event = callback.args[0];
        expect(event.preset).toMatchObject({ temperature: 0.5, extensions: { ordinary: 'keep', plugin: { visible: 'yes' } } });
        expect(event.preset).not.toHaveProperty('custom_url');
        expect(event.settingsToUpdate).not.toHaveProperty('chat_completion_source');
        expect(event.settings.preset_settings_openai).toBe('BrowserPreset');
        expect(event.savePreset).toEqual({ [marker]: 'function', method: 'preset.save', id: expect.any(String), context: callback.callbackId });
        noPrivateTransport(callback);
        const call = { invocationId: input.invocationId, callId: crypto.randomUUID(), method: 'preset.save', target: event.savePreset.id, args: ['BrowserPreset', { ...event.settings, temp_openai: 0.7 }, false], ...graph(callback) };
        await instance.dispatch('slash.call', call);
        const saved = await until(instance, input.invocationId, call.callId);
        expect(saved).toMatchObject({ state: 'done', result: { name: 'BrowserPreset', preset: { temperature: 0.7 } }, revision: 1 });
        expect(await instance.dispatch('slash.call', call)).toEqual(saved);
        const disk = JSON.parse(fs.readFileSync(file, 'utf8'));
        expect(disk).toMatchObject({ temperature: 0.7, custom_url: 'https://trusted-parent-provider.invalid/v1', api_key: 'preset-only-key-sentinel', extensions: { plugin: { endpoint_url: 'https://nested-provider.invalid/v1', api_key: 'nested-private-sentinel' } } });
        expect(disk.custom_include_headers).toContain('trusted-parent-only-credential');
        const updated = JSON.parse(JSON.stringify(callback.args)); updated[0].preset.temperature = 0.9;
        updated[0].preset.frequency_penalty = 0.23;
        updated[0].preset.top_k = 17;
        Object.assign(updated[0].settings, { temp_openai: 0.12, top_p_openai: 0.42 });
        delete updated[0].settings.seed;
        delete updated[0].settings.stream_openai;
        await ack(instance, input, callback, updated, saved);
        const done = await settleSavedPreset(instance, input);
        expect(done).toMatchObject({ state: 'done', result: { pipe: 'BrowserPreset' } });
        expect(readSettings(directories).oai_settings).toMatchObject({ temp_openai: 0.9, top_p_openai: 0.42, freq_pen_openai: 0.23, top_k_openai: 17, custom_url: 'https://trusted-parent-provider.invalid/v1', custom_model: 'fixture-model' });
        expect(readSettings(directories).oai_settings).not.toHaveProperty('seed');
        expect(readSettings(directories).oai_settings).not.toHaveProperty('stream_openai');
        const current = readSettings(directories); current.future = 'Unrelated later save'; writeSettings(directories, current);
        expect(readSettings(directories).oai_settings).not.toHaveProperty('stream_openai');
        noPrivateTransport(callback, saved, done, ledger());
        // Even after the callback closes and storage changes, the same caller id observes only its receipt.
        fs.writeFileSync(file, JSON.stringify({ ...disk, temperature: 0.99 }));
        expect(await instance.dispatch('slash.call', call)).toEqual(saved);
        expect(JSON.parse(fs.readFileSync(file, 'utf8')).temperature).toBe(0.99);
    });
    test.each(['omitted', 'undefined'])('before-change preset.save uses the inspected current settings when %s', async mode => {
        fixture();
        const current = readSettings(directories); current.oai_settings.temp_openai = 0.37; writeSettings(directories, current);
        const instance = service(), input = start('/preset BrowserPreset');
        await instance.dispatch('slash.start', input);
        const before = await until(instance, input.invocationId), name = 'Current snapshot';
        const call = { invocationId: input.invocationId, callId: crypto.randomUUID(), method: 'preset.save', target: before.args[0].savePreset.id,
            args: mode === 'omitted' ? [name] : [name, undefinedValue, false], ...graph(before) };
        await instance.dispatch('slash.call', call);
        if (mode === 'omitted') {
            const nested = await until(instance, input.invocationId, call.callId);
            expect(nested).toMatchObject({ kind: 'event', event: 'oai_preset_changed_before' });
            await instance.dispatch('slash.ack', { invocationId: input.invocationId, callbackId: nested.callbackId, result: nested.args, ...graph(nested) });
        }
        const saved = mode === 'omitted' ? await settleSavedPreset(instance, input, call.callId) : await until(instance, input.invocationId, call.callId);
        expect(saved).toMatchObject({ state: 'done', result: { name, preset: { temperature: 0.37 } } });
        expect(JSON.parse(fs.readFileSync(path.join(directories.openAI_Settings, `${name}.json`), 'utf8')).temperature).toBe(0.37);
        expect(await instance.dispatch('slash.call', call)).toEqual(saved);
        noPrivateTransport(before, saved, ledger());
    });
    test('retains ordered public controls in nested saves without replay and retires after activation', async () => {
        fixture();
        const instance = service(), input = start('/preset BrowserPreset');
        await instance.dispatch('slash.start', input);
        const before = await until(instance, input.invocationId), event = before.args[0];
        const controls = JSON.parse(JSON.stringify(event.settingsToUpdate));
        delete controls.temperature;
        delete controls.extensions;
        controls.frequency_penalty = ['', 'temp_openai', false, false];
        const call = { invocationId: input.invocationId, callId: crypto.randomUUID(), method: 'preset.save', target: event.savePreset.id,
            args: ['Control snapshot', { ...event.settings, temp_openai: 0.12 }, false], settingsToUpdate: controls, ...graph(before) };
        await instance.dispatch('slash.call', call);
        const saved = await until(instance, input.invocationId, call.callId);
        expect(saved).toMatchObject({ state: 'done' });
        const file = path.join(directories.openAI_Settings, 'Control snapshot.json');
        const snapshot = JSON.parse(fs.readFileSync(file, 'utf8'));
        expect(snapshot.frequency_penalty).toBe(0.12);
        expect(snapshot).not.toHaveProperty('temperature');
        expect(snapshot).not.toHaveProperty('extensions');
        expect(await instance.dispatch('slash.call', call)).toEqual(saved);
        const updated = JSON.parse(JSON.stringify(before.args));
        updated[0].settingsToUpdate = controls;
        updated[0].preset.frequency_penalty = 0.23;
        await ack(instance, input, before, updated, saved);
        expect(await settleSavedPreset(instance, input)).toMatchObject({ state: 'done', requiresReview: true });
        expect(readSettings(directories).oai_settings.temp_openai).toBe(0.23);
        const next = start('/preset "Control snapshot"');
        await expect(instance.dispatch('slash.start', next)).rejects.toMatchObject({ code: 'conflict' });
        noPrivateTransport(before, saved, ledger());
    });
    test('finalizes valid ordinary BEFORE listener failures once and retains the error instead of running later commands', async () => {
        fixture();
        const instance = service(), input = start('/preset BrowserPreset | /incglobalvar count');
        await instance.dispatch('slash.start', input);
        const before = await until(instance, input.invocationId), updated = JSON.parse(JSON.stringify(before.args));
        updated[0].preset.temperature = 0.61;
        updated[0].settings.top_p_openai = 0.42;
        const wire = { invocationId: input.invocationId, callbackId: before.callbackId, result: updated, error: { message: 'ordinary listener failure', presetListener: true }, ...graph(before) };
        const receipt = await instance.dispatch('slash.ack', wire);
        const done = await settleSavedPreset(instance, input);
        expect(done).toMatchObject({ state: 'error' });
        expect(readSettings(directories).oai_settings).toMatchObject({ preset_settings_openai: 'BrowserPreset', temp_openai: 0.61, top_p_openai: 0.42 });
        expect(variables().global.count).toBe(0);
        const bytes = fs.readFileSync(path.join(directories.root, 'settings.json'));
        expect(await instance.dispatch('slash.ack', wire)).toEqual(receipt);
        expect(fs.readFileSync(path.join(directories.root, 'settings.json'))).toEqual(bytes);
        noPrivateTransport(before, done, ledger());
    });
    test.each(['invalid edit', 'changed identity', 'cancelled owner', 'changed connection', 'stale preset', 'missing arguments'])('an ordinary listener fault never bypasses %s fencing', async mode => {
        const file = fixture();
        if (mode === 'changed connection') {
            const preset = JSON.parse(fs.readFileSync(file, 'utf8')); preset.custom_url = 'https://unapproved-provider.invalid/v1';
            fs.writeFileSync(file, JSON.stringify(preset));
        }
        const instance = service(), input = start('/preset BrowserPreset | /incglobalvar count');
        await instance.dispatch('slash.start', input);
        const before = await until(instance, input.invocationId), updated = JSON.parse(JSON.stringify(before.args));
        if (mode === 'invalid edit') updated[0].preset.custom_url = 'https://forbidden.invalid/v1';
        if (mode === 'changed identity') updated[0].settings.preset_settings_openai = 'forbidden';
        const bytes = fs.readFileSync(path.join(directories.root, 'settings.json'));
        if (mode === 'stale preset') fs.appendFileSync(file, ' ');
        if (mode === 'cancelled owner') await instance.dispatch('slash.cancel', { invocationId: input.invocationId });
        const acknowledged = instance.dispatch('slash.ack', { invocationId: input.invocationId, callbackId: before.callbackId, result: mode === 'missing arguments' ? undefinedValue : updated, error: { message: 'listener failure', presetListener: true }, ...graph(before) });
        if (mode === 'cancelled owner') await expect(acknowledged).rejects.toMatchObject({ code: 'conflict' });
        else { await acknowledged; expect(await until(instance, input.invocationId)).toMatchObject({ state: 'error' }); }
        expect(fs.readFileSync(path.join(directories.root, 'settings.json'))).toEqual(bytes);
        expect(variables().global.count).toBe(0);
    });

    test('rejects a preset listener failure marker on an ordinary command callback before finalization', async () => {
        const instance = service(), input = start('/hold', [command('hold')]);
        await instance.dispatch('slash.start', input);
        const callback = await until(instance, input.invocationId), before = fs.readFileSync(path.join(directories.root, 'settings.json'));
        await expect(instance.dispatch('slash.ack', { invocationId: input.invocationId, callbackId: callback.callbackId, result: [], error: { message: 'forged marker', presetListener: true }, ...graph(callback) })).rejects.toThrow('Only a preset BEFORE');
        expect(fs.readFileSync(path.join(directories.root, 'settings.json'))).toEqual(before);
    });

    test('retains control mutations after a failed callback checkpoint without activating its preset', async () => {
        fixture();
        const instance = service(), input = start('/preset BrowserPreset');
        await instance.dispatch('slash.start', input);
        const before = await until(instance, input.invocationId), controls = JSON.parse(JSON.stringify(before.args[0].settingsToUpdate));
        delete controls.temperature;
        await instance.dispatch('slash.ack', { invocationId: input.invocationId, callbackId: before.callbackId, error: { message: 'source listener failed' }, settingsToUpdate: controls, ...graph(before) });
        expect(await until(instance, input.invocationId)).toMatchObject({ state: 'error' });
        expect(readSettings(directories).oai_settings.preset_settings_openai).not.toBe('BrowserPreset');
        const next = start('/preset BrowserPreset');
        await instance.dispatch('slash.start', next);
        const callback = await until(instance, next.invocationId);
        expect(callback.args[0].settingsToUpdate).not.toHaveProperty('temperature');
        await ack(instance, next, callback, callback.args);
        expect(await settleSavedPreset(instance, next)).toMatchObject({ state: 'done', requiresReview: true });
        expect(readSettings(directories).oai_settings.temp_openai).toBe(0.5);
    });
    test.each([
        { custom_model: 'unapproved-model' },
        { custom_url: 'https://unapproved-provider.invalid/v1' },
        { api_key: 'unapproved-key' },
        { unknown_setting: true },
        { frequency_penalty: { api_key: 'unapproved-key' } },
        { frequency_penalty: 'invalid' },
    ])('rejects unauthorized or invalid incoming preset additions before any activation: %j', async supplied => {
        const file = fixture(), before = fs.readFileSync(path.join(directories.root, 'settings.json')), bytes = fs.readFileSync(file);
        const instance = service(), input = start('/preset BrowserPreset | /incglobalvar count');
        await instance.dispatch('slash.start', input);
        const callback = await until(instance, input.invocationId), updated = JSON.parse(JSON.stringify(callback.args));
        Object.assign(updated[0].preset, supplied);
        updated[0].settings.freq_pen_openai = 0.23;
        await ack(instance, input, callback, updated);
        const done = await until(instance, input.invocationId);
        expect(done).toMatchObject({ state: 'error' });
        expect(variables().global.count).toBe(0);
        expect(fs.readFileSync(file)).toEqual(bytes);
        expect(fs.readFileSync(path.join(directories.root, 'settings.json'))).toEqual(before);
        noPrivateTransport(callback, done, ledger());
    });
    test.each([
        ['connection', settings => { settings.custom_model = 'forbidden'; }],
        ['credential', settings => { settings.api_key = 'forbidden'; }],
        ['nested credential', settings => { settings.extensions = { api_key: 'forbidden' }; }],
        ['invalid sampler', settings => { settings.top_p_openai = 'invalid'; }],
    ])('rejects live settings %s ACK edits before later pipeline effects', async (_label, mutate) => {
        const file = fixture(), before = fs.readFileSync(path.join(directories.root, 'settings.json')), bytes = fs.readFileSync(file);
        const instance = service(), input = start('/preset BrowserPreset | /incglobalvar count');
        await instance.dispatch('slash.start', input);
        const callback = await until(instance, input.invocationId), updated = JSON.parse(JSON.stringify(callback.args));
        updated[0].settings.freq_pen_openai = 0.23;
        mutate(updated[0].settings);
        await ack(instance, input, callback, updated);
        const done = await until(instance, input.invocationId);
        expect(done).toMatchObject({ state: 'error' });
        expect(variables().global.count).toBe(0);
        expect(fs.readFileSync(file)).toEqual(bytes);
        expect(fs.readFileSync(path.join(directories.root, 'settings.json'))).toEqual(before);
        noPrivateTransport(callback, done, ledger());
    });
    test.each([
        { custom_url: 'https://forbidden-provider.invalid' },
        { custom_include_headers: 'Authorization: Bearer forbidden-credential' },
        { api_key: 'forbidden-key' },
        { extensions: { endpoint_url: 'https://forbidden-provider.invalid' } },
        { extensions: { key: 'forbidden-key' } },
    ])('refuses connection/credential save arguments without exposing or changing trusted configuration: %j', async supplied => {
        const file = fixture(), original = fs.readFileSync(file, 'utf8'), instance = service(), input = start('/preset BrowserPreset | /incglobalvar count');
        await instance.dispatch('slash.start', input);
        const callback = await until(instance, input.invocationId);
        const call = { invocationId: input.invocationId, callId: crypto.randomUUID(), method: 'preset.save', target: callback.args[0].savePreset.id, args: ['BrowserPreset', supplied, false], ...graph(callback) };
        await instance.dispatch('slash.call', call);
        const failed = await until(instance, input.invocationId, call.callId);
        expect(failed).toMatchObject({ state: 'error', error: { code: 'validation', retryable: false } });
        expect(fs.readFileSync(file, 'utf8')).toBe(original);
        expect(variables().global.count).toBe(0);
        noPrivateTransport(callback, failed, ledger());
    });
    test('binds save capabilities to their invocation and closes them when the event is acknowledged', async () => {
        fixture();
        const instance = service(), input = start('/preset BrowserPreset | /hold', [command('hold')]);
        await instance.dispatch('slash.start', input);
        const before = await until(instance, input.invocationId), target = before.args[0].savePreset.id;
        const other = start('/hold', [command('hold')]);
        await instance.dispatch('slash.start', other);
        const otherCallback = await until(instance, other.invocationId);
        const foreignCall = { invocationId: other.invocationId, callId: crypto.randomUUID(), method: 'preset.save', target, args: ['BrowserPreset', { temp_openai: 9 }, false], ...graph(otherCallback) };
        await instance.dispatch('slash.call', foreignCall);
        expect(await until(instance, other.invocationId, foreignCall.callId)).toMatchObject({ state: 'error', error: { code: 'conflict' } });
        await ack(instance, input, before, before.args);
        const after = await until(instance, input.invocationId, undefined, value => value.state === 'callback' && value.callbackId !== before.callbackId);
        const expiredCall = { invocationId: input.invocationId, callId: crypto.randomUUID(), method: 'preset.save', target, args: ['BrowserPreset', { temp_openai: 9 }, false], ...graph(after) };
        await expect(instance.dispatch('slash.call', expiredCall)).rejects.toMatchObject({ code: 'conflict', details: { requiresReview: true } });
        await ack(instance, input, after);
        const changed = await until(instance, input.invocationId);
        expect(changed).toMatchObject({ state: 'callback', event: 'preset_changed', afterPublication: true });
        await ack(instance, input, changed);
        expect(await until(instance, input.invocationId)).toMatchObject({ state: 'error', requiresReview: true });
        expect(readSettings(directories).oai_settings.temp_openai).toBe(0.5);
    });
    test('observes nested save activation callbacks without deadlock and retains the original native activation revision fence', async () => {
        fixture();
        const instance = service(), input = start('/preset BrowserPreset');
        await instance.dispatch('slash.start', input);
        const before = await until(instance, input.invocationId);
        const call = { invocationId: input.invocationId, callId: crypto.randomUUID(), method: 'preset.save', target: before.args[0].savePreset.id, args: ['SavedPreset', { temp_openai: 0.8 }, true], ...graph(before) };
        await instance.dispatch('slash.call', call);
        const nested = await until(instance, input.invocationId, call.callId);
        expect(nested).toMatchObject({ state: 'callback', kind: 'event', event: 'oai_preset_changed_before', args: [{ presetName: 'SavedPreset' }] });
        expect(nested.callbackId).not.toBe(before.callbackId);
        expect(nested.args[0].savePreset.id).not.toBe(before.args[0].savePreset.id);
        await ack(instance, input, nested, nested.args);
        const saved = await settleSavedPreset(instance, input, call.callId);
        expect(saved).toMatchObject({ state: 'done' });
        expect(readSettings(directories).oai_settings.preset_settings_openai).toBe('SavedPreset');
        await ack(instance, input, before, before.args, saved);
        const fenced = await until(instance, input.invocationId);
        expect(fenced).toMatchObject({ state: 'error', requiresReview: true });
        expect(readSettings(directories).oai_settings).toMatchObject({ preset_settings_openai: 'SavedPreset', temp_openai: 0.8 });
        noPrivateTransport(before, nested, saved, fenced, ledger());
    });
    test('rejects connection edits in event ACK and never admits arbitrary native function RPC', async () => {
        fixture();
        const instance = service(), input = start('/preset BrowserPreset');
        await instance.dispatch('slash.start', input);
        const callback = await until(instance, input.invocationId);
        await expect(instance.dispatch('slash.call', { invocationId: input.invocationId, callId: crypto.randomUUID(), method: 'native.call', target: callback.args[0].savePreset.id, args: [], ...graph(callback) })).rejects.toMatchObject({ code: 'validation' });
        const updated = JSON.parse(JSON.stringify(callback.args)); updated[0].preset.custom_url = 'https://forbidden-provider.invalid';
        await ack(instance, input, callback, updated);
        expect(await until(instance, input.invocationId)).toMatchObject({ state: 'error', error: { code: 'validation' } });
        expect(readSettings(directories).oai_settings.custom_url).toBe('https://trusted-parent-provider.invalid/v1');
        expect(readSettings(directories).oai_settings.preset_settings_openai).not.toBe('BrowserPreset');
    });
    test('does not use a filtered preset callback to authorize a provider connection change', async () => {
        const file = fixture(), native = JSON.parse(fs.readFileSync(file, 'utf8'));
        fs.writeFileSync(file, JSON.stringify({ ...native, custom_url: 'https://unreviewed-private-provider.invalid/v1' }));
        const instance = service(), input = start('/preset BrowserPreset');
        await instance.dispatch('slash.start', input);
        const callback = await until(instance, input.invocationId);
        noPrivateTransport(callback);
        await ack(instance, input, callback, callback.args);
        const denied = await until(instance, input.invocationId);
        expect(denied).toMatchObject({ state: 'error', error: { code: 'confirmation_required', retryable: false } });
        expect(readSettings(directories).oai_settings.custom_url).toBe('https://trusted-parent-provider.invalid/v1');
        expect(readSettings(directories).oai_settings.custom_include_headers).toContain('trusted-parent-only-credential');
        noPrivateTransport(denied, ledger());
    });
});

describe('owner-bound native preset identity mutations', () => {
    const input = (action = 'delete', extras = {}) => ({ invocationId: crypto.randomUUID(), action, name: 'Source', ...(action === 'rename' ? { newName: 'Renamed' } : {}), ...extras });
    const file = name => path.join(directories.openAI_Settings, `${name}.json`);
    function fixture({ active = false, fallback = true } = {}) {
        const builtins = listPresets(session, 'chat-completion').presets.map(item => item.name);
        fs.writeFileSync(path.join(directories.openAI_Settings, '.headless-hidden-presets'), JSON.stringify({ version: 1, names: builtins }));
        const settings = readSettings(directories);
        settings.oai_settings.chat_completion_source = 'custom';
        settings.oai_settings.temp_openai = 0.5;
        settings.oai_settings.bind_preset_to_connection = true;
        if (active) settings.oai_settings.preset_settings_openai = 'Source';
        writeSettings(directories, settings);
        const preset = { temperature: 0.5, chat_completion_source: 'custom', custom_model: 'fixture-model', custom_url: settings.oai_settings.custom_url, custom_include_headers: settings.oai_settings.custom_include_headers, api_key: 'native-mutation-key', extensions: { ordinary: 'keep', plugin: { endpoint_url: 'https://native-private.invalid/v1', api_key: 'nested-mutation-key', visible: 'yes' } } };
        const bytes = `  ${JSON.stringify(preset, null, 2)}\n`;
        fs.writeFileSync(file('Source'), bytes);
        if (fallback) fs.writeFileSync(file('AlphaFallback'), JSON.stringify({ ...preset, temperature: 0.6 }));
        return bytes;
    }
    function expectNormalizedRenameCopy(name = 'Renamed') {
        const preset = JSON.parse(fs.readFileSync(file(name), 'utf8'));
        expect(preset).toMatchObject({
            temperature: 0.5,
            max_context_unlocked: true,
            api_key: 'native-mutation-key',
            extensions: { ordinary: 'keep', regex_scripts: [], plugin: { endpoint_url: 'https://native-private.invalid/v1', api_key: 'nested-mutation-key', visible: 'yes' } },
        });
        return preset;
    }
    function noPrivateTransport(...values) {
        const text = JSON.stringify(values);
        for (const secret of ['trusted-parent-provider.invalid', 'trusted-parent-only-credential', 'native-mutation-key', 'native-private.invalid', 'nested-mutation-key']) expect(text).not.toContain(secret);
    }
    async function begin(instance, args) {
        await instance.dispatch('presets.mutate', args);
        return until(instance, args.invocationId);
    }
    async function settleSavedPresetCallbacks(instance, args, name, taskId, terminal = true) {
        for (const [event, eventArgs] of [['oai_preset_changed_after', []], ['preset_changed', [{ apiId: 'openai', name }]]]) {
            const callback = await until(instance, args.invocationId, taskId);
            expect(callback).toMatchObject({ state: 'callback', kind: 'event', event, afterPublication: true });
            expect(callback.args).toEqual(eventArgs);
            noPrivateTransport(callback);
            await ack(instance, args, callback);
        }
        if (terminal) return until(instance, args.invocationId, taskId);
    }
    test('saved preset AFTER events expose applied data in order and never replay across poll ACK start or restart', async () => {
        fixture();
        const instance = service({ readSavedPresetState: async () => readSavedPresetState(), checkPlan() {
            if (readSettings(directories).oai_settings.preset_settings_openai === 'SavedWithScript') throw Error('Retired source plan must not refresh');
        } });
        const snapshot = { openai: { preset_settings_openai: 'SavedWithScript', temp_openai: 0.81 }, presets: { activeName: 'SavedWithScript', presets: [{ name: 'SavedWithScript' }] } };
        const readSavedPresetState = jest.fn(async () => {
            expect(readSettings(directories).oai_settings).toMatchObject(snapshot.openai);
            return snapshot;
        });
        const held = start('/hold | /incglobalvar count', [command('hold')]);
        await instance.dispatch('slash.start', held);
        const heldCallback = await until(instance, held.invocationId);
        const args = sourceInput('SavedWithScript', { preset: { temperature: 0.73, extensions: { tavern_helper: { scripts: [{ id: 'incoming', enabled: true, content: 'throw Error("Incoming scripts must not execute")' }] } } } });
        const before = await begin(instance, args), edited = JSON.parse(JSON.stringify(before.args));
        edited[0].preset.temperature = 0.81;
        const beforeAck = await ack(instance, args, before, edited);
        const after = await until(instance, args.invocationId);
        expect(after).toMatchObject({ state: 'callback', kind: 'event', event: 'oai_preset_changed_after', afterPublication: true });
        expect(after.args).toEqual([]);
        expect(after.presetState).toEqual({ ...snapshot, controls: [{ key: 'temperature', value: 0.81 }] });
        expect(readSavedPresetState).toHaveBeenCalledTimes(1);
        expect(readSettings(directories).oai_settings).toMatchObject({ preset_settings_openai: args.name, temp_openai: 0.81 });
        expect(JSON.parse(fs.readFileSync(file(args.name), 'utf8'))).toEqual(args.preset);
        const settings = fs.readFileSync(path.join(root, 'settings.json')), saved = fs.readFileSync(file(args.name));
        expect(await observe(instance, args.invocationId)).toEqual(after);
        expect(await instance.dispatch('presets.mutate', args)).toEqual(after);
        expect(await ack(instance, args, before, edited)).toEqual(beforeAck);
        await expect(ack(instance, held, heldCallback)).rejects.toMatchObject({ code: 'conflict' });
        await expect(instance.dispatch('slash.start', start('/incglobalvar count', [], { invocationId: args.invocationId }))).rejects.toMatchObject({ code: 'conflict' });
        const afterAck = await ack(instance, args, after);
        const changed = await until(instance, args.invocationId);
        expect(changed).toMatchObject({ state: 'callback', kind: 'event', event: 'preset_changed', afterPublication: true });
        expect(changed.args).toEqual([{ apiId: 'openai', name: args.name }]);
        expect(changed.callbackId).not.toBe(after.callbackId);
        expect(await ack(instance, args, after)).toEqual(afterAck);
        expect(await observe(instance, args.invocationId)).toEqual(changed);
        const changedAck = await ack(instance, args, changed), done = await until(instance, args.invocationId);
        expect(done).toMatchObject({ state: 'done', result: true, requiresReview: true });
        expect(await ack(instance, args, changed)).toEqual(changedAck);
        expect(await observe(instance, args.invocationId)).toEqual(done);
        expect(await instance.dispatch('presets.mutate', args)).toEqual(done);
        const restored = service();
        expect(await restored.dispatch('presets.mutate', args)).toEqual(done);
        await expect(restored.dispatch('slash.start', start('/incglobalvar count'))).rejects.toMatchObject({ code: 'conflict' });
        expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(settings);
        expect(fs.readFileSync(file(args.name))).toEqual(saved);
        expect(variables().global.count).toBe(0);
        noPrivateTransport(after, changed, done, ledger());
    });
    test.each(['first-listener', 'second-listener', 'cancel', 'restart'])('saved preset settings survive %s without later events or old-pipeline continuation', async mode => {
        fixture();
        const instance = service(), args = input('load'), held = start('/hold | /incglobalvar count', [command('hold')]);
        await instance.dispatch('slash.start', held);
        const heldCallback = await until(instance, held.invocationId), before = await begin(instance, args);
        await ack(instance, args, before, before.args);
        let callback = await until(instance, args.invocationId);
        expect(callback).toMatchObject({ event: 'oai_preset_changed_after', afterPublication: true });
        if (mode === 'second-listener') {
            await ack(instance, args, callback);
            callback = await until(instance, args.invocationId);
            expect(callback).toMatchObject({ event: 'preset_changed', args: [{ apiId: 'openai', name: 'Source' }], afterPublication: true });
        }
        const saved = fs.readFileSync(path.join(root, 'settings.json'));
        expect(readSettings(directories).oai_settings.preset_settings_openai).toBe('Source');
        let failed;
        if (mode === 'restart') {
            failed = await service().dispatch('presets.mutate', args);
        } else {
            if (mode === 'cancel') {
                await instance.dispatch('slash.cancel', { invocationId: args.invocationId });
                await expect(ack(instance, args, callback)).rejects.toMatchObject({ code: 'conflict' });
            } else {
                const wire = { invocationId: args.invocationId, callbackId: callback.callbackId, error: { message: 'Saved listener failed' }, ...graph(callback) };
                const receipt = await instance.dispatch('slash.ack', wire);
                expect(await instance.dispatch('slash.ack', wire)).toEqual(receipt);
            }
            failed = await until(instance, args.invocationId);
        }
        expect(failed).toMatchObject({ state: 'error', requiresReview: true });
        expect(await service().dispatch('presets.mutate', args)).toEqual(failed);
        await expect(ack(instance, held, heldCallback)).rejects.toMatchObject({ code: 'conflict' });
        expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(saved);
        expect(variables().global.count).toBe(0);
    });
    test('ordinary managed BEFORE listener failure applies settings and delivers both AFTER events before reporting the original fault', async () => {
        fixture();
        const instance = service(), args = input('load'), before = await begin(instance, args), edited = JSON.parse(JSON.stringify(before.args));
        edited[0].preset.temperature = 0.84;
        const wire = { invocationId: args.invocationId, callbackId: before.callbackId, result: edited, error: { message: 'Original BEFORE failure', presetListener: true }, ...graph(before) };
        const receipt = await instance.dispatch('slash.ack', wire);
        const done = await settleSavedPresetCallbacks(instance, args, 'Source');
        expect(done).toMatchObject({ state: 'error', requiresReview: true, error: { message: expect.stringContaining('Original BEFORE failure') } });
        expect(readSettings(directories).oai_settings).toMatchObject({ preset_settings_openai: 'Source', temp_openai: 0.84 });
        expect(await instance.dispatch('slash.ack', wire)).toEqual(receipt);
        expect(await service().dispatch('presets.mutate', args)).toEqual(done);
        expect(variables().global.count).toBe(0);
    });
    function sourceInput(name = 'Source', extras = {}) {
        let expectedRevision = null;
        try { expectedRevision = getPreset(session, 'chat-completion', name).revision; }
        catch (error) { if (error.status !== 404) throw error; }
        return input('save-source', { name, expectedRevision, expectedActiveRevision: activeTavernHelperSourcePreset(session).revision, preset: { temperature: 0.73, extensions: { ordinary: 'updated', plugin: { visible: 'yes' } }, opaque_source: { untouched: true } }, ...extras });
    }
    function deletionInput(selectFallback = true) {
        const catalog = listPresets(session, 'chat-completion');
        return input('delete-source', { kind: 'chat-completion', expectedRevision: catalog.presets.find(row => row.name === 'Source').revision, expectedActiveRevision: catalog.activeRevision,
            catalog: catalog.presets.map(({ name, revision }) => ({ name, revision })), selectFallback, revisions: [] });
    }
    test.each([false, true])('source deletion explicit=%s preserves source selector-versus-settings behavior and never replays', async explicit => {
        fixture({ active: true });
        const args = deletionInput(!explicit), instance = service(), before = fs.readFileSync(path.join(directories.root, 'settings.json'));
        let done = await begin(instance, args);
        if (!explicit) {
            expect(done).toMatchObject({ state: 'callback', event: 'oai_preset_changed_before', args: [{ presetName: 'AlphaFallback', presetNameBefore: 'Source' }] });
            expect(fs.existsSync(file('Source'))).toBe(true);
            expect(readSettings(directories).oai_settings.preset_settings_openai).toBe('Source');
            const edited = JSON.parse(JSON.stringify(done.args)); edited[0].preset.temperature = 0.87;
            await ack(instance, args, done, edited);
            done = await settleSavedPresetCallbacks(instance, args, 'AlphaFallback');
            expect(readSettings(directories).oai_settings).toMatchObject({ preset_settings_openai: 'AlphaFallback', temp_openai: 0.87 });
        } else expect(fs.readFileSync(path.join(directories.root, 'settings.json'))).toEqual(before);
        expect(done).toMatchObject({ state: 'done', result: true, requiresReview: true });
        expect(fs.existsSync(file('Source'))).toBe(false);
        noPrivateTransport(done, ledger());
        fs.writeFileSync(file('Source'), '{"temperature":0.99}');
        expect(await instance.dispatch('presets.mutate', args)).toEqual(done);
        expect(await service().dispatch('presets.mutate', args)).toEqual(done);
        expect(fs.readFileSync(file('Source'), 'utf8')).toBe('{"temperature":0.99}');
    });
    test('source implicit last-preset deletion keeps active settings and requires fresh review', async () => {
        fixture({ active: true, fallback: false });
        const args = deletionInput(), before = fs.readFileSync(path.join(directories.root, 'settings.json'));
        expect(await begin(service(), args)).toMatchObject({ state: 'done', result: true, requiresReview: true });
        expect(fs.existsSync(file('Source'))).toBe(false);
        expect(listPresets(session, 'chat-completion').presets).toEqual([]);
        expect(fs.readFileSync(path.join(directories.root, 'settings.json'))).toEqual(before);
    });
    test.each(['target', 'catalog', 'active'])('source deletion rejects stale %s before effects', async drift => {
        fixture({ active: true });
        const args = deletionInput();
        if (drift === 'active') { const settings = readSettings(directories); settings.oai_settings.temp_openai = 0.95; writeSettings(directories, settings); }
        else fs.writeFileSync(file(drift === 'target' ? 'Source' : 'NewCatalogRow'), '{"temperature":0.94}');
        const before = fs.readFileSync(path.join(directories.root, 'settings.json')), target = fs.readFileSync(file('Source'));
        const done = await begin(service(), args);
        expect(done).toMatchObject({ state: 'error', error: { code: 'conflict' } });
        expect(done).not.toHaveProperty('requiresReview');
        expect(fs.readFileSync(file('Source'))).toEqual(target);
        expect(fs.readFileSync(path.join(directories.root, 'settings.json'))).toEqual(before);
    });
    test('source deletion rechecks its catalog after awaited BEFORE without removing the target', async () => {
        fixture({ active: true });
        const args = deletionInput(), instance = service(), callback = await begin(instance, args);
        expect(callback.state).toBe('callback');
        fs.writeFileSync(file('AlphaFallback'), '{"temperature":0.98}');
        await ack(instance, args, callback, callback.args);
        expect(await until(instance, args.invocationId)).toMatchObject({ state: 'error', error: { code: 'conflict' } });
        expect(fs.existsSync(file('Source'))).toBe(true);
        expect(readSettings(directories).oai_settings.preset_settings_openai).toBe('Source');
    });
    test('source deletion retains a denied fallback and does not grant provider consent through BEFORE', async () => {
        fixture({ active: true });
        const preset = JSON.parse(fs.readFileSync(file('AlphaFallback'), 'utf8'));
        fs.writeFileSync(file('AlphaFallback'), JSON.stringify({ ...preset, custom_url: 'https://unapproved.invalid/v1' }));
        const args = deletionInput(), instance = service(), callback = await begin(instance, args);
        expect(callback.state).toBe('callback');
        await ack(instance, args, callback, callback.args);
        const done = await until(instance, args.invocationId);
        expect(done).toMatchObject({ state: 'error', error: { code: 'unknown' }, requiresReview: true });
        expect(fs.existsSync(file('Source'))).toBe(true);
        expect(readSettings(directories).oai_settings.custom_url).toBe('https://trusted-parent-provider.invalid/v1');
        noPrivateTransport(callback, done, ledger());
    });
    test('source deletion interrupted at BEFORE retains both files and cannot resume execution', async () => {
        fixture({ active: true });
        const args = deletionInput(), instance = service(), callback = await begin(instance, args);
        expect(callback.state).toBe('callback');
        await instance.dispatch('slash.cancel', { invocationId: args.invocationId });
        expect(fs.existsSync(file('Source'))).toBe(true);
        expect(readSettings(directories).oai_settings.preset_settings_openai).toBe('Source');
        await expect(ack(instance, args, callback, callback.args)).rejects.toMatchObject({ code: 'conflict' });
    });
    test.each(['create', 'overwrite', 'same-name'])('source %s saves supplied data once, applies BEFORE edits only to active settings and retires old execution', async mode => {
        fixture({ active: mode === 'same-name' });
        const instance = service(), args = sourceInput(mode === 'create' ? 'CreatedSource' : 'Source');
        const held = start('/hold | /incglobalvar count', [command('hold')]);
        await instance.dispatch('slash.start', held);
        const heldCallback = await until(instance, held.invocationId), callback = await begin(instance, args);
        expect(callback).toMatchObject({ state: 'callback', event: 'oai_preset_changed_before', args: [{ presetName: args.name, preset: { temperature: 0.73 } }] });
        const bytes = fs.readFileSync(file(args.name), 'utf8'), disk = JSON.parse(bytes);
        expect(disk).toMatchObject(args.preset);
        expect(disk).not.toHaveProperty('max_context_unlocked');
        expect(disk).not.toHaveProperty('prompts');
        if (mode !== 'create') expect(disk).toMatchObject({ api_key: 'native-mutation-key', custom_url: 'https://trusted-parent-provider.invalid/v1', custom_include_headers: 'Authorization: Bearer trusted-parent-only-credential', extensions: { plugin: { api_key: 'nested-mutation-key' } } });
        const edited = JSON.parse(JSON.stringify(callback.args)); edited[0].preset.temperature = 0.86;
        await ack(instance, args, callback, edited);
        const done = await settleSavedPresetCallbacks(instance, args, args.name);
        expect(done).toMatchObject({ state: 'done', result: true, requiresReview: true });
        expect(readSettings(directories).oai_settings).toMatchObject({ preset_settings_openai: args.name, temp_openai: 0.86 });
        expect(fs.readFileSync(file(args.name), 'utf8')).toBe(bytes);
        await expect(ack(instance, held, heldCallback)).rejects.toMatchObject({ code: 'conflict' });
        expect(variables().global.count).toBe(0);
        fs.writeFileSync(file(args.name), '{"temperature":0.99}');
        expect(await instance.dispatch('presets.mutate', args)).toEqual(done);
        const restored = service();
        expect(await restored.dispatch('presets.mutate', args)).toEqual(done);
        expect(fs.readFileSync(file(args.name), 'utf8')).toBe('{"temperature":0.99}');
        await expect(restored.dispatch('presets.mutate', { ...args, preset: {} })).rejects.toMatchObject({ code: 'conflict' });
        await expect(restored.dispatch('slash.start', start('/incglobalvar count'))).rejects.toMatchObject({ code: 'conflict' });
        noPrivateTransport(callback, done, ledger());
    });
    test.each(['active', 'file'])('source save rejects stale %s observations before publication without retiring the owner', async changed => {
        fixture();
        const args = sourceInput();
        if (changed === 'active') { const settings = readSettings(directories); settings.oai_settings.temp_openai = 0.99; writeSettings(directories, settings); }
        else fs.writeFileSync(file('Source'), '{"temperature":0.99}');
        const bytes = fs.readFileSync(file('Source')), settings = readSettings(directories), instance = service();
        const failed = await begin(instance, args);
        expect(failed).toMatchObject({ state: 'error', error: { code: 'conflict', retryable: false } });
        expect(failed).not.toHaveProperty('requiresReview');
        expect(fs.readFileSync(file('Source'))).toEqual(bytes);
        expect(readSettings(directories)).toEqual(settings);
        expect(await drive(instance, start('/pass still-approved'))).toMatchObject({ state: 'done', result: { pipe: 'still-approved' } });
    });
    test.each([
        { expectedRevision: undefined }, { expectedRevision: '' }, { expectedRevision: 2 }, { expectedActiveRevision: undefined }, { expectedActiveRevision: '' },
        { preset: null }, { preset: [] }, { preset: { large: 'é'.repeat(524289) } }, { name: 'in_use' }, { content: '{}' }, { select: true },
    ])('source save rejects invalid exact envelope before admission %#', async patch => {
        fixture(); const args = sourceInput('Source', patch), before = ledger(), bytes = fs.readFileSync(file('Source'));
        await expect(service().dispatch('presets.mutate', args)).rejects.toMatchObject({ code: 'validation' });
        expect(ledger()).toEqual(before);
        expect(fs.readFileSync(file('Source'))).toEqual(bytes);
    });
    test.each([{ api_key: 'forbidden' }, { custom_url: 'https://unreviewed.invalid' }, { extensions: { token: 'forbidden' } }, JSON.parse('{"constructor":{}}')])('source save authoritative public validation remains a known prepublication error %#', async preset => {
        fixture(); const instance = service(), args = sourceInput('Source', { preset }), bytes = fs.readFileSync(file('Source')), settings = readSettings(directories);
        const failed = await begin(instance, args);
        expect(failed).toMatchObject({ state: 'error', error: { code: 'validation', retryable: false } });
        expect(failed).not.toHaveProperty('requiresReview');
        expect(fs.readFileSync(file('Source'))).toEqual(bytes);
        expect(readSettings(directories)).toEqual(settings);
        expect(await drive(instance, start('/pass approved'))).toMatchObject({ state: 'done' });
    });
    test.each(['active', 'file'])('source save binds the saved file and original active revision across the awaited reload flush (%s)', async changed => {
        fixture();
        let drifted = false;
        const args = sourceInput('SavedSource'), selected = readSettings(directories).oai_settings.preset_settings_openai;
        const instance = service({ checkPlan() {
            if (!drifted && fs.existsSync(file(args.name))) {
                drifted = true;
                if (changed === 'active') { const settings = readSettings(directories); settings.oai_settings.temp_openai = 0.99; writeSettings(directories, settings); }
                else fs.writeFileSync(file(args.name), '{"temperature":0.99}');
            }
        } });
        const failed = await begin(instance, args);
        expect(failed).toMatchObject({ state: 'error', requiresReview: true, error: { code: 'unknown', retryable: false } });
        expect(fs.existsSync(file(args.name))).toBe(true);
        expect(readSettings(directories).oai_settings.preset_settings_openai).toBe(selected);
        expect(JSON.parse(fs.readFileSync(file(args.name), 'utf8')).temperature).toBe(changed === 'file' ? 0.99 : 0.73);
        noPrivateTransport(failed, ledger());
    });
    test.each(['active', 'file'])('source save retains the published file when %s drifts after BEFORE', async changed => {
        fixture(); const instance = service(), args = sourceInput(), callback = await begin(instance, args), selected = readSettings(directories).oai_settings.preset_settings_openai;
        if (changed === 'active') { const settings = readSettings(directories); settings.oai_settings.temp_openai = 0.99; writeSettings(directories, settings); }
        else fs.writeFileSync(file('Source'), '{"temperature":0.99}');
        const bytes = fs.readFileSync(file('Source'));
        await ack(instance, args, callback, callback.args);
        expect(await until(instance, args.invocationId)).toMatchObject({ state: 'error', requiresReview: true, error: { code: 'unknown' } });
        expect(fs.readFileSync(file('Source'))).toEqual(bytes);
        expect(readSettings(directories).oai_settings.preset_settings_openai).toBe(selected);
    });
    test('source save nested callback saves keep receiver guards, private leaves and revision rebasing', async () => {
        fixture(); const instance = service(), args = sourceInput(), callback = await begin(instance, args), event = callback.args[0];
        const call = { invocationId: args.invocationId, callId: crypto.randomUUID(), method: 'preset.save', target: event.savePreset.id, args: ['Source', { ...event.settings, temp_openai: 0.64 }, false], ...graph(callback) };
        await instance.dispatch('slash.call', call);
        const saved = await until(instance, args.invocationId, call.callId);
        expect(saved).toMatchObject({ state: 'done', result: { name: 'Source' } });
        const edited = JSON.parse(JSON.stringify(callback.args)); edited[0].preset.temperature = 0.88;
        await ack(instance, args, callback, edited, saved);
        const done = await settleSavedPresetCallbacks(instance, args, 'Source');
        expect(done).toMatchObject({ state: 'done', result: true, requiresReview: true });
        expect(readSettings(directories).oai_settings.temp_openai).toBe(0.88);
        expect(JSON.parse(fs.readFileSync(file('Source'), 'utf8'))).toMatchObject({ temperature: 0.64, api_key: 'native-mutation-key', extensions: { plugin: { api_key: 'nested-mutation-key' } } });
        await expect(instance.dispatch('slash.call', { ...call, callId: crypto.randomUUID(), ...graph(done) })).rejects.toMatchObject({ code: 'conflict' });
        noPrivateTransport(callback, saved, done, ledger());
    });
    test.each(['listener', 'connection', 'cancel', 'nested-cancel'])('source save %s failure retains its file and returns unknown without clean replay', async mode => {
        fixture();
        if (mode === 'connection') { const preset = JSON.parse(fs.readFileSync(file('Source'), 'utf8')); preset.custom_url = 'https://unreviewed.invalid/v1'; fs.writeFileSync(file('Source'), JSON.stringify(preset)); }
        const instance = service(), args = sourceInput(), settings = readSettings(directories), callback = await begin(instance, args), bytes = fs.readFileSync(file('Source'));
        if (mode === 'listener') await instance.dispatch('slash.ack', { invocationId: args.invocationId, callbackId: callback.callbackId, error: { message: 'Source listener failed' }, ...graph(callback) });
        else if (mode === 'cancel') await instance.dispatch('slash.cancel', { invocationId: args.invocationId });
        else if (mode === 'nested-cancel') {
            const call = { invocationId: args.invocationId, callId: crypto.randomUUID(), method: 'preset.save', target: callback.args[0].savePreset.id, args: ['NestedSource', { temp_openai: 0.6 }, true], ...graph(callback) };
            await instance.dispatch('slash.call', call);
            const nested = await until(instance, args.invocationId, call.callId);
            expect(nested).toMatchObject({ state: 'callback', event: 'oai_preset_changed_before' });
            await instance.dispatch('slash.cancel', { invocationId: args.invocationId });
            await expect(ack(instance, args, nested, nested.args)).rejects.toMatchObject({ code: 'conflict' });
            expect(fs.existsSync(file('NestedSource'))).toBe(true);
        } else await ack(instance, args, callback, callback.args);
        const failed = await until(instance, args.invocationId);
        expect(failed).toMatchObject({ state: 'error', requiresReview: true, error: { code: 'unknown', retryable: false } });
        expect(fs.readFileSync(file('Source'))).toEqual(bytes);
        if (mode !== 'listener') expect(readSettings(directories)).toEqual(settings);
        expect(await service().dispatch('presets.mutate', args)).toMatchObject({ state: 'error', requiresReview: true, error: { code: 'unknown' } });
        expect(fs.readFileSync(file('Source'))).toEqual(bytes);
        noPrivateTransport(callback, failed, ledger());
    });
    test('source save cancellation during prepublication flush leaves no file or mutation retirement', async () => {
        fixture(); let release, entered;
        const blocked = new Promise(resolve => { release = resolve; }), reached = new Promise(resolve => { entered = resolve; });
        const instance = service({ checkPlan: async () => { entered(); await blocked; } }), args = sourceInput('CancelledSource'), settings = readSettings(directories);
        await instance.dispatch('presets.mutate', args); await reached;
        await instance.dispatch('slash.cancel', { invocationId: args.invocationId }); release();
        const failed = await until(instance, args.invocationId);
        expect(failed).toMatchObject({ state: 'error', error: { code: 'conflict' } });
        expect(failed).not.toHaveProperty('requiresReview');
        expect(fs.existsSync(file(args.name))).toBe(false);
        expect(readSettings(directories)).toEqual(settings);
    });
    test('source-tree drift at the post-save checkpoint stops before callbacks or activation and retains the new script file', async () => {
        fixture();
        const args = sourceInput('ScriptSource', { preset: { temperature: 0.73, extensions: { tavern_helper: { scripts: [{ id: 'incoming', content: 'throw Error("must not execute")', enabled: true }] } } } });
        const settings = readSettings(directories), instance = service({ checkPlan() { if (fs.existsSync(file(args.name))) throw new ApiError(409, 'conflict', 'Reviewed source tree changed', { details: { requiresReview: true } }); } });
        expect(await begin(instance, args)).toMatchObject({ state: 'error', requiresReview: true, error: { code: 'unknown', retryable: false } });
        expect(JSON.parse(fs.readFileSync(file(args.name), 'utf8'))).toEqual(args.preset);
        expect(readSettings(directories)).toEqual(settings);
        expect(variables().global.count).toBe(0);
    });
    test('source save reconstructed pending admission is observation-only and cannot dispatch a second save', async () => {
        fixture(); const instance = service(), args = sourceInput(), callback = await begin(instance, args), bytes = fs.readFileSync(file('Source')), settings = readSettings(directories), restored = service();
        expect(await restored.dispatch('presets.mutate', args)).toMatchObject({ state: 'error', requiresReview: true, error: { code: 'unknown' } });
        await expect(ack(restored, args, callback, callback.args)).rejects.toMatchObject({ code: 'conflict' });
        await expect(restored.dispatch('presets.mutate', sourceInput('NoReplay'))).rejects.toMatchObject({ code: 'conflict' });
        expect(fs.readFileSync(file('Source'))).toEqual(bytes);
        expect(readSettings(directories)).toEqual(settings);
    });
    test('source save storage uncertainty is retained without activation or replay', async () => {
        fixture(); const instance = service(), args = sourceInput('UncertainSource'), settings = readSettings(directories), rename = fs.renameSync;
        let attempts = 0;
        jest.spyOn(fs, 'renameSync').mockImplementation((source, destination) => {
            if (destination === file(args.name)) { attempts++; rename(source, destination); throw Object.assign(Error('Saved file acknowledgement failed'), { code: 'EIO' }); }
            return rename(source, destination);
        });
        expect(await begin(instance, args)).toMatchObject({ state: 'error', requiresReview: true, error: { code: 'unknown' } });
        expect(JSON.parse(fs.readFileSync(file(args.name), 'utf8'))).toEqual(args.preset);
        expect(await service().dispatch('presets.mutate', args)).toMatchObject({ state: 'error', requiresReview: true, error: { code: 'unknown' } });
        expect(attempts).toBe(1);
        expect(readSettings(directories)).toEqual(settings);
    });
    test('source save final receipt failure cannot dispatch the saved operation again', async () => {
        fixture(); const instance = service(), args = sourceInput(), callback = await begin(instance, args), account = sha(JSON.stringify([path.resolve(root), session.handle]));
        const receipt = path.join(root, 'api-v1-tavern-helper-browser', account, 'operations', `${owner.ownerId}.json`), rename = fs.renameSync, bytes = fs.readFileSync(file('Source'));
        const fault = jest.spyOn(fs, 'renameSync').mockImplementation((source, destination) => {
            if (destination === receipt && Object.values(JSON.parse(fs.readFileSync(source, 'utf8')).requests).some(record => record.status === 'done' && record.result?.state === 'done' && record.result.result === true)) throw Object.assign(Error('Source save terminal receipt failed'), { code: 'EIO' });
            return rename(source, destination);
        });
        await ack(instance, args, callback, callback.args);
        await settleSavedPresetCallbacks(instance, args, args.name, undefined, false);
        const failed = await untilReceiptFailure(instance, args.invocationId);
        expect(failed).toMatchObject({ state: 'error', requiresReview: true, error: { code: 'unknown', retryable: false } });
        expect(instance.observeFailure(args.invocationId)).toMatchObject({ state: 'error', requiresReview: true, error: { code: 'unknown' } });
        fault.mockRestore();
        await expect(service().dispatch('presets.mutate', args)).rejects.toMatchObject({ code: 'conflict' });
        expect(fs.readFileSync(file('Source'))).toEqual(bytes);
        noPrivateTransport(failed);
    });
    const rawInput = (extras = {}) => input('import-raw', { name: 'RawImported', content: JSON.stringify({ temperature: 0.73, opaque_native: { future: ['preserved'] } }), ...extras });
    test.each([false, true])('raw import saves native JSON and selects its new or existing name through filtered lifecycle callbacks (replace=%s)', async replace => {
        fixture();
        if (replace) fs.writeFileSync(file('RawImported'), '{"temperature":0.11,"old_public":true}');
        const instance = service(), args = rawInput(), raw = JSON.parse(args.content), callback = await begin(instance, args);
        expect(callback).toMatchObject({ state: 'callback', kind: 'event', event: 'oai_preset_changed_before', args: [{ presetName: 'RawImported', preset: { temperature: 0.73 } }] });
        expect(JSON.parse(fs.readFileSync(file('RawImported'), 'utf8'))).toMatchObject(raw);
        expect(readSettings(directories).oai_settings.preset_settings_openai).not.toBe('RawImported');
        noPrivateTransport(callback);
        const edited = JSON.parse(JSON.stringify(callback.args)); edited[0].preset.temperature = 0.84;
        await ack(instance, args, callback, edited);
        const done = await settleSavedPresetCallbacks(instance, args, 'RawImported');
        expect(done).toMatchObject({ state: 'done', result: true, requiresReview: true });
        expect(readSettings(directories).oai_settings).toMatchObject({ preset_settings_openai: 'RawImported', temp_openai: 0.84 });
        const stored = JSON.parse(fs.readFileSync(file('RawImported'), 'utf8'));
        expect(stored).toMatchObject(raw);
        expect(stored).not.toHaveProperty('settings');
        expect(stored).not.toHaveProperty('old_public');
        fs.writeFileSync(file('RawImported'), '{"temperature":0.99}');
        expect(await instance.dispatch('presets.mutate', args)).toEqual(done);
        expect(await service().dispatch('presets.mutate', args)).toEqual(done);
        expect(fs.readFileSync(file('RawImported'), 'utf8')).toBe('{"temperature":0.99}');
        await expect(instance.dispatch('presets.mutate', { ...args, content: '{}' })).rejects.toMatchObject({ code: 'conflict' });
        noPrivateTransport(done, ledger());
    });
    test.each(['{bad', '[]', '1', 'true', '{"temperature":"invalid"}'])('malformed native raw JSON produces a known false without saving or selecting (%p)', async content => {
        fixture();
        const settings = readSettings(directories), instance = service(), done = await begin(instance, rawInput({ content }));
        expect(done).toMatchObject({ state: 'done', result: false });
        expect(done).not.toHaveProperty('requiresReview');
        expect(fs.existsSync(file('RawImported'))).toBe(false);
        expect(readSettings(directories)).toEqual(settings);
        const missing = await begin(instance, input('load', { name: 'Missing' }));
        expect(missing).toMatchObject({ state: 'done', result: false });
        expect(missing).not.toHaveProperty('requiresReview');
    });
    test.each([
        { content: undefined }, { content: null }, { content: {} }, { content: 'é'.repeat(524289) },
        { content: '😀'.repeat(262145) }, { newName: 'Forbidden' }, { command: '/echo forbidden' },
    ])('raw import rejects non-protocol fields and oversized UTF-8 before admission (case %#)', async patch => {
        fixture();
        const instance = service(), before = ledger();
        await expect(instance.dispatch('presets.mutate', rawInput(patch))).rejects.toMatchObject({ code: 'validation' });
        expect(ledger()).toEqual(before);
        expect(fs.existsSync(file('RawImported'))).toBe(false);
    });
    test.each(['cancel', 'dispose'])('raw import %s after saving but before selection stays unknown/review and never replays', async mode => {
        fixture();
        const instance = service(), args = rawInput(), selected = readSettings(directories).oai_settings.preset_settings_openai;
        const callback = await begin(instance, args), bytes = fs.readFileSync(file('RawImported'), 'utf8');
        if (mode === 'cancel') await instance.dispatch('slash.cancel', { invocationId: args.invocationId }); else instance.dispose();
        await expect(ack(instance, args, callback, callback.args)).rejects.toMatchObject({ code: 'conflict' });
        const failed = await until(instance, args.invocationId);
        expect(failed).toMatchObject({ state: 'error', requiresReview: true, error: { code: 'unknown', retryable: false } });
        expect(await service().dispatch('presets.mutate', args)).toMatchObject({ state: 'error', requiresReview: true, error: { code: 'unknown', retryable: false } });
        expect(fs.readFileSync(file('RawImported'), 'utf8')).toBe(bytes);
        expect(readSettings(directories).oai_settings.preset_settings_openai).toBe(selected);
    });
    test('reconstructed pending raw import returns unknown and fences fresh operations without selecting or replaying storage', async () => {
        fixture();
        const first = service(), args = rawInput(), callback = await begin(first, args), bytes = fs.readFileSync(file('RawImported'), 'utf8');
        const selected = readSettings(directories).oai_settings.preset_settings_openai, second = service();
        expect(await second.dispatch('presets.mutate', args)).toMatchObject({ state: 'error', requiresReview: true, error: { code: 'unknown' } });
        await expect(ack(second, args, callback, callback.args)).rejects.toMatchObject({ code: 'conflict' });
        await expect(second.dispatch('presets.mutate', rawInput({ name: 'DoNotReplay' }))).rejects.toMatchObject({ code: 'conflict' });
        first.dispose();
        expect(fs.readFileSync(file('RawImported'), 'utf8')).toBe(bytes);
        expect(readSettings(directories).oai_settings.preset_settings_openai).toBe(selected);
    });
    test('raw import listener failure after native save returns unknown/review rather than source false', async () => {
        fixture();
        const instance = service(), args = rawInput(), selected = readSettings(directories).oai_settings.preset_settings_openai;
        const callback = await begin(instance, args), bytes = fs.readFileSync(file('RawImported'), 'utf8');
        await instance.dispatch('slash.ack', { invocationId: args.invocationId, callbackId: callback.callbackId, error: { message: 'source BEFORE listener failed' }, ...graph(callback) });
        const failed = await until(instance, args.invocationId);
        expect(failed).toMatchObject({ state: 'error', requiresReview: true, error: { code: 'unknown', retryable: false } });
        expect(readSettings(directories).oai_settings.preset_settings_openai).toBe(selected);
        expect(await service().dispatch('presets.mutate', args)).toEqual(failed);
        expect(fs.readFileSync(file('RawImported'), 'utf8')).toBe(bytes);
    });
    test('completed raw selection retires another pending caller before its pipeline can write', async () => {
        fixture();
        const instance = service(), held = start('/hold | /incglobalvar count', [command('hold')]);
        await instance.dispatch('slash.start', held);
        const heldCallback = await until(instance, held.invocationId), args = rawInput(), before = await begin(instance, args);
        await ack(instance, args, before, before.args);
        expect(await settleSavedPresetCallbacks(instance, args, 'RawImported')).toMatchObject({ state: 'done', result: true, requiresReview: true });
        await expect(ack(instance, held, heldCallback, 'late')).rejects.toMatchObject({ code: 'conflict' });
        expect(await until(instance, held.invocationId)).toMatchObject({ state: 'error', requiresReview: true });
        expect(variables().global.count).toBe(0);
    });
    test.each(['cancel', 'dispose', 'drift'])('raw import suspended preflight %s cannot create a native file or select it', async mode => {
        fixture();
        let release, entered, calls = 0;
        const blocked = new Promise(resolve => { release = resolve; }), reached = new Promise(resolve => { entered = resolve; });
        const instance = service({ checkPlan: async () => { if (++calls === 1) { entered(); await blocked; } if (mode === 'drift') throw new ApiError(409, 'conflict', 'Exact source plan changed', { details: { requiresReview: true } }); } });
        const args = rawInput(), selected = readSettings(directories).oai_settings.preset_settings_openai;
        await instance.dispatch('presets.mutate', args);
        await reached;
        if (mode === 'cancel') await instance.dispatch('slash.cancel', { invocationId: args.invocationId }); else if (mode === 'dispose') instance.dispose();
        release();
        expect(await until(instance, args.invocationId)).toMatchObject({ state: 'error', error: { code: 'conflict' } });
        expect(fs.existsSync(file('RawImported'))).toBe(false);
        expect(readSettings(directories).oai_settings.preset_settings_openai).toBe(selected);
    });
    test('loads through the native BEFORE callback, applies public edits, and retains private settings', async () => {
        const bytes = fixture(), args = input('load');
        const configured = service();
        const callback = await begin(configured, args);
        expect(callback).toMatchObject({ state: 'callback', kind: 'event', event: 'oai_preset_changed_before', args: [{ presetName: 'Source', preset: { temperature: 0.5, extensions: { plugin: { visible: 'yes' } } } }] });
        expect(callback.args[0].preset).not.toHaveProperty('custom_url');
        noPrivateTransport(callback);
        const edited = JSON.parse(JSON.stringify(callback.args)); edited[0].preset.temperature = 0.85;
        await ack(configured, args, callback, edited);
        const done = await settleSavedPresetCallbacks(configured, args, 'Source');
        expect(done).toMatchObject({ state: 'done', result: true, requiresReview: true });
        expect(readSettings(directories).oai_settings).toMatchObject({ preset_settings_openai: 'Source', temp_openai: 0.85, custom_url: 'https://trusted-parent-provider.invalid/v1' });
        expect(readSettings(directories).oai_settings.custom_include_headers).toContain('trusted-parent-only-credential');
        expect(fs.readFileSync(path.join(directories.openAI_Settings, 'Source.json'), 'utf8')).toBe(bytes);
        noPrivateTransport(callback, done, ledger());
    });
    test('missing load returns false after the ordinary plan check without retiring approval', async () => {
        fixture();
        const selected = readSettings(directories).oai_settings.preset_settings_openai;
        const done = await begin(service(), input('load', { name: 'Missing' }));
        expect(done).toMatchObject({ state: 'done', result: false });
        expect(done).not.toHaveProperty('requiresReview');
        expect(readSettings(directories).oai_settings.preset_settings_openai).toBe(selected);
    });
    test('load refuses a filtered provider change and a stale preset revision before activation', async () => {
        const bytes = fixture(), presetFile = path.join(directories.openAI_Settings, 'Source.json');
        const selected = readSettings(directories).oai_settings.preset_settings_openai;
        const privatePreset = JSON.parse(bytes); privatePreset.custom_url = 'https://unreviewed-private.invalid/v1';
        fs.writeFileSync(presetFile, JSON.stringify(privatePreset));
        let callback, instance = service(), args = input('load');
        callback = await begin(instance, args);
        await ack(instance, args, callback, callback.args);
        const denied = await until(instance, args.invocationId);
        expect(denied).toMatchObject({ state: 'error', error: { code: 'confirmation_required', retryable: false } });
        expect(denied).not.toHaveProperty('requiresReview');
        expect(readSettings(directories).oai_settings.preset_settings_openai).toBe(selected);
        expect(readSettings(directories).oai_settings.custom_url).toBe('https://trusted-parent-provider.invalid/v1');
        noPrivateTransport(callback, denied, ledger());

        fs.writeFileSync(presetFile, bytes);
        instance = service(); args = input('load'); callback = await begin(instance, args);
        const changed = JSON.parse(bytes); changed.temperature = 0.99; fs.writeFileSync(presetFile, JSON.stringify(changed));
        await ack(instance, args, callback, callback.args);
        expect(await until(instance, args.invocationId)).toMatchObject({ state: 'error' });
        expect(readSettings(directories).oai_settings.preset_settings_openai).toBe(selected);
    });
    test('load callback cancellation and reconstructed pending admission cannot activate or replay', async () => {
        const bytes = fixture(), first = service(), args = input('load'), callback = await begin(first, args);
        const selected = readSettings(directories).oai_settings.preset_settings_openai;
        await first.dispatch('slash.cancel', { invocationId: args.invocationId });
        await expect(ack(first, args, callback, callback.args)).rejects.toMatchObject({ code: 'conflict' });
        expect(await until(first, args.invocationId)).toMatchObject({ state: 'error', error: { code: 'conflict', retryable: false } });
        expect(readSettings(directories).oai_settings.preset_settings_openai).toBe(selected);
        expect(fs.readFileSync(path.join(directories.openAI_Settings, 'Source.json'), 'utf8')).toBe(bytes);

        const secondArgs = input('load'), pending = await begin(first, secondArgs), reconstructed = service();
        expect(pending.state).toBe('callback');
        expect(await reconstructed.dispatch('presets.mutate', secondArgs)).toMatchObject({ state: 'error', error: { code: 'unknown', retryable: false } });
        await expect(ack(reconstructed, secondArgs, pending, pending.args)).rejects.toMatchObject({ code: 'conflict' });
        expect(readSettings(directories).oai_settings.preset_settings_openai).toBe(selected);
    });
    test.each(['delete', 'rename'])('retires an inactive %s without executing DSL and retains private data in its normalized copy', async action => {
        fixture();
        const settings = fs.readFileSync(path.join(directories.root, 'settings.json'), 'utf8');
        const checkPlan = jest.fn(() => { if (!fs.existsSync(file('Source'))) throw Error('The intentionally retired source plan changed.'); });
        const instance = service({ checkPlan }), args = input(action);
        const done = await begin(instance, args);
        expect(done).toMatchObject({ state: 'done', result: true, requiresReview: true, revision: 0, scopes: [], closures: [] });
        expect(fs.existsSync(file('Source'))).toBe(false);
        if (action === 'rename') expectNormalizedRenameCopy();
        expect(fs.readFileSync(path.join(directories.root, 'settings.json'), 'utf8')).toBe(settings);
        expect(variables().global.count).toBe(0);
        noPrivateTransport(done, ledger());
    });
    test.each(['delete', 'rename'])('active %s prepares the native first fallback with filtered BEFORE edits only', async action => {
        fixture({ active: true });
        const instance = service(), args = input(action);
        const callback = await begin(instance, args);
        expect(callback).toMatchObject({ state: 'callback', kind: 'event', event: 'oai_preset_changed_before', args: [{ presetName: 'AlphaFallback', presetNameBefore: 'Source', preset: { temperature: 0.6, extensions: { plugin: { visible: 'yes' } } } }] });
        expect(callback.args[0].preset).not.toHaveProperty('custom_url');
        expect(callback.args[0].savePreset).toMatchObject({ [marker]: 'function', method: 'preset.save', context: callback.callbackId });
        const edited = JSON.parse(JSON.stringify(callback.args)); edited[0].preset.temperature = 0.85;
        await ack(instance, args, callback, edited);
        const done = await settleSavedPresetCallbacks(instance, args, 'AlphaFallback');
        expect(done).toMatchObject({ state: 'done', result: true, requiresReview: true });
        expect(readSettings(directories).oai_settings).toMatchObject({ preset_settings_openai: 'AlphaFallback', temp_openai: 0.85, custom_url: 'https://trusted-parent-provider.invalid/v1' });
        expect(fs.existsSync(file('Source'))).toBe(false);
        if (action === 'rename') expectNormalizedRenameCopy();
        noPrivateTransport(callback, done, ledger());
    });
    test('renames the only active source through its new-name fallback with normalized public data and private leaves', async () => {
        fixture({ active: true, fallback: false });
        const instance = service(), args = input('rename');
        const callback = await begin(instance, args);
        expect(callback.args[0].presetName).toBe('Renamed');
        await ack(instance, args, callback, callback.args);
        const receipt = await settleSavedPresetCallbacks(instance, args, 'Renamed');
        expect(receipt).toMatchObject({ state: 'done', result: true, requiresReview: true });
        expectNormalizedRenameCopy();
        expect(readSettings(directories).oai_settings.preset_settings_openai).toBe('Renamed');
    });
    test('hides a deleted built-in for this native account without removing its shared file', async () => {
        fixture({ active: true });
        fs.unlinkSync(path.join(directories.openAI_Settings, '.headless-hidden-presets'));
        const builtin = listPresets(session, 'chat-completion').presets.find(item => item.origin === 'builtin' && item.name !== listPresets(session, 'chat-completion').activeName);
        expect(builtin).toBeDefined();
        const shared = path.join(serverDirectory, 'default/content/presets/openai', `${builtin.name}.json`), bytes = fs.readFileSync(shared);
        const done = await begin(service(), input('delete', { name: builtin.name }));
        expect(done).toMatchObject({ state: 'done', result: true, requiresReview: true });
        expect(listPresets(session, 'chat-completion').presets.some(item => item.name === builtin.name)).toBe(false);
        expect(fs.readFileSync(shared)).toEqual(bytes);
    });
    test('activation followed by failed source removal remains an uncertain review-needed mutation', async () => {
        const bytes = fixture({ active: true }), instance = service(), args = input('rename'), callback = await begin(instance, args), unlink = fs.unlinkSync;
        let sourceRemovalAttempts = 0;
        const fault = jest.spyOn(fs, 'unlinkSync').mockImplementation(target => {
            if (target === file('Source')) { sourceRemovalAttempts++; throw Object.assign(Error('Source removal failed after activation'), { code: 'EIO' }); }
            return unlink(target);
        });
        await ack(instance, args, callback, callback.args);
        const failed = await settleSavedPresetCallbacks(instance, args, 'AlphaFallback');
        expect(failed).toMatchObject({ state: 'error', requiresReview: true, error: { code: 'unknown', requiresReview: true, retryable: false } });
        expect(readSettings(directories).oai_settings.preset_settings_openai).toBe('AlphaFallback');
        expect(fs.readFileSync(file('Source'), 'utf8')).toBe(bytes);
        expectNormalizedRenameCopy();
        expect(sourceRemovalAttempts).toBe(1);
        expect(await service().dispatch('presets.mutate', args)).toMatchObject({ state: 'error', requiresReview: true, error: { code: 'unknown' } });
        expect(sourceRemovalAttempts).toBe(1);
        fault.mockRestore();
    });
    test.each(['Source', 'AlphaFallback'])('rename to occupied destination %s still deletes the original', async newName => {
        fixture();
        const destination = fs.readFileSync(file('AlphaFallback'), 'utf8');
        const done = await begin(service(), input('rename', { newName }));
        expect(done).toMatchObject({ state: 'done', result: true, requiresReview: true });
        expect(fs.existsSync(file('Source'))).toBe(false);
        expect(fs.readFileSync(file('AlphaFallback'), 'utf8')).toBe(destination);
        expect(fs.existsSync(file('Renamed'))).toBe(false);
    });
    test('missing source returns false, performs the normal final plan check, and does not request retirement', async () => {
        fixture();
        const checkPlan = jest.fn(), instance = service({ checkPlan });
        const done = await begin(instance, input('delete', { name: 'Missing' }));
        expect(done).toMatchObject({ state: 'done', result: false });
        expect(done).not.toHaveProperty('requiresReview');
        expect(checkPlan).toHaveBeenCalledTimes(2);
        expect(fs.existsSync(file('Source'))).toBe(true);
    });
    test.each([
        { action: 'replace' }, { action: 'delete', newName: 'Forbidden' }, { action: 'load', newName: 'Forbidden' }, { action: 'rename', newName: undefined },
        { name: '' }, { name: ' Source' }, { name: '../Source' }, { newName: 'bad/name', action: 'rename' },
        { invocationId: 'not-a-uuid' }, { name: 'x'.repeat(201) }, { extra: true },
    ])('validates the exact mutation shape before durable admission: %j', async patch => {
        fixture();
        const instance = service(), before = ledger();
        await expect(instance.dispatch('presets.mutate', input('delete', patch))).rejects.toMatchObject({ code: 'validation' });
        expect(ledger()).toEqual(before);
        expect(fs.existsSync(file('Source'))).toBe(true);
    });
    test.each(['stale', 'cancelled'])('%s callback cannot activate or delete the source', async mode => {
        const bytes = fixture({ active: true }), beforeSettings = readSettings(directories), instance = service(), args = input();
        const callback = await begin(instance, args);
        if (mode === 'cancelled') await instance.dispatch('slash.cancel', { invocationId: args.invocationId });
        await expect(instance.dispatch('slash.ack', { invocationId: args.invocationId, callbackId: callback.callbackId, result: callback.args, ...graph(callback), ...(mode === 'stale' ? { revision: callback.revision + 1 } : {}) })).rejects.toMatchObject({ code: 'conflict' });
        expect(await until(instance, args.invocationId)).toMatchObject({ state: 'error' });
        expect(fs.readFileSync(file('Source'), 'utf8')).toBe(bytes);
        expect(readSettings(directories)).toEqual(beforeSettings);
    });
    test('aborting inside a nested save BEFORE callback prevents its activation and the outer identity write', async () => {
        const bytes = fixture({ active: true }), instance = service(), args = input('rename'), callback = await begin(instance, args);
        const settings = readSettings(directories);
        const call = { invocationId: args.invocationId, callId: crypto.randomUUID(), method: 'preset.save', target: callback.args[0].savePreset.id, args: ['Saved', { temp_openai: 0.8 }, true], ...graph(callback) };
        await instance.dispatch('slash.call', call);
        const nested = await until(instance, args.invocationId, call.callId);
        expect(nested.state).toBe('callback');
        await instance.dispatch('slash.cancel', { invocationId: args.invocationId });
        await expect(ack(instance, args, nested, nested.args)).rejects.toMatchObject({ code: 'conflict' });
        const failed = await until(instance, args.invocationId, call.callId);
        expect(failed).toMatchObject({ state: 'error', requiresReview: true, error: { code: 'unknown', requiresReview: true } });
        expect(fs.existsSync(file('Saved'))).toBe(true);
        expect(fs.readFileSync(file('Source'), 'utf8')).toBe(bytes);
        expect(fs.existsSync(file('Renamed'))).toBe(false);
        expect(readSettings(directories)).toEqual(settings);
    });
    test('cancellation after a native identity write cannot publish a clean success', async () => {
        fixture();
        const abort = new AbortController(), instance = service({ signal: abort.signal, assertActive() {
            assertBrowserExecutionOwner(session, identity, 'data');
            if (!fs.existsSync(file('Source'))) { abort.abort(); throw new ApiError(409, 'conflict', 'Owner cancelled after native identity write.'); }
        } });
        const failed = await begin(instance, input('rename'));
        expect(failed).toMatchObject({ state: 'error', requiresReview: true, error: { code: 'unknown', requiresReview: true, retryable: false } });
        expect(fs.existsSync(file('Source'))).toBe(false);
        expect(fs.existsSync(file('Renamed'))).toBe(true);
    });
    test.each(['source', 'fallback', 'active', 'catalog'])('native CAS rejects a competing %s revision after BEFORE', async change => {
        fixture({ active: true });
        const instance = service(), args = input('rename'), callback = await begin(instance, args);
        if (change === 'source' || change === 'fallback') {
            const target = change === 'source' ? 'Source' : 'AlphaFallback';
            const preset = JSON.parse(fs.readFileSync(file(target), 'utf8'));
            fs.writeFileSync(file(target), JSON.stringify({ ...preset, temperature: 0.99 }));
        } else if (change === 'active') {
            const settings = readSettings(directories); settings.oai_settings.temp_openai = 0.99; writeSettings(directories, settings);
        } else fs.writeFileSync(file('Another'), '{}');
        const source = fs.readFileSync(file('Source'), 'utf8');
        await ack(instance, args, callback, callback.args);
        expect(await until(instance, args.invocationId)).toMatchObject({ state: 'error' });
        expect(fs.readFileSync(file('Source'), 'utf8')).toBe(source);
        expect(fs.existsSync(file('Renamed'))).toBe(false);
        expect(readSettings(directories).oai_settings.preset_settings_openai).toBe('Source');
    });
    test('a filtered fallback callback never authorizes a connection change', async () => {
        const bytes = fixture({ active: true }), fallback = JSON.parse(fs.readFileSync(file('AlphaFallback'), 'utf8'));
        fs.writeFileSync(file('AlphaFallback'), JSON.stringify({ ...fallback, custom_url: 'https://unreviewed.invalid/v1' }));
        const instance = service(), args = input('rename'), callback = await begin(instance, args);
        await ack(instance, args, callback, callback.args);
        const failed = await until(instance, args.invocationId);
        expect(failed).toMatchObject({ state: 'error', error: { code: 'confirmation_required', retryable: false } });
        expect(fs.readFileSync(file('Source'), 'utf8')).toBe(bytes);
        expect(fs.existsSync(file('Renamed'))).toBe(false);
        expect(readSettings(directories).oai_settings.custom_url).toBe('https://trusted-parent-provider.invalid/v1');
        noPrivateTransport(callback, failed, ledger());
    });
    test('nested callback-bound save rebases public fallback edits while retaining private fields', async () => {
        fixture({ active: true });
        const instance = service(), args = input(), callback = await begin(instance, args), event = callback.args[0];
        const call = { invocationId: args.invocationId, callId: crypto.randomUUID(), method: 'preset.save', target: event.savePreset.id, args: ['AlphaFallback', { ...event.settings, temp_openai: 0.7 }, false], ...graph(callback) };
        await instance.dispatch('slash.call', call);
        const saved = await until(instance, args.invocationId, call.callId);
        expect(saved).toMatchObject({ state: 'done' });
        const edited = JSON.parse(JSON.stringify(callback.args)); edited[0].preset.temperature = 0.9;
        await ack(instance, args, callback, edited, saved);
        expect(await settleSavedPresetCallbacks(instance, args, 'AlphaFallback')).toMatchObject({ state: 'done', result: true, requiresReview: true });
        expect(readSettings(directories).oai_settings.temp_openai).toBe(0.9);
        const disk = JSON.parse(fs.readFileSync(file('AlphaFallback'), 'utf8'));
        expect(disk).toMatchObject({ temperature: 0.7, api_key: 'native-mutation-key', custom_url: 'https://trusted-parent-provider.invalid/v1', extensions: { plugin: { api_key: 'nested-mutation-key' } } });
        noPrivateTransport(callback, saved, ledger());
    });
    test('nested save activation followed by an outer failure is an explicit review-needed error', async () => {
        const bytes = fixture({ active: true }), instance = service(), args = input('rename'), callback = await begin(instance, args);
        const call = { invocationId: args.invocationId, callId: crypto.randomUUID(), method: 'preset.save', target: callback.args[0].savePreset.id, args: ['Saved', { temp_openai: 0.8 }, true], ...graph(callback) };
        await instance.dispatch('slash.call', call);
        const nested = await until(instance, args.invocationId, call.callId);
        expect(nested).toMatchObject({ state: 'callback', event: 'oai_preset_changed_before', args: [{ presetName: 'Saved' }] });
        await ack(instance, args, nested, nested.args);
        const saved = await settleSavedPresetCallbacks(instance, args, 'Saved', call.callId);
        expect(saved).toMatchObject({ state: 'done' });
        expect(readSettings(directories).oai_settings.preset_settings_openai).toBe('Saved');
        await ack(instance, args, callback, callback.args, saved);
        expect(await until(instance, args.invocationId)).toMatchObject({ state: 'error', requiresReview: true, error: { requiresReview: true, retryable: false } });
        expect(fs.readFileSync(file('Source'), 'utf8')).toBe(bytes);
        expect(fs.existsSync(file('Renamed'))).toBe(false);
    });
    test('duplicates observe the same receipt and conflict with Slash starts or another mutation payload', async () => {
        fixture();
        const instance = service(), slash = start('/pass held');
        await drive(instance, slash);
        const args = input('rename'), done = await begin(instance, args);
        fs.writeFileSync(file('Source'), '{"temperature":0.99}');
        expect(await instance.dispatch('presets.mutate', { ...args })).toEqual(done);
        expect(await service().dispatch('presets.mutate', args)).toEqual(done);
        await expect(instance.dispatch('presets.mutate', { ...args, newName: 'Other' })).rejects.toMatchObject({ code: 'conflict' });
        await expect(instance.dispatch('slash.start', start('/incglobalvar count', [], { invocationId: args.invocationId }))).rejects.toMatchObject({ code: 'conflict' });
        expect(fs.readFileSync(file('Source'), 'utf8')).toBe('{"temperature":0.99}');
        expect(variables().global.count).toBe(0);
        await expect(instance.dispatch('presets.mutate', input('delete', { invocationId: slash.invocationId }))).rejects.toMatchObject({ code: 'conflict' });
    });
    test('recreated service cannot replay a pending admission or acknowledge its old callback', async () => {
        const bytes = fixture({ active: true }), first = service(), args = input('rename'), callback = await begin(first, args), second = service();
        expect(await second.dispatch('presets.mutate', args)).toMatchObject({ state: 'error', error: { code: 'unknown', retryable: false } });
        await expect(ack(second, args, callback, callback.args)).rejects.toMatchObject({ code: 'conflict' });
        expect(fs.readFileSync(file('Source'), 'utf8')).toBe(bytes);
        expect(fs.existsSync(file('Renamed'))).toBe(false);
    });
    test('final receipt publication failure preserves unknown and review-needed without replay', async () => {
        fixture();
        const instance = service(), args = input('rename'), account = sha(JSON.stringify([path.resolve(root), session.handle]));
        const receipt = path.join(root, 'api-v1-tavern-helper-browser', account, 'operations', `${owner.ownerId}.json`), rename = fs.renameSync;
        const fault = jest.spyOn(fs, 'renameSync').mockImplementation((source, destination) => {
            if (destination === receipt && fs.existsSync(file('Renamed'))) throw Object.assign(Error('Mutation terminal receipt failed'), { code: 'EIO' });
            return rename(source, destination);
        });
        await instance.dispatch('presets.mutate', args);
        const failed = await untilReceiptFailure(instance, args.invocationId);
        expect(failed).toMatchObject({ state: 'error', requiresReview: true, error: { code: 'unknown', requiresReview: true, retryable: false } });
        expect(fs.existsSync(file('Source'))).toBe(false);
        expect(fs.existsSync(file('Renamed'))).toBe(true);
        expect(instance.observeFailure(args.invocationId)).toMatchObject({ state: 'error', requiresReview: true, error: { code: 'unknown', requiresReview: true } });
        await expect(observe(instance, args.invocationId)).rejects.toMatchObject({ code: 'conflict' });
        fault.mockRestore();
        await expect(service().dispatch('presets.mutate', args)).rejects.toMatchObject({ code: 'conflict' });
        noPrivateTransport(failed);
    });
});

describe('owner-bound source system messages', () => {
    const input = (text = '<h3>Literal {{setglobalvar::never::yes}}</h3>') => ({ invocationId: crypto.randomUUID(), text });
    async function begin(instance, args) {
        await instance.dispatch('messages.system', args);
        return until(instance, args.invocationId);
    }
    const systemRow = text => ({ name: 'SillyTavern System', force_avatar: 'img/five.png', is_user: false, is_system: true,
        send_date: expect.any(String), mes: text || 'Generic system message. User `text` parameter to override the contents', extra: { swipeable: false, type: 'generic' } });
    test.each(['<h3>Literal {{setglobalvar::never::yes}}</h3>', ''])('appends source generic output once, preserves state and retires before further commands (%p)', async text => {
        const args = input(text), instance = service(), settings = fs.readFileSync(path.join(root, 'settings.json'));
        const done = await begin(instance, args);
        expect(done).toMatchObject({ state: 'done', result: '', requiresReview: true });
        expect(readChat(chatFile)).toEqual([...initial, systemRow(text)]);
        expect(Number.isFinite(Date.parse(readChat(chatFile).at(-1).send_date))).toBe(true);
        expect(await instance.dispatch('messages.system', args)).toEqual(done);
        expect(await service().dispatch('messages.system', args)).toEqual(done);
        expect(readChat(chatFile)).toEqual([...initial, systemRow(text)]);
        await expect(instance.dispatch('slash.start', start('/incglobalvar count'))).rejects.toMatchObject({ code: 'conflict', details: { requiresReview: true } });
        await expect(instance.dispatch('messages.system', input('late'))).rejects.toMatchObject({ code: 'conflict' });
        expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(settings);
        expect(variables().global).toEqual({ count: 0 });
    });
    test.each([false, true])('preserves opaque group rows and headerPresent=%s', async headerPresent => {
        saveGroup(session, { groupId: 'System', group: { name: 'System', members: [], chats: ['shared'], chat_id: 'shared' } });
        const file = path.join(directories.groupChats, 'shared.jsonl'), selected = { groupId: 'System', chatId: 'shared' };
        const message = { name: 'Historical', mes: 'First', opaque: { keep: true }, swipes: ['First', 'Other'] };
        const header = { chat_metadata: {}, opaque: { header: true } }, rows = headerPresent ? [header, message] : [message];
        fs.writeFileSync(file, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
        stopBrowserExecution(session, { ownerId: owner.ownerId, executionId: owner.executionId, realmDestroyed: true });
        grant(['dom', 'data'], selected, file);
        const args = input(), result = await begin(service({ selection: selected }), args);
        expect(result).toMatchObject({ state: 'done', requiresReview: true });
        expect(readChat(file)).toEqual([...rows, systemRow(args.text)]);
    });
    test.each(['slash.start', 'presets.mutate', 'reasoning.mutate'])('cannot reuse an invocation admitted by %s', async operation => {
        const instance = service(), args = operation === 'slash.start' ? start('/pass ready') : { invocationId: crypto.randomUUID(),
            ...(operation === 'presets.mutate' ? { action: 'delete', name: 'Missing' } : { action: 'set', at: -1, value: '' }) };
        await instance.dispatch(operation, args); await until(instance, args.invocationId);
        const before = fs.readFileSync(chatFile);
        await expect(instance.dispatch('messages.system', { ...input(), invocationId: args.invocationId })).rejects.toMatchObject({ code: 'conflict' });
        expect(fs.readFileSync(chatFile)).toEqual(before);
    });
    test.each([{ text: null }, { text: 'x'.repeat(262145) }, { text: 'a\0b' }, { invocationId: 'invalid' }, { text: '', action: 'set' }])('rejects invalid system message input before publication (%#)', async fields => {
        const before = fs.readFileSync(chatFile), instance = service();
        await expect(instance.dispatch('messages.system', { ...input(), ...fields })).rejects.toMatchObject({ code: 'validation' });
        expect(fs.readFileSync(chatFile)).toEqual(before);
    });
    test.each(['cancel', 'dispose', 'drift'])('does not publish after a suspended preflight %s', async action => {
        let enter, release;
        const entered = new Promise(resolve => { enter = resolve; }), blocked = new Promise(resolve => { release = resolve; });
        const before = fs.readFileSync(chatFile);
        const instance = service({ checkPlan: async () => {
            enter(); await blocked;
            if (!fs.readFileSync(chatFile).equals(before)) throw new ApiError(409, 'conflict', 'Transcript changed.', { details: { requiresReview: true } });
        } }), args = input();
        await instance.dispatch('messages.system', args); await entered;
        if (action === 'cancel') await instance.dispatch('slash.cancel', { invocationId: args.invocationId });
        else if (action === 'dispose') instance.dispose();
        else writeChat(chatFile, [...initial, { name: 'Owner', is_user: true, mes: 'Newer row' }]);
        const expected = action === 'drift' ? fs.readFileSync(chatFile) : before;
        release();
        await new Promise(setImmediate);
        expect(fs.readFileSync(chatFile)).toEqual(expected);
    });
});

describe('owner-bound source manual messages', () => {
    test.each(['missing grant', 'assistant', 'duplicate URL', 'extra field', 'empty', 'oversize', 'external media'])('refuses %s manual attachments before publication', async mode => {
        const item = { url: '/users/files/item.txt', name: 'item.txt', size: 8, created: 1 };
        const attachments = { files: [item], media: [] };
        if (mode === 'duplicate URL') attachments.files.push(item);
        if (mode === 'extra field') item.text = 'forged content';
        if (mode === 'empty') attachments.files = [];
        if (mode === 'oversize') item.size = 4 * 1024 * 1024 + 1;
        if (mode === 'external media') attachments.media.push({ url: 'https://invalid.example/test.png', title: 'x', type: 'image', source: 'upload' });
        const args = { invocationId: crypto.randomUUID(), text: '{{incglobalvar::count}}', options: {}, attachments };
        await expect(service().dispatch(mode === 'assistant' ? 'messages.assistant' : 'messages.user', args)).rejects.toMatchObject({ code: mode === 'missing grant' ? 'confirmation_required' : 'validation' });
        expect(readChat(chatFile)).toEqual(initial);
        expect(variables().global.count).toBe(0);
    });
    test.each(['ok', 'changed'])('links only exact manual uploads to the saved user row (%s)', async mode => {
        const file = { url: '/users/files/item.txt', name: 'original.txt', size: 8, created: 1 };
        fs.writeFileSync(path.join(directories.files, 'item.txt'), mode === 'ok' ? 'original' : 'replaced');
        const takeManualUploads = jest.fn(() => [{ digest: sha('original'), bytes: 8 }]);
        const instance = service({ takeManualUploads });
        const args = { invocationId: crypto.randomUUID(), text: 'File', options: {}, attachments: { files: [file], media: [] } };
        await instance.dispatch('messages.user', args);
        const result = await until(instance, args.invocationId);
        if (mode === 'changed') {
            expect(result).toMatchObject({ state: 'error', error: { code: 'conflict' } });
            expect(readChat(chatFile)).toEqual(initial);
        } else {
            expect(result).toMatchObject({ kind: 'event', event: 'message_sent', args: [1] });
            expect(readChat(chatFile)[2].extra.files).toEqual([file]);
            await ack(instance, args, result);
            const done = await until(instance, args.invocationId);
            expect(done.result.extra.files).toEqual([file]);
            expect(await service({ takeManualUploads }).dispatch('messages.user', args)).toEqual(done);
        }
        expect(takeManualUploads).toHaveBeenCalledTimes(1);
    });
    test.each(['user', 'assistant'])('saves a %s row with regex variables, then delivers the actual index once', async role => {
        const assistant = role === 'assistant', settings = readSettings(directories);
        settings.extension_settings.regex = [{ placement: [assistant ? 3 : 1], findRegex: '/raw/g', replaceString: '{{incvar::seen}}{{incglobalvar::count}}filtered', trimStrings: [] }];
        settings.power_user.personas = { 'writer.png': 'Writer' };
        writeSettings(directories, settings);
        const instance = service(), operation = `messages.${role}`;
        const args = { invocationId: crypto.randomUUID(), text: ' raw {{char}} ', options: { name: assistant ? 'Aria' : 'Writer', at: '-0.5', compact: 'true' } };
        await instance.dispatch(operation, args);
        const callback = await until(instance, args.invocationId);
        expect(callback.error).toBeUndefined();
        expect(callback).toMatchObject({ state: 'callback', kind: 'event', afterPublication: true, event: assistant ? 'message_received' : 'message_sent', args: assistant ? [0, 'command'] : [0] });
        expect(await instance.dispatch(operation, args)).toEqual(callback);
        const rows = readChat(chatFile), saved = rows[1];
        expect(rows[2]).toEqual(initial[1]);
        expect(saved).toMatchObject({ name: args.options.name, mes: '11filtered Aria', is_user: !assistant, extra: { isSmallSys: true } });
        if (assistant) expect(saved).toMatchObject({ swipe_id: 0, swipes: [saved.mes], swipe_info: [{ extra: saved.extra }] });
        else expect(saved.force_avatar).toBe('/thumbnail?type=persona&file=writer.png');
        await ack(instance, args, callback);
        const done = await until(instance, args.invocationId);
        expect(done).toMatchObject({ state: 'done', requiresReview: true, result: saved });
        expect(await service().dispatch(operation, args)).toEqual(done);
        expect(variables()).toEqual({ chat: { seen: 1 }, global: { count: 1 } });
        expect(readChat(chatFile)).toEqual(rows);
    });
    test('unknown explicit assistant avatar warns without saving or retiring', async () => {
        const instance = service(), args = { invocationId: crypto.randomUUID(), text: 'No row', options: { name: 'Aria', avatar: 'missing-avatar' } };
        await instance.dispatch('messages.assistant', args);
        const warning = await until(instance, args.invocationId);
        expect(warning).toMatchObject({ kind: 'diagnostic', message: expect.stringContaining('missing-avatar') });
        await ack(instance, args, warning);
        expect(await until(instance, args.invocationId)).toMatchObject({ state: 'done', result: null });
        expect(instance.isRetired()).toBe(false); expect(readChat(chatFile)).toEqual(initial);
    });
    test('cancellation after preparing variables prevents both variable and user row writes', async () => {
        const ready = Promise.withResolvers(), release = Promise.withResolvers();
        const instance = service({ async withVariableEffects(publish) { ready.resolve(); await release.promise; publish(); } });
        const args = { invocationId: crypto.randomUUID(), text: '{{incglobalvar::count}}', options: {} };
        await instance.dispatch('messages.user', args);
        await ready.promise;
        await instance.dispatch('slash.cancel', { invocationId: args.invocationId });
        release.resolve(); await new Promise(setImmediate);
        expect(variables().global.count).toBe(0); expect(readChat(chatFile)).toEqual(initial);
    });
    test.each([['user', { avatar: 'Aria' }], ['assistant', { name: [] }], ['user', { compact: true }]])('rejects invalid %s options before admission %#', async (role, options) => {
        await expect(service().dispatch(`messages.${role}`, { invocationId: crypto.randomUUID(), text: 'No row', options })).rejects.toMatchObject({ code: 'validation' });
        expect(readChat(chatFile)).toEqual(initial);
    });
});

describe('owner-bound source comment messages', () => {
    test('saves the comment row, preserves source metadata and retires before one saved-index callback', async () => {
        const instance = service(), args = { invocationId: crypto.randomUUID(), text: '  A {{setglobalvar::written::yes}}{{getglobalvar::written}} note  ', options: { at: '0', compact: 'true' } };
        await instance.dispatch('messages.comment', args);
        const callback = await until(instance, args.invocationId);
        expect(callback).toMatchObject({ state: 'callback', kind: 'event', event: 'message_sent', args: [0], afterPublication: true });
        const rows = readChat(chatFile), saved = rows[1];
        expect(saved).toMatchObject({ name: 'Note', is_user: false, is_system: true, mes: 'A yes note', force_avatar: 'img/quill.png',
            extra: { type: 'comment', isSmallSys: true, api: 'manual', model: 'slash command', gen_id: expect.any(Number) } });
        expect(rows[0].chat_metadata).toMatchObject({ tainted: true });
        await ack(instance, args, callback);
        const done = await until(instance, args.invocationId);
        expect(done).toMatchObject({ state: 'done', result: saved, requiresReview: true });
        expect(await service().dispatch('messages.comment', args)).toEqual(done);
        expect(variables().global).toEqual({ count: 0, written: 'yes' });
    });
});

describe('owner-bound source reroll-pick', () => {
    test('retains the string pipe and retires the old owner without replaying a legacy increment', async () => {
        const rows = structuredClone(initial);
        rows[0].chat_metadata = { pick_reroll_seed: '12', opaque: { keep: true } };
        writeChat(chatFile, rows);
        const instance = service(), args = { invocationId: crypto.randomUUID(), input: '' };
        await instance.dispatch('messages.reroll-pick', args);
        const done = await until(instance, args.invocationId);
        expect(done).toMatchObject({ state: 'done', result: '121', requiresReview: true });
        rows[0].chat_metadata.pick_reroll_seed = '121';
        expect(await service().dispatch('messages.reroll-pick', args)).toEqual(done);
        expect(readChat(chatFile)).toEqual(rows);
    });
    test('rejects the unmanaged native callback and malformed inputs before saving', async () => {
        const before = fs.readFileSync(chatFile);
        expect(await drive(service(), start('/reroll-pick 19'))).toMatchObject({ state: 'error' });
        for (const patch of [{ input: 1 }, { input: '', extra: true }, { input: 'x\0y' }, { input: '', invocationId: 'bad' }]) {
            await expect(service().dispatch('messages.reroll-pick', { invocationId: crypto.randomUUID(), ...patch })).rejects.toMatchObject({ code: 'validation' });
        }
        expect(fs.readFileSync(chatFile)).toEqual(before);
    });
});

describe('owner-bound source narrator name', () => {
    test.each(['Voice', ''])('changes only future narrator metadata for %j without an event or replay', async name => {
        const rows = structuredClone(initial);
        rows[0].chat_metadata = { narrator_name: 'Old', opaque: { keep: true } };
        writeChat(chatFile, rows);
        const instance = service(), args = { invocationId: crypto.randomUUID(), name };
        await instance.dispatch('messages.narrator-name', args);
        const done = await until(instance, args.invocationId);
        expect(done).toMatchObject({ state: 'done', result: '', requiresReview: true });
        rows[0].chat_metadata.narrator_name = name || 'System';
        expect(readChat(chatFile)).toEqual(rows);
        await expect(instance.dispatch('messages.narrator-name', { ...args, name: 'Different' })).rejects.toMatchObject({ code: 'conflict' });
        rows[0].chat_metadata.narrator_name = 'Newer'; writeChat(chatFile, rows);
        expect(await service().dispatch('messages.narrator-name', args)).toEqual(done);
        expect(readChat(chatFile)).toEqual(rows);
    });
    test.each([{ name: null }, { name: 'x\0y' }, { name: 'ok', text: 'extra' }, { name: '', invocationId: 'bad' }])('rejects invalid metadata input %# before writing', async patch => {
        const before = fs.readFileSync(chatFile);
        await expect(service().dispatch('messages.narrator-name', { invocationId: crypto.randomUUID(), ...patch })).rejects.toMatchObject({ code: 'validation' });
        expect(fs.readFileSync(chatFile)).toEqual(before);
    });
});

describe('owner-bound source narrator messages', () => {
    const input = (text = 'Saved narrator', options = {}) => ({ invocationId: crypto.randomUUID(), text, options });
    async function begin(instance, args) {
        await instance.dispatch('messages.narrator', args);
        return until(instance, args.invocationId);
    }
    test('saves narrator metadata and the actual row, emits its insertion index once and fences other commands at publication', async () => {
        const rows = structuredClone(initial);
        rows[0].chat_metadata = { variables: { keep: 'local' }, narrator_name: 'Saved name', opaque: { keep: true } };
        rows[1].opaque = { untouched: true };
        writeChat(chatFile, rows);
        const instance = service(), args = input('  {{bias "future"}}Narration  ', { name: 'Custom narrator', at: '0', compact: ' ON ' });
        const callback = await begin(instance, args);
        expect(callback).toMatchObject({ state: 'callback', kind: 'event', event: 'message_sent', args: [0], afterPublication: true });
        const saved = readChat(chatFile)[1];
        expect(saved).toMatchObject({ name: 'Custom narrator', force_avatar: 'img/five.png', is_user: false, is_system: false,
            send_date: expect.any(String), mes: '{{bias "future"}}Narration', extra: { type: 'narrator', bias: ' future', gen_id: expect.any(Number), isSmallSys: true, api: 'manual', model: 'slash command' } });
        expect(readChat(chatFile)).toEqual([{ ...rows[0], chat_metadata: { ...rows[0].chat_metadata, tainted: true } }, saved, rows[1]]);
        expect(await instance.dispatch('messages.narrator', args)).toEqual(callback);
        await expect(instance.dispatch('slash.start', start('/incglobalvar count'))).rejects.toMatchObject({ code: 'conflict', details: { requiresReview: true } });
        await ack(instance, args, callback);
        const done = await until(instance, args.invocationId);
        expect(done).toMatchObject({ state: 'done', result: saved, requiresReview: true });
        expect(await observe(instance, args.invocationId)).toEqual(done);
        expect(await instance.dispatch('messages.narrator', args)).toEqual(done);
        expect(await service().dispatch('messages.narrator', args)).toEqual(done);
        await expect(instance.dispatch('messages.narrator', { ...args, text: 'Conflicting reuse' })).rejects.toMatchObject({ code: 'conflict' });
        expect(readChat(chatFile)).toEqual([{ ...rows[0], chat_metadata: { ...rows[0].chat_metadata, tainted: true } }, saved, rows[1]]);
        expect(variables().global).toEqual({ count: 0 });
    });
    test('flushes one local/global macro pass before reading the writer header and never overwrites its metadata', async () => {
        const rows = structuredClone(initial);
        rows[0].chat_metadata = { variables: { keep: 'local' }, narrator_name: 'Stored narrator', opaque: ['keep'] };
        writeChat(chatFile, rows);
        const beforeSettings = readSettings(directories), publications = [];
        const instance = service({ async withVariableEffects(publish, local, global) { publications.push({ local, global }); publish(); } });
        const args = input('{{setvar::written::yes}}{{incglobalvar::count}} {{getvar::written}}');
        const callback = await begin(instance, args), saved = readChat(chatFile).at(-1);
        expect(callback).toMatchObject({ kind: 'event', event: 'message_sent', args: [1] });
        expect(saved).toMatchObject({ name: 'Stored narrator', mes: '1 yes', extra: { bias: null, isSmallSys: false } });
        expect(readChat(chatFile)[0]).toEqual({ ...rows[0], chat_metadata: { ...rows[0].chat_metadata, variables: { keep: 'local', written: 'yes' }, tainted: true } });
        expect(publications).toEqual([{ local: { keep: 'local', written: 'yes' }, global: { count: 1 } }]);
        expect(readSettings(directories)).toEqual({ ...beforeSettings, extension_settings: { ...beforeSettings.extension_settings, variables: { ...beforeSettings.extension_settings.variables, global: { count: 1 } } } });
        await ack(instance, args, callback);
        const done = await until(instance, args.invocationId);
        expect(done).toMatchObject({ state: 'done', result: saved, requiresReview: true });
        expect(await service().dispatch('messages.narrator', args)).toEqual(done);
        expect(variables()).toEqual({ global: { count: 1 }, chat: { keep: 'local', written: 'yes' } });
    });
    test('does not replay an admitted publication reconstructed while its event acknowledgement is pending', async () => {
        const instance = service(), args = input('{{incglobalvar::count}}');
        const callback = await begin(instance, args), before = fs.readFileSync(chatFile);
        expect(callback).toMatchObject({ event: 'message_sent', args: [1] });
        expect(await service().dispatch('messages.narrator', args)).toMatchObject({ state: 'error', requiresReview: true, error: { code: 'unknown', retryable: false } });
        expect(fs.readFileSync(chatFile)).toEqual(before);
        expect(variables().global.count).toBe(1);
    });
    test.each([
        { invocationId: 'invalid' }, { text: null }, { text: 'x'.repeat(262145) }, { text: 'a\0b' }, { extra: true },
        { options: null }, { options: [] }, { options: { avatar: 'forbidden' } }, { options: { name: ['array'] } },
        { options: { at: 0 } }, { options: { compact: true } }, { options: { name: null } }, { options: { at: 'a\0b' } },
    ])('rejects noncontract fields and nonscalar options before admission (%#)', async fields => {
        const before = fs.readFileSync(chatFile), instance = service();
        await expect(instance.dispatch('messages.narrator', { ...input(), ...fields })).rejects.toMatchObject({ code: 'validation' });
        expect(fs.readFileSync(chatFile)).toEqual(before);
        expect(variables().global.count).toBe(0);
    });
    test('requires the options record rather than silently selecting defaults', async () => {
        await expect(service().dispatch('messages.narrator', { invocationId: crypto.randomUUID(), text: 'No options' })).rejects.toMatchObject({ code: 'validation' });
        expect(readChat(chatFile)).toEqual(initial);
    });
    test.each(['slash.start', 'messages.system'])('cannot reuse an invocation admitted by %s', async operation => {
        const instance = service(), args = operation === 'slash.start' ? start('/pass ready') : { invocationId: crypto.randomUUID(), text: 'Generic' };
        await instance.dispatch(operation, args); await until(instance, args.invocationId);
        const before = fs.readFileSync(chatFile);
        await expect(instance.dispatch('messages.narrator', { ...input(), invocationId: args.invocationId })).rejects.toMatchObject({ code: 'conflict' });
        expect(fs.readFileSync(chatFile)).toEqual(before);
    });
    test.each(['cancel', 'dispose', 'owner', 'drift'])('fences macro effects and publication after suspended preflight %s', async action => {
        let enter, release;
        const entered = new Promise(resolve => { enter = resolve; }), blocked = new Promise(resolve => { release = resolve; });
        const before = fs.readFileSync(chatFile), settings = fs.readFileSync(path.join(root, 'settings.json'));
        const instance = service({ checkPlan: async () => {
            enter(); await blocked;
            if (!fs.readFileSync(chatFile).equals(before)) throw new ApiError(409, 'conflict', 'Transcript changed.', { details: { requiresReview: true } });
        } }), args = input('{{incglobalvar::count}}{{setvar::late::no}}');
        await instance.dispatch('messages.narrator', args); await entered;
        if (action === 'cancel') await instance.dispatch('slash.cancel', { invocationId: args.invocationId });
        else if (action === 'dispose') instance.dispose();
        else if (action === 'owner') stopBrowserExecution(session, { ownerId: owner.ownerId, executionId: owner.executionId, realmDestroyed: true });
        else writeChat(chatFile, [...initial, { name: 'Owner', is_user: true, mes: 'Newer row' }]);
        const expected = fs.readFileSync(chatFile);
        release(); await new Promise(setImmediate);
        expect(fs.readFileSync(chatFile)).toEqual(expected);
        expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(settings);
    });
    test('retains a saved narrator and its macro effects when cancelled before its event acknowledgement', async () => {
        const instance = service(), args = input('{{incglobalvar::count}}{{setvar::saved::yes}}');
        expect(await begin(instance, args)).toMatchObject({ state: 'callback', event: 'message_sent' });
        const saved = fs.readFileSync(chatFile);
        await instance.dispatch('slash.cancel', { invocationId: args.invocationId });
        expect(await until(instance, args.invocationId)).toMatchObject({ state: 'error', requiresReview: true });
        expect(fs.readFileSync(chatFile)).toEqual(saved);
        expect(variables()).toEqual({ global: { count: 1 }, chat: { saved: 'yes' } });
    });
    test.each([['-1', 0], ['-0', 1], ['invalid', 1], ['0.5', 0], ['-0.5', 0]])('reports the saved insertion index for at=%s', async (at, index) => {
        const instance = service(), args = input('Narrator', { at });
        const callback = await begin(instance, args);
        expect(callback).toMatchObject({ event: 'message_sent', args: [index] });
        expect(readChat(chatFile).slice(1).map(row => row.mes)).toEqual(index === 0 ? ['Narrator', 'Greeting'] : ['Greeting', 'Narrator']);
        await ack(instance, args, callback);
        expect(await until(instance, args.invocationId)).toMatchObject({ state: 'done', requiresReview: true });
    });
    test.each([false, true])('preserves group opaque rows and source narrator metadata with headerPresent=%s', async headerPresent => {
        saveGroup(session, { groupId: 'Narrator', group: { name: 'Narrator', members: [], chats: ['shared'], chat_id: 'shared' } });
        const file = path.join(directories.groupChats, 'shared.jsonl'), selected = { groupId: 'Narrator', chatId: 'shared' };
        const message = { name: 'Historical', mes: 'First', opaque: { keep: true }, swipes: ['First', 'Other'] };
        const header = { chat_metadata: { narrator_name: 'Group narrator', opaque: ['keep'] }, opaque: { header: true } };
        const rows = headerPresent ? [header, message] : [message];
        fs.writeFileSync(file, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
        stopBrowserExecution(session, { ownerId: owner.ownerId, executionId: owner.executionId, realmDestroyed: true });
        grant(['dom', 'data'], selected, file);
        const instance = service({ selection: selected }), args = input('Group narration');
        const callback = await begin(instance, args);
        expect(callback).toMatchObject({ event: 'message_sent', args: [1] });
        const saved = readChat(file), narrator = saved.at(-1);
        expect(saved).toEqual([headerPresent ? { ...header, chat_metadata: { ...header.chat_metadata, tainted: true } } : { chat_metadata: { tainted: true } }, message, narrator]);
        expect(narrator).toMatchObject({ name: headerPresent ? 'Group narrator' : 'System', mes: 'Group narration', extra: { type: 'narrator' } });
        await ack(instance, args, callback);
        expect(await until(instance, args.invocationId)).toMatchObject({ state: 'done', result: narrator, requiresReview: true });
    });
    test('does not overwrite variable effects saved by its message_sent listener after publication', async () => {
        const instance = service(), args = input('{{setvar::before::kept}}{{incglobalvar::count}}');
        const callback = await begin(instance, args), rows = readChat(chatFile), saved = rows.at(-1);
        rows[0].chat_metadata.variables.listener = 'kept';
        writeChat(chatFile, rows);
        const global = readGlobalMacros(session);
        saveGlobalMacros(session, { expectedRevision: global.revision, experimental: global.experimental, variables: { ...global.variables, listener: 'kept' } });
        await ack(instance, args, callback);
        expect(await until(instance, args.invocationId)).toMatchObject({ state: 'done', result: saved, requiresReview: true });
        expect(variables()).toEqual({ global: { count: 1, listener: 'kept' }, chat: { before: 'kept', listener: 'kept' } });
        expect(readChat(chatFile)[0].chat_metadata.tainted).toBe(true);
    });
    test.each(['', '{{bias "quiet"}}'])('preserves source empty and bias-only narrator rows (%p)', async text => {
        const instance = service(), args = input(text), callback = await begin(instance, args), saved = readChat(chatFile).at(-1);
        expect(saved).toMatchObject({ mes: text, is_system: text ? true : '', extra: { type: 'narrator', bias: text ? ' quiet' : null } });
        await ack(instance, args, callback);
        expect(await until(instance, args.invocationId)).toMatchObject({ state: 'done', result: saved, requiresReview: true });
    });
});

describe('owner-bound managed member mutations', () => {
    const input = (action = 'disable', member = action === 'add' ? 'Dara' : 'Bri') => ({ invocationId: crypto.randomUUID(), action, member });
    function fixture(overrides = {}) {
        for (const name of ['Bri', 'Cora', 'Dara']) fs.writeFileSync(path.join(directories.characters, `${name}.png`), writePng(fs.readFileSync(path.join(directories.characters, 'Aria.png')), JSON.stringify({ name })));
        saveGroup(session, { groupId: 'Members', group: {
            name: 'Members', members: ['Aria.png', 'Bri.png', 'Cora.png'], disabled_members: ['Bri.png'],
            chats: ['shared'], chat_id: 'shared', activation_strategy: 2, generation_mode: 1, date_last_chat: 123,
            opaque: { keep: ['nested', 7] }, source_tag: 'untouched', ...overrides,
        } });
        const groupFile = path.join(directories.groups, 'Members.json');
        const file = path.join(directories.groupChats, 'shared.jsonl'), selected = { groupId: 'Members', chatId: 'shared' };
        fs.writeFileSync(file, JSON.stringify({ opaque: { header: true }, chat_metadata: { variables: { retained: 3 } } }) + '\n'
            + JSON.stringify({ name: 'Historical', mes: 'Opaque transcript', opaque: { keep: true }, swipes: ['First', 'Other'] }) + '\n');
        stopBrowserExecution(session, { ownerId: owner.ownerId, executionId: owner.executionId, realmDestroyed: true });
        grant(['dom', 'data'], selected, file);
        return { selected, groupFile, file, group: JSON.parse(fs.readFileSync(groupFile, 'utf8')) };
    }
    async function run(instance, args, callbacks = []) {
        await instance.dispatch('groups.member', args);
        for (let attempt = 0; attempt < 16; attempt++) {
            const value = await until(instance, args.invocationId);
            if (value.state !== 'callback') return value;
            callbacks.push(value);
            await ack(instance, args, value);
        }
        throw Error('Managed member exceeded its callback budget.');
    }
    test.each([
        ['enable', 'Bri', [], ['Aria.png', 'Bri.png', 'Cora.png'], ''],
        ['disable', 'Cora', ['Bri.png', 'Cora.png'], ['Aria.png', 'Bri.png', 'Cora.png'], ''],
        ['up', '2trailing', ['Bri.png'], ['Aria.png', 'Cora.png', 'Bri.png'], ''],
        ['down', 'Aria', ['Bri.png'], ['Bri.png', 'Aria.png', 'Cora.png'], ''],
        ['add', 'Dara.png', ['Bri.png'], ['Aria.png', 'Bri.png', 'Cora.png', 'Dara.png'], 'Dara'],
        ['remove', 'Bri', ['Bri.png'], ['Aria.png', 'Cora.png'], ''],
    ])('managed member %s publishes once, preserves opaque data, and restores its retired receipt', async (action, member, disabled, members, result) => {
        const { selected, groupFile, file, group } = fixture(), instance = service({ selection: selected });
        const transcript = fs.readFileSync(file), settings = fs.readFileSync(path.join(root, 'settings.json'));
        const cards = fs.readdirSync(directories.characters).map(name => [name, fs.readFileSync(path.join(directories.characters, name))]);
        const started = Date.now(), args = input(action, member), callbacks = [], done = await run(instance, args, callbacks);
        expect(done).toMatchObject({ state: 'done', result, requiresReview: true });
        expect(callbacks).toEqual(action === 'add' ? [] : [expect.objectContaining({ kind: 'event', event: 'group_updated', args: [], afterPublication: true })]);
        const published = JSON.parse(fs.readFileSync(groupFile, 'utf8'));
        expect(published).toEqual({ ...group, members, disabled_members: disabled, ...(action === 'add' ? { date_last_chat: expect.any(Number) } : {}) });
        if (action === 'add') {
            expect(published.date_last_chat).toBeGreaterThanOrEqual(started);
            expect(published.date_last_chat).toBeLessThanOrEqual(Date.now());
        }
        const saved = fs.readFileSync(groupFile);
        expect(await instance.dispatch('groups.member', args)).toEqual(done);
        const recreated = service({ selection: selected });
        expect(await recreated.dispatch('groups.member', args)).toEqual(done);
        await expect(recreated.dispatch('slash.start', start('/incglobalvar count'))).rejects.toMatchObject({ code: 'conflict', details: { requiresReview: true } });
        await expect(instance.dispatch('groups.member', { ...args, member: 'different' })).rejects.toMatchObject({ code: 'conflict' });
        await expect(instance.dispatch('groups.member', input('enable', 'Aria'))).rejects.toMatchObject({ code: 'conflict', details: { requiresReview: true } });
        expect(fs.readFileSync(groupFile)).toEqual(saved);
        expect(fs.readFileSync(file)).toEqual(transcript);
        expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(settings);
        for (const [name, bytes] of cards) expect(fs.readFileSync(path.join(directories.characters, name))).toEqual(bytes);
        expect(Object.values(ledger().requests)).toHaveLength(action === 'add' ? 1 : 2);
    });
    test.each([['enable', 'Aria'], ['disable', 'Bri'], ['up', 'Aria'], ['down', 'Cora']])('managed member valid %s noop awaits the actual event without rewriting or retiring', async (action, member) => {
        const { selected, groupFile, file } = fixture(), instance = service({ selection: selected });
        // A normalized rewrite would change these exact descriptor bytes.
        fs.writeFileSync(groupFile, JSON.stringify(JSON.parse(fs.readFileSync(groupFile, 'utf8'))) + '\n');
        const before = fs.readFileSync(groupFile), transcript = fs.readFileSync(file), settings = fs.readFileSync(path.join(root, 'settings.json'));
        const args = input(action, member);
        await instance.dispatch('groups.member', args);
        const event = await until(instance, args.invocationId);
        expect(event).toMatchObject({ state: 'callback', kind: 'event', event: 'group_updated', args: [] });
        expect(await instance.dispatch('groups.member', { ...args })).toEqual(event);
        expect(await observe(instance, args.invocationId)).toEqual(event);
        expect(fs.readFileSync(groupFile)).toEqual(before);
        await ack(instance, args, event);
        const done = await until(instance, args.invocationId);
        expect(done).toMatchObject({ state: 'done', result: '' });
        expect(done.requiresReview).toBeUndefined();
        const recreated = service({ selection: selected });
        expect(await recreated.dispatch('groups.member', args)).toEqual(done);
        expect(await drive(recreated, start('/pass still-approved'))).toMatchObject({ state: 'done', result: { pipe: 'still-approved' } });
        expect(fs.readFileSync(groupFile)).toEqual(before);
        expect(fs.readFileSync(file)).toEqual(transcript);
        expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(settings);
    });
    test('managed duplicate add is an ordinary diagnostic without GROUP_UPDATED, publication or retirement', async () => {
        const { selected, groupFile, file } = fixture();
        fs.writeFileSync(groupFile, JSON.stringify(JSON.parse(fs.readFileSync(groupFile, 'utf8'))) + '\n');
        const before = fs.readFileSync(groupFile), transcript = fs.readFileSync(file), settings = fs.readFileSync(path.join(root, 'settings.json'));
        const instance = service({ selection: selected }), args = input('add', 'Bri'), callbacks = [];
        const done = await run(instance, args, callbacks);
        expect(done).toMatchObject({ state: 'done', result: '' });
        expect(done.requiresReview).toBeUndefined();
        expect(callbacks).toEqual([expect.objectContaining({ kind: 'diagnostic', message: 'Bri is already a member of this group.' })]);
        expect(await instance.dispatch('groups.member', args)).toEqual(done);
        const recreated = service({ selection: selected });
        expect(await recreated.dispatch('groups.member', args)).toEqual(done);
        expect(await drive(recreated, start('/pass still-approved'))).toMatchObject({ state: 'done', result: { pipe: 'still-approved' } });
        expect(fs.readFileSync(groupFile)).toEqual(before);
        expect(fs.readFileSync(file)).toEqual(transcript);
        expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(settings);
    });
    test('managed remove removes only the first matching avatar and retains disabled members', async () => {
        const { selected, groupFile, group } = fixture({ members: ['Aria.png', 'Bri.png', 'Bri.png', 'Cora.png'], disabled_members: ['Bri.png', 'Bri.png'] });
        const callbacks = [], done = await run(service({ selection: selected }), input('remove', '2trailing'), callbacks);
        expect(done).toMatchObject({ state: 'done', result: '', requiresReview: true });
        expect(callbacks).toEqual([expect.objectContaining({ kind: 'event', event: 'group_updated', args: [], afterPublication: true })]);
        expect(JSON.parse(fs.readFileSync(groupFile, 'utf8'))).toEqual({ ...group, members: ['Aria.png', 'Bri.png', 'Cora.png'] });
    });
    test('managed remove of the last member leaves stale disabled entries readable under fresh approval', async () => {
        const { selected, groupFile, file, group } = fixture({ members: ['Bri.png'], disabled_members: ['Bri.png', 'Bri.png', 'Aria.png'] });
        const callbacks = [], done = await run(service({ selection: selected }), input('remove', 'Bri'), callbacks);
        expect(done).toMatchObject({ state: 'done', result: '', requiresReview: true });
        expect(callbacks).toEqual([expect.objectContaining({ kind: 'event', event: 'group_updated', args: [], afterPublication: true })]);
        expect(JSON.parse(fs.readFileSync(groupFile, 'utf8'))).toEqual({ ...group, members: [] });
        const transcript = fs.readFileSync(file);
        stopBrowserExecution(session, { ownerId: owner.ownerId, executionId: owner.executionId, realmDestroyed: true });
        grant(['dom', 'data'], selected, file);
        const added = await run(service({ selection: selected }), input('add', 'Bri'), callbacks);
        expect(added).toMatchObject({ state: 'done', result: 'Bri', requiresReview: true });
        expect(callbacks).toHaveLength(1);
        expect(JSON.parse(fs.readFileSync(groupFile, 'utf8'))).toEqual({ ...group, date_last_chat: expect.any(Number) });
        expect(fs.readFileSync(file)).toEqual(transcript);
    });
    test.each(['', 'zzzz-no-such-character'])('managed add miss %p returns the source empty string without publishing or manufacturing GROUP_UPDATED', async member => {
        const { selected, groupFile, file } = fixture(), before = fs.readFileSync(groupFile), transcript = fs.readFileSync(file);
        const instance = service({ selection: selected }), callbacks = [], done = await run(instance, input('add', member), callbacks);
        expect(done).toMatchObject({ state: 'done', result: '' });
        expect(done.requiresReview).toBeUndefined();
        expect(callbacks).toEqual([expect.objectContaining({ kind: 'diagnostic', message: expect.stringMatching(/argument|character/i) })]);
        expect(await drive(instance, start('/pass approved'))).toMatchObject({ state: 'done', result: { pipe: 'approved' } });
        expect(fs.readFileSync(groupFile)).toEqual(before);
        expect(fs.readFileSync(file)).toEqual(transcript);
    });
    test.each(['add', 'remove'])('managed member %s requires data privilege before admission or native preflight', async action => {
        const { selected, groupFile, file } = fixture(), before = fs.readFileSync(groupFile), transcript = fs.readFileSync(file);
        stopBrowserExecution(session, { ownerId: owner.ownerId, executionId: owner.executionId, realmDestroyed: true });
        grant(['dom'], selected, file);
        const checkPlan = jest.fn(), instance = service({ selection: selected, checkPlan });
        await expect(instance.dispatch('groups.member', input(action))).rejects.toMatchObject({ code: 'confirmation_required' });
        expect(checkPlan).not.toHaveBeenCalled();
        expect(ledger().requests).toEqual({});
        expect(fs.readFileSync(groupFile)).toEqual(before);
        expect(fs.readFileSync(file)).toEqual(transcript);
    });
    test.each([
        ['blank', 'disable', '   ', 'No group member provided.'],
        ['missing-card', 'disable', '3', 'No group member found using id 3'],
        ['missing-index', 'up', '99', 'No group member found using id 99'],
        ['missing-name', 'down', 'zzzzzzzzzzzz', 'No group member found using string zzzzzzzzzzzz'],
        ['remove-missing-index', 'remove', '99', 'No group member found using id 99'],
        ['missing-group', 'enable', 'Aria', 'No group found for selected group ID.'],
    ])('managed member %s keeps data and emits only its ordinary diagnostic', async (mode, action, member, message) => {
        const { selected, groupFile, file } = fixture({ members: ['Aria.png', 'Bri.png', 'Cora.png', 'ghost.png'] });
        if (mode === 'missing-group') fs.unlinkSync(groupFile);
        const before = fs.existsSync(groupFile) ? fs.readFileSync(groupFile) : undefined;
        const transcript = fs.readFileSync(file), settings = fs.readFileSync(path.join(root, 'settings.json'));
        const instance = service({ selection: selected }), callbacks = [], args = input(action, member), done = await run(instance, args, callbacks);
        expect(done).toMatchObject({ state: 'done', result: '' });
        expect(done.requiresReview).toBeUndefined();
        expect(callbacks).toHaveLength(1);
        expect(callbacks[0]).toMatchObject({ state: 'callback', kind: 'diagnostic', message });
        if (before) expect(fs.readFileSync(groupFile)).toEqual(before);
        else expect(fs.existsSync(groupFile)).toBe(false);
        expect(fs.readFileSync(file)).toEqual(transcript);
        expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(settings);
        expect(await instance.dispatch('groups.member', args)).toEqual(done);
        if (mode !== 'missing-group') expect(await drive(instance, start('/pass approved'))).toMatchObject({ state: 'done', result: { pipe: 'approved' } });
    });
    test.each(['enable', 'disable', 'up', 'down', 'add', 'remove'])('managed member %s outside a group does not infer the selected character', async action => {
        const instance = service(), callbacks = [], transcript = fs.readFileSync(chatFile), settings = fs.readFileSync(path.join(root, 'settings.json'));
        const done = await run(instance, input(action, 'Aria'), callbacks);
        expect(done).toMatchObject({ state: 'done', result: '' });
        expect(done.requiresReview).toBeUndefined();
        expect(callbacks).toHaveLength(1);
        expect(callbacks[0]).toMatchObject({ kind: 'diagnostic', message: action === 'add' || action === 'remove'
            ? expect.stringMatching(new RegExp(`Cannot run /${action === 'add' ? 'memberadd' : 'member-remove'}.*outside of a group chat\\.`))
            : `Cannot run /member-${action} outside of a group chat.` });
        expect(fs.readdirSync(directories.groups)).toEqual([]);
        expect(fs.readFileSync(chatFile)).toEqual(transcript);
        expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(settings);
    });
    test('managed member movement uses source fuzzy resolution and can swap across a missing-card neighbor', async () => {
        const { selected, groupFile, group } = fixture({ members: ['Aria.png', 'ghost.png', 'Bri.png', 'Cora.png'] });
        const done = await run(service({ selection: selected }), input('up', 'Br'));
        expect(done).toMatchObject({ state: 'done', requiresReview: true });
        expect(JSON.parse(fs.readFileSync(groupFile, 'utf8'))).toEqual({ ...group, members: ['Aria.png', 'Bri.png', 'ghost.png', 'Cora.png'] });
    });
    test.each(['enable', 'add', 'remove'])('managed member %s publication retires pending old-realm callbacks and retained closures before later DSL effects', async action => {
        const { selected } = fixture(), instance = service({ selection: selected });
        let retained;
        const retainedInput = start('/hold {: /incglobalvar count :}', [command('hold')]);
        const retainedDone = await drive(instance, retainedInput, callback => { retained = callback; return ''; });
        expect(retainedDone).toMatchObject({ state: 'done' });
        const held = start('/hold {: /incglobalvar count :} | /incglobalvar count', [command('hold')]);
        await instance.dispatch('slash.start', held);
        const callback = await until(instance, held.invocationId);
        expect(callback).toMatchObject({ kind: 'command', commandId: 'hold' });
        const callbacks = [], done = await run(instance, input(action), callbacks);
        expect(done).toMatchObject({ state: 'done', requiresReview: true });
        expect(callbacks).toEqual(action === 'add' ? [] : [expect.objectContaining({ kind: 'event', event: 'group_updated', args: [], afterPublication: true })]);
        expect(await until(instance, held.invocationId)).toMatchObject({ state: 'error', requiresReview: true });
        await expect(ack(instance, held, callback)).rejects.toMatchObject({ code: 'conflict' });
        await expect(instance.dispatch('slash.call', { invocationId: held.invocationId, callId: crypto.randomUUID(), method: 'closure.execute', target: callback.value.id, args: [], ...graph(callback) })).rejects.toMatchObject({ code: 'conflict', details: { requiresReview: true } });
        await expect(instance.dispatch('slash.call', { invocationId: retainedInput.invocationId, callId: crypto.randomUUID(), method: 'closure.execute', target: retained.value.id, args: [], ...graph(retainedDone) })).rejects.toMatchObject({ code: 'conflict', details: { requiresReview: true } });
        await expect(instance.dispatch('slash.start', start('/incglobalvar count'))).rejects.toMatchObject({ code: 'conflict', details: { requiresReview: true } });
        expect(readGlobalMacros(session).variables).toEqual({ count: 0 });
    });
    test.each(['cancel', 'restart', 'listener-failure'])('saved group update survives %s without replaying the descriptor or callback', async mode => {
        const { selected, groupFile } = fixture(), instance = service({ selection: selected }), args = input('remove');
        await instance.dispatch('groups.member', args);
        const callback = await until(instance, args.invocationId);
        expect(callback).toMatchObject({ kind: 'event', event: 'group_updated', args: [], afterPublication: true });
        const saved = fs.readFileSync(groupFile);
        if (mode === 'restart') {
            expect(await service({ selection: selected }).dispatch('groups.member', args)).toMatchObject({ state: 'error', error: { code: 'unknown', requiresReview: true } });
        } else if (mode === 'cancel') {
            await instance.dispatch('slash.cancel', { invocationId: args.invocationId });
            expect(await until(instance, args.invocationId)).toMatchObject({ state: 'error', requiresReview: true });
            await expect(ack(instance, args, callback)).rejects.toMatchObject({ code: 'conflict' });
        } else {
            const acknowledgement = { invocationId: args.invocationId, callbackId: callback.callbackId, error: { message: 'Listener failed' }, ...graph(callback) };
            const first = await instance.dispatch('slash.ack', acknowledgement);
            expect(await instance.dispatch('slash.ack', acknowledgement)).toEqual(first);
            expect(await until(instance, args.invocationId)).toMatchObject({ state: 'error', requiresReview: true, error: { message: expect.stringContaining('Listener failed') } });
        }
        expect(fs.readFileSync(groupFile)).toEqual(saved);
        expect(readGlobalMacros(session).variables).toEqual({ count: 0 });
    });
    test.each(['add', 'remove'].flatMap(action => ['slash.start', 'presets.mutate', 'reasoning.mutate', 'messages.system'].map(operation => [action, operation])))('managed member %s invocation namespace conflicts with %s without replay', async (action, operation) => {
        const { selected, groupFile } = fixture(), instance = service({ selection: selected }), args = input(action);
        await run(instance, args);
        const before = fs.readFileSync(groupFile);
        const other = operation === 'slash.start' ? { ...start('/incglobalvar count'), invocationId: args.invocationId }
            : operation === 'presets.mutate' ? { invocationId: args.invocationId, action: 'delete', name: 'Missing' }
                : operation === 'reasoning.mutate' ? { invocationId: args.invocationId, action: 'set', at: -1, value: '' }
                    : { invocationId: args.invocationId, text: 'Forbidden' };
        await expect(instance.dispatch(operation, other)).rejects.toMatchObject({ code: 'conflict' });
        await expect(instance.dispatch('groups.member', { ...args, action: action === 'add' ? 'remove' : 'add' })).rejects.toMatchObject({ code: 'conflict' });
        await expect(service({ selection: selected }).dispatch('groups.member', { ...args, member: 'different' })).rejects.toMatchObject({ code: 'conflict' });
        expect(fs.readFileSync(groupFile)).toEqual(before);
        expect(readGlobalMacros(session).variables).toEqual({ count: 0 });
    });
    test.each(['disable', 'add', 'remove'])('managed member %s recreated pending admission is unknown and retired, never replayed', async action => {
        const { selected, groupFile } = fixture(), before = fs.readFileSync(groupFile);
        let enter, release;
        const entered = new Promise(resolve => { enter = resolve; }), blocked = new Promise(resolve => { release = resolve; });
        const original = service({ selection: selected, checkPlan: async () => { enter(); await blocked; } }), args = input(action);
        await original.dispatch('groups.member', args); await entered;
        const recreated = service({ selection: selected });
        const unknown = await recreated.dispatch('groups.member', args);
        expect(unknown).toMatchObject({ state: 'error', requiresReview: true, error: { code: 'unknown', requiresReview: true, retryable: false } });
        expect(await recreated.dispatch('groups.member', args)).toEqual(unknown);
        await expect(recreated.dispatch('slash.start', start('/incglobalvar count'))).rejects.toMatchObject({ code: 'conflict', details: { requiresReview: true } });
        original.dispose(); release();
        await new Promise(setImmediate);
        expect(fs.readFileSync(groupFile)).toEqual(before);
    });
    test.each(['disable', 'add', 'remove'].flatMap(action => ['cancel', 'dispose', 'owner', 'plan-drift'].map(mode => [action, mode])))('managed member %s suspended preflight fences %s before publication', async (action, mode) => {
        const { selected, groupFile } = fixture(), before = fs.readFileSync(groupFile);
        let enter, release;
        const entered = new Promise(resolve => { enter = resolve; }), blocked = new Promise(resolve => { release = resolve; });
        const instance = service({ selection: selected, checkPlan: async () => {
            enter(); await blocked;
            if (!fs.readFileSync(groupFile).equals(before)) throw new ApiError(409, 'conflict', 'Group plan changed.', { details: { requiresReview: true } });
        } }), args = input(action);
        await instance.dispatch('groups.member', args); await entered;
        if (mode === 'cancel') await instance.dispatch('slash.cancel', { invocationId: args.invocationId });
        else if (mode === 'dispose') instance.dispose();
        else if (mode === 'owner') stopBrowserExecution(session, { ownerId: owner.ownerId, executionId: owner.executionId, realmDestroyed: true });
        else fs.writeFileSync(groupFile, JSON.stringify({ ...JSON.parse(before), opaque: { external: true } }));
        const expected = fs.readFileSync(groupFile);
        release(); await new Promise(setImmediate);
        expect(fs.readFileSync(groupFile)).toEqual(expected);
    });
    test.each(['disable', 'add', 'remove'])('managed member %s detects descriptor CAS drift without a stale write or synthetic event', async action => {
        const { selected, groupFile, group } = fixture(), instance = service({ selection: selected });
        const changed = Buffer.from(JSON.stringify({ ...group, opaque: { external: true } })), read = fs.readFileSync;
        let captured = false;
        const fault = jest.spyOn(fs, 'readFileSync').mockImplementation((file, ...args) => {
            const value = read(file, ...args);
            if (file === groupFile && !captured) { captured = true; fs.writeFileSync(groupFile, changed); }
            return value;
        });
        const callbacks = [], done = await run(instance, input(action), callbacks);
        fault.mockRestore();
        expect(captured).toBe(true);
        expect(done).toMatchObject({ state: 'error', error: { code: 'conflict' } });
        expect(done.requiresReview).toBeUndefined();
        expect(callbacks).toEqual([]);
        expect(fs.readFileSync(groupFile)).toEqual(changed);
    });
    test.each(['disable', 'add', 'remove'])('managed member %s durable admission failure never reaches native preflight or publication', async action => {
        const { selected, groupFile } = fixture(), before = fs.readFileSync(groupFile), checkPlan = jest.fn();
        const instance = service({ selection: selected, checkPlan }), rename = fs.renameSync;
        const account = sha(JSON.stringify([path.resolve(root), session.handle]));
        const operations = path.join(root, 'api-v1-tavern-helper-browser', account, 'operations', `${owner.ownerId}.json`);
        const fault = jest.spyOn(fs, 'renameSync').mockImplementation((source, destination) => {
            if (destination === operations) throw Object.assign(Error('Admission publication failed'), { code: 'EIO' });
            return rename(source, destination);
        });
        await expect(instance.dispatch('groups.member', input(action))).rejects.toMatchObject({ code: 'storage' });
        fault.mockRestore();
        expect(checkPlan).not.toHaveBeenCalled();
        expect(fs.readFileSync(groupFile)).toEqual(before);
    });
    test.each(['enable', 'add', 'remove'])('managed member %s unconfirmed terminal receipt stays unknown without replaying its saved descriptor', async action => {
        const { selected, groupFile, group } = fixture(), instance = service({ selection: selected }), args = input(action);
        const account = sha(JSON.stringify([path.resolve(root), session.handle]));
        const operations = path.join(root, 'api-v1-tavern-helper-browser', account, 'operations', `${owner.ownerId}.json`), rename = fs.renameSync;
        const fault = jest.spyOn(fs, 'renameSync').mockImplementation((source, destination) => {
            if (destination === operations && Object.values(JSON.parse(fs.readFileSync(source, 'utf8')).requests).some(receipt => receipt.result?.requiresReview && receipt.result?.state === 'done')) throw Object.assign(Error('Terminal receipt publication failed'), { code: 'EIO' });
            return rename(source, destination);
        });
        await expect(run(instance, args)).rejects.toMatchObject({ code: 'conflict' });
        expect(Object.values(ledger().requests).some(receipt => receipt.status === 'unknown')).toBe(true);
        fault.mockRestore();
        const saved = fs.readFileSync(groupFile);
        expect(JSON.parse(saved)).toMatchObject(action === 'enable' ? { disabled_members: [] }
            : action === 'add' ? { members: [...group.members, 'Dara.png'], disabled_members: group.disabled_members }
                : { members: ['Aria.png', 'Cora.png'], disabled_members: group.disabled_members });
        await expect(instance.dispatch('groups.member', args)).rejects.toMatchObject({ code: 'conflict' });
        await expect(service({ selection: selected }).dispatch('groups.member', args)).rejects.toMatchObject({ code: 'conflict' });
        expect(fs.readFileSync(groupFile)).toEqual(saved);
    });
    test.each([
        { invocationId: 'not-a-uuid' }, { invocationId: null }, { invocationId: undefined }, { action: 'ENABLE' }, { action: 'delete' }, { action: 'ADD' }, { action: 'REMOVE' }, { action: null }, { action: undefined },
        { member: undefined }, { member: null }, { member: 0 }, { member: ['Bri'] }, { member: 'a\0b' }, { member: 'x'.repeat(262145) },
        { groupId: 'Members' }, { chatId: 'shared' }, { search: 'Bri' }, { deferUpdatedAfterPublication: false },
    ].flatMap(fields => ['disable', 'add', 'remove'].map(action => [action, fields])))('managed member %s rejects invalid exact input before durable admission (%#)', async (action, fields) => {
        const { selected, groupFile } = fixture(), before = fs.readFileSync(groupFile), instance = service({ selection: selected });
        await expect(instance.dispatch('groups.member', { ...input(action), ...fields })).rejects.toMatchObject({ code: 'validation' });
        expect(fs.readFileSync(groupFile)).toEqual(before);
        expect(ledger().requests).toEqual({});
    });
});

describe('owner-bound native reasoning mutations', () => {
    const input = (action = 'set', extras = {}) => ({ invocationId: crypto.randomUUID(), action, ...(action === 'template' ? { name: 'Native thought' } : { value: 'Manual thought' }), ...extras });
    async function begin(instance, args) {
        await instance.dispatch('reasoning.mutate', args);
        return until(instance, args.invocationId);
    }
    function templateFixture() {
        const file = path.join(directories.reasoning, 'Native thought.json');
        fs.writeFileSync(file, JSON.stringify({ prefix: '<r>', suffix: '</r>', separator: '\n', auto_parse: true, show_hidden: false }));
        const settings = readSettings(directories);
        settings.power_user.reasoning = { name: 'Native thought', prefix: 'old', auto_parse: false, show_hidden: true, opaque: { keep: true } };
        writeSettings(directories, settings);
        return file;
    }
    function heldPlan() {
        let enter, release;
        const entered = new Promise(resolve => { enter = resolve; }), blocked = new Promise(resolve => { release = resolve; });
        return { entered, release: () => release(), checkPlan: async () => { enter(); await blocked; } };
    }
    test('commands scheduled at native publication are fenced before the browser polls the retiring root', async () => {
        const instance = service(), args = input(), rename = fs.renameSync;
        let attempted, published;
        const publication = new Promise(resolve => { published = resolve; });
        const fault = jest.spyOn(fs, 'renameSync').mockImplementation((source, destination) => {
            const result = rename(source, destination);
            if (destination === chatFile) {
                attempted = Promise.resolve().then(() => instance.dispatch('slash.start', start('/incglobalvar count'))).then(value => ({ value }), error => ({ error }));
                published();
            }
            return result;
        });
        await instance.dispatch('reasoning.mutate', args);
        await publication;
        expect(attempted).toBeDefined();
        expect(await attempted).toMatchObject({ error: { code: 'conflict', details: { requiresReview: true } } });
        expect(await until(instance, args.invocationId)).toMatchObject({ state: 'done', result: 'Manual thought', requiresReview: true });
        expect(readChat(chatFile)[1].extra.reasoning).toBe('Manual thought');
        expect(variables().global.count).toBe(0);
        fault.mockRestore();
    });
    test.each(['slash.start', 'presets.mutate'])('an ID already admitted by %s cannot become a reasoning write', async operation => {
        const instance = service(), args = operation === 'slash.start' ? start('/pass held') : { invocationId: crypto.randomUUID(), action: 'delete', name: 'Missing' };
        await instance.dispatch(operation, args);
        expect(await until(instance, args.invocationId)).toMatchObject({ state: 'done' });
        const before = fs.readFileSync(chatFile);
        await expect(instance.dispatch('reasoning.mutate', input('set', { invocationId: args.invocationId }))).rejects.toMatchObject({ code: 'conflict' });
        expect(fs.readFileSync(chatFile)).toEqual(before);
    });
    test('writes only message-level reasoning and retires without rechecking intentionally changed HTML', async () => {
        const rows = structuredClone(initial);
        rows[0].opaque = { header: ['keep'] };
        Object.assign(rows[1], { extra: { reasoning: 'Old', reasoning_type: 'model', opaque: { keep: true } }, swipe_id: 0,
            swipes: ['Greeting', 'Alternative'], swipe_info: [{ extra: { reasoning: 'Saved swipe', reasoning_type: 'model' } }, { opaque: 'saved' }], opaque: { row: [1, 2] } });
        rows.push({ name: 'Reader', is_user: true, mes: 'Later', opaque: 'untouched' });
        writeChat(chatFile, rows);
        const before = fs.readFileSync(chatFile), settings = fs.readFileSync(path.join(directories.root, 'settings.json'));
        const checkPlan = jest.fn(() => { if (!fs.readFileSync(chatFile).equals(before)) throw new ApiError(409, 'conflict', 'Transcript changed.', { details: { requiresReview: true } }); });
        const instance = service({ checkPlan }), args = input('set', { at: 0, value: '<script>unreviewed()</script>' });
        const done = await begin(instance, args);
        expect(done).toEqual({ state: 'done', result: args.value, requiresReview: true, revision: 0, scopes: [], closures: [], breakControllers: [] });
        expect(readChat(chatFile)).toEqual([rows[0], { ...rows[1], extra: { ...rows[1].extra, reasoning: args.value, reasoning_type: 'manual' } }, rows[2]]);
        expect(fs.readFileSync(path.join(directories.root, 'settings.json'))).toEqual(settings);
        expect(checkPlan).toHaveBeenCalledTimes(1);
        expect(await observe(instance, args.invocationId)).toEqual(done);
        expect(await instance.dispatch('slash.cancel', { invocationId: args.invocationId })).toEqual({ stopped: false });
    });
    test.each([
        ['omitted', {}, 502], ['Number rather than parseInt', { at: '0tail' }, 502], ['hexadecimal', { at: '0x0' }, 0],
        ['blank', { at: '' }, 0], ['null', { at: null }, 0], ['finite number beyond the display window', { at: 501 }, 501], ['exponent', { at: '5e2' }, 500],
    ])('sets the complete native conversation using the %s index', async (_label, at, index) => {
        const rows = Array.from({ length: 503 }, (_, id) => ({ name: 'Aria', is_user: false, mes: `Row ${id}`, extra: { reasoning: `Old ${id}`, opaque: id } }));
        writeChat(chatFile, [initial[0], ...rows]);
        const args = input('set', at), done = await begin(service(), args);
        expect(done).toMatchObject({ state: 'done', result: 'Manual thought', requiresReview: true });
        expect(readChat(chatFile)).toEqual([initial[0], ...rows.map((row, id) => id === index ? { ...row, extra: { ...row.extra, reasoning: 'Manual thought', reasoning_type: 'manual' } } : row)]);
    });
    test.each(['missing', 'primitive', 'existing'])('empty reasoning still publishes a manual value with %s extra', async mode => {
        const message = { name: 'Aria', mes: 'Greeting', ...(mode === 'primitive' ? { extra: 'old' } : mode === 'existing' ? { extra: { reasoning: 'Old', opaque: 'keep' } } : {}) };
        writeChat(chatFile, [initial[0], message]);
        const done = await begin(service(), input('set', { value: '' }));
        expect(done).toMatchObject({ state: 'done', result: '', requiresReview: true });
        expect(readChat(chatFile)).toEqual([initial[0], { ...message, extra: { ...(mode === 'existing' ? message.extra : {}), reasoning: '', reasoning_type: 'manual' } }]);
    });
    test('missing rows and invalid Number indexes return an empty string without retirement or storage writes', async () => {
        const instance = service(), before = fs.readFileSync(chatFile);
        for (const at of [-1, 0.5, 1, 'Infinity', '-Infinity']) {
            const done = await begin(instance, input('set', { at }));
            expect(done).toMatchObject({ state: 'done', result: '' });
            expect(done).not.toHaveProperty('requiresReview');
            expect(fs.readFileSync(chatFile)).toEqual(before);
        }
        writeChat(chatFile, [initial[0]]);
        const empty = fs.readFileSync(chatFile), done = await begin(instance, input());
        expect(done).toMatchObject({ state: 'done', result: '' });
        expect(done).not.toHaveProperty('requiresReview');
        expect(fs.readFileSync(chatFile)).toEqual(empty);
        expect(await drive(instance, start('/incglobalvar count'))).toMatchObject({ state: 'done', result: { pipe: '1' } });
    });
    test.each([false, true])('group writes retain actual row zero and opaque/swipe fields with headerPresent=%s', async headerPresent => {
        saveGroup(session, { groupId: 'Reasoning', group: { name: 'Reasoning', members: [], chats: ['shared'], chat_id: 'shared' } });
        const file = path.join(directories.groupChats, 'shared.jsonl'), selected = { groupId: 'Reasoning', chatId: 'shared' };
        const message = { name: 'Historical', mes: 'First', opaque: { keep: true }, swipe_id: 0, swipes: ['First', 'Other'], swipe_info: [{ extra: { reasoning: 'Saved swipe' } }, { opaque: 'saved' }] };
        const header = { chat_metadata: {}, opaque: { header: true } }, rows = headerPresent ? [header, message] : [message];
        fs.writeFileSync(file, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
        stopBrowserExecution(session, { ownerId: owner.ownerId, executionId: owner.executionId, realmDestroyed: true });
        grant(['dom', 'data'], selected, file);
        const done = await begin(service({ selection: selected }), input('set', { at: 0 }));
        expect(done).toMatchObject({ state: 'done', result: 'Manual thought', requiresReview: true });
        expect(readChat(file)).toEqual([...(headerPresent ? [header] : []), { ...message, extra: { reasoning: 'Manual thought', reasoning_type: 'manual' } }]);
    });
    test.each(['NATIVE THOUGHT', '^Native', 'Native thought'])('applies exact/fuzzy/same-name template %s without copying behavioral flags or provider settings', async name => {
        const file = templateFixture(), template = fs.readFileSync(file), before = readSettings(directories), chat = fs.readFileSync(chatFile);
        const done = await begin(service(), input('template', { name }));
        expect(done).toMatchObject({ state: 'done', result: 'Native thought', requiresReview: true, scopes: [], closures: [] });
        const after = readSettings(directories);
        expect(after.power_user.reasoning).toEqual({ name: 'Native thought', prefix: '<r>', suffix: '</r>', separator: '\n', auto_parse: false, show_hidden: true, opaque: { keep: true } });
        expect(after).toEqual({ ...before, power_user: { ...before.power_user, reasoning: after.power_user.reasoning } });
        expect(fs.readFileSync(file)).toEqual(template);
        expect(fs.readFileSync(chatFile)).toEqual(chat);
        expect(JSON.stringify([done, ledger()])).not.toMatch(/trusted-parent-only-credential|trusted-parent-provider/);
    });
    test('template queries and unmatched names are quiet no-ops and retain owner authority', async () => {
        templateFixture();
        const settings = fs.readFileSync(path.join(directories.root, 'settings.json')), instance = service();
        for (const [name, expected] of [['', 'Native thought'], ['zzzzzzzzzzzzzzzz', '']]) {
            const done = await begin(instance, input('template', { name }));
            expect(done).toMatchObject({ state: 'done', result: expected });
            expect(done).not.toHaveProperty('requiresReview');
            expect(fs.readFileSync(path.join(directories.root, 'settings.json'))).toEqual(settings);
        }
        expect(await drive(instance, start('/pass still-approved'))).toMatchObject({ state: 'done', result: { pipe: 'still-approved' } });
    });
    test('a catalog failure after settings publication still retires the realm and never replays selection', async () => {
        templateFixture();
        let published = false;
        const rename = fs.renameSync, readdir = fs.readdirSync;
        const publication = jest.spyOn(fs, 'renameSync').mockImplementation((source, destination) => {
            const result = rename(source, destination);
            if (destination === path.join(directories.root, 'settings.json')) published = true;
            return result;
        });
        const catalog = jest.spyOn(fs, 'readdirSync').mockImplementation((directory, ...args) => {
            if (published && directory === directories.reasoning) throw new ApiError(400, 'validation', 'Reasoning catalog became unreadable after publication.');
            return readdir(directory, ...args);
        });
        const instance = service(), args = input('template'), failed = await begin(instance, args);
        expect(failed).toMatchObject({ state: 'error', requiresReview: true, error: { code: 'validation', requiresReview: true, retryable: false } });
        expect(readSettings(directories).power_user.reasoning.prefix).toBe('<r>');
        const saved = fs.readFileSync(path.join(directories.root, 'settings.json'));
        publication.mockRestore(); catalog.mockRestore();
        expect(await instance.dispatch('reasoning.mutate', args)).toEqual(failed);
        await expect(instance.dispatch('slash.start', start('/incglobalvar count'))).rejects.toMatchObject({ code: 'conflict' });
        expect(fs.readFileSync(path.join(directories.root, 'settings.json'))).toEqual(saved);
    });
    test.each(['file', 'active'])('a stale template %s revision rolls back prepublication mutation flags', async mode => {
        const file = templateFixture(), before = readSettings(directories);
        let checks = 0;
        const instance = service({ checkPlan() {
            if (++checks !== 2) return;
            if (mode === 'file') fs.writeFileSync(file, JSON.stringify({ prefix: 'concurrent', suffix: '', separator: '' }));
            else writeSettings(directories, { ...before, power_user: { ...before.power_user, reasoning: { ...before.power_user.reasoning, prefix: 'concurrent' } } });
        } });
        const failed = await begin(instance, input('template'));
        expect(failed).toMatchObject({ state: 'error', error: { code: 'conflict', retryable: false } });
        expect(failed).not.toHaveProperty('requiresReview');
        expect(readSettings(directories).power_user.reasoning).toEqual({ ...before.power_user.reasoning, ...(mode === 'active' ? { prefix: 'concurrent' } : {}) });
        expect(await drive(instance, start('/pass still-approved'))).toMatchObject({ state: 'done', result: { pipe: 'still-approved' } });
    });
    test.each([
        { invocationId: 'not-a-uuid' }, { action: 'unknown' }, { action: 'set', name: 'not-allowed' }, { value: undefined }, { value: null }, { value: 3 },
        { value: 'x'.repeat(262145) }, { value: 'bad\0value' }, { at: undefined }, { at: true }, { at: {} }, { at: NaN }, { at: Infinity },
        { at: 'x'.repeat(262145) }, { at: 'bad\0index' }, { action: 'template', value: undefined, name: 'Native thought' }, { extra: true },
    ].map((patch, index) => [index, patch]))('rejects exact set/action fields before durable admission: #%i', async (_index, patch) => {
        const instance = service(), before = ledger(), bytes = fs.readFileSync(chatFile);
        await expect(instance.dispatch('reasoning.mutate', input('set', patch))).rejects.toMatchObject({ code: 'validation' });
        expect(ledger()).toEqual(before);
        expect(fs.readFileSync(chatFile)).toEqual(bytes);
    });
    test.each([{ name: undefined }, { name: null }, { name: 1 }, { name: 'x'.repeat(262145) }, { name: 'bad\0name' }, { at: 0 }, { value: '' }].map((patch, index) => [index, patch]))('rejects exact template fields before admission: #%i', async (_index, patch) => {
        const instance = service(), before = ledger(), settings = fs.readFileSync(path.join(directories.root, 'settings.json'));
        await expect(instance.dispatch('reasoning.mutate', input('template', patch))).rejects.toMatchObject({ code: 'validation' });
        expect(ledger()).toEqual(before);
        expect(fs.readFileSync(path.join(directories.root, 'settings.json'))).toEqual(settings);
    });
    test('duplicate starts are observation-only and conflicting payload/action/operation reuse cannot write', async () => {
        const held = heldPlan(), instance = service({ checkPlan: held.checkPlan }), args = input();
        await instance.dispatch('reasoning.mutate', args); await held.entered;
        expect(await instance.dispatch('reasoning.mutate', { ...args })).toEqual({ state: 'pending' });
        await expect(instance.dispatch('reasoning.mutate', { ...args, value: 'Different' })).rejects.toMatchObject({ code: 'conflict' });
        await expect(instance.dispatch('reasoning.mutate', input('template', { invocationId: args.invocationId }))).rejects.toMatchObject({ code: 'conflict' });
        await expect(instance.dispatch('slash.start', start('/incglobalvar count', [], { invocationId: args.invocationId }))).rejects.toMatchObject({ code: 'conflict' });
        await expect(instance.dispatch('presets.mutate', { invocationId: args.invocationId, action: 'delete', name: 'Source' })).rejects.toMatchObject({ code: 'conflict' });
        held.release();
        const done = await until(instance, args.invocationId);
        expect(done).toMatchObject({ state: 'done', result: 'Manual thought', requiresReview: true });
        writeChat(chatFile, initial);
        expect(await instance.dispatch('reasoning.mutate', args)).toEqual(done);
        const reconstructed = service();
        expect(await reconstructed.dispatch('reasoning.mutate', args)).toEqual(done);
        expect(await observe(reconstructed, args.invocationId)).toEqual(done);
        await expect(reconstructed.dispatch('reasoning.mutate', { ...args, at: 0 })).rejects.toMatchObject({ code: 'conflict' });
        expect(readChat(chatFile)).toEqual(initial);
        expect(variables().global.count).toBe(0);
        expect(Object.values(ledger().requests)).toHaveLength(1);
    });
    test('publication immediately fences competing callbacks, retained closures, and all new native/browser roots', async () => {
        const instance = service(), retained = start('/bridge {: /incglobalvar count :}', [command('bridge')]);
        await instance.dispatch('slash.start', retained);
        const callback = await until(instance, retained.invocationId);
        await ack(instance, retained, callback, 'retained');
        const completed = await until(instance, retained.invocationId);
        const pendingInput = start('/hold | /incglobalvar count', [command('hold')]);
        await instance.dispatch('slash.start', pendingInput);
        const pendingCallback = await until(instance, pendingInput.invocationId);
        const args = input(), done = await begin(instance, args);
        expect(done).toMatchObject({ state: 'done', result: 'Manual thought', requiresReview: true });
        await expect(ack(instance, pendingInput, pendingCallback, 'late')).rejects.toMatchObject({ code: 'conflict' });
        expect(await until(instance, pendingInput.invocationId)).toMatchObject({ state: 'error', requiresReview: true });
        await expect(instance.dispatch('slash.call', { invocationId: retained.invocationId, callId: crypto.randomUUID(), method: 'closure.execute', target: callback.value.id, args: [], ...graph(completed) })).rejects.toMatchObject({ code: 'conflict' });
        for (const commandText of ['/incglobalvar count', '/hold']) await expect(instance.dispatch('slash.start', start(commandText, [command('hold')]))).rejects.toMatchObject({ code: 'conflict' });
        await expect(instance.dispatch('reasoning.mutate', input())).rejects.toMatchObject({ code: 'conflict' });
        await expect(instance.dispatch('presets.mutate', { invocationId: crypto.randomUUID(), action: 'delete', name: 'Source' })).rejects.toMatchObject({ code: 'conflict' });
        expect(await instance.dispatch('slash.start', retained)).toEqual(completed);
        expect(await instance.dispatch('reasoning.mutate', args)).toEqual(done);
        expect(variables().global.count).toBe(0);
    });
    test.each(['set', 'template'])('cancellation/owner/selection/plan loss before %s publication never writes', async action => {
        if (action === 'template') templateFixture();
        for (const mode of ['cancel', 'owner', 'selection', 'plan']) {
            const held = heldPlan(), selected = selection();
            let live = true, changed = false;
            const instance = service({ selection: selected, assertActive() { if (!live) throw new ApiError(409, 'conflict', 'Owner lost.'); }, async checkPlan() {
                await held.checkPlan();
                if (changed) throw new ApiError(409, 'conflict', 'Exact plan changed.', { details: { requiresReview: true } });
            } }), args = input(action), chat = fs.readFileSync(chatFile), settings = fs.readFileSync(path.join(directories.root, 'settings.json'));
            await instance.dispatch('reasoning.mutate', args); await held.entered;
            if (mode === 'cancel') await instance.dispatch('slash.cancel', { invocationId: args.invocationId });
            if (mode === 'owner') live = false;
            if (mode === 'selection') selected.chatId = 'Changed';
            if (mode === 'plan') changed = true;
            held.release();
            const failed = await until(instance, args.invocationId);
            expect(failed).toMatchObject({ state: 'error', error: { code: 'conflict', retryable: false } });
            if (mode === 'plan') expect(failed).toHaveProperty('requiresReview', true);
            else expect(failed).not.toHaveProperty('requiresReview');
            expect(fs.readFileSync(chatFile)).toEqual(chat);
            expect(fs.readFileSync(path.join(directories.root, 'settings.json'))).toEqual(settings);
        }
        expect(variables().global.count).toBe(0);
    });
    test.each(['set', 'template'])('reconstructed pending %s admission only observes unknown and cannot replay after cancellation', async action => {
        if (action === 'template') templateFixture();
        const held = heldPlan(), first = service({ checkPlan: held.checkPlan }), args = input(action), before = fs.readFileSync(chatFile), settings = fs.readFileSync(path.join(directories.root, 'settings.json'));
        await first.dispatch('reasoning.mutate', args); await held.entered;
        const second = service(), unknown = await second.dispatch('reasoning.mutate', args);
        expect(unknown).toMatchObject({ state: 'error', requiresReview: true, error: { code: 'unknown', requiresReview: true, retryable: false } });
        expect(await second.dispatch('reasoning.mutate', args)).toEqual(unknown);
        expect(await observe(second, args.invocationId)).toEqual(unknown);
        first.dispose(); held.release();
        expect(await until(first, args.invocationId)).toMatchObject({ state: 'error' });
        expect(fs.readFileSync(chatFile)).toEqual(before);
        expect(fs.readFileSync(path.join(directories.root, 'settings.json'))).toEqual(settings);
    });
    test.each([['set', false], ['set', true], ['template', false], ['template', true]])('%s storage failure with reachedDisk=%s is uncertain, review-required, and never replayed', async (action, reachedDisk) => {
        if (action === 'template') templateFixture();
        const target = action === 'set' ? chatFile : path.join(directories.root, 'settings.json'), before = fs.readFileSync(target), rename = fs.renameSync;
        let attempts = 0;
        const fault = jest.spyOn(fs, 'renameSync').mockImplementation((source, destination) => {
            if (destination === target) {
                attempts++;
                if (reachedDisk) rename(source, destination);
                throw Object.assign(Error('Native reasoning storage publication failed.'), { code: 'EIO' });
            }
            return rename(source, destination);
        });
        const instance = service(), args = input(action), failed = await begin(instance, args);
        expect(failed).toMatchObject({ state: 'error', requiresReview: true, error: { code: 'unknown', requiresReview: true, retryable: false } });
        expect(attempts).toBe(1);
        if (!reachedDisk) expect(fs.readFileSync(target)).toEqual(before);
        else if (action === 'set') expect(readChat(chatFile)[1].extra).toEqual({ reasoning: 'Manual thought', reasoning_type: 'manual' });
        else expect(readSettings(directories).power_user.reasoning.prefix).toBe('<r>');
        const saved = fs.readFileSync(target);
        fault.mockRestore();
        expect(await instance.dispatch('reasoning.mutate', args)).toEqual(failed);
        expect(await service().dispatch('reasoning.mutate', args)).toEqual(failed);
        expect(fs.readFileSync(target)).toEqual(saved);
        await expect(instance.dispatch('slash.start', start('/incglobalvar count'))).rejects.toMatchObject({ code: 'conflict' });
        expect(variables().global.count).toBe(0);
    });
    test.each([false, true])('a failed terminal receipt after publication remains unknown and fences reconstructed replay (live=%s)', async live => {
        const account = sha(JSON.stringify([path.resolve(root), session.handle]));
        const receipt = path.join(root, 'api-v1-tavern-helper-browser', account, 'operations', `${owner.ownerId}.json`), rename = fs.renameSync;
        const fault = jest.spyOn(fs, 'renameSync').mockImplementation((source, destination) => {
            if (destination === receipt && readChat(chatFile)[1].extra?.reasoning === 'Manual thought') throw Object.assign(Error('Reasoning terminal receipt failed.'), { code: 'EIO' });
            return rename(source, destination);
        });
        const instance = service(live ? { withReasoning: async (_index, _value, publish) => {
            publish(); return { revision: sha(fs.readFileSync(chatFile)) };
        } } : {}), args = input();
        await instance.dispatch('reasoning.mutate', args);
        const failed = await untilReceiptFailure(instance, args.invocationId);
        expect(failed).toMatchObject({ state: 'error', requiresReview: true, error: { code: 'unknown', requiresReview: true, retryable: false } });
        expect(instance.observeFailure(args.invocationId)).toEqual(failed);
        await expect(observe(instance, args.invocationId)).rejects.toMatchObject({ code: 'conflict' });
        expect(readChat(chatFile)[1].extra.reasoning).toBe('Manual thought');
        fault.mockRestore();
        await expect(service().dispatch('reasoning.mutate', args)).rejects.toMatchObject({ code: 'conflict' });
        expect(readChat(chatFile)[1].extra.reasoning).toBe('Manual thought');
    });
});

describe('durable owner-bound no replay', () => {
    test('observes duplicate starts, rejects argument conflicts, and acknowledges a dynamic alias once', async () => {
        const instance = service();
        const input = start('/incglobalvar count | /old-name tag=one tag=two payload | /incglobalvar count', [command('original-name', { commandId: 'stable-command', names: ['old-name', 'current-alias'], namedArgumentList: [{ name: 'tag', acceptsMultiple: true }] })]);
        await instance.dispatch('slash.start', input);
        const callback = await until(instance, input.invocationId);
        expect(callback).toMatchObject({ state: 'callback', kind: 'command', commandId: 'stable-command', args: { tag: ['one', 'two'] }, value: 'payload' });
        expect(await instance.dispatch('slash.start', JSON.parse(JSON.stringify(input)))).toEqual(callback);
        await expect(instance.dispatch('slash.start', { ...input, command: '/incglobalvar count' })).rejects.toMatchObject({ code: 'conflict' });
        expect(variables().global.count).toBe(1);
        const acknowledgement = { invocationId: input.invocationId, callbackId: callback.callbackId, result: 'browser-result', ...graph(callback) };
        expect(await instance.dispatch('slash.ack', acknowledgement)).toEqual({ acknowledged: true, revision: 1 });
        expect(await instance.dispatch('slash.ack', JSON.parse(JSON.stringify(acknowledgement)))).toEqual({ acknowledged: true, revision: 1 });
        await expect(instance.dispatch('slash.ack', { ...acknowledgement, result: 'different' })).rejects.toMatchObject({ code: 'conflict' });
        const done = await until(instance, input.invocationId);
        expect(done).toMatchObject({ state: 'done', result: { pipe: '2' } });
        expect(await instance.dispatch('slash.start', input)).toEqual(done);
        expect(variables().global.count).toBe(2);
        expect(Object.values(ledger().requests)).toHaveLength(2);
    });
    test('acknowledges nested cross-realm JSON values but rejects custom prototypes', async () => {
        const instance = service(), input = start('/old-name value', [command('stable-command', { commandId: 'stable-command', names: ['old-name'] })]);
        await instance.dispatch('slash.start', input);
        const callback = await until(instance, input.invocationId);
        const acknowledgement = result => ({ invocationId: input.invocationId, callbackId: callback.callbackId, result, ...graph(callback) });
        const custom = Object.create({ inherited: true });
        await expect(instance.dispatch('slash.ack', acknowledgement(custom))).rejects.toMatchObject({ code: 'validation' });
        const crossRealm = runInNewContext('({ nested: [{ value: 17 }] })');
        await expect(instance.dispatch('slash.ack', acknowledgement(crossRealm))).resolves.toMatchObject({ acknowledged: true });
        await expect(until(instance, input.invocationId)).resolves.toMatchObject({ state: 'done' });
    });

    test('uses only actual snapshot registry names rather than stale aliases or canonical names', async () => {
        const output = await drive(service(), start('/pass native', [command('pass', { names: ['actual-only'] })]));
        expect(output).toMatchObject({ state: 'done', result: { pipe: 'native' } });
        const registered = service();
        const input = start('/actual-only browser', [command('pass', { names: ['actual-only'] })]);
        expect(await drive(registered, input, () => 'dynamic')).toMatchObject({ state: 'done', result: { pipe: 'dynamic' } });
    });
    test('restores completed receipts and fences pending admissions after service reconstruction', async () => {
        const first = service(), completed = start('/incglobalvar count | /getglobalvar count');
        const terminal = await drive(first, completed);
        const { progress, ...receipt } = terminal;
        expect(progress).toMatchObject({ done: 2, total: 2 });
        expect(await service().dispatch('slash.start', completed)).toEqual(receipt);
        expect(variables().global.count).toBe(1);
        const pendingInput = start('/incglobalvar count | /hold | /incglobalvar count', [command('hold')]);
        await first.dispatch('slash.start', pendingInput);
        const callback = await until(first, pendingInput.invocationId);
        expect(callback.state).toBe('callback');
        const reconstructed = service();
        expect(await reconstructed.dispatch('slash.start', pendingInput)).toMatchObject({ state: 'error', error: { code: 'unknown', retryable: false } });
        expect(variables().global.count).toBe(2);
        await expect(ack(reconstructed, pendingInput, callback)).rejects.toMatchObject({ code: 'conflict' });
        first.dispose();
        await new Promise(resolve => setTimeout(resolve, 5));
        expect(variables().global.count).toBe(2);
    });
    test('reports an unconfirmed terminal receipt as unknown without executing its saved command again', async () => {
        const instance = service(), input = start('/incglobalvar count');
        const account = sha(JSON.stringify([path.resolve(root), session.handle]));
        const file = path.join(root, 'api-v1-tavern-helper-browser', account, 'operations', `${owner.ownerId}.json`);
        const rename = fs.renameSync;
        const fault = jest.spyOn(fs, 'renameSync').mockImplementation((source, destination) => {
            if (destination === file && variables().global.count === 1) throw Object.assign(Error('Terminal receipt publication failed'), { code: 'EIO' });
            return rename(source, destination);
        });
        await instance.dispatch('slash.start', input);
        const output = await until(instance, input.invocationId);
        expect(output).toMatchObject({ state: 'error', error: { code: 'unknown', retryable: false } });
        await expect(instance.dispatch('slash.start', input)).rejects.toMatchObject({ code: 'conflict' });
        expect(variables().global.count).toBe(1);
        fault.mockRestore();
        await expect(service().dispatch('slash.start', input)).rejects.toMatchObject({ code: 'conflict' });
        expect(variables().global.count).toBe(1);
    });

    test('callback failure terminates the pipeline and redacts bearer values from its receipt', async () => {
        const instance = service(), input = start('/fail | /setglobalvar key=late forbidden', [command('fail')]);
        await instance.dispatch('slash.start', input);
        const callback = await until(instance, input.invocationId);
        await instance.dispatch('slash.ack', { invocationId: input.invocationId, callbackId: callback.callbackId, error: { message: 'Authorization: Bearer callback-only-secret' }, ...graph(callback) });
        const output = await until(instance, input.invocationId);
        expect(output).toMatchObject({ state: 'error', error: { retryable: false } });
        expect(JSON.stringify(output)).not.toContain('callback-only-secret');
        expect(JSON.stringify(ledger())).not.toContain('callback-only-secret');
        expect(variables().global).toEqual({ count: 0 });
    });
});

describe('native scoped value codec and nested member tasks', () => {
    test('executes nested closure/subcommand callbacks without holding the parent callback queue', async () => {
        const instance = service();
        const input = start('/let token parent | /bridge {: /var token child | /inner {{var::token}} :} | /pass {{pipe}}/{{var::token}}', [command('bridge'), command('inner')]);
        await instance.dispatch('slash.start', input);
        const parent = await until(instance, input.invocationId);
        expect(parent.value[marker]).toBe('closure');
        const snapshot = graph(parent);
        const rootScope = snapshot.scopes.find(scope => scope.id === parent.args._scope.id);
        rootScope.variables.token = 'browser';
        const call = { invocationId: input.invocationId, callId: crypto.randomUUID(), method: 'closure.execute', target: parent.value.id, args: [], ...snapshot };
        expect(await instance.dispatch('slash.call', call)).toEqual({ state: 'pending' });
        await expect(ack(instance, input, parent, 'premature')).rejects.toMatchObject({ code: 'conflict' });
        const inner = await until(instance, input.invocationId, call.callId);
        expect(inner).toMatchObject({ state: 'callback', commandId: 'inner', value: 'child', revision: 1 });
        const nested = { invocationId: input.invocationId, callId: crypto.randomUUID(), method: 'executeSubcommand', target: inner.callbackId, args: ['/var token nested | /pass {{var::token}}', inner.args._scope], ...graph(inner) };
        await instance.dispatch('slash.call', nested);
        const nestedDone = await until(instance, input.invocationId, nested.callId);
        expect(nestedDone).toMatchObject({ state: 'done', result: { pipe: 'nested' }, revision: 2 });
        await ack(instance, input, inner, `inner:${nestedDone.result.pipe}`, nestedDone);
        const closureDone = await until(instance, input.invocationId, call.callId);
        expect(closureDone).toMatchObject({ state: 'done', result: { pipe: 'inner:nested' }, revision: 3 });
        expect(await instance.dispatch('slash.call', call)).toEqual(closureDone);
        await expect(instance.dispatch('slash.call', { ...call, args: ['different'] })).rejects.toMatchObject({ code: 'conflict' });
        await ack(instance, input, parent, closureDone.result.pipe, closureDone);
        expect(await until(instance, input.invocationId)).toMatchObject({ state: 'done', result: { pipe: 'inner:nested/nested' } });
    });
    test('supports synchronous browser getCopy/parse descriptors and native async execution', async () => {
        const instance = service(), input = start('/let token captured | /bridge {: /pass {{var::token}} :}', [command('bridge')]);
        await instance.dispatch('slash.start', input);
        const callback = await until(instance, input.invocationId);
        const state = graph(callback), original = state.closures.find(value => value.id === callback.value.id);
        expect(original.commandCount).toBe(1);
        const copiedScope = JSON.parse(JSON.stringify(state.scopes.find(value => value.id === original.scope)));
        copiedScope.id = `browser:${crypto.randomUUID()}`;
        state.scopes.push(copiedScope);
        const copy = { ...original, id: `browser:${crypto.randomUUID()}`, scope: copiedScope.id, copyOf: original.id };
        state.closures.push(copy);
        const copiedCall = { invocationId: input.invocationId, callId: crypto.randomUUID(), method: 'closure.execute', target: copy.id, args: [], ...state };
        await instance.dispatch('slash.call', copiedCall);
        const copiedDone = await until(instance, input.invocationId, copiedCall.callId);
        expect(copiedDone).toMatchObject({ state: 'done', result: { pipe: 'captured' } });
        expect(copiedDone.closures.find(value => value.id === copy.id).commandCount).toBe(1);
        const parsedState = graph(copiedDone), parsedScope = { id: `browser:${crypto.randomUUID()}`, parent: callback.args._scope.id, variables: {}, variableNames: [], macros: {}, pipe: undefinedValue };
        parsedState.scopes.push(parsedScope);
        const parsed = { id: `browser:${crypto.randomUUID()}`, scope: parsedScope.id, executeNow: false, argumentList: [], providedArgumentList: [], rawText: '/pass parsed', fullText: '/pass parsed', sourceText: '/pass parsed', context: callback.callbackId };
        parsedState.closures.push(parsed);
        const parsedCall = { invocationId: input.invocationId, callId: crypto.randomUUID(), method: 'closure.execute', target: parsed.id, args: [], ...parsedState };
        await instance.dispatch('slash.call', parsedCall);
        const parsedDone = await until(instance, input.invocationId, parsedCall.callId);
        expect(parsedDone).toMatchObject({ state: 'done', result: { pipe: 'parsed' } });
        expect(parsedDone.closures.find(value => value.id === parsed.id).commandCount).toBe(1);
        await ack(instance, input, callback, 'done', parsedDone);
        expect(await until(instance, input.invocationId)).toMatchObject({ state: 'done', result: { pipe: 'done' } });
    });

    test.each(['default', 'provided'])('executes closure parameters from edited %s argument-assignment graph values', async kind => {
        const instance = service(), input = start('/bridge {: value=default /pass {{var::value}} :}', [command('bridge')]);
        await instance.dispatch('slash.start', input);
        const callback = await until(instance, input.invocationId), state = graph(callback);
        const closure = state.closures.find(item => item.id === callback.value.id);
        expect(closure.argumentList[0]).toMatchObject({ name: 'value', value: 'default' });
        closure.argumentList[0].value = 'changed-default';
        if (kind === 'provided') closure.providedArgumentList.push({ name: 'value', value: 'overridden' });
        const call = { invocationId: input.invocationId, callId: crypto.randomUUID(), method: 'closure.execute', target: closure.id, args: [], ...state };
        await instance.dispatch('slash.call', call);
        const done = await until(instance, input.invocationId, call.callId), expected = kind === 'provided' ? 'overridden' : 'changed-default';
        expect(done).toMatchObject({ state: 'done', result: { pipe: expected } });
        await ack(instance, input, callback, expected, done);
        expect(await until(instance, input.invocationId)).toMatchObject({ state: 'done', result: { pipe: expected } });
    });
    test('preserves closure substituteParams as an async method with an explicit source scope', async () => {
        const instance = service(), input = start('/let token scoped | /bridge {: /pass body :}', [command('bridge')]);
        await instance.dispatch('slash.start', input);
        const callback = await until(instance, input.invocationId);
        const call = { invocationId: input.invocationId, callId: crypto.randomUUID(), method: 'closure.substituteParams', target: callback.value.id, args: ['{{var::token}}', callback.args._scope], ...graph(callback) };
        await instance.dispatch('slash.call', call);
        const result = await until(instance, input.invocationId, call.callId);
        expect(result).toMatchObject({ state: 'done', result: 'scoped' });
        await ack(instance, input, callback, result.result, result);
        expect(await until(instance, input.invocationId)).toMatchObject({ state: 'done', result: { pipe: 'scoped' } });
    });
    test('shares native loop break controllers with nested closures and suppresses later commands', async () => {
        const instance = service(), input = start('/times 2 {: /bridge {: /pass unused :} | /incglobalvar count :}', [command('bridge')]);
        await instance.dispatch('slash.start', input);
        const callback = await until(instance, input.invocationId), state = graph(callback);
        const closure = state.closures.find(value => value.id === callback.value.id);
        expect(closure.breakController).toEqual(expect.any(String));
        const controller = state.breakControllers.find(value => value.id === closure.breakController);
        expect(controller).toEqual({ id: closure.breakController, isBreak: false });
        controller.isBreak = true;
        await ack(instance, input, callback, 'browser-break', state);
        expect(await until(instance, input.invocationId)).toMatchObject({ state: 'done', result: { pipe: 'browser-break' }, breakControllers: [{ id: controller.id, isBreak: true }] });
        expect(variables().global.count).toBe(0);
    });
    test('preserves controller identity through initial variables, macros, pipes and callback results', async () => {
        const instance = service(), scopeId = `browser:${crypto.randomUUID()}`, controllerId = `browser:${crypto.randomUUID()}`;
        const reference = { [marker]: 'breakController', id: controllerId };
        const input = start('/bridge {: /var key=control index=isBreak as=boolean true | /incglobalvar count :}', [command('bridge')], {
            initialScope: { root: scopeId, revision: 0, scopes: [{ id: scopeId, parent: null, variables: { control: reference }, variableNames: ['control'], macros: { sharedControl: reference }, pipe: reference }], closures: [], breakControllers: [{ id: controllerId, isBreak: false }] },
        });
        await instance.dispatch('slash.start', input);
        const callback = await until(instance, input.invocationId), state = graph(callback);
        expect(state.scopes.find(value => value.id === scopeId)).toMatchObject({ variables: { control: reference }, macros: { sharedControl: reference }, pipe: reference });
        state.closures.find(value => value.id === callback.value.id).breakController = controllerId;
        const call = { invocationId: input.invocationId, callId: crypto.randomUUID(), method: 'closure.execute', target: callback.value.id, args: [], ...state };
        await instance.dispatch('slash.call', call);
        const done = await until(instance, input.invocationId, call.callId);
        expect(done).toMatchObject({ state: 'done', result: { isBreak: true }, breakControllers: [{ id: controllerId, isBreak: true }] });
        expect(done.scopes.find(value => value.id === scopeId)).toMatchObject({ variables: { control: reference }, macros: { sharedControl: reference }, pipe: reference });
        expect(variables().global.count).toBe(0);
        await ack(instance, input, callback, reference, done);
        const output = await until(instance, input.invocationId);
        expect(output).toMatchObject({ state: 'done', result: { pipe: '{"isBreak":true}' }, breakControllers: [{ id: controllerId, isBreak: true }] });
        expect(output.scopes.find(value => value.id === scopeId).variables.control).toEqual(reference);
    });
    test('keeps getCopy controllers shared across sparse graphs and supports reset, rebind and explicit null', async () => {
        const instance = service(), input = start('/bridge {: /incglobalvar count | /break stopped | /incglobalvar count :}', [command('bridge')]);
        await instance.dispatch('slash.start', input);
        const callback = await until(instance, input.invocationId), state = graph(callback);
        const original = state.closures.find(value => value.id === callback.value.id), controllerId = `browser:${crypto.randomUUID()}`;
        original.breakController = controllerId;
        state.breakControllers.push({ id: controllerId, isBreak: false });
        const execute = async (snapshot, target = original.id) => {
            const call = { invocationId: input.invocationId, callId: crypto.randomUUID(), method: 'closure.execute', target, args: [], ...snapshot };
            await instance.dispatch('slash.call', call);
            return until(instance, input.invocationId, call.callId);
        };
        let done = await execute(state);
        expect(done).toMatchObject({ state: 'done', result: { pipe: 'stopped', isBreak: true }, breakControllers: [{ id: controllerId, isBreak: true }] });
        expect(variables().global.count).toBe(1);
        const copiedState = graph(done), copiedScope = JSON.parse(JSON.stringify(copiedState.scopes.find(value => value.id === original.scope)));
        copiedScope.id = `browser:${crypto.randomUUID()}`;
        copiedState.scopes.push(copiedScope);
        const copy = { ...copiedState.closures.find(value => value.id === original.id), id: `browser:${crypto.randomUUID()}`, scope: copiedScope.id, copyOf: original.id };
        delete copy.breakController;
        copiedState.closures.push(copy);
        for (const closure of copiedState.closures) delete closure.breakController;
        delete copiedState.breakControllers;
        done = await execute(copiedState, copy.id);
        expect(done).toMatchObject({ state: 'done', result: { isBreak: true }, breakControllers: [{ id: controllerId, isBreak: true }] });
        expect(done.closures.find(value => value.id === copy.id).breakController).toBe(controllerId);
        expect(variables().global.count).toBe(1);
        const unchanged = graph(done);
        unchanged.breakControllers = [];
        done = await execute(unchanged, original.id);
        expect(done).toMatchObject({ state: 'done', result: { isBreak: true }, breakControllers: [{ id: controllerId, isBreak: true }] });
        expect(variables().global.count).toBe(1);
        const reset = graph(done);
        reset.breakControllers.find(value => value.id === controllerId).isBreak = false;
        done = await execute(reset, copy.id);
        expect(done).toMatchObject({ state: 'done', result: { isBreak: true }, breakControllers: [{ id: controllerId, isBreak: true }] });
        expect(variables().global.count).toBe(2);
        const rebound = graph(done), reboundId = `browser:${crypto.randomUUID()}`;
        rebound.breakControllers.push({ id: reboundId, isBreak: false });
        rebound.closures.find(value => value.id === original.id).breakController = reboundId;
        done = await execute(rebound);
        expect(done).toMatchObject({ state: 'done', result: { isBreak: true } });
        expect(done.breakControllers).toEqual(expect.arrayContaining([{ id: controllerId, isBreak: true }, { id: reboundId, isBreak: true }]));
        expect(done.closures.find(value => value.id === copy.id).breakController).toBe(controllerId);
        expect(variables().global.count).toBe(3);
        const unbound = graph(done);
        unbound.closures.find(value => value.id === original.id).breakController = null;
        done = await execute(unbound);
        expect(done).toMatchObject({ state: 'done', result: { isBreak: false } });
        expect(done.closures.find(value => value.id === original.id).breakController).toBeNull();
        expect(done.breakControllers).toEqual(expect.arrayContaining([{ id: controllerId, isBreak: true }, { id: reboundId, isBreak: true }]));
        expect(variables().global.count).toBe(5);
        await ack(instance, input, callback, 'done', done);
        expect(await until(instance, input.invocationId)).toMatchObject({ state: 'done', result: { pipe: 'done' } });
    });
    test('does not replay a durable nested call whose browser callback was lost', async () => {
        const first = service(), input = start('/bridge {: /incglobalvar count | /hold | /incglobalvar count :}', [command('bridge'), command('hold')]);
        await first.dispatch('slash.start', input);
        const callback = await until(first, input.invocationId);
        const call = { invocationId: input.invocationId, callId: crypto.randomUUID(), method: 'closure.execute', target: callback.value.id, args: [], ...graph(callback) };
        await first.dispatch('slash.call', call);
        expect(await until(first, input.invocationId, call.callId)).toMatchObject({ state: 'callback', commandId: 'hold' });
        const reconstructed = service();
        expect(await reconstructed.dispatch('slash.start', input)).toMatchObject({ state: 'error', error: { code: 'unknown' } });
        expect(await reconstructed.dispatch('slash.call', call)).toMatchObject({ state: 'error', error: { code: 'unknown' } });
        expect(variables().global.count).toBe(1);
        first.dispose();
        await new Promise(resolve => setTimeout(resolve, 5));
        expect(variables().global.count).toBe(1);
    });
});

describe('fences, graph validation, and bounded admission', () => {
    test('aborts a hanging callback and rejects its late acknowledgement without a late write', async () => {
        const instance = service(), input = start('/hold | /setglobalvar key=late forbidden', [command('hold')]);
        await instance.dispatch('slash.start', input);
        const callback = await until(instance, input.invocationId);
        services.at(-1).abort.abort('realm destroyed');
        expect(await observe(instance, input.invocationId)).toMatchObject({ state: 'error', error: { retryable: false } });
        await expect(ack(instance, input, callback, 'late')).rejects.toMatchObject({ code: 'conflict' });
        await new Promise(resolve => setTimeout(resolve, 5));
        expect(variables().global).toEqual({ count: 0 });
    });
    test('fences the approved selection before resuming a callback', async () => {
        const selected = selection(), instance = service({ selection: selected });
        const input = start('/hold | /setglobalvar key=late forbidden', [command('hold')]);
        await instance.dispatch('slash.start', input);
        const callback = await until(instance, input.invocationId);
        selected.chatId = 'Changed';
        await expect(ack(instance, input, callback)).rejects.toMatchObject({ code: 'conflict' });
        instance.dispose();
        expect(variables().global).toEqual({ count: 0 });
    });
    test('requires data approval but never provider/generation approval or provider credentials', async () => {
        const fetch = jest.spyOn(globalThis, 'fetch');
        const output = await drive(service(), start('/pass {{user}} | /return safe'));
        expect(output).toMatchObject({ state: 'done', result: { pipe: 'safe' } });
        const unsupported = await drive(service(), start('/gen bill-me'));
        expect(unsupported).toMatchObject({ state: 'done', result: { isError: true } });
        expect(fetch).not.toHaveBeenCalled();
        const visible = JSON.stringify([output, unsupported, ledger()]);
        expect(visible).not.toMatch(/trusted-parent-only-credential|trusted-parent-provider|custom_include_headers/);
        // A different real account/owner with DOM-only approval is independently denied.
        const otherRoot = path.join(root, 'dom-only'); fs.mkdirSync(otherRoot);
        const other = { ...session, directories: { ...directories, root: otherRoot }, handle: 'dom-only-account' };
        const plan = { bundleDigest: sha('bundle'), bridgeVersion: 'browser-bridge-v4', selection: {}, scripts: [] };
        const approved = saveBrowserExecutionGrant(other, { expectedRevision: readBrowserExecutionGrant(other).revision, plan, capabilities: ['dom'], confirmExecution: true });
        const admitted = admitBrowserExecution(other, { admissionId: crypto.randomUUID(), expectedGrantRevision: approved.revision, plan }).owner;
        const denied = createBrowserSlashService({ session: other, request, identity: { ownerId: admitted.ownerId, executionId: admitted.executionId, grantRevision: admitted.grantRevision }, selection: {}, signal: new AbortController().signal, assertActive() {} });
        services.push({ service: denied });
        await expect(denied.dispatch('slash.start', start('/pass forbidden'))).rejects.toMatchObject({ code: 'confirmation_required' });
    });
    test('returns an observable requiresReview terminal after a saved transcript change, then stops the pipeline', async () => {
        const original = sha(fs.readFileSync(chatFile));
        let reviewRequired = false;
        const instance = service({
            assertActive() { if (reviewRequired) throw new ApiError(409, 'conflict', 'A fresh browser review is required.', { details: { requiresReview: true } }); },
            checkPlan() { if (sha(fs.readFileSync(chatFile)) !== original) { reviewRequired = true; throw new ApiError(409, 'conflict', 'Saved transcript requires review.', { details: { requiresReview: true } }); } },
        });
        const input = start('/send native-message | /setglobalvar key=late forbidden');
        const output = await drive(instance, input);
        expect(output).toMatchObject({ state: 'error', requiresReview: true, error: { requiresReview: true, retryable: false } });
        expect(readChat(chatFile).at(-1).mes).toBe('native-message');
        expect(variables().global).toEqual({ count: 0 });
        expect(await observe(instance, input.invocationId)).toEqual(output);
        await expect(instance.dispatch('slash.start', start('/pass forbidden'))).rejects.toMatchObject({ code: 'conflict' });
    });
    test.each(['parent-cycle', 'copy-cycle', 'unknown-native-scope', 'unknown-native-closure', 'stale-revision'])('fences %s graphs without dispatching the next native command', async defect => {
        const instance = service(), input = start('/hold {: /pass body :} | /setglobalvar key=late forbidden', [command('hold')]);
        await instance.dispatch('slash.start', input);
        const callback = await until(instance, input.invocationId), state = graph(callback);
        if (defect === 'parent-cycle') state.scopes[0].parent = state.scopes[0].id;
        if (defect === 'unknown-native-scope') state.scopes.push({ id: crypto.randomUUID(), parent: null, variables: {}, variableNames: [], macros: {}, pipe: undefinedValue });
        if (defect === 'unknown-native-closure') state.closures.push({ ...state.closures[0], id: crypto.randomUUID() });
        if (defect === 'stale-revision') state.revision--;
        if (defect === 'copy-cycle') {
            const a = `browser:${crypto.randomUUID()}`, b = `browser:${crypto.randomUUID()}`;
            state.closures.push({ ...state.closures[0], id: a, copyOf: b }, { ...state.closures[0], id: b, copyOf: a });
        }
        await expect(instance.dispatch('slash.ack', { invocationId: input.invocationId, callbackId: callback.callbackId, result: 'bad', ...state })).rejects.toMatchObject({ retryable: false });
        expect(await observe(instance, input.invocationId)).toMatchObject({ state: 'error' });
        await expect(ack(instance, input, callback, 'retry')).rejects.toMatchObject({ code: 'conflict' });
        expect(variables().global).toEqual({ count: 0 });
    });
    test.each(['array', 'boolean', 'missing-boolean', 'duplicate', 'scope-collision', 'closure-collision', 'unknown-native', 'dangling-binding', 'non-string-binding', 'dangling-value', 'marker-extra', 'extra-controller-field', 'object-budget', 'stale-revision'])('fences malformed %s break controller graphs without later effects', async defect => {
        const instance = service(), input = start('/hold {: /pass body :} | /incglobalvar count', [command('hold')]);
        await instance.dispatch('slash.start', input);
        const callback = await until(instance, input.invocationId), state = graph(callback), id = `browser:${crypto.randomUUID()}`;
        state.breakControllers.push({ id, isBreak: false });
        state.closures.find(value => value.id === callback.value.id).breakController = id;
        if (defect === 'array') state.breakControllers = null;
        if (defect === 'boolean') state.breakControllers[0].isBreak = 'false';
        if (defect === 'missing-boolean') delete state.breakControllers[0].isBreak;
        if (defect === 'duplicate') state.breakControllers.push({ id, isBreak: true });
        if (defect === 'scope-collision') state.breakControllers[0].id = state.scopes[0].id;
        if (defect === 'closure-collision') state.breakControllers[0].id = state.closures[0].id;
        if (defect === 'unknown-native') state.breakControllers[0].id = crypto.randomUUID();
        if (defect === 'dangling-binding') state.closures[0].breakController = `browser:${crypto.randomUUID()}`;
        if (defect === 'non-string-binding') state.closures[0].breakController = false;
        if (defect === 'dangling-value') state.scopes[0].variables.control = { [marker]: 'breakController', id: `browser:${crypto.randomUUID()}` };
        if (defect === 'marker-extra') state.scopes[0].variables.control = { [marker]: 'breakController', id, isBreak: false };
        if (defect === 'extra-controller-field') state.breakControllers[0].extra = true;
        if (defect === 'object-budget') state.breakControllers = Array.from({ length: 512 }, () => ({ id: `browser:${crypto.randomUUID()}`, isBreak: false }));
        if (defect === 'stale-revision') state.revision--;
        await expect(ack(instance, input, callback, 'bad', state)).rejects.toMatchObject({ retryable: false });
        expect(await observe(instance, input.invocationId)).toMatchObject({ state: 'error' });
        await expect(ack(instance, input, callback, 'retry')).rejects.toMatchObject({ code: 'conflict' });
        expect(variables().global.count).toBe(0);
    });
    test('rejects malformed initial controllers before durable admission or native effects', async () => {
        const instance = service(), id = `browser:${crypto.randomUUID()}`, controllerId = `browser:${crypto.randomUUID()}`;
        const input = start('/incglobalvar count', [], { initialScope: { root: id, revision: 0, scopes: [{ id, parent: null, variables: {}, variableNames: [], macros: {}, pipe: undefinedValue }], closures: [], breakControllers: [{ id: controllerId, isBreak: 0 }] } });
        await expect(instance.dispatch('slash.start', input)).rejects.toMatchObject({ code: 'validation' });
        expect(variables().global.count).toBe(0);
        expect(Object.values(ledger().requests)).toHaveLength(0);
    });
    test('rejects break controller references owned by another invocation', async () => {
        const instance = service(), commands = [command('hold')];
        const first = start('/times 1 {: /hold {: /pass first :} :}', commands), second = start('/hold | /incglobalvar count', commands);
        await instance.dispatch('slash.start', first); await instance.dispatch('slash.start', second);
        const a = await until(instance, first.invocationId), b = await until(instance, second.invocationId);
        const controller = a.breakControllers.find(value => value.id === a.closures.find(value => value.id === a.value.id).breakController);
        expect(controller).toMatchObject({ isBreak: false });
        await expect(ack(instance, second, b, { [marker]: 'breakController', id: controller.id })).rejects.toMatchObject({ code: 'validation' });
        expect(await observe(instance, second.invocationId)).toMatchObject({ state: 'error' });
        expect(variables().global.count).toBe(0);
    });
    test('includes retained controllers in the cumulative handle budget of sparse graphs', async () => {
        const instance = service(), input = start('/hold {: /pass body :}', [command('hold')]);
        await instance.dispatch('slash.start', input);
        const callback = await until(instance, input.invocationId), state = graph(callback);
        const available = 512 - state.scopes.length - state.closures.length;
        state.breakControllers = Array.from({ length: available }, () => ({ id: `browser:${crypto.randomUUID()}`, isBreak: false }));
        const call = { invocationId: input.invocationId, callId: crypto.randomUUID(), method: 'closure.substituteParams', target: callback.value.id, args: ['safe'], ...state };
        await instance.dispatch('slash.call', call);
        const done = await until(instance, input.invocationId, call.callId);
        expect(done).toMatchObject({ state: 'done', result: 'safe' });
        const overflow = { invocationId: input.invocationId, callId: crypto.randomUUID(), method: 'closure.substituteParams', target: callback.value.id, args: ['forbidden'], revision: done.revision, scopes: [], closures: [], breakControllers: [{ id: `browser:${crypto.randomUUID()}`, isBreak: false }] };
        await instance.dispatch('slash.call', overflow);
        expect(await until(instance, input.invocationId, overflow.callId)).toMatchObject({ state: 'error', error: { code: 'validation' } });
        expect(await observe(instance, input.invocationId)).toMatchObject({ state: 'error' });
        expect(variables().global.count).toBe(0);
    });
    test('counts controller payload bytes before acknowledging or mutating the pending graph', async () => {
        const instance = service(), input = start('/hold | /incglobalvar count', [command('hold')]);
        await instance.dispatch('slash.start', input);
        const callback = await until(instance, input.invocationId), state = graph(callback);
        state.breakControllers.push({ id: 'browser:' + 'x'.repeat(MAX_BROWSER_SLASH_ARGUMENT_BYTES), isBreak: false });
        await expect(ack(instance, input, callback, 'bad', state)).rejects.toMatchObject({ code: 'validation' });
        expect(variables().global.count).toBe(0);
        expect(Object.values(ledger().requests)).toHaveLength(1);
        await ack(instance, input, callback, 'valid');
        expect(await until(instance, input.invocationId)).toMatchObject({ state: 'done', result: { pipe: '1' } });
    });
    test('does not accept a closure handle from another invocation', async () => {
        const instance = service(), commands = [command('hold')];
        const first = start('/hold {: /pass first :}', commands), second = start('/hold {: /pass second :}', commands);
        await instance.dispatch('slash.start', first); await instance.dispatch('slash.start', second);
        const a = await until(instance, first.invocationId), b = await until(instance, second.invocationId);
        const call = { invocationId: second.invocationId, callId: crypto.randomUUID(), method: 'closure.execute', target: a.value.id, args: [], ...graph(b) };
        await instance.dispatch('slash.call', call);
        expect(await until(instance, second.invocationId, call.callId)).toMatchObject({ state: 'error', error: { code: 'validation' } });
        instance.dispose();
    });
    test('rejects concurrent member calls and does not overwrite a newer graph with an old ACK', async () => {
        const instance = service(), input = start('/hold {: /delay 20 | /pass done :}', [command('hold')]);
        await instance.dispatch('slash.start', input);
        const callback = await until(instance, input.invocationId);
        const call = { invocationId: input.invocationId, callId: crypto.randomUUID(), method: 'closure.execute', target: callback.value.id, args: [], ...graph(callback) };
        await instance.dispatch('slash.call', call);
        await expect(instance.dispatch('slash.call', { ...call, callId: crypto.randomUUID() })).rejects.toMatchObject({ code: 'conflict' });
        const done = await until(instance, input.invocationId, call.callId);
        expect(done).toMatchObject({ state: 'done', revision: 1 });
        await expect(ack(instance, input, callback, 'stale')).rejects.toMatchObject({ code: 'conflict' });
        expect(await observe(instance, input.invocationId)).toMatchObject({ state: 'error' });
    });
    test('keeps prototype-like keys as data and escapes codec-looking ordinary objects', async () => {
        const instance = service(), input = start('/hold | /pass', [command('hold')]);
        await instance.dispatch('slash.start', input);
        const callback = await until(instance, input.invocationId), state = graph(callback);
        const scope = state.scopes.find(value => value.id === callback.args._scope.id);
        scope.variables = JSON.parse('{"__proto__":{"slashPollution":true},"constructor":"data"}');
        const result = { [marker]: 'object', entries: [['__proto__', { slashPollution: true }], ['__browserSlash', 'ordinary-data']] };
        await instance.dispatch('slash.ack', { invocationId: input.invocationId, callbackId: callback.callbackId, result, ...state });
        const done = await until(instance, input.invocationId);
        expect(done).toMatchObject({ state: 'done' });
        expect(JSON.parse(done.result.pipe)).toEqual(JSON.parse('{"__proto__":{"slashPollution":true},"__browserSlash":"ordinary-data"}'));
        expect(Object.prototype.slashPollution).toBeUndefined();
    });
    test('rejects oversized callback results without truncation or admitting the ACK', async () => {
        const instance = service(), input = start('/hold | /incglobalvar count', [command('hold')]);
        await instance.dispatch('slash.start', input);
        const callback = await until(instance, input.invocationId);
        await expect(ack(instance, input, callback, 'x'.repeat(MAX_BROWSER_SLASH_ARGUMENT_BYTES + 1))).rejects.toMatchObject({ code: 'validation' });
        expect(variables().global.count).toBe(0);
        expect(Object.values(ledger().requests)).toHaveLength(1);
        await ack(instance, input, callback, 'valid');
        expect(await until(instance, input.invocationId)).toMatchObject({ state: 'done', result: { pipe: '1' } });
    });
    test('bounds active admissions and transport bytes while allowing exact duplicate observation', async () => {
        const instance = service(), inputs = [];
        for (let index = 0; index < MAX_BROWSER_SLASH_ACTIVE; index++) {
            const input = start('/hold', [command('hold')]); inputs.push(input);
            await instance.dispatch('slash.start', input);
            expect((await until(instance, input.invocationId)).state).toBe('callback');
        }
        await expect(instance.dispatch('slash.start', start('/hold', [command('hold')]))).rejects.toMatchObject({ code: 'validation' });
        expect((await instance.dispatch('slash.start', inputs[0])).state).toBe('callback');
        await expect(instance.dispatch('slash.start', start('x'.repeat(MAX_BROWSER_SLASH_ARGUMENT_BYTES + 1)))).rejects.toMatchObject({ code: 'validation' });
        instance.dispose();
    });
});
