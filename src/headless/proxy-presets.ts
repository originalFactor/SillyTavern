import fs from 'node:fs';
import path from 'node:path';

import { ApiError, requireObject, requireSafeId } from './contract.js';
import { acquireGenerationOwner } from './generation-owner.js';
import type { HeadlessSession } from './session.js';

type Profile = Pick<HeadlessSession, 'directories'>;
type ProxyPreset = { id: string; name: string; url: string; key: string };
type PrivateCatalog = { revision: string; presets: ProxyPreset[] };
export type ProxyPresetCatalog = { revision: string; presets: Array<{ id: string; name: string; url: string; hasKey: boolean }> };

const VAULT_KEY = 'api_key_headless_proxy_presets';
const MAX_PRESETS = 128;
const MAX_BYTES = 1_048_576;
const PRIVATE_FIELDS = new Set(['id', 'name', 'url', 'key']);

function nameInput(value: unknown): string {
    if (typeof value !== 'string' || !value.trim() || value.length > 200 || /[\u0000-\u001f\u007f]/.test(value)) {
        throw new ApiError(400, 'validation', 'Proxy preset name must contain 1..200 single-line characters.');
    }
    return value.trim();
}
function urlInput(value: unknown): string {
    if (typeof value !== 'string' || !value.trim() || value.length > 8192 || /[\u0000-\u001f\u007f]/.test(value)) {
        throw new ApiError(400, 'validation', 'Proxy URL must be a single-line HTTP(S) base URL within 8192 characters.');
    }
    let url: URL;
    try { url = new URL(value.trim()); } catch { throw new ApiError(400, 'validation', 'Proxy URL must be an absolute HTTP(S) base URL.'); }
    if (!['http:', 'https:'].includes(url.protocol) || url.href !== `${url.origin}${url.pathname}`) {
        throw new ApiError(400, 'validation', 'Proxy URL must use HTTP(S) without embedded credentials, query or fragment.');
    }
    const normalized = url.href.replace(/\/+$/, '');
    if (normalized.length > 8192) throw new ApiError(400, 'validation', 'The normalized proxy URL exceeds 8192 characters.');
    return normalized;
}
function keyInput(value: unknown): string {
    if (typeof value !== 'string' || value.length > 8192 || /[\u0000-\u001f\u007f]/.test(value)) {
        throw new ApiError(400, 'validation', 'Proxy key must be a single-line string within 8192 characters.');
    }
    return value;
}

/** Read without importing the config-dependent secrets endpoint during module initialization. */
function privateCatalog(session: Profile): PrivateCatalog {
    let raw: string;
    try { raw = fs.readFileSync(path.join(session.directories.root, 'secrets.json'), 'utf8'); }
    catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { revision: 'absent', presets: [] };
        throw new ApiError(500, 'storage', 'The proxy preset vault could not be read.');
    }
    try {
        const vault = requireObject(JSON.parse(raw), 'vault');
        if (!Object.hasOwn(vault, VAULT_KEY)) return { revision: 'absent', presets: [] };
        const values = vault[VAULT_KEY];
        if (!Array.isArray(values) || values.length !== 1) throw new Error('Invalid catalog entry.');
        const active = requireObject(values[0], 'catalog entry');
        if (active.active !== true || typeof active.id !== 'string' || !/^[a-f0-9-]{36}$/i.test(active.id)
            || typeof active.value !== 'string' || Buffer.byteLength(active.value) > MAX_BYTES) throw new Error('Invalid catalog value.');
        const presets: unknown = JSON.parse(active.value);
        if (!Array.isArray(presets) || presets.length > MAX_PRESETS) throw new Error('Invalid catalog.');
        const ids = new Set<string>(), names = new Set<string>();
        for (const value of presets) {
            const preset = requireObject(value, 'proxy preset');
            const fields = Object.keys(preset);
            if (fields.length !== 4 || fields.some(key => !PRIVATE_FIELDS.has(key))) throw new Error('Invalid preset fields.');
            const id = requireSafeId(preset.id, 'Proxy preset ID');
            const name = nameInput(preset.name);
            if (ids.has(id) || names.has(name) || name !== preset.name || urlInput(preset.url) !== preset.url) throw new Error('Invalid preset identity.');
            keyInput(preset.key);
            ids.add(id); names.add(name);
        }
        return { revision: active.id, presets: presets as ProxyPreset[] };
    } catch {
        throw new ApiError(500, 'storage', 'The proxy preset vault is invalid; inspect or restore it before editing.');
    }
}
function publicCatalog(catalog: PrivateCatalog): ProxyPresetCatalog {
    return { revision: catalog.revision, presets: catalog.presets.map(({ id, name, url, key }) => ({ id, name, url, hasKey: Boolean(key) })) };
}

