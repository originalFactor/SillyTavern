import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import * as api from '../dist/src/headless/tavern-helper-browser-owner.js';

const moduleUrl = new URL('../dist/src/headless/tavern-helper-browser-owner.js', import.meta.url).href;
const sha = value => crypto.createHash('sha256').update(value).digest('hex');
const plan = (overrides = {}) => ({
    bundleDigest: sha('actual bundled code'), bridgeVersion: 'browser-bridge-v1',
    selection: { presetName: 'Default', characterId: 'Aria', chatId: 'Chat' },
    chat: { revision: sha('inspected transcript bytes'), contentDigest: sha('inspected rendered message HTML') },
    scripts: [
        { scope: 'global', source: 'global', id: 'one', contentDigest: sha('actual prepared code one') },
        { scope: 'character', source: 'Aria', id: 'two', contentDigest: sha('actual prepared code two') },
    ], ...overrides,
});
let root, session, previousDataRoot;
beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-browser-owner-'));
    session = { handle: 'account-one', directories: { root }, settings: {}, extensionSettings: {} };
    previousDataRoot = globalThis.DATA_ROOT;
    delete globalThis.DATA_ROOT;
});
afterEach(() => {
    jest.restoreAllMocks();
    if (previousDataRoot === undefined) delete globalThis.DATA_ROOT;
    else globalThis.DATA_ROOT = previousDataRoot;
    fs.rmSync(root, { recursive: true, force: true });
});
function store(currentSession = session) {
    const account = sha(JSON.stringify([path.resolve(currentSession.directories.root), currentSession.handle]));
    return path.join(currentSession.directories.root, 'api-v1-tavern-helper-browser', account);
}
function grant(currentSession = session, currentPlan = plan(), selected = ['dom', 'data']) {
    return api.saveBrowserExecutionGrant(currentSession, { expectedRevision: api.readBrowserExecutionGrant(currentSession).revision, confirmExecution: true, plan: currentPlan, capabilities: selected });
}
function admission(currentGrant, admissionId = 'tab-one', currentPlan = currentGrant.plan) {
    return { admissionId, expectedGrantRevision: currentGrant.revision, plan: currentPlan };
}
function identity(owner) {
    return { ownerId: owner.ownerId, executionId: owner.executionId, grantRevision: owner.grantRevision };
}
function destroy(owner, currentSession = session) {
    return api.stopBrowserExecution(currentSession, { ownerId: owner.ownerId, executionId: owner.executionId, realmDestroyed: true });
}
function json(file) { return JSON.parse(fs.readFileSync(file, 'utf8')); }
function currentFile() { return path.join(store(), 'current.json'); }
function indexFile(admissionId) { return path.join(store(), 'callers', `${sha(JSON.stringify(admissionId))}.json`); }
function ledgerFile(owner) { return path.join(store(), 'operations', `${owner.ownerId}.json`); }
function storageError(fn) { expect(fn).toThrow(expect.objectContaining({ status: 503, code: 'storage' })); }
function conflictError(fn) { expect(fn).toThrow(expect.objectContaining({ status: 409, code: 'conflict' })); }

