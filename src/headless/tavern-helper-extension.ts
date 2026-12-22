import path from 'node:path';
import { ApiError } from './contract.js';
import { mutatePackages, packageFreshness, packageInventory, packageManagementEnabled, packageRestartPending } from './package-management.js';
import type { NativeHelperHost } from './tavern-helper-host-types.js';
import type { HeadlessSession } from './session.js';
import { findSourceExtension } from './extension-lookup.js';
import { extensionDirectories } from './prompt-settings.js';
import { readExtensionManifest } from './extension-ui.js';
import { publicConfiguration } from './redaction.js';

type Data = Record<string, unknown>;
type MutationOptions = { expectedRevision: string; confirmTrust: true; name?: string };

/** Source getExtensionManifest reads metadata even for disabled packages, not their settings. */
export function getSourceExtensionManifest(session: HeadlessSession, name: unknown) {
    if (typeof name !== 'string' || !name) return null;
    const entry = findSourceExtension(extensionDirectories(session), name);
    if (!entry) return null;
    let manifest: Record<string, unknown>;
    try { manifest = readExtensionManifest(entry.directory); }
    catch (error) {
        if (error instanceof SyntaxError || (error instanceof ApiError && error.status === 404)) return null;
        throw new ApiError(422, 'storage', 'Cannot read the extension manifest.');
    }
    if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) return null;
    // Native packages may carry backend-only metadata alongside their source manifest.
    const visible: Data = {};
    for (const field of ['name', 'display_name', 'version', 'author', 'homePage', 'minimum_client_version', 'generate_interceptor']) {
        if (typeof manifest[field] === 'string') visible[field] = manifest[field];
    }
    if (typeof manifest.loading_order === 'number') visible.loading_order = manifest.loading_order;
    if (typeof manifest.auto_update === 'boolean') visible.auto_update = manifest.auto_update;
    for (const field of ['requires', 'optional', 'js', 'css']) {
        const value = manifest[field];
        if (typeof value === 'string' || (Array.isArray(value) && value.every(item => typeof item === 'string'))) visible[field] = value;
    }
    if (manifest.i18n && typeof manifest.i18n === 'object' && !Array.isArray(manifest.i18n)) {
        visible.i18n = Object.fromEntries(Object.entries(manifest.i18n).filter(([, value]) => typeof value === 'string'));
    }
    return publicConfiguration(visible);
}

function data(value: unknown, label: string): Data {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ApiError(400, 'validation', `${label} must be an object.`);
    return value as Data;
}

function extensionName(value: unknown): string {
    if (typeof value !== 'string' || !value) throw new ApiError(400, 'validation', 'An extension ID is required.');
    const name = value.startsWith('third-party/') ? value.slice('third-party/'.length) : value.startsWith('local/') ? value.slice('local/'.length) : value;
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(name) || ['node_modules', 'third-party'].includes(name)) throw new ApiError(400, 'validation', 'Use a safe extension basename or an explicit local/ or third-party/ extension ID.');
    return name;
}

function requireRequest(host: NativeHelperHost) {
    if (!host.request) throw new ApiError(503, 'disabled', 'Extension management requires a request-bound native runtime.');
    return host.request;
}

function requestWithBody(host: NativeHelperHost, body: Data) {
    return { user: requireRequest(host).user, body };
}

function options(value: unknown): MutationOptions {
    const input = data(value, 'Extension management options');
    if (typeof input.expectedRevision !== 'string' || !input.expectedRevision) throw new ApiError(400, 'validation', 'expectedRevision is required; reload the package inventory before changing an extension.');
    if (input.confirmTrust !== true) throw new ApiError(400, 'validation', 'confirmTrust:true is required before trusted extension code can be installed or changed.');
    return { expectedRevision: input.expectedRevision, confirmTrust: true, ...(input.name === undefined ? {} : { name: String(input.name) }) };
}

