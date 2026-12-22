import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';

// Exercise the real package manager without network, package execution or a Git installation.
const oldCommit = 'a'.repeat(40), newCommit = 'b'.repeat(40), blobId = 'c'.repeat(40);
let holdGit, releaseClone, cloneStarted, onClone, holdBlob, releaseBlob, blobStarted, onBlob, holdRemote, releaseRemote, remoteStarted, onRemote, remoteCommit, spawnCalls;
const branches = new Map();
const spawn = jest.fn((_command, args, options) => {
    spawnCalls.push(args);
    const child = new EventEmitter(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
    child.kill = () => { child.emit('close', 1); return true; };
    const complete = (succeed = true) => {
        if (!succeed) { child.emit('close', 1); return; }
        let output = '';
        if (args.includes('clone')) {
            fs.mkdirSync(path.join(options.cwd, 'repo'));
            branches.set(options.cwd, args.includes('--branch') ? args[args.indexOf('--branch') + 1] : 'main');
        } else if (args.includes('ls-remote')) output = `${remoteCommit}\t${args.at(-1)}\n`;
        else if (args.includes('rev-parse')) output = newCommit + '\n';
        else if (args.includes('symbolic-ref')) output = `refs/heads/${branches.get(options.cwd)}\n`;
        else if (args.includes('ls-tree')) output = `100644 blob ${blobId}\tmanifest.json\0`;
        else if (args.includes('cat-file')) output = JSON.stringify({ version: '2.0.0' });
        child.stdout.write(output); child.emit('close', 0);
    };
    if (args.includes('clone')) {
        if (holdGit) releaseClone = complete;
        else setImmediate(complete);
        onClone();
    } else if (args.includes('cat-file') && holdBlob) { releaseBlob = complete; onBlob(); }
    else if (args.includes('ls-remote') && holdRemote) { releaseRemote = complete; onRemote(); }
    else setImmediate(complete);
    return child;
});
jest.unstable_mockModule('node:child_process', () => ({ spawn, exec: jest.fn(), execSync: jest.fn(), spawnSync: jest.fn() }));
const { USER_DIRECTORY_TEMPLATE } = await import('../dist/src/constants.js');
const { serverDirectory } = await import('../dist/src/server-directory.js');
const { readSettings, writeSettings } = await import('../dist/src/headless/session.js');
const { createNativeExtensionApi } = await import('../dist/src/headless/tavern-helper-extension.js');
const { configurePackagePluginRoot, packageInventory, packageRestartPending } = await import('../dist/src/headless/package-management.js');
const { getConfig, setConfigFilePath } = await import('../dist/src/util.js');
setConfigFilePath(path.join(serverDirectory, 'default/config.yaml'));

const roots = [];
let originalPluginManagement;
beforeEach(() => {
    originalPluginManagement = getConfig().enablePluginManagement;
    process.env.SILLYTAVERN_ENABLEPACKAGEMANAGEMENT = 'true';
    process.env.SILLYTAVERN_ENABLEPLUGINMANAGEMENT = 'true';
    delete process.env.SILLYTAVERN_COMPANION_MODE;
    holdGit = false; releaseClone = undefined; holdBlob = false; releaseBlob = undefined; holdRemote = false; releaseRemote = undefined; remoteCommit = oldCommit; spawnCalls = []; branches.clear();
    cloneStarted = new Promise(resolve => { onClone = resolve; });
    blobStarted = new Promise(resolve => { onBlob = resolve; });
    remoteStarted = new Promise(resolve => { onRemote = resolve; });
});
afterEach(() => {
    for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
    getConfig().enablePluginManagement = originalPluginManagement;
    delete process.env.SILLYTAVERN_ENABLEPACKAGEMANAGEMENT;
    delete process.env.SILLYTAVERN_ENABLEPLUGINMANAGEMENT;
    delete process.env.SILLYTAVERN_COMPANION_MODE;
});

function fixture(withRequest = true) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'native-helper-extension-'));
    roots.push(root);
    const directories = Object.fromEntries(Object.entries(USER_DIRECTORY_TEMPLATE).map(([key, value]) => [key, path.join(root, value)]));
    for (const directory of Object.values(directories)) fs.mkdirSync(directory, { recursive: true });
    configurePackagePluginRoot(path.join(root, 'plugins'));
    writeSettings(directories, { extension_settings: { extensionRuntime: { approved: ['demo'] } }, power_user: {}, world_info_settings: {} });
    const session = { handle: 'extension-test', directories, settings: readSettings(directories), extensionSettings: {}, userName: 'Test user', characterAvatar: '' };
    const directory = path.join(directories.extensions, 'demo');
    fs.mkdirSync(directory);
    fs.writeFileSync(path.join(directory, '.st-managed-package.json'), JSON.stringify({ kind: 'extension', name: 'demo', repository: 'https://example.invalid/demo.git', commit: oldCommit, branch: 'release' }));
    fs.writeFileSync(path.join(directory, 'manifest.json'), JSON.stringify({ version: '1.2.3' }));
    let active = true;
    const host = {
        session: () => session,
        ...(withRequest ? { request: { user: { profile: { admin: true } } } } : {}),
        assertActive: () => { if (!active) throw new Error('owner lost'); },
    };
    return { session, directory, host, api: createNativeExtensionApi(host), loseOwner() { active = false; } };
}
async function config(f) { return { expectedRevision: (await packageInventory(f.host.request, f.session)).revision, confirmTrust: true }; }