export function readProxyPresetNames(session: Profile): string[] {
    return privateCatalog(session).presets.map(preset => preset.name);
}

export function readProxyPresets(session: Profile): ProxyPresetCatalog {
    return publicCatalog(privateCatalog(session));
}

/** Resolve into invocation-local options, never into helper events or serializable session state. */
export function resolveProxyPreset(session: Profile, name: string): { apiurl: string; key: string } | undefined {
    const preset = privateCatalog(session).presets.find(preset => preset.name === name);
    return preset ? { apiurl: preset.url, key: preset.key } : undefined;
}

export async function mutateProxyPreset(session: Profile, presetId: unknown, value: unknown, operation: 'save' | 'delete' | 'setKey' | 'clearKey'): Promise<ProxyPresetCatalog> {
    const id = requireSafeId(presetId, 'Proxy preset ID');
    const input = requireObject(value, 'Proxy preset input');
    const fields = operation === 'save' ? ['expectedRevision', 'name', 'url'] : operation === 'setKey' ? ['expectedRevision', 'key'] : ['expectedRevision'];
    if (Object.keys(input).some(key => !fields.includes(key)) || typeof input.expectedRevision !== 'string' || !input.expectedRevision) {
        throw new ApiError(400, 'validation', 'Provide the inspected proxy catalog revision and only the operation fields.');
    }
    const name = operation === 'save' ? nameInput(input.name) : undefined;
    const url = operation === 'save' ? urlInput(input.url) : undefined;
    const key = operation === 'setKey' ? keyInput(input.key) : '';
    if (operation === 'setKey' && !key.trim()) throw new ApiError(400, 'validation', 'Provide a nonempty proxy key or use DELETE to clear it.');
    const { SecretManager } = await import('../endpoints/secrets.js');
    // Re-read after import; no awaits separate revision inspection from atomic publication.
    const catalog = privateCatalog(session);
    if (input.expectedRevision !== catalog.revision) throw new ApiError(409, 'conflict', 'The proxy catalog changed. Reload before editing.');
    const index = catalog.presets.findIndex(preset => preset.id === id);
    const previous = catalog.presets[index];
    if (operation !== 'save' && !previous) throw new ApiError(404, 'not_found', 'Proxy preset does not exist.');
    if (operation === 'save') {
        if (catalog.presets.some(preset => preset.id !== id && preset.name === name)) throw new ApiError(409, 'conflict', 'A proxy preset already has that name.');
        if (previous?.name === name && previous.url === url) return publicCatalog(catalog);
        const next: ProxyPreset = { id, name: name!, url: url!, key: previous?.url === url ? previous.key : '' };
        if (previous) catalog.presets[index] = next;
        else {
            if (catalog.presets.length >= MAX_PRESETS) throw new ApiError(400, 'validation', 'The proxy catalog supports at most 128 presets.');
            catalog.presets.push(next);
        }
    } else if (operation === 'delete') {
        catalog.presets.splice(index, 1);
    } else {
        if (previous.key === key) return publicCatalog(catalog);
        previous.key = key;
    }
    const serialized = JSON.stringify(catalog.presets);
    if (Buffer.byteLength(serialized) > MAX_BYTES) throw new ApiError(400, 'validation', 'The private proxy catalog must fit within 1 MiB.');
    if (globalThis.DATA_ROOT) acquireGenerationOwner(globalThis.DATA_ROOT);
    try {
        const revision = new SecretManager(session.directories).replaceSecret(VAULT_KEY, serialized, 'Headless proxy presets');
        return publicCatalog({ revision, presets: catalog.presets });
    } catch {
        throw new ApiError(500, 'storage', 'The proxy preset vault could not be saved.');
    }
}