describe('explicit full-plan browser grants', () => {
    test.each(['Exact browser template # 一', 'Literal % + &= name', '界'.repeat(66) + 'ab'])('persists, admits and rereads the exact canonical preset name %s', presetName => {
        const currentPlan = plan({ selection: { ...plan().selection, presetName } });
        const confirmed = grant(session, currentPlan);
        expect(api.readBrowserExecutionGrant(session).plan.selection.presetName).toBe(presetName);
        const owned = api.admitBrowserExecution(session, admission(confirmed));
        expect(owned.owner.selection.presetName).toBe(presetName);
        expect(api.readBrowserExecutionOwner(session)).toEqual(owned.owner);
        expect(api.assertBrowserExecutionOwner(session, identity(owned.owner), 'data')).toEqual(owned.owner);
    });
    test.each(['../escape', 'directory/file', 'directory\\file', ' Name', 'Name ', 'Name.', 'a\u0000b', 'a\nb', 'a:b', 'a?b', '界'.repeat(67), 1, null])('rejects unsafe canonical preset names %j before persisting a grant', presetName => {
        const initial = api.readBrowserExecutionGrant(session);
        expect(() => grant(session, plan({ selection: { presetName } }))).toThrow(expect.objectContaining({ code: 'validation' }));
        expect(api.readBrowserExecutionGrant(session)).toEqual(initial);
        expect(api.readBrowserExecutionOwner(session)).toBeNull();
    });
    test('exposes the same canonical plan digest used by the persisted grant', () => {
        const original = plan();
        const reordered = {
            scripts: original.scripts.map(item => ({ contentDigest: item.contentDigest, id: item.id, source: item.source, scope: item.scope })),
            selection: { chatId: original.selection.chatId, characterId: original.selection.characterId, presetName: original.selection.presetName },
            bridgeVersion: original.bridgeVersion,
            bundleDigest: original.bundleDigest,
            chat: { contentDigest: original.chat.contentDigest, revision: original.chat.revision },
        };
        const confirmed = grant(session, original);
        expect(api.browserExecutionPlanDigest(original)).toBe(confirmed.planDigest);
        expect(api.browserExecutionPlanDigest(reordered)).toBe(confirmed.planDigest);
    });
    test('has an independent initial revision and never treats imported helper settings as a grant', () => {
        session.extensionSettings = { tavern_helper: { enabled: true, confirmExecution: true }, tavern_helper_runtime: { revision: 'settings-revision' } };
        const initial = api.readBrowserExecutionGrant(session);
        expect(initial).toEqual({ revision: expect.stringMatching(/^[a-f0-9]{64}$/), plan: null, planDigest: null, capabilities: [] });
        expect(api.readBrowserExecutionOwner(session)).toBeNull();
        expect(() => api.admitBrowserExecution(session, admission(initial, 'ungranted', plan()))).toThrow(expect.objectContaining({ code: 'confirmation_required' }));
        for (const confirmation of [undefined, false, 'true', 1]) {
            expect(() => api.saveBrowserExecutionGrant(session, { expectedRevision: initial.revision, confirmExecution: confirmation, plan: plan(), capabilities: ['dom'] })).toThrow(expect.objectContaining({ code: 'confirmation_required' }));
        }
        expect(api.readBrowserExecutionGrant(session)).toEqual(initial);
    });
    test('only accepts the fixed capability set and optimistic grant revision', () => {
        const initial = api.readBrowserExecutionGrant(session);
        for (const selected of [['admin'], ['data', 'control'], ['dom', 'dom']]) {
            expect(() => api.saveBrowserExecutionGrant(session, { expectedRevision: initial.revision, confirmExecution: true, plan: plan(), capabilities: selected })).toThrow(expect.objectContaining({ code: 'validation' }));
        }
        const confirmed = grant(session, plan(), ['storage', 'dom', 'network']);
        expect(confirmed.capabilities).toEqual(['dom', 'network', 'storage']);
        expect(confirmed.revision).not.toBe(initial.revision);
        conflictError(() => api.saveBrowserExecutionGrant(session, { expectedRevision: initial.revision, confirmExecution: true, plan: plan(), capabilities: ['dom'] }));
        expect(() => api.saveBrowserExecutionGrant(session, { expectedRevision: confirmed.revision, confirmExecution: true, plan: plan(), capabilities: ['dom'], handle: 'somebody-else' })).toThrow(expect.objectContaining({ code: 'validation' }));
    });
    test('manual live chat does not authorize generation, sending, file changes or automatic Persona selection', () => {
        const confirmed = grant(session, plan(), ['dom', 'network', 'data', 'live-chat']);
        const { owner } = api.admitBrowserExecution(session, admission(confirmed, 'manual-live-chat'));
        expect(api.assertBrowserExecutionOwner(session, identity(owner), 'live-chat')).toEqual(owner);
        expect(api.readBrowserRealmCapabilities(session, identity(owner))).toEqual(confirmed.capabilities);
        for (const domain of ['generation', 'send', 'files', 'persona-auto']) {
            expect(() => api.assertBrowserExecutionOwner(session, identity(owner), domain)).toThrow(expect.objectContaining({ status: 403 }));
        }
    });
    test.each(['generation', 'files', 'persona-auto'])('requires data and keeps %s independent of live-chat grants', domain => {
        const initial = api.readBrowserExecutionGrant(session);
        for (const selected of [['dom', 'live-chat'], ['dom', domain, 'live-chat']]) {
            expect(() => grant(session, plan(), selected)).toThrow(expect.objectContaining({ status: 422, code: 'unsupported' }));
        }
        expect(api.readBrowserExecutionGrant(session)).toEqual(initial);
        const confirmed = grant(session, plan(), ['dom', 'data', domain, 'live-chat']);
        expect(new Set(confirmed.capabilities)).toEqual(new Set(['dom', 'data', domain, 'live-chat']));
        const owned = api.admitBrowserExecution(session, admission(confirmed, 'independent-live-chat'));
        expect(api.assertBrowserExecutionOwner(session, identity(owned.owner), domain)).toEqual(owned.owner);
        expect(() => api.assertBrowserExecutionOwner(session, identity(owned.owner), domain === 'files' ? 'generation' : 'files')).toThrow(expect.objectContaining({ status: 403 }));
    });
    test('refuses admission if a persisted live-chat grant lacks its dependencies', () => {
        const confirmed = grant(session, plan(), ['dom', 'data', 'generation']);
        const grantFile = path.join(store(), 'grant.json');
        const persisted = json(grantFile);
        persisted.capabilities = ['dom', 'live-chat'];
        fs.writeFileSync(grantFile, JSON.stringify(persisted));
        expect(() => api.admitBrowserExecution(session, admission(confirmed, 'invalid-live-chat'))).toThrow(expect.objectContaining({ status: 422, code: 'unsupported' }));
        expect(api.readBrowserExecutionOwner(session)).toBeNull();
    });
    test('requires data for independent files grants without implicitly authorizing generation', () => {
        const initial = api.readBrowserExecutionGrant(session);
        expect(() => grant(session, plan(), ['dom', 'files'])).toThrow(expect.objectContaining({ status: 422, code: 'unsupported' }));
        expect(api.readBrowserExecutionGrant(session)).toEqual(initial);
        expect(grant(session, plan(), ['dom', 'files', 'data']).capabilities).toEqual(['dom', 'data', 'files']);
    });
    test('keeps device downloads independent of account data, file mutation and generation', () => {
        const confirmed = grant(session, plan(), ['dom', 'downloads']);
        const admitted = api.admitBrowserExecution(session, admission(confirmed));
        expect(api.assertBrowserExecutionOwner(session, identity(admitted.owner), 'downloads')).toEqual(admitted.owner);
        for (const capability of ['data', 'files', 'generation']) expect(() => api.assertBrowserExecutionOwner(session, identity(admitted.owner), capability)).toThrow(expect.objectContaining({ status: 403 }));
    });
    test('refuses admission if a persisted files grant loses its account-data prerequisite', () => {
        const confirmed = grant(session, plan(), ['dom', 'data', 'files']);
        const grantFile = path.join(store(), 'grant.json'), persisted = json(grantFile);
        persisted.capabilities = ['dom', 'files']; fs.writeFileSync(grantFile, JSON.stringify(persisted));
        expect(() => api.admitBrowserExecution(session, admission(confirmed, 'invalid-files'))).toThrow(expect.objectContaining({ status: 422, code: 'unsupported' }));
        expect(api.readBrowserExecutionOwner(session)).toBeNull();
    });
    test.each([
        ['bundle', value => ({ ...value, bundleDigest: sha('another bundle') })],
        ['bridge', value => ({ ...value, bridgeVersion: 'changed' })],
        ['selection', value => ({ ...value, selection: { ...value.selection, chatId: 'Other' } })],
        ['chat revision', value => ({ ...value, chat: { ...value.chat, revision: sha('changed transcript') } })],
        ['rendered chat HTML', value => ({ ...value, chat: { ...value.chat, contentDigest: sha('changed rendered message HTML') } })],
        ['source', value => ({ ...value, scripts: value.scripts.map((item, index) => index ? item : { ...item, source: 'changed' }) })],
        ['scope', value => ({ ...value, scripts: value.scripts.map((item, index) => index ? item : { ...item, scope: 'preset' }) })],
        ['script id', value => ({ ...value, scripts: value.scripts.map((item, index) => index ? item : { ...item, id: 'changed' }) })],
        ['prepared code', value => ({ ...value, scripts: value.scripts.map((item, index) => index ? item : { ...item, contentDigest: sha('changed code') }) })],
        ['script ordering', value => ({ ...value, scripts: [...value.scripts].reverse() })],
    ])('binds the %s identity rather than only helper selection', (_label, alter) => {
        const confirmed = grant();
        expect(() => api.admitBrowserExecution(session, admission(confirmed, 'changed', alter(confirmed.plan)))).toThrow(expect.objectContaining({ code: 'confirmation_required' }));
        expect(api.readBrowserExecutionOwner(session)).toBeNull();
    });
    test.each([
        ['character and group together', { characterId: 'Aria', groupId: 'Group', chatId: 'Shared' }],
        ['chat without a target', { chatId: 'Shared' }],
        ['group without a chat', { groupId: 'Group' }],
    ])('rejects %s in browser plan identity', (_label, selection) => {
        expect(() => api.browserExecutionPlanDigest(plan({ selection }))).toThrow(expect.objectContaining({ code: 'validation' }));
    });
    test('binds a shared chat to its selected group identity', () => {
        const first = plan({ selection: { presetName: 'Default', groupId: 'Group A', chatId: 'Shared' } });
        const second = plan({ selection: { presetName: 'Default', groupId: 'Group B', chatId: 'Shared' } });
        expect(api.browserExecutionPlanDigest(first)).not.toBe(api.browserExecutionPlanDigest(second));
        const confirmed = grant(session, first);
        expect(() => api.admitBrowserExecution(session, admission(confirmed, 'other-group', second))).toThrow(expect.objectContaining({ code: 'confirmation_required' }));
    });
});