describe('native Tavern Helper extension adapter', () => {
    test('returns authorized detached metadata, verified freshness and the inventory revision', async () => {
        const f = fixture();
        const snapshot = await f.api.getExtensionStatus('third-party/demo');
        expect(f.api.isAdmin()).toBe(true);
        expect(f.api.getExtensionType).toBeUndefined();
        expect(snapshot).toMatchObject({ extension_id: 'third-party/demo', current_branch_name: 'release', current_commit_hash: oldCommit, remote_url: 'https://example.invalid/demo.git', version: '1.2.3', manageable: true, is_up_to_date: true, revision: (await config(f)).expectedRevision });
        snapshot.version = 'changed';
        expect((await f.api.getExtensionInstallationInfo('local/demo')).version).toBe('1.2.3');
        const marker = path.join(f.directory, '.st-managed-package.json');
        const metadata = JSON.parse(fs.readFileSync(marker, 'utf8')); delete metadata.branch; fs.writeFileSync(marker, JSON.stringify(metadata));
        expect((await f.api.getExtensionStatus('demo')).current_branch_name).toBeNull();
        expect(await f.api.getExtensionStatus('missing')).toBeNull();
        expect(spawnCalls).toHaveLength(2);
        expect(spawnCalls[0]).toEqual(expect.arrayContaining(['ls-remote', '--heads', '--', 'https://example.invalid/demo.git', 'refs/heads/release']));
    });

    test('reports false when the recorded branch points at a different remote commit', async () => {
        const f = fixture(); remoteCommit = newCommit;
        expect((await f.api.getExtensionStatus('demo')).is_up_to_date).toBe(false);
        expect(spawnCalls).toHaveLength(1);
    });

    test.each(['owner', 'administrator'])('rejects a failed freshness probe after %s authority is revoked', async authority => {
        const f = fixture(); holdRemote = true;
        const pending = f.api.getExtensionStatus('demo');
        await remoteStarted;
        if (authority === 'owner') f.loseOwner();
        else f.host.request.user.profile.admin = false;
        releaseRemote(false);
        await expect(pending).rejects.toMatchObject(authority === 'owner' ? { message: 'owner lost' } : { status: 403 });
        expect(spawnCalls).toHaveLength(1);
    });

    test.each(['global/demo', 'system/demo', 'extension/demo', '../demo', 'anything/third-party/demo', 'third-party/../demo'])('does not redirect the nonlocal or malformed ID %s to a local extension', async id => {
        const f = fixture(), options = await config(f);
        await expect(f.api.getExtensionStatus(id)).rejects.toMatchObject({ status: 400 });
        await expect(f.api.uninstallExtension(id, options)).rejects.toMatchObject({ status: 400 });
        expect(fs.existsSync(f.directory)).toBe(true);
        expect(spawnCalls).toEqual([]);
    });

    test('requires request-bound administrator authorization for status and mutations', async () => {
        const f = fixture(), options = await config(f);
        f.host.request.user.profile.admin = false;
        expect(f.api.isAdmin()).toBe(false);
        await expect(f.api.getExtensionStatus('demo')).rejects.toMatchObject({ status: 403 });
        await expect(f.api.uninstallExtension('demo', options)).rejects.toMatchObject({ status: 403 });
        process.env.SILLYTAVERN_COMPANION_MODE = 'true';
        expect((await f.api.getExtensionStatus('demo')).manageable).toBe(true);
        const unbound = fixture(false);
        await expect(unbound.api.getExtensionStatus('demo')).rejects.toMatchObject({ status: 503 });
        await expect(unbound.api.updateExtension('demo', options)).rejects.toMatchObject({ status: 503 });
        expect(spawnCalls).toHaveLength(1);
    });

    test('enforces trust, operator policy, local scope and revision without Git or settings writes', async () => {
        const f = fixture(), options = await config(f), settings = readSettings(f.session.directories);
        await expect(f.api.updateTavernHelper()).rejects.toMatchObject({ status: 400 });
        await expect(f.api.updateFrontendVersion()).rejects.toMatchObject({ status: 400 });
        await expect(f.api.installExtension('https://example.invalid/new.git', { ...options, confirmTrust: false })).rejects.toMatchObject({ status: 400 });
        await expect(f.api.installExtension('https://example.invalid/new.git', { ...options, expectedRevision: 'stale' })).rejects.toMatchObject({ status: 409 });
        await expect(f.api.installExtension('https://example.invalid/new.git', { ...options, type: 'global' })).rejects.toMatchObject({ status: 422 });
        process.env.SILLYTAVERN_ENABLEPLUGINMANAGEMENT = 'false';
        await expect(f.api.uninstallExtension('demo', options)).rejects.toMatchObject({ status: 403 });
        expect(readSettings(f.session.directories)).toEqual(settings);
        expect(fs.existsSync(f.directory)).toBe(true);
        expect(spawnCalls).toEqual([]);
    });

    test('installs a real managed snapshot and returns restart and fresh revision metadata, never a fake Response', async () => {
        const f = fixture(), options = await config(f);
        const result = await f.api.installExtension('https://example.invalid/new.git', { ...options, type: 'local' });
        expect(result).not.toBeInstanceOf(Response);
        expect(result).toMatchObject({ restartRequired: true, results: [{ kind: 'extension', name: 'new', ok: true }] });
        expect(result.revision).not.toBe(options.expectedRevision);
        const status = await f.api.getExtensionStatus('new');
        expect(status).toMatchObject({ current_branch_name: 'main', current_commit_hash: newCommit, remote_url: 'https://example.invalid/new.git', version: '2.0.0', restart_required: true, revision: result.revision });
        expect(JSON.parse(fs.readFileSync(path.join(f.session.directories.extensions, 'new', 'manifest.json'), 'utf8')).version).toBe('2.0.0');
        expect(readSettings(f.session.directories).extension_settings).toMatchObject({ disabledExtensions: ['third-party/new'], extensionRuntime: { approved: ['demo'] } });
        const calls = spawnCalls.length;
        await expect(f.api.updateExtension('new', { ...options, expectedRevision: result.revision })).rejects.toMatchObject({ status: 409 });
        expect(spawnCalls).toHaveLength(calls);
    });

    test('removes only the requested managed package and quarantines activation', async () => {
        const f = fixture(), options = await config(f);
        fs.writeFileSync(path.join(f.directory, 'local.txt'), 'remove with package');
        const before = await config(f);
        const result = await f.api.uninstallExtension('third-party/demo', before);
        expect(result).toMatchObject({ restartRequired: true, results: [{ name: 'demo', ok: true }] });
        expect(fs.existsSync(f.directory)).toBe(false);
        expect(result.revision).toBe((await packageInventory(f.host.request, f.session)).revision);
        expect(result.revision).not.toBe(options.expectedRevision);
        expect(readSettings(f.session.directories).extension_settings).toMatchObject({ disabledExtensions: ['third-party/demo'], extensionRuntime: { approved: ['demo'] } });
        expect(await f.api.getExtensionStatus('demo')).toBeNull();
        expect(spawnCalls).toEqual([]);
    });

    test('update preserves the recorded branch while an outdated reinstall selects the remote default', async () => {
        const update = fixture();
        const updated = await update.api.updateExtension('demo', await config(update));
        expect(updated.results[0].ok).toBe(true);
        expect(spawnCalls.find(args => args.includes('clone'))).toEqual(expect.arrayContaining(['--branch', 'release']));
        expect((await update.api.getExtensionStatus('demo')).current_branch_name).toBe('release');
        const reinstall = fixture();
        fs.writeFileSync(path.join(reinstall.directory, 'local.txt'), 'old snapshot');
        remoteCommit = newCommit; spawnCalls = [];
        const reinstalled = await reinstall.api.reinstallExtension('demo', await config(reinstall));
        expect(reinstalled).toMatchObject({ restartRequired: true, results: [{ ok: true }] });
        expect(spawnCalls.find(args => args.includes('ls-remote'))).toEqual(expect.arrayContaining(['refs/heads/release']));
        expect(spawnCalls.find(args => args.includes('clone'))).not.toContain('--branch');
        expect((await reinstall.api.getExtensionStatus('demo')).current_branch_name).toBe('main');
        expect(fs.existsSync(path.join(reinstall.directory, 'local.txt'))).toBe(false);
        expect(readSettings(reinstall.session.directories).extension_settings.disabledExtensions).toEqual(['third-party/demo']);
    });

    test('reinstall is a genuine no-op when the installed branch is up to date, even if default differs', async () => {
        const f = fixture(), options = await config(f), settings = readSettings(f.session.directories);
        const result = await f.api.reinstallExtension('demo', options);
        expect(result).toMatchObject({ restartRequired: false, revision: options.expectedRevision, results: [{ ok: true, message: expect.stringContaining('already up to date') }] });
        expect(spawnCalls).toHaveLength(1);
        expect(spawnCalls[0]).toContain('ls-remote');
        expect(readSettings(f.session.directories)).toEqual(settings);
        expect(packageRestartPending(f.directory)).toBe(false);
        expect((await f.api.getExtensionStatus('demo')).current_commit_hash).toBe(oldCommit);
    });

    test('status waits for serialized publication and rechecks owner after the wait', async () => {
        const f = fixture(), options = await config(f); holdGit = true;
        const install = f.api.installExtension('https://example.invalid/new.git', options);
        await cloneStarted;
        let settled = false;
        const status = f.api.getExtensionStatus('new').finally(() => { settled = true; });
        await new Promise(resolve => setImmediate(resolve));
        expect(settled).toBe(false);
        releaseClone(); await install;
        expect(await status).toMatchObject({ current_commit_hash: newCommit, restart_required: true });
        const other = fixture(), otherOptions = await config(other); holdGit = true;
        cloneStarted = new Promise(resolve => { onClone = resolve; });
        const pending = other.api.installExtension('https://example.invalid/new.git', otherOptions);
        await cloneStarted;
        const waiting = other.api.getExtensionStatus('demo');
        const waitingRejected = expect(waiting).rejects.toThrow('owner lost');
        const pendingRejected = expect(pending).rejects.toThrow('owner lost');
        other.loseOwner(); releaseClone();
        await Promise.all([waitingRejected, pendingRejected]);
        expect(fs.readdirSync(other.session.directories.extensions)).toEqual(['demo']);
    });

    test.each(['install', 'update', 'reinstall'])('owner loss during %s clone cannot publish settings or packages', async operation => {
        const f = fixture(), options = await config(f), settings = readSettings(f.session.directories);
        holdGit = true; remoteCommit = newCommit;
        const pending = operation === 'install' ? f.api.installExtension('https://example.invalid/new.git', options) : operation === 'update' ? f.api.updateExtension('demo', options) : f.api.reinstallExtension('demo', options);
        const rejected = expect(pending).rejects.toThrow('owner lost');
        await cloneStarted; f.loseOwner(); releaseClone(); await rejected;
        expect(readSettings(f.session.directories)).toEqual(settings);
        expect(fs.readdirSync(f.session.directories.extensions)).toEqual(['demo']);
        expect((await packageInventory(f.host.request, f.session)).revision).toBe(options.expectedRevision);
        expect(packageRestartPending(f.directory)).toBe(false);
        expect(spawnCalls.filter(args => args.includes('clone'))).toHaveLength(1);
        expect(spawnCalls.some(args => args.includes('cat-file'))).toBe(false);
    });

    test('owner loss before queued removal starts leaves package and settings untouched', async () => {
        const f = fixture(), options = await config(f), settings = readSettings(f.session.directories);
        const pending = f.api.uninstallExtension('demo', options);
        f.loseOwner();
        await expect(pending).rejects.toThrow('owner lost');
        expect(readSettings(f.session.directories)).toEqual(settings);
        expect(fs.existsSync(f.directory)).toBe(true);
        expect((await packageInventory(f.host.request, f.session)).revision).toBe(options.expectedRevision);
        expect(spawnCalls).toEqual([]);
    });

    test.each(['administrator', 'operator'])('revoked %s authority after clone is fenced before publication', async authority => {
        const f = fixture(), options = await config(f), settings = readSettings(f.session.directories); holdGit = true;
        const pending = f.api.updateExtension('demo', options);
        const rejected = expect(pending).rejects.toMatchObject({ status: 403 });
        await cloneStarted;
        if (authority === 'administrator') f.host.request.user.profile.admin = false;
        else process.env.SILLYTAVERN_ENABLEPLUGINMANAGEMENT = 'false';
        releaseClone(); await rejected;
        expect(readSettings(f.session.directories)).toEqual(settings);
        expect(fs.readdirSync(f.session.directories.extensions)).toEqual(['demo']);
        expect(packageRestartPending(f.directory)).toBe(false);
    });

    test('owner loss at the final blob wait fences settings and package publication', async () => {
        const f = fixture(), options = await config(f), settings = readSettings(f.session.directories); holdBlob = true;
        const pending = f.api.updateExtension('demo', options);
        const rejected = expect(pending).rejects.toThrow('owner lost');
        await blobStarted; f.loseOwner(); releaseBlob(); await rejected;
        expect(readSettings(f.session.directories)).toEqual(settings);
        expect((await packageInventory(f.host.request, f.session)).revision).toBe(options.expectedRevision);
        expect(fs.readdirSync(f.session.directories.extensions)).toEqual(['demo']);
        expect(packageRestartPending(f.directory)).toBe(false);
        expect(spawnCalls.filter(args => args.includes('cat-file'))).toHaveLength(1);
    });

    test('an unverifiable remote branch does not become a successful reinstall or an invented freshness result', async () => {
        const f = fixture(), options = await config(f), settings = readSettings(f.session.directories); remoteCommit = 'invalid';
        const result = await f.api.reinstallExtension('demo', options);
        expect(result).toMatchObject({ restartRequired: false, revision: options.expectedRevision, results: [{ ok: false, message: expect.stringContaining('branch is unavailable') }] });
        expect(spawnCalls).toHaveLength(1);
        expect(spawnCalls.every(args => args.includes('ls-remote'))).toBe(true);
        expect(readSettings(f.session.directories)).toEqual(settings);
        expect((await f.api.getExtensionStatus('demo')).is_up_to_date).toBeNull();
        expect(spawnCalls).toHaveLength(2);
        expect(packageRestartPending(f.directory)).toBe(false);
    });
});