function installName(url: unknown, requested: unknown) {
    if (requested !== undefined) return extensionName(requested);
    if (typeof url !== 'string') throw new ApiError(400, 'validation', 'A repository URL is required.');
    let pathname: string;
    try { pathname = new URL(url).pathname; } catch { throw new ApiError(400, 'validation', 'A repository URL is required.'); }
    const name = pathname.split('/').filter(Boolean).at(-1)?.replace(/\.git$/i, '');
    return extensionName(name);
}

export function createNativeExtensionApi(host: NativeHelperHost): Record<string, unknown> {
    const isAdmin = () => { host.assertActive(); return Boolean(process.env.SILLYTAVERN_COMPANION_MODE || host.request?.user?.profile?.admin === true); };
    const getExtensionStatus = async (extensionId: unknown) => {
        host.assertActive();
        const name = extensionName(extensionId);
        const session = host.session();
        const inventory = await packageInventory(requireRequest(host), session, () => host.assertActive());
        const packageInfo = inventory.packages.find(item => item.kind === 'extension' && item.name === name);
        host.assertActive();
        if (!packageInfo) return null;
        const isUpToDate = await packageFreshness(requireRequest(host), session, packageInfo, inventory.revision, () => host.assertActive());
        host.assertActive();
        return {
            extension_id: extensionId,
            current_branch_name: packageInfo.branch ?? null,
            current_commit_hash: packageInfo.commit ?? null,
            is_up_to_date: isUpToDate,
            remote_url: packageInfo.repository ?? null,
            version: packageInfo.version ?? null,
            manageable: packageInfo.manageable,
            management_enabled: inventory.enabled,
            revision: inventory.revision,
            restart_required: packageRestartPending(path.join(session.directories.extensions, name)),
            ...(packageInfo.diagnostic ? { diagnostic: packageInfo.diagnostic } : {}),
        };
    };
    const mutate = async (body: Data, install = false) => {
        host.assertActive();
        const result = await mutatePackages(requestWithBody(host, body), host.session(), install, () => host.assertActive());
        host.assertActive();
        return result;
    };
    const installExtension = async (url: unknown, typeOrOptions?: unknown) => {
        host.assertActive();
        const input = typeof typeOrOptions === 'string' ? { type: typeOrOptions } : data(typeOrOptions, 'Extension installation options');
        if (input.type !== undefined && input.type !== 'local') throw new ApiError(422, 'unsupported', 'Native package management installs session-local extensions only; global extensions require the operator package manager.');
        const config = options(input);
        const name = installName(url, config.name);
        return mutate({ kind: 'extension', name, url, action: 'install', expectedRevision: config.expectedRevision, confirmTrust: config.confirmTrust }, true);
    };
    const uninstallExtension = async (extensionId: unknown, input: unknown) => {
        host.assertActive();
        const config = options(input);
        return mutate({ action: 'remove', packages: [{ kind: 'extension', name: extensionName(extensionId) }], expectedRevision: config.expectedRevision, confirmTrust: config.confirmTrust });
    };
    const updateExtension = async (extensionId: unknown, input: unknown) => {
        host.assertActive();
        const config = options(input);
        return mutate({ action: 'upgrade', packages: [{ kind: 'extension', name: extensionName(extensionId) }], expectedRevision: config.expectedRevision, confirmTrust: config.confirmTrust });
    };
    const reinstallExtension = async (extensionId: unknown, input: unknown) => {
        host.assertActive();
        const config = options(input);
        return mutate({ action: 'reinstall', packages: [{ kind: 'extension', name: extensionName(extensionId) }], expectedRevision: config.expectedRevision, confirmTrust: config.confirmTrust });
    };
    const updateTavernHelper = (input: unknown) => updateExtension('JS-Slash-Runner', input);
    return {
        isAdmin,
        getExtensionStatus,
        getExtensionInstallationInfo: getExtensionStatus,
        installExtension,
        uninstallExtension,
        reinstallExtension,
        updateExtension,
        updateTavernHelper,
        updateFrontendVersion: updateTavernHelper,
        packageManagementEnabled,
    };
}
