import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterEach, beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { router } from '../dist/src/endpoints/api-v1.js';
import { USER_DIRECTORY_TEMPLATE } from '../dist/src/constants.js';
import { serverDirectory } from '../dist/src/server-directory.js';
import { setConfigFilePath } from '../dist/src/util.js';
import { createSession, readSettings, writeSettings } from '../dist/src/headless/session.js';
import { readBrowserExecutionOwner } from '../dist/src/headless/tavern-helper-browser-owner.js';
import { stopTavernHelperBrowser } from '../dist/src/headless/tavern-helper-browser.js';
import { readBrowserAvatarUiSnapshot, saveBrowserAvatarUiGeometry, validateBrowserAvatarUiGeometry } from '../dist/src/headless/tavern-helper-browser-avatar-ui.js';
import { stopAllTavernHelperRuntimes } from '../dist/src/headless/tavern-helper-runtime.js';

const oldEnvironment = { ...process.env };
const identity = owner => ({ ownerId: owner.ownerId, executionId: owner.executionId, grantRevision: owner.grantRevision });
let root, directories, session, extension, server, base;
beforeAll(() => setConfigFilePath(path.join(serverDirectory, 'default/config.yaml')));
beforeEach(async () => {
    process.env.SILLYTAVERN_API_V1_ENABLED = 'true';
    process.env.SILLYTAVERN_API_V1_HEADLESSPLUGINS = 'true';
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-browser-avatar-ui-'));
    directories = Object.fromEntries(Object.entries(USER_DIRECTORY_TEMPLATE).map(([key, value]) => [key, path.join(root, value)]));
    for (const directory of Object.values(directories)) fs.mkdirSync(directory, { recursive: true });
    extension = path.join(directories.extensions, 'JS-Slash-Runner');
    fs.mkdirSync(extension);
    fs.writeFileSync(path.join(extension, 'manifest.json'), JSON.stringify({ homePage: 'https://github.com/N0VI028/JS-Slash-Runner', version: '4.12.2', js: 'index.js' }));
    fs.writeFileSync(path.join(extension, 'index.js'), 'globalThis.avatarFixtureEntry = true;');
    writeSettings(directories, { main_api: 'openai', oai_settings: { preset_settings_openai: '', custom_url: 'https://private-provider.invalid', private_provider_key: 'private-provider-value' }, power_user: { movingUI: true, zoomed_avatar_magnification: true, unrelated: { keep: 'native' }, movingUIState: { sidePanel: { top: 'calc(100% - 2px)', private: true }, zoomFor_Aria: { top: 10, left: null, margin: 'unset', opaque: { retain: true } } } }, extension_settings: { untouched: { keep: true }, tavern_helper: { script: { enabled: { global: true, presets: [], characters: [] }, scripts: [] } } } });
    const sourceRequest = { user: { directories, profile: { handle: 'avatar-ui-owner', admin: false } }, headers: {} };
    session = createSession(sourceRequest);
    const app = express();
    app.use(express.json({ limit: '1mb' }));
    app.use((request, _response, next) => { request.user = sourceRequest.user; next(); });
    app.use('/api/v1', router);
    server = await new Promise(resolve => { const listener = app.listen(0, '127.0.0.1', () => resolve(listener)); });
    base = `http://127.0.0.1:${server.address().port}/api/v1`;
});
afterEach(async () => {
    jest.restoreAllMocks();
    const owner = readBrowserExecutionOwner(session);
    if (owner && owner.status !== 'stopped') stopTavernHelperBrowser(session, { ...identity(owner), realmDestroyed: true });
    await stopAllTavernHelperRuntimes();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
    process.env = { ...oldEnvironment };
});
async function request(route, method = 'GET', body) {
    const response = await fetch(`${base}${route}`, { method, headers: { 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: await response.json() };
}
async function admitted(capabilities = ['dom', 'network', 'data']) {
    const mode = await request('/tavern-helper/runtime');
    expect((await request('/tavern-helper/runtime/mode', 'PUT', { mode: 'browser', expectedRevision: mode.body.revision })).status).toBe(200);
    const inspected = await request('/tavern-helper/browser/plan');
    expect(inspected.status).toBe(200);
    const plan = inspected.body;
    const grant = await request('/tavern-helper/browser/grant', 'PUT', { expectedRevision: plan.grant.revision, expectedPlanDigest: plan.planDigest, selection: plan.plan.selection, confirmExecution: true, capabilities });
    expect(grant.status).toBe(200);
    const started = await request('/tavern-helper/browser/start', 'POST', { admissionId: crypto.randomUUID(), expectedGrantRevision: grant.body.revision, expectedPlanDigest: plan.planDigest, selection: plan.plan.selection });
    expect(started).toMatchObject({ status: 200, body: { executionAuthorized: true } });
    return started.body.owner;
}
function rpc(owner, operation, args = {}, requestId = crypto.randomUUID()) {
    return request('/tavern-helper/browser/requests', 'POST', { ...identity(owner), requestId, type: 'resource', operation, args });
}
function edit(expectedRevision, geometry = { top: 25, left: '2rem', right: 'auto', bottom: 'unset', margin: 'unset', width: '30vw', height: 320 }) {
    return { id: 'zoomFor_Aria', geometry, expectedRevision };
}

describe('approved browser avatar geometry', () => {
    test('requires the independent data grant for reads and writes', async () => {
        const owner = await admitted(['dom', 'network']);
        const bytes = fs.readFileSync(path.join(root, 'settings.json'), 'utf8');
        expect((await rpc(owner, 'avatar-ui.snapshot')).status).toBe(403);
        expect((await rpc(owner, 'avatar-ui.geometry', edit(readBrowserAvatarUiSnapshot(session).revision))).status).toBe(403);
        expect(fs.readFileSync(path.join(root, 'settings.json'), 'utf8')).toBe(bytes);
    });

    test('projects only safe source fields and persists geometry without losing native settings', async () => {
        const owner = await admitted();
        const snapshot = await rpc(owner, 'avatar-ui.snapshot');
        expect(snapshot).toMatchObject({ status: 200, body: { status: 'done', result: { movingUI: true, zoomed_avatar_magnification: true, movingUIState: { zoomFor_Aria: { top: 10, margin: 'unset' } } } } });
        expect(Object.keys(snapshot.body.result).sort()).toEqual(['movingUI', 'movingUIState', 'revision', 'zoomed_avatar_magnification'].sort());
        expect(JSON.stringify(snapshot.body)).not.toMatch(/private-provider|sidePanel|opaque|unrelated/);
        const before = readSettings(directories);
        const args = edit(snapshot.body.result.revision), requestId = crypto.randomUUID();
        const saved = await rpc(owner, 'avatar-ui.geometry', args, requestId);
        expect(saved).toMatchObject({ status: 200, body: { status: 'done', result: { movingUI: true, zoomed_avatar_magnification: true, movingUIState: { zoomFor_Aria: args.geometry } } } });
        const persisted = JSON.parse(fs.readFileSync(path.join(root, 'settings.json'), 'utf8'));
        expect(persisted).toEqual({ ...before, power_user: { ...before.power_user, movingUIState: { ...before.power_user.movingUIState, zoomFor_Aria: { ...before.power_user.movingUIState.zoomFor_Aria, ...args.geometry } } } });
        const bytes = fs.readFileSync(path.join(root, 'settings.json'), 'utf8');
        expect(await rpc(owner, 'avatar-ui.geometry', args, requestId)).toEqual(saved);
        expect(fs.readFileSync(path.join(root, 'settings.json'), 'utf8')).toBe(bytes);
        expect((await rpc(owner, 'avatar-ui.geometry', edit(args.expectedRevision, { top: 26 }), requestId)).status).toBe(409);
        expect((await rpc(owner, 'avatar-ui.geometry', args)).body).toMatchObject({ status: 'done', error: { code: 'conflict' } });
        expect((await rpc(owner, 'avatar-ui.snapshot')).body.result).toEqual(saved.body.result);
        expect((await rpc(owner, 'avatar-ui.geometry', edit(saved.body.result.revision, { top: 26 }))).body.result.movingUIState.zoomFor_Aria.top).toBe(26);
    });

    test('persists caller-owned moving UI geometry under the data grant', async () => {
        const owner = await admitted();
        const snapshot = (await rpc(owner, 'avatar-ui.snapshot')).body.result;
        const args = { ...edit(snapshot.revision, { top: 25, left: 30 }), id: 'qr--popout' };
        const saved = await rpc(owner, 'avatar-ui.geometry', args);
        expect(saved).toMatchObject({ status: 200, body: { status: 'done', result: { movingUIState: { 'qr--popout': args.geometry } } } });
        expect(readSettings(directories).power_user.movingUIState['qr--popout']).toEqual(args.geometry);
    });
    test('keeps the scoped revision usable after legitimate extension settings and macro writes', async () => {
        const owner = await admitted();
        const snapshot = (await rpc(owner, 'avatar-ui.snapshot')).body.result;
        const settingsSave = await request('/tavern-helper/browser/requests', 'POST', { ...identity(owner), requestId: crypto.randomUUID(), type: 'save', patch: { avatarFixtureData: { changed: true } } });
        expect(settingsSave).toMatchObject({ status: 200, body: { status: 'done' } });
        const macros = (await rpc(owner, 'macro.snapshot')).body.result;
        expect((await rpc(owner, 'macro.commit', { scope: 'global', expectedRevision: macros.global.revision, variables: { count: 1 } })).body).toMatchObject({ status: 'done', result: { requiresReview: false } });
        expect((await rpc(owner, 'avatar-ui.snapshot')).body.result.revision).toBe(snapshot.revision);
        expect((await rpc(owner, 'avatar-ui.geometry', edit(snapshot.revision))).body).toMatchObject({ status: 'done', result: { movingUIState: { zoomFor_Aria: { top: 25 } } } });
        expect(readSettings(directories).extension_settings.tavern_helper.avatarFixtureData).toEqual({ changed: true });
    });

    test('rejects malformed fields and unsafe CSS without native writes', async () => {
        const owner = await admitted();
        const snapshot = (await rpc(owner, 'avatar-ui.snapshot')).body.result;
        const bytes = fs.readFileSync(path.join(root, 'settings.json'), 'utf8');
        const invalid = [
            { ...edit(snapshot.revision), id: 'sidePanel' },
            { ...edit(snapshot.revision), id: 'zoomFor_bad\nname' }, { ...edit(snapshot.revision), id: `zoomFor_${'a'.repeat(1017)}` }, { ...edit(snapshot.revision), id: 'qr--popout-extra' },
            { ...edit(snapshot.revision), expectedRevision: 1 }, { ...edit(snapshot.revision), other: true },
            edit(snapshot.revision, {}), edit(snapshot.revision, { top: null }), edit(snapshot.revision, { top: 1_000_001 }),
            edit(snapshot.revision, { left: '-1000001px' }), edit(snapshot.revision, { top: 'calc(100% - 1px)' }),
            edit(snapshot.revision, { top: 'url(https://bad.invalid)' }), edit(snapshot.revision, { margin: '1px' }),
            edit(snapshot.revision, { position: 'fixed' }), edit(snapshot.revision, JSON.parse('{"__proto__":{"polluted":true}}')),
        ];
        for (const args of invalid) expect((await rpc(owner, 'avatar-ui.geometry', args)).status).toBe(400);
        expect(fs.readFileSync(path.join(root, 'settings.json'), 'utf8')).toBe(bytes);
        expect({}.polluted).toBeUndefined();
    });

    test.each(['source', 'owner', 'runtime'])('fences changed %s after durable admission before publication', async kind => {
        const owner = await admitted();
        const snapshot = (await rpc(owner, 'avatar-ui.snapshot')).body.result;
        const bytes = fs.readFileSync(path.join(root, 'settings.json'), 'utf8');
        const rename = fs.renameSync;
        let changed = false;
        const fault = jest.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
            const result = rename(from, to);
            if (!changed && String(to).includes(`${path.sep}operations${path.sep}`)) {
                changed = true;
                if (kind === 'source') fs.writeFileSync(path.join(extension, 'index.js'), 'globalThis.unreviewed = true;');
                else if (kind === 'owner') stopTavernHelperBrowser(session, { ...identity(owner), realmDestroyed: true });
                else {
                    const settings = readSettings(directories);
                    settings.extension_settings.tavern_helper_runtime = { mode: 'legacy' };
                    writeSettings(directories, settings);
                }
            }
            return result;
        });
        const response = await rpc(owner, 'avatar-ui.geometry', edit(snapshot.revision));
        fault.mockRestore();
        expect(changed).toBe(true);
        expect(response.body.error?.code).toBe('conflict');
        expect(readSettings(directories).power_user.movingUIState.zoomFor_Aria.top).toBe(10);
        if (kind !== 'runtime') expect(fs.readFileSync(path.join(root, 'settings.json'), 'utf8')).toBe(bytes);
    });

    test('rejects unrelated native settings drift during asynchronous plan checking', async () => {
        const owner = await admitted();
        const snapshot = (await rpc(owner, 'avatar-ui.snapshot')).body.result;
        const open = fs.openSync;
        let changed = false;
        const fault = jest.spyOn(fs, 'openSync').mockImplementation((file, ...args) => {
            const result = open(file, ...args);
            if (!changed && String(file) === path.join(extension, 'index.js')) {
                changed = true;
                const settings = readSettings(directories);
                settings.oai_settings.private_provider_key = 'external-change';
                writeSettings(directories, settings);
            }
            return result;
        });
        const response = await rpc(owner, 'avatar-ui.geometry', edit(snapshot.revision));
        fault.mockRestore();
        expect(changed).toBe(true);
        expect(response.body).toMatchObject({ error: { code: 'conflict' } });
        expect(readSettings(directories).power_user.movingUIState.zoomFor_Aria.top).toBe(10);
        expect(readSettings(directories).oai_settings.private_provider_key).toBe('external-change');
    });

    test('retires rather than approving source changed after the native geometry save', async () => {
        const owner = await admitted();
        const snapshot = (await rpc(owner, 'avatar-ui.snapshot')).body.result;
        const rename = fs.renameSync;
        let changed = false;
        const fault = jest.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
            const result = rename(from, to);
            if (!changed && String(to) === path.join(root, 'settings.json')) {
                changed = true;
                fs.writeFileSync(path.join(extension, 'index.js'), 'globalThis.changedAfterSave = true;');
            }
            return result;
        });
        const args = edit(snapshot.revision), requestId = crypto.randomUUID();
        const response = await rpc(owner, 'avatar-ui.geometry', args, requestId);
        fault.mockRestore();
        expect(changed).toBe(true);
        expect(response.body).toMatchObject({ status: 'done', error: { code: 'unknown' } });
        expect(readSettings(directories).power_user.movingUIState.zoomFor_Aria.top).toBe(25);
        expect((await rpc(owner, 'avatar-ui.geometry', args, requestId)).status).toBe(409);
        expect((await rpc(owner, 'avatar-ui.snapshot')).status).toBe(409);
    });

    test('does not replay geometry after terminal receipt publication fails', async () => {
        const owner = await admitted();
        const snapshot = (await rpc(owner, 'avatar-ui.snapshot')).body.result;
        const rename = fs.renameSync;
        let failed = false;
        const fault = jest.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
            if (String(to).includes(`${path.sep}operations${path.sep}`) && readSettings(directories).power_user.movingUIState.zoomFor_Aria.top === 25) {
                failed = true;
                throw Object.assign(Error('Injected terminal receipt failure'), { code: 'EIO' });
            }
            return rename(from, to);
        });
        const args = edit(snapshot.revision), requestId = crypto.randomUUID();
        const response = await rpc(owner, 'avatar-ui.geometry', args, requestId);
        fault.mockRestore();
        expect(failed).toBe(true);
        expect(response.status).toBeGreaterThanOrEqual(400);
        expect(readBrowserExecutionOwner(session).status).toBe('unknown');
        const settings = readSettings(directories);
        settings.power_user.movingUIState.zoomFor_Aria.top = 99;
        writeSettings(directories, settings);
        expect((await rpc(owner, 'avatar-ui.geometry', args, requestId)).status).toBe(409);
        expect(readSettings(directories).power_user.movingUIState.zoomFor_Aria.top).toBe(99);
    });
});