describe('durable exclusive browser ownership', () => {
    test('isolates accounts while admitting only one tab per account', () => {
        const otherRoot = path.join(root, 'other-account'); fs.mkdirSync(otherRoot);
        const other = { ...session, handle: 'account-two', directories: { root: otherRoot } };
        const confirmed = grant();
        const first = api.admitBrowserExecution(session, admission(confirmed));
        const otherGrant = grant(other);
        const second = api.admitBrowserExecution(other, admission(otherGrant));
        expect(first.executionAuthorized).toBe(true);
        expect(second.executionAuthorized).toBe(true);
        expect(first.owner.ownerId).not.toBe(second.owner.ownerId);
        conflictError(() => api.admitBrowserExecution(session, admission(confirmed, 'tab-two')));
        conflictError(() => api.assertNoBrowserExecutionOwner(session));
        conflictError(() => api.renewBrowserExecution(other, identity(first.owner)));
        expect(api.assertBrowserExecutionOwner(session, identity(first.owner), 'data')).toMatchObject({ ownerId: first.owner.ownerId });
        expect(() => api.assertBrowserExecutionOwner(session, identity(first.owner), 'network')).toThrow(expect.objectContaining({ code: 'confirmation_required' }));
        expect(() => api.assertBrowserExecutionOwner(session, identity(first.owner), 'control')).toThrow(expect.objectContaining({ code: 'confirmation_required' }));
        expect(api.readBrowserExecutionGrant(other)).toEqual(otherGrant);
    });
    test('derives the account from both server session handle and root', () => {
        const confirmed = grant();
        api.admitBrowserExecution(session, admission(confirmed));
        const anotherHandle = { ...session, handle: 'different-handle' };
        expect(api.readBrowserExecutionGrant(anotherHandle).plan).toBeNull();
        expect(api.readBrowserExecutionOwner(anotherHandle)).toBeNull();
    });
    test('permanently records admission identity without authorizing a duplicate', () => {
        const confirmed = grant();
        const first = api.admitBrowserExecution(session, admission(confirmed));
        expect(api.readyBrowserExecution(session, identity(first.owner)).status).toBe('running');
        const duplicate = api.admitBrowserExecution(session, admission(confirmed));
        expect(duplicate).toMatchObject({ executionAuthorized: false, owner: { ownerId: first.owner.ownerId, executionId: first.owner.executionId, status: 'running' } });
        conflictError(() => api.admitBrowserExecution(session, admission(confirmed, 'tab-one', plan({ bridgeVersion: 'changed' }))));
        const before = api.readBrowserExecutionOwner(session);
        conflictError(() => api.renewBrowserExecution(session, { ...identity(first.owner), executionId: crypto.randomUUID() }));
        conflictError(() => api.readyBrowserExecution(session, { ...identity(first.owner), grantRevision: sha('wrong grant') }));
        expect(api.readBrowserExecutionOwner(session)).toEqual(before);
        destroy(first.owner);
        expect(api.admitBrowserExecution(session, admission(confirmed))).toMatchObject({ executionAuthorized: false, owner: { status: 'stopped', ownerId: first.owner.ownerId } });
        const next = api.admitBrowserExecution(session, admission(confirmed, 'next-tab'));
        expect(next.executionAuthorized).toBe(true);
        expect(api.admitBrowserExecution(session, admission(confirmed))).toMatchObject({ executionAuthorized: false, owner: { status: 'stopped' } });
        expect(api.readBrowserExecutionOwner(session).ownerId).toBe(next.owner.ownerId);
        expect(api.readBrowserExecutionOwner(session, 'tab-one').status).toBe('stopped');
    });
    test('fences expiration without renewing or silently permitting native or a new realm', () => {
        const confirmed = grant();
        const { owner } = api.admitBrowserExecution(session, admission(confirmed));
        const clock = jest.spyOn(Date, 'now').mockReturnValue(owner.leaseExpiresAt);
        expect(api.readBrowserExecutionOwner(session).status).toBe('unknown');
        conflictError(() => api.renewBrowserExecution(session, identity(owner)));
        conflictError(() => api.readyBrowserExecution(session, identity(owner)));
        conflictError(() => api.assertBrowserExecutionOwner(session, identity(owner), 'data'));
        conflictError(() => api.assertNoBrowserExecutionOwner(session));
        conflictError(() => api.admitBrowserExecution(session, admission(confirmed, 'replacement')));
        expect(api.admitBrowserExecution(session, admission(confirmed)).executionAuthorized).toBe(false);
        clock.mockRestore();
        conflictError(() => api.renewBrowserExecution(session, identity(owner)));
        expect(json(currentFile()).owner.status).toBe('unknown');
        destroy(owner);
        expect(api.admitBrowserExecution(session, admission(confirmed, 'after-destroy')).executionAuthorized).toBe(true);
    });
    test('requires explicit destruction and a late old stop cannot kill a newer owner', () => {
        const confirmed = grant();
        const first = api.admitBrowserExecution(session, admission(confirmed));
        for (const realmDestroyed of [undefined, false, 'true']) {
            expect(() => api.stopBrowserExecution(session, { ownerId: first.owner.ownerId, executionId: first.owner.executionId, realmDestroyed })).toThrow(expect.objectContaining({ code: 'validation' }));
        }
        expect(destroy(first.owner).status).toBe('stopped');
        expect(destroy(first.owner).status).toBe('stopped');
        expect(() => api.assertNoBrowserExecutionOwner(session)).not.toThrow();
        const next = api.admitBrowserExecution(session, admission(confirmed, 'new-tab'));
        conflictError(() => destroy(first.owner));
        expect(api.assertBrowserExecutionOwner(session, identity(next.owner)).ownerId).toBe(next.owner.ownerId);
    });
    test('grant edits immediately revoke server authority without clearing the realm barrier', () => {
        const confirmed = grant();
        const { owner } = api.admitBrowserExecution(session, admission(confirmed));
        expect(api.readBrowserRealmCapabilities(session, identity(owner))).toContain('data');
        const updated = grant(session, plan(), ['dom']);
        expect(api.readBrowserExecutionOwner(session).status).toBe('stopping');
        conflictError(() => api.assertBrowserExecutionOwner(session, identity(owner), 'data'));
        conflictError(() => api.readBrowserRealmCapabilities(session, identity(owner)));
        conflictError(() => api.renewBrowserExecution(session, identity(owner)));
        conflictError(() => api.readyBrowserExecution(session, identity(owner)));
        conflictError(() => api.admitBrowserExecution(session, admission(updated, 'new-plan')));
        conflictError(() => api.admitBrowserExecution(session, admission(updated, 'tab-one')));
        conflictError(() => api.assertNoBrowserExecutionOwner(session));
        destroy(owner);
        expect(api.admitBrowserExecution(session, admission(updated, 'new-plan')).executionAuthorized).toBe(true);
    });
    test('a real process restart fences the previous boot and never replays its caller', () => {
        const setup = `import * as api from ${JSON.stringify(moduleUrl)};
            const s=${JSON.stringify(session)}, p=${JSON.stringify(plan())};
            const confirmed=api.saveBrowserExecutionGrant(s,{expectedRevision:api.readBrowserExecutionGrant(s).revision,confirmExecution:true,plan:p,capabilities:['dom','data']});
            const {owner}=api.admitBrowserExecution(s,{admissionId:'tab-one',expectedGrantRevision:confirmed.revision,plan:p});
            api.readyBrowserExecution(s,{ownerId:owner.ownerId,executionId:owner.executionId,grantRevision:owner.grantRevision});
            console.log(JSON.stringify({confirmed,owner}));`;
        const first = spawnSync(process.execPath, ['--input-type=module', '-e', setup], { encoding: 'utf8' });
        expect(first.status).toBe(0);
        const { confirmed, owner } = JSON.parse(first.stdout.trim());
        expect(api.readBrowserExecutionOwner(session)).toMatchObject({ status: 'unknown', ownerId: owner.ownerId });
        expect(api.admitBrowserExecution(session, admission(confirmed)).executionAuthorized).toBe(false);
        conflictError(() => api.renewBrowserExecution(session, identity(owner)));
        conflictError(() => api.readyBrowserExecution(session, identity(owner)));
        conflictError(() => api.assertBrowserExecutionOwner(session, identity(owner), 'data'));
        conflictError(() => api.assertNoBrowserExecutionOwner(session));
        conflictError(() => api.admitBrowserExecution(session, admission(confirmed, 'new-boot')));
        api.stopBrowserExecution(session, { ownerId: owner.ownerId, executionId: owner.executionId, realmDestroyed: true });
        expect(api.admitBrowserExecution(session, admission(confirmed, 'after-confirmed-destroy')).executionAuthorized).toBe(true);
    });
    test('a real process restart retains the caller and unresolved realm barrier', () => {
        const groupedPlan = plan({ selection: { presetName: 'Default', groupId: 'Group', chatId: 'Shared Chat' } });
        const setup = `import * as api from ${JSON.stringify(moduleUrl)}; const s=${JSON.stringify(session)}; const p=${JSON.stringify(groupedPlan)}; const g=api.saveBrowserExecutionGrant(s,{expectedRevision:api.readBrowserExecutionGrant(s).revision,confirmExecution:true,plan:p,capabilities:['dom','data']}); const a={admissionId:'persisted-tab',expectedGrantRevision:g.revision,plan:p}; const admitted=api.admitBrowserExecution(s,a); console.log(JSON.stringify({admitted,a}));`;
        const first = spawnSync(process.execPath, ['--input-type=module', '-e', setup], { encoding: 'utf8' });
        expect(first.status).toBe(0);
        const saved = JSON.parse(first.stdout.trim());
        const inspect = `import * as api from ${JSON.stringify(moduleUrl)}; const s=${JSON.stringify(session)}; const a=${JSON.stringify(saved.a)}; const r=api.admitBrowserExecution(s,a); let blocked=false; try{api.assertNoBrowserExecutionOwner(s)}catch{blocked=true} console.log(JSON.stringify({r,blocked}));`;
        const second = spawnSync(process.execPath, ['--input-type=module', '-e', inspect], { encoding: 'utf8' });
        expect(second.status).toBe(0);
        expect(JSON.parse(second.stdout.trim())).toMatchObject({ r: { executionAuthorized: false, owner: { status: 'unknown', ownerId: saved.admitted.owner.ownerId, selection: groupedPlan.selection } }, blocked: true });
    });
});

describe('bounded fail-closed disk state and synchronous commits', () => {
    test.each(['malformed grant', 'oversized grant', 'malformed current', 'missing current', 'missing index', 'wrong index identity', 'wrong account'])('%s cannot be ignored or replaced by a new admission', fault => {
        const confirmed = grant();
        const { owner } = api.admitBrowserExecution(session, admission(confirmed));
        if (fault === 'malformed grant') fs.writeFileSync(path.join(store(), 'grant.json'), '{');
        if (fault === 'oversized grant') fs.writeFileSync(path.join(store(), 'grant.json'), ' '.repeat(2 * 1024 * 1024));
        if (fault === 'malformed current') fs.writeFileSync(currentFile(), '{');
        if (fault === 'missing current') fs.unlinkSync(currentFile());
        if (fault === 'missing index') fs.unlinkSync(indexFile(owner.admissionId));
        if (fault === 'wrong index identity') { const value = json(indexFile(owner.admissionId)); value.owner.executionId = crypto.randomUUID(); fs.writeFileSync(indexFile(owner.admissionId), JSON.stringify(value)); }
        if (fault === 'wrong account') { const value = json(currentFile()); value.account = sha('another-account'); fs.writeFileSync(currentFile(), JSON.stringify(value)); }
        storageError(() => api.readBrowserExecutionOwner(session));
        storageError(() => api.admitBrowserExecution(session, admission(confirmed, 'must-not-run')));
        storageError(() => api.assertBrowserExecutionOwner(session, identity(owner), 'data'));
        storageError(() => api.assertNoBrowserExecutionOwner(session));
    });
    (process.platform === 'win32' ? test.skip : test)('does not follow JSON or storage-directory symlinks', () => {
        const confirmed = grant();
        const outside = path.join(root, 'outside.json'); fs.writeFileSync(outside, '{}');
        fs.unlinkSync(currentFile()); fs.symlinkSync(outside, currentFile());
        storageError(() => api.admitBrowserExecution(session, admission(confirmed)));
        expect(fs.readFileSync(outside, 'utf8')).toBe('{}');
        fs.unlinkSync(currentFile());
        const sibling = path.join(root, 'outside-callers'); fs.mkdirSync(sibling);
        fs.rmdirSync(path.join(store(), 'callers')); fs.symlinkSync(sibling, path.join(store(), 'callers'));
        storageError(() => api.readBrowserExecutionOwner(session));
    });
    test('never authorizes execution when its permanent caller index cannot be committed', () => {
        const confirmed = grant();
        const original = fs.renameSync.bind(fs);
        const failing = jest.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
            if (String(to) === indexFile('partial-tab')) throw new Error('injected permanent caller failure');
            return original(from, to);
        });
        storageError(() => api.admitBrowserExecution(session, admission(confirmed, 'partial-tab')));
        failing.mockRestore();
        expect(json(currentFile()).owner.admissionId).toBe('partial-tab');
        storageError(() => api.admitBrowserExecution(session, admission(confirmed, 'partial-tab')));
        storageError(() => api.admitBrowserExecution(session, admission(confirmed, 'different-tab')));
        storageError(() => api.assertNoBrowserExecutionOwner(session));
    });
    test('a file synchronization failure cannot be reported as a saved grant', () => {
        const initial = api.readBrowserExecutionGrant(session);
        const original = fs.fsyncSync.bind(fs);
        const failing = jest.spyOn(fs, 'fsyncSync').mockImplementation(fd => {
            if (fs.fstatSync(fd).isFile()) throw new Error('injected fsync failure');
            return original(fd);
        });
        storageError(() => api.saveBrowserExecutionGrant(session, { expectedRevision: initial.revision, confirmExecution: true, plan: plan(), capabilities: ['dom'] }));
        failing.mockRestore();
        expect(api.readBrowserExecutionGrant(session)).toEqual(initial);
    });
    test('persists the terminal caller before replacing current and recovers only with destruction confirmation', () => {
        const confirmed = grant();
        const { owner } = api.admitBrowserExecution(session, admission(confirmed));
        const original = fs.renameSync.bind(fs);
        const failing = jest.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
            if (String(to) === currentFile()) throw new Error('injected current terminal failure');
            return original(from, to);
        });
        storageError(() => destroy(owner));
        failing.mockRestore();
        expect(json(indexFile(owner.admissionId)).owner.status).toBe('stopped');
        expect(json(currentFile()).owner.status).toBe('admitted');
        storageError(() => api.admitBrowserExecution(session, admission(confirmed, 'cannot-replace-yet')));
        expect(destroy(owner).status).toBe('stopped');
        expect(api.admitBrowserExecution(session, admission(confirmed, 'can-replace-now')).executionAuthorized).toBe(true);
    });
});