describe('native avatar UI projection bounds', () => {
    test('uses source defaults and retains null and opaque native fields during another geometry edit', () => {
        writeSettings(directories, { power_user: {}, extension_settings: {} });
        expect(readBrowserAvatarUiSnapshot(session)).toMatchObject({ movingUI: false, zoomed_avatar_magnification: false, movingUIState: {} });
        const settings = readSettings(directories);
        settings.power_user.movingUIState = { 'qr--popout': { top: 12, left: 16 }, zoomFor___proto__: { right: null, top: 1, opaque: { __proto__: null, keep: true } }, panel: { arbitrary: 'javascript:retained-only-in-storage' } };
        writeSettings(directories, settings);
        const snapshot = readBrowserAvatarUiSnapshot(session);
        expect(snapshot.movingUIState).toEqual({ 'qr--popout': { top: 12, left: 16 }, zoomFor___proto__: { top: 1 } });
        saveBrowserAvatarUiGeometry(session, { ...edit(snapshot.revision, { left: '-1em' }), id: 'zoomFor___proto__' }, () => {});
        expect(JSON.parse(fs.readFileSync(path.join(root, 'settings.json'), 'utf8')).power_user.movingUIState).toEqual({ ...settings.power_user.movingUIState, zoomFor___proto__: { ...settings.power_user.movingUIState.zoomFor___proto__, left: '-1em' } });
        const empty = saveBrowserAvatarUiGeometry(session, { ...edit(readBrowserAvatarUiSnapshot(session).revision, { left: 12 }), id: 'zoomFor_' }, () => {});
        expect(empty.movingUIState.zoomFor_).toEqual({ left: 12 });
    });

    test('refuses corrupt relevant geometry but ignores unrelated panel and opaque fields', () => {
        const settings = readSettings(directories);
        for (const value of [{ top: 'expression(alert(1))' }, { top: 1_000_001 }, { top: [] }, [], null]) {
            settings.power_user.movingUIState.zoomFor_Aria = value;
            writeSettings(directories, settings);
            expect(() => readBrowserAvatarUiSnapshot(session)).toThrow();
        }
        for (const value of [NaN, Infinity, -Infinity]) expect(() => validateBrowserAvatarUiGeometry(edit('a'.repeat(64), { top: value }))).toThrow();
    });

    test.each([false, true])('enforces the shared panel entry and UTF-8 bounds without truncation (popout: %s)', popout => {
        const settings = readSettings(directories);
        settings.power_user.movingUIState = Object.fromEntries(Array.from({ length: 256 }, (_, index) => [popout && !index ? 'qr--popout' : `zoomFor_${index}`, { top: index }]));
        writeSettings(directories, settings);
        const snapshot = readBrowserAvatarUiSnapshot(session), bytes = fs.readFileSync(path.join(root, 'settings.json'), 'utf8');
        const overflow = expect.objectContaining({ status: 422, code: 'storage', message: expect.stringContaining('256 entries') });
        expect(() => saveBrowserAvatarUiGeometry(session, edit(snapshot.revision), () => {})).toThrow(overflow);
        expect(fs.readFileSync(path.join(root, 'settings.json'), 'utf8')).toBe(bytes);
        settings.power_user.movingUIState.zoomFor_overflow = { left: 1 };
        writeSettings(directories, settings);
        expect(() => readBrowserAvatarUiSnapshot(session)).toThrow(overflow);
        settings.power_user.movingUIState = Object.fromEntries(Array.from({ length: 100 }, (_, index) => [`zoomFor_${index}_${'界'.repeat(1000)}`, { top: index }]));
        writeSettings(directories, settings);
        expect(() => readBrowserAvatarUiSnapshot(session)).toThrow(/256 KiB/);
    });

    test('checks the owner before native publication and treats post-save owner loss as unknown', () => {
        const snapshot = readBrowserAvatarUiSnapshot(session), bytes = fs.readFileSync(path.join(root, 'settings.json'), 'utf8');
        expect(() => saveBrowserAvatarUiGeometry(session, edit(snapshot.revision), () => { throw Error('Retired owner'); })).toThrow('Retired owner');
        expect(fs.readFileSync(path.join(root, 'settings.json'), 'utf8')).toBe(bytes);
        let checks = 0;
        expect(() => saveBrowserAvatarUiGeometry(session, edit(snapshot.revision), () => { if (++checks === 2) throw Error('Retired after save'); })).toThrow(/could not be verified/);
        expect(readSettings(directories).power_user.movingUIState.zoomFor_Aria.top).toBe(25);
    });
});