describe('durable non-replaying bridge operations', () => {
    test('persists only hashed arguments before dispatch and never dispatches an outstanding request twice', () => {
        const confirmed = grant();
        const { owner } = api.admitBrowserExecution(session, admission(confirmed));
        const ownerIdentity = identity(owner);
        const request = { requestId: '../../request-key', operation: 'generate', args: { provider: { apiKey: 'private-provider-key', model: 'one' }, prompt: 'private-prompt' } };
        expect(api.admitBrowserExecutionOperation(session, ownerIdentity, request)).toEqual({ dispatchAuthorized: true, status: 'pending' });
        const persisted = fs.readFileSync(ledgerFile(owner), 'utf8');
        for (const privateText of ['private-provider-key', 'private-prompt', '../../request-key', 'apiKey']) expect(persisted).not.toContain(privateText);
        expect(Object.keys(json(ledgerFile(owner)).requests)).toEqual([sha(JSON.stringify(request.requestId))]);
        expect(api.admitBrowserExecutionOperation(session, ownerIdentity, { ...request, args: { prompt: 'private-prompt', provider: { model: 'one', apiKey: 'private-provider-key' } } })).toEqual({ dispatchAuthorized: false, status: 'pending' });
        conflictError(() => api.admitBrowserExecutionOperation(session, ownerIdentity, { ...request, args: { provider: { apiKey: 'changed' } } }));
        conflictError(() => api.admitBrowserExecutionOperation(session, ownerIdentity, { ...request, operation: 'different-operation' }));
        const result = { messageId: 12, personas: { 'z.png': 'First', 'a.png': 'Next' } };
        const receipt = api.finishBrowserExecutionOperation(session, ownerIdentity, { requestId: request.requestId, result });
        expect(receipt).toEqual({ dispatchAuthorized: false, status: 'done', result });
        expect(Object.values(receipt.result.personas)).toEqual(['First', 'Next']);
        const observed = api.admitBrowserExecutionOperation(session, ownerIdentity, request);
        expect(observed).toEqual(receipt);
        expect(Object.keys(observed.result.personas)).toEqual(['z.png', 'a.png']);
        expect(api.finishBrowserExecutionOperation(session, ownerIdentity, { requestId: request.requestId, result })).toEqual(receipt);
        conflictError(() => api.finishBrowserExecutionOperation(session, ownerIdentity, { requestId: request.requestId, result: { ...result, messageId: 13 } }));
    });
    test('retains exact removal intent across process loss without authorizing replay', () => {
        const request = { requestId: 'slash:start:12345678-1234-1234-1234-123456789abc', operation: 'messages.file.delete', args: { invocationId: '12345678-1234-1234-1234-123456789abc', messageId: 2, fileIndex: 1 } };
        const intent = { kind: 'messages.file.delete', url: '/user/files/attachment.png', messageId: 2, fileIndex: 1, remaining: 3, metadataPublished: null, deletionConfirmed: false };
        const published = { ...intent, metadataPublished: true, deletionConfirmed: null };
        const setup = `import * as api from ${JSON.stringify(moduleUrl)};
            const s=${JSON.stringify(session)}, p=${JSON.stringify(plan())}, r=${JSON.stringify(request)};
            const grant=api.saveBrowserExecutionGrant(s,{expectedRevision:api.readBrowserExecutionGrant(s).revision,confirmExecution:true,plan:p,capabilities:['dom','data','files']});
            const {owner}=api.admitBrowserExecution(s,{admissionId:'tab-one',expectedGrantRevision:grant.revision,plan:p});
            const i={ownerId:owner.ownerId,executionId:owner.executionId,grantRevision:owner.grantRevision};
            const admitted=api.admitBrowserExecutionOperation(s,i,r);
            api.checkpointBrowserExecutionOperationIntent(s,i,{requestId:r.requestId,intent:${JSON.stringify(intent)}});
            api.checkpointBrowserExecutionOperationIntent(s,i,{requestId:r.requestId,intent:${JSON.stringify(published)}});
            console.log(JSON.stringify({owner,admitted}));`;
        const exited = spawnSync(process.execPath, ['--input-type=module', '-e', setup], { encoding: 'utf8' });
        if (exited.status !== 0) throw new Error(`Restart receipt setup failed (${exited.status}): ${exited.stderr}`);
        const { owner, admitted } = JSON.parse(exited.stdout.trim());
        const ownerIdentity = identity(owner);
        expect(admitted).toEqual({ dispatchAuthorized: true, status: 'pending' });
        const key = sha(JSON.stringify(request.requestId));
        const fingerprint = json(ledgerFile(owner)).requests[key].fingerprint;
        expect(json(ledgerFile(owner)).requests[key]).toMatchObject({ fingerprint, operation: 'messages.file.delete', status: 'pending', intent: published });
        const observed = api.observeBrowserExecutionOperation(session, ownerIdentity, { requestId: request.requestId });
        expect(observed).toEqual({ dispatchAuthorized: false, status: 'unknown', intent: published });
        expect(api.admitBrowserExecutionOperation(session, ownerIdentity, request)).toEqual(observed);
        expect(json(ledgerFile(owner)).requests[key]).toMatchObject({ fingerprint, status: 'unknown', intent: published });
    });
    test('retains metadata-only unlink intent across process loss without authorizing replay', () => {
        const request = { requestId: 'slash:start:87654321-4321-4321-4321-cba987654321', operation: 'messages.media.unlink', args: { invocationId: '87654321-4321-4321-4321-cba987654321', messageId: 2, mediaIndex: 1, all: false } };
        const intent = { kind: 'messages.media.unlink', messageId: 2, mediaIndex: 1, all: false, remaining: 3, metadataPublished: null };
        const published = { ...intent, metadataPublished: true };
        const setup = `import * as api from ${JSON.stringify(moduleUrl)};
            const s=${JSON.stringify(session)}, p=${JSON.stringify(plan())}, r=${JSON.stringify(request)};
            const grant=api.saveBrowserExecutionGrant(s,{expectedRevision:api.readBrowserExecutionGrant(s).revision,confirmExecution:true,plan:p,capabilities:['dom','data']});
            const {owner}=api.admitBrowserExecution(s,{admissionId:'tab-one',expectedGrantRevision:grant.revision,plan:p});
            const i={ownerId:owner.ownerId,executionId:owner.executionId,grantRevision:owner.grantRevision};
            const admitted=api.admitBrowserExecutionOperation(s,i,r);
            api.checkpointBrowserExecutionOperationIntent(s,i,{requestId:r.requestId,intent:${JSON.stringify(intent)}});
            api.checkpointBrowserExecutionOperationIntent(s,i,{requestId:r.requestId,intent:${JSON.stringify(published)}});
            console.log(JSON.stringify({owner,admitted}));`;
        const exited = spawnSync(process.execPath, ['--input-type=module', '-e', setup], { encoding: 'utf8' });
        if (exited.status !== 0) throw new Error(`Restart receipt setup failed (${exited.status}): ${exited.stderr}`);
        const { owner, admitted } = JSON.parse(exited.stdout.trim());
        const ownerIdentity = identity(owner), key = sha(JSON.stringify(request.requestId));
        expect(admitted).toEqual({ dispatchAuthorized: true, status: 'pending' });
        expect(json(ledgerFile(owner)).requests[key]).toMatchObject({ operation: 'messages.media.unlink', status: 'pending', intent: published });
        const observed = api.observeBrowserExecutionOperation(session, ownerIdentity, { requestId: request.requestId });
        expect(observed).toEqual({ dispatchAuthorized: false, status: 'unknown', intent: published });
        expect(api.admitBrowserExecutionOperation(session, ownerIdentity, request)).toEqual(observed);
        expect(json(ledgerFile(owner)).requests[key]).toMatchObject({ status: 'unknown', intent: published });
    });
    test('preserves removal intent if the final durable receipt cannot be committed', () => {
        const confirmed = grant(session, plan(), ['dom', 'data', 'files']);
        const { owner } = api.admitBrowserExecution(session, admission(confirmed));
        const ownerIdentity = identity(owner);
        const request = { requestId: 'slash:start:abcdefab-cdef-abcd-efab-cdefabcdefab', operation: 'messages.file.delete', args: { invocationId: 'abcdefab-cdef-abcd-efab-cdefabcdefab', messageId: 4, fileIndex: 0 } };
        api.admitBrowserExecutionOperation(session, ownerIdentity, request);
        const intent = { kind: 'messages.file.delete', url: 'attachment.png', messageId: 4, fileIndex: 0, remaining: 0, metadataPublished: null, deletionConfirmed: false };
        api.checkpointBrowserExecutionOperationIntent(session, ownerIdentity, { requestId: request.requestId, intent });
        const published = { ...intent, metadataPublished: true, deletionConfirmed: true };
        api.checkpointBrowserExecutionOperationIntent(session, ownerIdentity, { requestId: request.requestId, intent: published });
        const original = fs.renameSync.bind(fs);
        let failed = false;
        const failing = jest.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
            if (!failed && String(to) === ledgerFile(owner)) { failed = true; throw new Error('injected receipt commit failure'); }
            return original(from, to);
        });
        storageError(() => api.finishBrowserExecutionOperation(session, ownerIdentity, { requestId: request.requestId, error: { code: 'unknown', message: 'The native receipt failed.' } }));
        failing.mockRestore();
        expect(api.observeBrowserExecutionOperation(session, ownerIdentity, { requestId: request.requestId })).toEqual({ dispatchAuthorized: false, status: 'unknown', intent: published });
        expect(json(ledgerFile(owner)).requests[sha(JSON.stringify(request.requestId))]).toMatchObject({ status: 'unknown', intent: published });
    });
    test('retains error receipts and isolates request IDs by owner', () => {
        const confirmed = grant();
        const first = api.admitBrowserExecution(session, admission(confirmed)).owner;
        const request = { requestId: 'same-request', operation: 'chat.append', args: {} };
        api.admitBrowserExecutionOperation(session, identity(first), request);
        const receipt = api.finishBrowserExecutionOperation(session, identity(first), { requestId: request.requestId, error: { code: 'validation', message: 'Invalid message' } });
        expect(api.admitBrowserExecutionOperation(session, identity(first), request)).toEqual(receipt);
        destroy(first);
        const second = api.admitBrowserExecution(session, admission(confirmed, 'another-tab')).owner;
        expect(api.admitBrowserExecutionOperation(session, identity(second), request)).toEqual({ dispatchAuthorized: true, status: 'pending' });
        conflictError(() => api.finishBrowserExecutionOperation(session, identity(first), { requestId: request.requestId, result: 'late' }));
        expect(json(ledgerFile(second)).requests[sha(JSON.stringify(request.requestId))].status).toBe('pending');
    });
    test('accepts legitimate seven-MiB helper scope arguments and redacted results', () => {
        const confirmed = grant();
        const { owner } = api.admitBrowserExecution(session, admission(confirmed));
        const content = 'x'.repeat(7 * 1024 * 1024);
        const request = { requestId: 'large-scope', operation: 'helper.scope.save', args: { content } };
        expect(api.admitBrowserExecutionOperation(session, identity(owner), request).dispatchAuthorized).toBe(true);
        expect(fs.statSync(ledgerFile(owner)).size).toBeLessThan(4096);
        expect(api.finishBrowserExecutionOperation(session, identity(owner), { requestId: request.requestId, result: { content } }).status).toBe('done');
        const duplicate = api.admitBrowserExecutionOperation(session, identity(owner), request);
        expect(duplicate.dispatchAuthorized).toBe(false);
        expect(duplicate.result.content.length).toBe(content.length);
    });
    test('a full permanent ledger rejects new requests without evicting an existing receipt', () => {
        const confirmed = grant();
        const { owner } = api.admitBrowserExecution(session, admission(confirmed));
        const request = { requestId: 'retained', operation: 'chat.append', args: {} };
        api.admitBrowserExecutionOperation(session, identity(owner), request);
        const receipt = api.finishBrowserExecutionOperation(session, identity(owner), { requestId: request.requestId, result: { messageId: 1 } });
        const ledger = json(ledgerFile(owner));
        for (let index = 0; index < 2047; index++) ledger.requests[sha(JSON.stringify(`reserved-${index}`))] = { fingerprint: sha('reserved identity'), status: 'done' };
        fs.writeFileSync(ledgerFile(owner), JSON.stringify(ledger));
        storageError(() => api.admitBrowserExecutionOperation(session, identity(owner), { ...request, requestId: 'one-too-many' }));
        expect(api.admitBrowserExecutionOperation(session, identity(owner), request)).toEqual(receipt);
        expect(Object.keys(json(ledgerFile(owner)).requests)).toHaveLength(2048);
    });
    test('expiration while synchronizing pending prevents dispatch', () => {
        const confirmed = grant();
        const { owner } = api.admitBrowserExecution(session, admission(confirmed));
        const realNow = Date.now.bind(Date);
        let expired = false;
        jest.spyOn(Date, 'now').mockImplementation(() => expired ? owner.leaseExpiresAt : realNow());
        const original = fs.renameSync.bind(fs);
        jest.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
            if (String(to) === ledgerFile(owner)) expired = true;
            return original(from, to);
        });
        conflictError(() => api.admitBrowserExecutionOperation(session, identity(owner), { requestId: 'expired-before-dispatch', operation: 'chat.append', args: {} }));
        expect(api.readBrowserExecutionOwner(session).status).toBe('unknown');
        expect(json(ledgerFile(owner)).requests[sha(JSON.stringify('expired-before-dispatch'))].status).toBe('unknown');
    });
    test('a pending write failure never grants dispatch authorization', () => {
        const confirmed = grant();
        const { owner } = api.admitBrowserExecution(session, admission(confirmed));
        const original = fs.renameSync.bind(fs);
        const failing = jest.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
            if (String(to) === ledgerFile(owner)) throw new Error('injected pending journal failure');
            return original(from, to);
        });
        storageError(() => api.admitBrowserExecutionOperation(session, identity(owner), { requestId: 'operation', operation: 'chat.append', args: {} }));
        failing.mockRestore();
        expect(Object.keys(json(ledgerFile(owner)).requests)).toEqual([]);
    });
    test('an expired operation cannot report completion and retains an unknown receipt', () => {
        const confirmed = grant();
        const { owner } = api.admitBrowserExecution(session, admission(confirmed));
        const request = { requestId: 'late', operation: 'generate', args: {} };
        api.admitBrowserExecutionOperation(session, identity(owner), request);
        jest.spyOn(Date, 'now').mockReturnValue(owner.leaseExpiresAt + 1);
        conflictError(() => api.finishBrowserExecutionOperation(session, identity(owner), { requestId: 'late', result: 'too late' }));
        expect(json(ledgerFile(owner)).requests[sha(JSON.stringify('late'))]).toMatchObject({ status: 'unknown' });
        expect(fs.readFileSync(ledgerFile(owner), 'utf8')).not.toContain('too late');
        expect(api.admitBrowserExecutionOperation(session, identity(owner), request)).toEqual({ dispatchAuthorized: false, status: 'unknown' });
        conflictError(() => api.admitBrowserExecutionOperation(session, identity(owner), { ...request, requestId: 'new-after-expiry' }));
        conflictError(() => api.admitBrowserExecutionOperation(session, identity(owner), { ...request, args: { changed: true } }));
    });
    test('a completion commit failure fences the owner and cannot become a success response', () => {
        const confirmed = grant();
        const { owner } = api.admitBrowserExecution(session, admission(confirmed));
        api.admitBrowserExecutionOperation(session, identity(owner), { requestId: 'uncertain', operation: 'chat.append', args: {} });
        const original = fs.renameSync.bind(fs);
        let failed = false;
        const failing = jest.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
            if (!failed && String(to) === ledgerFile(owner)) { failed = true; throw new Error('injected receipt commit failure'); }
            return original(from, to);
        });
        storageError(() => api.finishBrowserExecutionOperation(session, identity(owner), { requestId: 'uncertain', result: { messageId: 42 } }));
        failing.mockRestore();
        expect(api.readBrowserExecutionOwner(session).status).toBe('unknown');
        expect(json(ledgerFile(owner)).requests[sha(JSON.stringify('uncertain'))].status).toBe('unknown');
        conflictError(() => api.assertBrowserExecutionOwner(session, identity(owner), 'data'));
        conflictError(() => api.assertNoBrowserExecutionOwner(session));
    });
    test.each(['missing', 'malformed', 'oversized', 'wrong owner'])('%s operation journal fails closed instead of dispatching', fault => {
        const confirmed = grant();
        const { owner } = api.admitBrowserExecution(session, admission(confirmed));
        const file = ledgerFile(owner);
        if (fault === 'missing') fs.unlinkSync(file);
        if (fault === 'malformed') fs.writeFileSync(file, '{');
        if (fault === 'oversized') fs.writeFileSync(file, ' '.repeat(32 * 1024 * 1024 + 1));
        if (fault === 'wrong owner') { const value = json(file); value.ownerId = crypto.randomUUID(); fs.writeFileSync(file, JSON.stringify(value)); }
        storageError(() => api.admitBrowserExecutionOperation(session, identity(owner), { requestId: 'cannot-run', operation: 'chat.append', args: {} }));
    });
    test('a real process restart never re-dispatches an old pending or completed operation', () => {
        const pending = { requestId: 'pending', operation: 'generate', args: {} };
        const done = { requestId: 'done', operation: 'chat.append', args: {} };
        const setup = `import * as api from ${JSON.stringify(moduleUrl)};
            const s=${JSON.stringify(session)}, p=${JSON.stringify(plan())};
            const g=api.saveBrowserExecutionGrant(s,{expectedRevision:api.readBrowserExecutionGrant(s).revision,confirmExecution:true,plan:p,capabilities:['dom','data']});
            const {owner}=api.admitBrowserExecution(s,{admissionId:'tab-one',expectedGrantRevision:g.revision,plan:p});
            const identity={ownerId:owner.ownerId,executionId:owner.executionId,grantRevision:owner.grantRevision};
            api.admitBrowserExecutionOperation(s,identity,${JSON.stringify(pending)});
            api.admitBrowserExecutionOperation(s,identity,${JSON.stringify(done)});
            api.finishBrowserExecutionOperation(s,identity,{requestId:'done',result:{messageId:1}});
            console.log(JSON.stringify(owner));`;
        const first = spawnSync(process.execPath, ['--input-type=module', '-e', setup], { encoding: 'utf8' });
        expect(first.status).toBe(0);
        const owner = JSON.parse(first.stdout.trim());
        expect(api.admitBrowserExecutionOperation(session, identity(owner), pending)).toEqual({ dispatchAuthorized: false, status: 'unknown' });
        expect(api.admitBrowserExecutionOperation(session, identity(owner), done)).toEqual({ dispatchAuthorized: false, status: 'done', result: { messageId: 1 } });
        conflictError(() => api.admitBrowserExecutionOperation(session, identity(owner), { ...pending, requestId: 'new-after-restart' }));
        conflictError(() => api.admitBrowserExecutionOperation(session, identity(owner), { ...done, args: { changed: true } }));
        expect(api.readBrowserExecutionOwner(session).status).toBe('unknown');
    });
});

describe('permanent abandonment of preparing admissions', () => {
    test('a null caller lookup cannot bypass abandonment while preparation is still pending', async () => {
        const confirmed = grant();
        let finishPreparing;
        const preparing = new Promise(resolve => { finishPreparing = resolve; });
        const lateAdmission = preparing.then(() => api.admitBrowserExecution(session, admission(confirmed, 'still-preparing')));
        expect(api.readBrowserExecutionOwner(session, 'still-preparing')).toBeNull();
        expect(api.abandonBrowserExecutionAdmission(session, { admissionId: 'still-preparing' })).toEqual({ abandoned: true, owner: null });
        finishPreparing();
        await expect(lateAdmission).rejects.toMatchObject({ status: 409, code: 'conflict' });
        expect(api.abandonBrowserExecutionAdmission(session, { admissionId: 'still-preparing' })).toEqual({ abandoned: true, owner: null });
        expect(api.readBrowserExecutionOwner(session, 'still-preparing')).toBeNull();
        expect(api.readBrowserExecutionOwner(session)).toBeNull();
        expect(() => api.assertNoBrowserExecutionOwner(session)).not.toThrow();
        const updated = grant(session, plan({ bridgeVersion: 'new-plan' }));
        conflictError(() => api.admitBrowserExecution(session, admission(updated, 'still-preparing')));
        expect(api.admitBrowserExecution(session, admission(updated, 'different-caller')).executionAuthorized).toBe(true);
    });
    test('an admission that won the race remains a realm barrier rather than an abandoned caller', () => {
        const confirmed = grant();
        const { owner } = api.admitBrowserExecution(session, admission(confirmed));
        expect(api.abandonBrowserExecutionAdmission(session, { admissionId: owner.admissionId })).toEqual({ abandoned: false, owner });
        conflictError(() => api.assertNoBrowserExecutionOwner(session));
        expect(api.assertBrowserExecutionOwner(session, identity(owner), 'data').ownerId).toBe(owner.ownerId);
        jest.spyOn(Date, 'now').mockReturnValue(owner.leaseExpiresAt);
        expect(api.abandonBrowserExecutionAdmission(session, { admissionId: owner.admissionId })).toMatchObject({ abandoned: false, owner: { status: 'unknown', ownerId: owner.ownerId } });
        conflictError(() => api.assertNoBrowserExecutionOwner(session));
        jest.restoreAllMocks();
        destroy(owner);
        const next = api.admitBrowserExecution(session, admission(confirmed, 'next-caller'));
        expect(api.abandonBrowserExecutionAdmission(session, { admissionId: owner.admissionId })).toMatchObject({ abandoned: false, owner: { status: 'stopped', ownerId: owner.ownerId } });
        expect(api.readBrowserExecutionOwner(session).ownerId).toBe(next.owner.ownerId);
    });
    test('abandoning another preparing caller cannot destroy the current realm and is account isolated', () => {
        const confirmed = grant();
        const { owner } = api.admitBrowserExecution(session, admission(confirmed));
        expect(api.abandonBrowserExecutionAdmission(session, { admissionId: 'different-pending-caller' })).toEqual({ abandoned: true, owner: null });
        expect(api.assertBrowserExecutionOwner(session, identity(owner)).ownerId).toBe(owner.ownerId);
        const other = { ...session, handle: 'other-account' };
        const otherGrant = grant(other);
        expect(api.admitBrowserExecution(other, admission(otherGrant, 'different-pending-caller')).executionAuthorized).toBe(true);
    });
    test('tombstones survive a real process restart and cannot be replaced by an admission', () => {
        const setup = `import * as api from ${JSON.stringify(moduleUrl)};
            const s=${JSON.stringify(session)}, p=${JSON.stringify(plan())};
            const g=api.saveBrowserExecutionGrant(s,{expectedRevision:api.readBrowserExecutionGrant(s).revision,confirmExecution:true,plan:p,capabilities:['dom','data']});
            api.abandonBrowserExecutionAdmission(s,{admissionId:'abandoned-before-reload'});
            console.log(JSON.stringify(g));`;
        const first = spawnSync(process.execPath, ['--input-type=module', '-e', setup], { encoding: 'utf8' });
        expect(first.status).toBe(0);
        const confirmed = JSON.parse(first.stdout.trim());
        expect(api.abandonBrowserExecutionAdmission(session, { admissionId: 'abandoned-before-reload' })).toEqual({ abandoned: true, owner: null });
        expect(api.readBrowserExecutionOwner(session, 'abandoned-before-reload')).toBeNull();
        conflictError(() => api.admitBrowserExecution(session, admission(confirmed, 'abandoned-before-reload')));
        expect(api.admitBrowserExecution(session, admission(confirmed, 'fresh-caller')).executionAuthorized).toBe(true);
    });
    test('a real process restart retains abandoned callers even if no owner ever existed', () => {
        const setup = `import * as api from ${JSON.stringify(moduleUrl)}; const s=${JSON.stringify(session)}; const p=${JSON.stringify(plan())}; const g=api.saveBrowserExecutionGrant(s,{expectedRevision:api.readBrowserExecutionGrant(s).revision,confirmExecution:true,plan:p,capabilities:['dom']}); const abandoned=api.abandonBrowserExecutionAdmission(s,{admissionId:'abandoned-durably'}); console.log(JSON.stringify({g,abandoned}));`;
        const first = spawnSync(process.execPath, ['--input-type=module', '-e', setup], { encoding: 'utf8' });
        expect(first.status).toBe(0);
        const saved = JSON.parse(first.stdout.trim());
        expect(saved.abandoned).toEqual({ abandoned: true, owner: null });
        const inspect = `import * as api from ${JSON.stringify(moduleUrl)}; const s=${JSON.stringify(session)}; const g=${JSON.stringify(saved.g)}; let blocked=false; try{api.admitBrowserExecution(s,{admissionId:'abandoned-durably',expectedGrantRevision:g.revision,plan:g.plan})}catch(error){blocked=error.code==='conflict'} console.log(JSON.stringify({blocked,abandoned:api.abandonBrowserExecutionAdmission(s,{admissionId:'abandoned-durably'}),owner:api.readBrowserExecutionOwner(s)}));`;
        const second = spawnSync(process.execPath, ['--input-type=module', '-e', inspect], { encoding: 'utf8' });
        expect(second.status).toBe(0);
        expect(JSON.parse(second.stdout.trim())).toEqual({ blocked: true, abandoned: { abandoned: true, owner: null }, owner: null });
    });
    test('never reports abandonment when the permanent tombstone cannot be synchronized', () => {
        const confirmed = grant();
        const original = fs.renameSync.bind(fs);
        const failing = jest.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
            if (String(to) === indexFile('failed-abandon')) throw new Error('injected tombstone persistence failure');
            return original(from, to);
        });
        storageError(() => api.abandonBrowserExecutionAdmission(session, { admissionId: 'failed-abandon' }));
        failing.mockRestore();
        expect(api.abandonBrowserExecutionAdmission(session, { admissionId: 'failed-abandon' })).toEqual({ abandoned: true, owner: null });
        conflictError(() => api.admitBrowserExecution(session, admission(confirmed, 'failed-abandon')));
    });
    test('an incomplete reservation cannot be hidden by writing a tombstone', () => {
        const confirmed = grant();
        const { owner } = api.admitBrowserExecution(session, admission(confirmed));
        fs.unlinkSync(indexFile(owner.admissionId));
        storageError(() => api.abandonBrowserExecutionAdmission(session, { admissionId: owner.admissionId }));
        storageError(() => api.abandonBrowserExecutionAdmission(session, { admissionId: 'another-caller' }));
        expect(fs.existsSync(indexFile(owner.admissionId))).toBe(false);
        expect(fs.existsSync(indexFile('another-caller'))).toBe(false);
        storageError(() => api.assertNoBrowserExecutionOwner(session));
    });
    test.each(['wrong caller', 'false flag', 'extra field', 'oversized'])('%s tombstone fails closed', fault => {
        const confirmed = grant();
        api.abandonBrowserExecutionAdmission(session, { admissionId: 'bad-tombstone' });
        const file = indexFile('bad-tombstone');
        const record = json(file);
        if (fault === 'wrong caller') record.admissionId = 'some-other-caller';
        if (fault === 'false flag') record.abandoned = false;
        if (fault === 'extra field') record.owner = null;
        fs.writeFileSync(file, fault === 'oversized' ? ' '.repeat(32 * 1024 + 1) : JSON.stringify(record));
        storageError(() => api.abandonBrowserExecutionAdmission(session, { admissionId: 'bad-tombstone' }));
        storageError(() => api.admitBrowserExecution(session, admission(confirmed, 'bad-tombstone')));
        storageError(() => api.readBrowserExecutionOwner(session, 'bad-tombstone'));
    });
});
