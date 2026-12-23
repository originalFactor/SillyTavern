import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { sync as writeFileAtomicSync } from 'write-file-atomic';
import lodash from 'lodash';
import { ApiError, requireObject, requirePresetName } from './contract.js';
import { hasCredentialValues, isCredentialField, publicConfiguration } from './redaction.js';
import { activePromptOrder, validatePromptManager } from './prompt-manager.js';
import { applyPromptManagerOperations } from './prompt-editor.js';
import { PRESET_SETTING_KEYS, PRESET_CONNECTION_FIELDS } from './preset-mapping.js';
import { readSettings, writeSettings, type HeadlessSession } from './session.js';
import { serverDirectory } from '../server-directory.js';
import type { TavernHelperPresetControlTable } from './tavern-helper-preset-controls.js';
import { providerProfile } from './provider-connections.js';

const KINDS: Record<string, any> = {
    'chat-completion': { directory: 'openAI_Settings', builtin: 'openai' },
    context: { directory: 'context', builtin: 'context' },
    instruct: { directory: 'instruct', builtin: 'instruct' },
    sysprompt: { directory: 'sysprompt', builtin: 'sysprompt' },
    reasoning: { directory: 'reasoning', builtin: 'reasoning' },
};
const MAX_PRESET_BYTES = 1_048_576;
const SOURCE_HIDDEN_PRESETS = '.headless-hidden-presets';
const MAX_HIDDEN_PRESETS = 512;
const MAX_HIDDEN_PRESET_BYTES = 131_072;
type PresetDirectories = { user: string; builtin: string };
type SourcePresetVisibility = { assertCurrent(): void; publish(): void };
const ACTIVE_PRESET_SETTING_KEYS = { ...PRESET_SETTING_KEYS, wrap_in_quotes: 'wrap_in_quotes' };
const HELPER_PRESET_SETTING_KEYS = { ...ACTIVE_PRESET_SETTING_KEYS, image_inlining: 'image_inlining', video_inlining: 'video_inlining', media_inlining: 'media_inlining' };
type TavernHelperApplicationSettings = Record<string, unknown> & { oai_settings?: Record<string, unknown> };
type TavernHelperPresetCopy = { preset: Record<string, unknown>; nativePreset: Record<string, unknown>; serialized: string; revision: string };
export type TavernHelperPresetMutationSelection = {
    expectedActiveRevision: string;
    nextName?: string;
    expectedNextRevision?: string;
    preset?: Record<string, unknown>;
    settingsPatch?: Record<string, unknown>;
    presetControls?: TavernHelperPresetControlTable;
    fallbackOrder?: string[];
    renamedPreset?: TavernHelperPresetCopy;
};
const digest = (value: any) => crypto.createHash('sha256').update(value).digest('hex');
const equal = (a: any, b: any) => JSON.stringify(a) === JSON.stringify(b);

function folders(session: any, kind: any) {
    const config = Object.hasOwn(KINDS, kind) ? KINDS[kind] : null;
    if (!config) throw new ApiError(400, 'validation', 'Unknown preset kind.');
    const user = session.directories[config.directory];
    if (!user) throw new ApiError(500, 'internal', 'Preset storage is unavailable.');
    if (fs.existsSync(user) && fs.lstatSync(user).isSymbolicLink()) throw new ApiError(400, 'validation', 'Preset directory must not be a symbolic link.');
    return { user, builtin: path.join(serverDirectory, 'default/content/presets', config.builtin) };
}

/** Source deletions hide the shared template only for this user's catalog. */
function hiddenSourcePresets(directory: string, kind: string): Set<string> {
    if (!Object.hasOwn(KINDS, kind)) throw new ApiError(400, 'validation', 'Unknown preset kind.');
    const file = path.join(directory, SOURCE_HIDDEN_PRESETS);
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat) return new Set();
    const invalid = () => new ApiError(409, 'conflict', 'Source preset visibility is invalid. Inspect storage before retrying.');
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_HIDDEN_PRESET_BYTES) throw invalid();
    try {
        const bytes = fs.readFileSync(file), text = bytes.toString('utf8');
        if (bytes.length > MAX_HIDDEN_PRESET_BYTES || !Buffer.from(text).equals(bytes)) throw invalid();
        const value = JSON.parse(text);
        if (!value || value.version !== 1 || !Array.isArray(value.names) || value.names.length > MAX_HIDDEN_PRESETS || Object.keys(value).some(key => key !== 'version' && key !== 'names')) throw invalid();
        for (const name of value.names) requirePresetName(name);
        const names = new Set<string>(value.names);
        if (names.size !== value.names.length) throw invalid();
        return names;
    } catch { throw invalid(); }
}

function prepareSourceBuiltinHiding(dirs: PresetDirectories, kind: string, name: string) {
    const builtin = Boolean(fs.lstatSync(path.join(dirs.builtin, `${requirePresetName(name)}.json`), { throwIfNoEntry: false }));
    const names = hiddenSourcePresets(dirs.user, kind);
    const before = JSON.stringify([...names].sort());
    let serialized: string | undefined;
    if (builtin && !names.has(name)) {
        if (names.size >= MAX_HIDDEN_PRESETS) throw new ApiError(413, 'validation', 'Source preset visibility exceeds 512 names.');
        names.add(name);
        serialized = JSON.stringify({ version: 1, names: [...names].sort() });
        if (Buffer.byteLength(serialized) > MAX_HIDDEN_PRESET_BYTES) throw new ApiError(413, 'validation', 'Source preset visibility exceeds 128 KiB.');
    }
    return {
        assertCurrent() {
            if (before !== JSON.stringify([...hiddenSourcePresets(dirs.user, kind)].sort())
                || builtin !== Boolean(fs.lstatSync(path.join(dirs.builtin, `${name}.json`), { throwIfNoEntry: false }))) {
                throw new ApiError(409, 'conflict', 'Source preset visibility changed. Inspect the catalog before deleting.');
            }
        },
        publish() {
            if (serialized === undefined) return;
            fs.mkdirSync(dirs.user, { recursive: true });
            writeFileAtomicSync(path.join(dirs.user, SOURCE_HIDDEN_PRESETS), serialized, 'utf8');
        },
    };
}

function publishSourcePresetRemoval(found: { origin: string; file: string }, visibility: SourcePresetVisibility): void {
    // Hide first: a crash must never reveal the template beneath a removed override.
    visibility.publish();
    if (found.origin === 'user') fs.unlinkSync(found.file);
}

function readFile(directory: any, name: any) {
    const file = path.join(directory, `${requirePresetName(name)}.json`);
    if (!fs.existsSync(file)) return null;
    const stat = fs.lstatSync(file);
    if (stat.isSymbolicLink() || !stat.isFile() || stat.size > MAX_PRESET_BYTES) throw new ApiError(400, 'validation', 'Preset must be a regular JSON file of at most 1 MiB.');
    const bytes = fs.readFileSync(file);
    let preset;
    try { preset = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, '')); } catch { throw new ApiError(400, 'validation', 'Preset is not valid JSON.'); }
    if (!preset || typeof preset !== 'object' || Array.isArray(preset)) throw new ApiError(400, 'validation', 'Preset must be a JSON object.');
    return { preset, revision: digest(bytes), file };
}

function resolvePresetFromDirectories(dirs: PresetDirectories, kind: string, name: string, hidden: ReadonlySet<string>) {
    const owned = readFile(dirs.user, name);
    const found = owned ?? (hidden.has(name) ? null : readFile(dirs.builtin, name));
    if (!found) throw new ApiError(404, 'not_found', 'Preset not found.');
    return { ...found, name, kind, origin: owned ? 'user' : 'builtin' };
}

function resolvePreset(session: any, kind: any, name: any) {
    const dirs = folders(session, kind);
    return resolvePresetFromDirectories(dirs, kind, name, hiddenSourcePresets(dirs.user, kind));
}

function current(settings: any, kind: any) {
    if (kind === 'chat-completion') return { main_api: settings.main_api, settings: publicConfiguration(settings.oai_settings ?? {}) };
    return { settings: publicConfiguration(settings.power_user?.[kind] ?? {}) };
}
const activeRevision = (settings: any, kind: any) => digest(JSON.stringify(current(settings, kind)));
const selectedName = (settings: { oai_settings?: { preset_settings_openai?: unknown }; power_user?: Record<string, { preset?: unknown; name?: unknown }> }, kind: string) => String(kind === 'chat-completion' ? settings.oai_settings?.preset_settings_openai ?? '' : (kind === 'instruct' ? settings.power_user?.instruct?.preset : kind === 'context' ? settings.power_user?.context?.preset ?? settings.power_user?.context?.name : settings.power_user?.[kind]?.name) ?? '');

export function listPresets(session: any, kind: any) {
    const dirs = folders(session, kind);
    const hidden = hiddenSourcePresets(dirs.user, kind);
    const names = new Set<string>();
    for (const dir of [dirs.builtin, dirs.user]) {
        if (fs.existsSync(dir)) for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const name = entry.name.slice(0, -5);
            if (entry.isFile() && entry.name.endsWith('.json') && (dir !== dirs.builtin || !hidden.has(name))) names.add(name);
        }
    }
    const presets = [], warnings = [];
    for (const name of [...names].sort((a, b) => a.localeCompare(b))) {
        try { const found = resolvePresetFromDirectories(dirs, kind, name, hidden); presets.push({ name, revision: found.revision, origin: found.origin }); } catch (error) { warnings.push({ name, message: error instanceof ApiError ? error.message : 'Unreadable preset.' }); }
    }
    const settings = readSettings(session.directories);
    return { kind, activeName: selectedName(settings, kind), activeRevision: activeRevision(settings, kind), presets, warnings };
}

function connectionChanges(settings: any, preset: any) {
    return [...PRESET_CONNECTION_FIELDS].filter(key => Object.hasOwn(preset, key) && !equal(preset[key], settings.oai_settings?.[(PRESET_SETTING_KEYS as Record<string, string>)[key]]));
}

export function getPreset(session: any, kind: any, name: any) {
    const found = resolvePreset(session, kind, name);
    const preset = publicConfiguration(found.preset);
    const settings = readSettings(session.directories);
    const changes = kind === 'chat-completion' ? connectionChanges(settings, removeCredentials(preset)) : [];
    const knownPromptIds = new Set(Array.isArray(preset.prompts) ? preset.prompts.map((prompt: any) => prompt?.identifier).filter((id: any) => typeof id === 'string') : []);
    const order = kind === 'chat-completion' ? activePromptOrder(preset)?.order ?? [] : [];
    const compatibilityWarnings = order.filter((entry: any) => entry && typeof entry.identifier === 'string' && !knownPromptIds.has(entry.identifier))
        .map((entry: any) => ({ code: 'unresolved_prompt_order', identifier: entry.identifier, enabled: entry.enabled === true }));
    return { kind, name, revision: found.revision, origin: found.origin, preset, credentialsRedacted: !equal(preset, found.preset), connectionChanges: changes, connectionSettings: Object.fromEntries(changes.map(key => [key, preset[key]])), compatibilityWarnings };
}

/** Source restore inspection reads packaged bytes, never the user's override or visibility list. */
export function getDefaultPreset(session: any, kind: any, name: any) {
    const found = readFile(folders(session, kind).builtin, name);
    return { isDefault: found !== null, preset: found ? publicConfiguration(found.preset) : {} };
}

function activePresetSnapshot(session: any, kind: any, keys: Record<string, string>) {
    folders(session, kind);
    const settings = readSettings(session.directories);
    const source = kind === 'chat-completion' ? settings.oai_settings ?? {} : settings.power_user?.[kind] ?? {};
    const preset = kind === 'chat-completion'
        ? Object.fromEntries(Object.entries(keys).filter(([, key]) => Object.hasOwn(source, key)).map(([key, setting]) => [key, source[setting]])) : structuredClone(source);
    // Credentials are configured only through their dedicated settings/secret
    // surfaces, never embedded in portable preset snapshots.
    const clean = removeCredentials(preset);
    return { kind, name: selectedName(settings, kind), preset: clean, revision: activeRevision(settings, kind) };
}

export function activePreset(session: any, kind: any) {
    return activePresetSnapshot(session, kind, ACTIVE_PRESET_SETTING_KEYS);
}

/** Read and write Helper-only media metadata without widening native active edits. */
export function activeTavernHelperSourcePreset(session: HeadlessSession) {
    return activePresetSnapshot(session, 'chat-completion', HELPER_PRESET_SETTING_KEYS);
}

function prepareActivePresetWithKeys(session: HeadlessSession, kind: string, value: unknown, keys: Record<string, string>): () => void {
    folders(session, kind);
    if (kind !== 'chat-completion') throw new ApiError(422, 'unsupported', 'Active preset editing supports only Chat Completion settings.');
    const body = requireObject(value, 'active preset input');
    if (Object.keys(body).some(key => key !== 'expectedRevision' && key !== 'preset')) throw new ApiError(400, 'validation', 'Unknown active preset input field.');
    const expectedRevision = body.expectedRevision;
    const settings = readSettings(session.directories);
    if (expectedRevision !== activeRevision(settings, kind)) throw new ApiError(409, 'conflict', 'Active preset settings changed. Reload before saving.');
    const patch = structuredClone(requireObject(body.preset, 'active preset patch'));
    for (const key of Object.keys(patch)) {
        if (!Object.hasOwn(keys, key) || PRESET_CONNECTION_FIELDS.has(key) || isCredentialField(key)) {
            throw new ApiError(400, 'validation', 'Active preset patches accept only non-connection preset fields. Configure provider connections and credentials separately.');
        }
    }
    const oai = settings.oai_settings ??= {};
    const original = Object.fromEntries(Object.keys(patch).map(key => [key, oai[keys[key]]]));
    validatePreset(kind, retainPrivatePresetFields(patch, original), keys === HELPER_PRESET_SETTING_KEYS ? 'nullable' : 'strict');
    if (Buffer.byteLength(JSON.stringify(patch)) > MAX_PRESET_BYTES) throw new ApiError(400, 'validation', 'Preset must be a JSON object of at most 1 MiB.');
    let promptOrders = patch.prompt_order;
    if (Object.hasOwn(patch, 'prompt_order')) {
        const orders = patch.prompt_order;
        const isGlobalOrder = (order: unknown): order is Record<string, unknown> & { character_id: 100001 } =>
            order !== null && typeof order === 'object' && 'character_id' in order && order.character_id === 100001;
        if (!Array.isArray(orders) || orders.filter(isGlobalOrder).length !== 1) throw new ApiError(400, 'validation', 'Active preset edits require one global prompt order (100001).');
        const previousOrders: unknown[] = Array.isArray(oai.prompt_order) ? oai.prompt_order : [];
        const others = previousOrders.filter((order: unknown) => !isGlobalOrder(order));
        const suppliedOthers = orders.filter((order: unknown) => !isGlobalOrder(order));
        if (suppliedOthers.length && !equal(suppliedOthers, others)) throw new ApiError(400, 'validation', 'Other character prompt orders are read-only.');
        promptOrders = [...others, orders.find(isGlobalOrder)!];
    }
    // The retained private leaves belong to this exact native source, not just
    // its public revision. A credential-only change must not be overwritten.
    const nativeRevision = digest(JSON.stringify(oai));
    return () => {
        folders(session, kind);
        const latest = readSettings(session.directories);
        if (expectedRevision !== activeRevision(latest, kind) || nativeRevision !== digest(JSON.stringify(latest.oai_settings ?? {}))) throw new ApiError(409, 'conflict', 'Active preset settings changed after preparation. Reload before saving.');
        const target = latest.oai_settings ??= {};
        for (const [key, item] of Object.entries(patch)) target[keys[key]] = key === 'prompt_order' ? promptOrders : item;
        writeSettings(session.directories, latest);
    };
}

/** Patch active Chat Completion data without activating a file or changing its connection. */
export function saveActivePreset(session: HeadlessSession, kind: string, value: unknown) {
    prepareActivePresetWithKeys(session, kind, value, ACTIVE_PRESET_SETTING_KEYS)();
    return activePreset(session, kind);
}

/** Save Helper source metadata through the same revision, privacy and prompt-identity checks. */
export function saveActiveTavernHelperSourcePreset(session: HeadlessSession, value: unknown) {
    prepareActiveTavernHelperSourcePresetSave(session, value)();
    return activeTavernHelperSourcePreset(session);
}

/**
 * Edit Prompt Manager fields (add/edit/remove/reorder/toggle) of the active
 * ("in_use") or a named Chat Completion preset from a bounded operation list.
 * Every other preset field, private leaf, alias and opaque key is retained by
 * routing through the same active-patch / source-preset save paths.
 */
export function editPresetPrompts(session: HeadlessSession, name: string, body: unknown) {
    const input = requireObject(body, 'prompt editor request');
    if (Object.keys(input).some(key => key !== 'expectedRevision' && key !== 'operations')) throw new ApiError(400, 'validation', 'Prompt editor request accepts only expectedRevision and operations.');
    if (typeof input.expectedRevision !== 'string' || !input.expectedRevision) throw new ApiError(400, 'validation', 'Prompt editor requires an inspected expectedRevision.');
    if (name === 'in_use') {
        const settings = readSettings(session.directories);
        const current = activePromptDocumentFromSettings(settings);
        const next = applyPromptManagerOperations(current, input.operations);
        const active = activeTavernHelperSourcePreset(session);
        if (active.revision !== input.expectedRevision) throw new ApiError(409, 'conflict', 'Active preset changed. Reload before saving.');
        prepareActiveTavernHelperSourcePresetSave(session, { expectedRevision: active.revision, preset: {
            prompts: next.prompts,
            prompt_order: [{ character_id: 100001, order: next.order }],
        } })();
        return { prompts: next.prompts, prompt_order: [{ character_id: 100001, order: next.order }], revision: activePreset(session, 'chat-completion').revision };
    }
    const found = resolvePreset(session, 'chat-completion', name);
    if (found.revision !== input.expectedRevision) throw new ApiError(409, 'conflict', 'Preset changed since it was opened. Reload before saving.');
    const original = found.preset as Record<string, unknown>;
    const current = presetPromptDocument(original);
    const next = applyPromptManagerOperations(current, input.operations);
    // Route through the source public projection so private credential-like leaves
    // stay write-only on the stored file exactly as saveTavernHelperSourcePreset expects.
    const proposed = structuredClone(publicConfiguration(original) as Record<string, unknown>);
    proposed.prompts = next.prompts;
    proposed.prompt_order = mergeGlobalPromptOrder(proposed.prompt_order, next.order);
    saveTavernHelperSourcePreset(session, name, proposed, found.revision);
    return getPreset(session, 'chat-completion', name);
}

function presetPromptDocument(preset: Record<string, unknown>) {
    const prompts = Array.isArray(preset.prompts) ? (preset.prompts as unknown[]).filter((p): p is Record<string, unknown> => !!p && typeof p === 'object' && !Array.isArray(p)) : [];
    const orders = Array.isArray(preset.prompt_order) ? preset.prompt_order as Array<Record<string, unknown>> : [];
    const global = orders.find(order => order && String(order.character_id) === '100001') ?? orders.find(order => order && String(order.character_id) === '100000');
    const known = new Set(prompts.map(prompt => String(prompt.identifier)));
    const order = Array.isArray(global?.order)
        ? (global.order as Array<Record<string, unknown>>).filter(entry => !!entry && typeof entry === 'object' && known.has(String(entry.identifier))) as Array<{ identifier: string; enabled: boolean; [key: string]: unknown }>
        : prompts.map(prompt => ({ identifier: String(prompt.identifier), enabled: prompt.enabled !== false }));
    return { prompts: structuredClone(prompts), order: structuredClone(order) };
}

function mergeGlobalPromptOrder(previous: unknown, order: Array<{ identifier: string; enabled: boolean; [key: string]: unknown }>) {
    const existing = Array.isArray(previous) ? previous as Array<Record<string, unknown>> : [];
    const global = existing.find(entry => entry && String(entry.character_id) === '100001');
    const others = existing.filter(entry => !(entry && String(entry.character_id) === '100001'));
    return [...others, { ...(global ?? {}), character_id: 100001, order }];
}

function activePromptDocumentFromSettings(settings: TavernHelperApplicationSettings) {
    const oai = (settings.oai_settings ?? {}) as Record<string, unknown>;
    const prompts = Array.isArray(oai.prompts) ? (oai.prompts as unknown[]).filter((p): p is Record<string, unknown> => !!p && typeof p === 'object' && !Array.isArray(p)) : [];
    const orders = Array.isArray(oai.prompt_order) ? oai.prompt_order as Array<Record<string, unknown>> : [];
    const global = orders.find(order => order && String(order.character_id) === '100001') ?? orders.find(order => order && String(order.character_id) === '100000');
    const known = new Set(prompts.map(prompt => String(prompt.identifier)));
    const order = Array.isArray(global?.order)
        ? (global.order as Array<Record<string, unknown>>).filter(entry => !!entry && typeof entry === 'object' && known.has(String(entry.identifier))) as Array<{ identifier: string; enabled: boolean; [key: string]: unknown }>
        : prompts.map(prompt => ({ identifier: String(prompt.identifier), enabled: prompt.enabled !== false }));
    return { prompts: structuredClone(prompts), order: structuredClone(order) };
}

/** Validate and retain private source data before a separately fenced publication. */
export function prepareActiveTavernHelperSourcePresetSave(session: HeadlessSession, value: unknown): () => void {
    return prepareActivePresetWithKeys(session, 'chat-completion', value, HELPER_PRESET_SETTING_KEYS);
}

/** Set the text-completion Instruct switch against the inspected active settings. */
export function setInstructEnabled(session: any, body: any) {
    if (typeof body?.enabled !== 'boolean') throw new ApiError(400, 'validation', 'Instruct enabled must be a boolean.');
    const settings = readSettings(session.directories);
    if (body.expectedRevision !== activeRevision(settings, 'instruct')) throw new ApiError(409, 'conflict', 'Instruct settings changed. Reload before saving.');
    settings.power_user ??= {};
    settings.power_user.instruct = { ...(settings.power_user.instruct ?? {}), enabled: body.enabled };
    writeSettings(session.directories, settings);
    return activePreset(session, 'instruct');
}

export function setSystemPromptEnabled(session: HeadlessSession, body: { enabled: boolean; expectedRevision: string }) {
    if (typeof body?.enabled !== 'boolean') throw new ApiError(400, 'validation', 'System prompt enabled must be a boolean.');
    const settings = readSettings(session.directories);
    if (body.expectedRevision !== activeRevision(settings, 'sysprompt')) throw new ApiError(409, 'conflict', 'System prompt settings changed. Reload before saving.');
    settings.power_user ??= {};
    settings.power_user.sysprompt = { ...(settings.power_user.sysprompt ?? {}), enabled: body.enabled };
    writeSettings(session.directories, settings);
    return activePreset(session, 'sysprompt');
}

function removeCredentials(value: any): any {
    if (Array.isArray(value)) return value.map(removeCredentials);
    if (!value || typeof value !== 'object') return publicConfiguration(value);
    return Object.fromEntries(Object.entries(value).filter(([key]) => !isCredentialField(key)).map(([key, item]): any  => [key, removeCredentials(item)]));
}

/** Private leaves stay write-only; prompt identities, not array offsets, own them. */
function retainPrivatePresetFields(proposed: Record<string, any>, original: Record<string, any>, visible = publicConfiguration(original), parent = ''): Record<string, any> {
    const validation = { ...proposed };
    for (const [key, stored] of Object.entries(original)) {
        if (equal(stored, visible[key])) continue;
        const field = parent ? `${parent}.${key}` : key;
        const fail = () => new ApiError(422, 'unsupported', `Private preset ${field} must retain its existing private fields and identity.`);
        if (isCredentialField(key)) {
            if (Object.hasOwn(proposed, key) && !equal(proposed[key], visible[key])) throw fail();
            proposed[key] = stored;
            delete validation[key];
        } else if (parent === 'extensions' && !Object.hasOwn(proposed, key)) {
            // An omitted namespace is deleted, never rebound to another object.
            continue;
        } else if (!parent && key === 'prompts' && Array.isArray(stored)) {
            const prompts = proposed[key];
            if (!Array.isArray(prompts)) throw fail();
            const targets = new Map<string, number>();
            for (const [index, prompt] of prompts.entries()) {
                if (typeof prompt?.identifier !== 'string' || targets.has(prompt.identifier)) throw fail();
                targets.set(prompt.identifier, index);
            }
            const ids = new Set<string>();
            const clean = [...prompts];
            for (const [index, prompt] of stored.entries()) {
                if (typeof prompt?.identifier !== 'string' || ids.has(prompt.identifier)) throw fail();
                ids.add(prompt.identifier);
                if (equal(prompt, visible[key][index])) continue;
                const target = targets.get(prompt.identifier);
                // Removing a whole prompt also removes its private leaves.
                if (target === undefined) continue;
                clean[target] = retainPrivatePresetFields(prompts[target], prompt, visible[key][index], `${field}.${prompt.identifier}`);
            }
            validation[key] = clean;
        } else if (stored && typeof stored === 'object' && !Array.isArray(stored)) {
            if (!Object.hasOwn(proposed, key) || !proposed[key] || typeof proposed[key] !== 'object' || Array.isArray(proposed[key])) throw fail();
            validation[key] = retainPrivatePresetFields(proposed[key], stored, visible[key], field);
        } else {
            // Without a stable item identity, a private array or URL is atomic.
            if (!Object.hasOwn(proposed, key) || !equal(proposed[key], visible[key]) && !equal(proposed[key], removeCredentials(stored))) throw fail();
            proposed[key] = stored;
            validation[key] = removeCredentials(stored);
        }
    }
    return validation;
}

function validatePreset(kind: string, preset: Record<string, unknown>, numericMode: 'strict' | 'nullable' | 'source' = 'strict') {
    if (!preset || typeof preset !== 'object' || Array.isArray(preset) || Buffer.byteLength(JSON.stringify(preset)) > MAX_PRESET_BYTES) throw new ApiError(400, 'validation', 'Preset must be a JSON object of at most 1 MiB.');
    if (hasCredentialValues(preset)) throw new ApiError(400, 'validation', 'Remove credential fields and custom headers before importing a preset. Configure credentials separately.');
    if (kind === 'reasoning') {
        for (const key of ['prefix', 'suffix', 'separator']) {
            if (typeof preset[key] !== 'string') throw new ApiError(400, 'validation', `Reasoning template ${key} must be a string.`);
        }
    }
    if (kind === 'chat-completion' && (preset.prompts !== undefined || preset.prompt_order !== undefined)) {
        const order = activePromptOrder(preset)?.order;
        if (!Array.isArray(preset.prompts) || !Array.isArray(order)) throw new ApiError(400, 'validation', 'Chat Completion prompts need a global prompt order.');
        const promptIds = new Set(preset.prompts.map((prompt: any) => prompt?.identifier).filter((id: any) => typeof id === 'string'));
        // Upstream preset orders can retain identifiers whose prompt content
        // was deliberately removed. Keep those entries in the portable file,
        // but validate and run only entries with actual prompt definitions.
        for (const entry of order) {
            if (!entry || typeof entry !== 'object' || typeof entry.identifier !== 'string' || typeof entry.enabled !== 'boolean') {
                throw new ApiError(400, 'validation', 'Prompt order entries must have a string identifier and enabled boolean.');
            }
        }
        validatePromptManager({ prompts: preset.prompts, order: order.filter(entry => promptIds.has(entry.identifier)) });
    }
    if (kind === 'chat-completion') {
        for (const key of ['wrap_in_quotes', 'image_inlining', 'video_inlining', 'stream_openai', 'squash_system_messages', 'show_thoughts', 'request_images', 'function_calling', 'enable_web_search']) {
            if (Object.hasOwn(preset, key) && typeof preset[key] !== 'boolean') throw new ApiError(400, 'validation', `${key} must be boolean.`);
        }
        if (Object.hasOwn(preset, 'inline_image_quality') && (typeof preset.inline_image_quality !== 'string' || !['auto', 'low', 'high'].includes(preset.inline_image_quality))) {
            throw new ApiError(400, 'validation', 'inline_image_quality must be auto, low or high.');
        }
    }
    for (const key of ['temperature', 'frequency_penalty', 'presence_penalty', 'top_p', 'top_k', 'min_p', 'top_a', 'repetition_penalty', 'openai_max_context', 'openai_max_tokens', 'n', 'seed']) {
        if (!Object.hasOwn(preset, key)) continue;
        // Source activation uses Number; Helper writes also retain explicit null.
        // Native imports/saves keep their strict numeric schema.
        const value = numericMode === 'source' || numericMode === 'nullable' && preset[key] === null ? Number(preset[key]) : preset[key];
        if (typeof value !== 'number' || !Number.isFinite(value)) throw new ApiError(400, 'validation', `${key} must be a finite number.`);
    }
}

export function savePreset(session: HeadlessSession, kind: string, name: string, body: Record<string, unknown>, observePublication?: (phase: 'publishing' | 'published') => void) {
    const dirs = folders(session, kind);
    requirePresetName(name);
    const preset = requireObject(body?.preset, 'Preset');
    validatePreset(kind, preset);
    let existing = null;
    try { existing = resolvePreset(session, kind, name); } catch (error) { if (!(error instanceof ApiError) || error.status !== 404) throw error; }
    if (existing ? body.expectedRevision !== existing.revision : body.expectedRevision !== undefined) throw new ApiError(409, 'conflict', 'Preset changed or already exists. Inspect its revision before saving.');
    const serialized = JSON.stringify(preset, null, 4);
    if (Buffer.byteLength(serialized) > MAX_PRESET_BYTES) throw new ApiError(413, 'validation', 'Preset exceeds 1 MiB.');
    fs.mkdirSync(dirs.user, { recursive: true });
    observePublication?.('publishing');
    writeFileAtomicSync(path.join(dirs.user, `${name}.json`), serialized, 'utf8');
    observePublication?.('published');
    return getPreset(session, kind, name);
}
export function deletePreset(session: any, kind: any, name: any, expectedRevision: any) {
    const found = resolvePreset(session, kind, name);
    if (found.revision !== expectedRevision) throw new ApiError(409, 'conflict', 'Preset changed. Reload before deleting.');
    if (found.origin !== 'user') throw new ApiError(409, 'conflict', 'Built-in presets cannot be deleted.');
    if (selectedName(readSettings(session.directories), kind) === name) throw new ApiError(409, 'conflict', 'Select a different preset before deleting the active preset.');
    fs.unlinkSync(found.file);
    return { deleted: true, name };
}

function validatePresetSelection(settings: TavernHelperApplicationSettings, kind: string, preset: Record<string, unknown>, allowConnectionChanges: boolean, sourceActivation = false) {
    validatePreset(kind, preset, sourceActivation ? 'source' : 'strict');
    if (kind === 'chat-completion') validatePresetConnectionSelection(settings, preset, allowConnectionChanges);
}

function validatePresetConnectionSelection(settings: TavernHelperApplicationSettings, preset: Record<string, unknown>, allowConnectionChanges: boolean) {
    const source = preset.chat_completion_source ?? settings.oai_settings?.chat_completion_source;
    providerProfile(String(source ?? 'openai'));
    if (connectionChanges(settings, preset).length && !allowConnectionChanges) throw new ApiError(409, 'confirmation_required', 'This preset changes provider/model/connection settings. Explicit confirmation is required.');
}

// Source order matters: a renamed old key is deleted even when its value does
// not match. Repeated old keys must not be collapsed into a lookup or switch.
const CHAT_COMPLETION_MIGRATIONS: readonly (readonly [string, unknown, string, unknown])[] = [
    ['names_in_completion', true, 'names_behavior', 1],
    ['chat_completion_source', 'palm', 'chat_completion_source', 'makersuite'],
    ['custom_prompt_post_processing', 'claude', 'custom_prompt_post_processing', 'merge'],
    ['ai21_model', /^j2-/, 'ai21_model', 'jamba-large'],
    ['google_model', 'gemini-3.1-flash-lite-preview', 'google_model', 'gemini-3.1-flash-lite'],
    ['vertexai_model', 'gemini-3.1-flash-lite-preview', 'vertexai_model', 'gemini-3.1-flash-lite'],
    ['google_model', 'gemini-3.1-flash-image-preview', 'google_model', 'gemini-3.1-flash-image'],
    ['vertexai_model', 'gemini-3.1-flash-image-preview', 'vertexai_model', 'gemini-3.1-flash-image'],
    ['google_model', 'gemini-3-pro-image-preview', 'google_model', 'gemini-3-pro-image'],
    ['vertexai_model', 'gemini-3-pro-image-preview', 'vertexai_model', 'gemini-3-pro-image'],
    ['image_inlining', false, 'media_inlining', false],
    ['image_inlining', true, 'media_inlining', true],
    ['video_inlining', true, 'media_inlining', true],
    ['audio_inlining', true, 'media_inlining', true],
    ['claude_use_sysprompt', true, 'use_sysprompt', true],
    ['use_makersuite_sysprompt', true, 'use_sysprompt', true],
    ['mistralai_model', /^(mistral-medium|mistral-small)$/, 'mistralai_model', undefined],
    ['deepseek_model', /^deepseek-(chat|reasoner|coder)$/, 'deepseek_model', 'deepseek-v4-flash'],
    ['openrouter_sort_models', 'alphabetically', 'sort_models', 'alphabetically'],
    ['openrouter_sort_models', 'pricing.prompt', 'sort_models', 'pricing.prompt'],
    ['openrouter_sort_models', 'context_length', 'sort_models', 'context_length'],
    ['openrouter_group_models', true, 'group_models', true],
];

/** Migrate a detached activation copy; named preset storage stays untouched. */
export function migrateChatCompletionPreset(preset: Record<string, unknown>) {
    for (const [oldKey, oldValue, newKey, newValue] of CHAT_COMPLETION_MIGRATIONS) {
        if (!Object.hasOwn(preset, oldKey)) continue;
        if (oldValue instanceof RegExp ? oldValue.test(String(preset[oldKey])) : preset[oldKey] === oldValue) {
            preset[newKey] = oldKey === 'mistralai_model' ? `${preset[oldKey]}-latest` : newValue;
        }
        if (oldKey !== newKey) delete preset[oldKey];
    }
}

function publicTavernHelperSourceOverride(original: Record<string, unknown>, override: Record<string, unknown>, keys: Record<string, string>) {
    const visible = publicConfiguration(original);
    migrateChatCompletionPreset(visible);
    const proposed = structuredClone(requireObject(override, 'source preset'));
    for (const key of new Set([...Object.keys(visible), ...Object.keys(proposed)])) {
        if (equal(proposed[key], visible[key])) continue;
        if (PRESET_CONNECTION_FIELDS.has(key) || isCredentialField(key) || !Object.hasOwn(keys, key)) {
            throw new ApiError(422, 'unsupported', 'Preset before-change callbacks may change only public non-connection preset fields.');
        }
    }
    const extensions = requireObject(proposed.extensions ?? {}, 'Preset extensions');
    for (const key of ['tavern_helper', 'TavernHelper']) {
        if (!equal(extensions[key], visible.extensions?.[key])) throw new ApiError(422, 'unsupported', 'Preset before-change callbacks cannot change Helper script scopes.');
    }
    return proposed;
}

function validateTavernHelperSourceOverride(original: Record<string, unknown>, override: Record<string, unknown>, keys: Record<string, string>) {
    const proposed = publicTavernHelperSourceOverride(original, override, keys);
    validatePreset('chat-completion', retainPrivatePresetFields(proposed, original), 'source');
    return proposed;
}

/** Keep detached public edits after an owned save without reviving stale read-only metadata. */
export function rebaseTavernHelperSourcePreset(original: Record<string, unknown>, updated: Record<string, unknown>, override: Record<string, unknown>) {
    const proposed = publicTavernHelperSourceOverride(original, override, HELPER_PRESET_SETTING_KEYS);
    const visible = publicConfiguration(updated);
    for (const key of new Set([...Object.keys(proposed), ...Object.keys(visible)])) {
        if (Object.hasOwn(HELPER_PRESET_SETTING_KEYS, key) && !PRESET_CONNECTION_FIELDS.has(key) && !isCredentialField(key)) continue;
        if (Object.hasOwn(visible, key)) proposed[key] = structuredClone(visible[key]);
        else delete proposed[key];
    }
    return proposed;
}

/** Apply public live-setting deltas before the incoming preset wins its own keys. */
function applyTavernHelperSettingsPatch(settings: Record<string, any>, patch: Record<string, unknown> | undefined, preset: Record<string, unknown>): void {
    if (!patch || !Object.keys(patch).length) return;
    const oai = settings.oai_settings ??= {};
    const aliases = new Map(Object.entries(HELPER_PRESET_SETTING_KEYS).map(([key, alias]) => [alias, key]));
    const original = Object.fromEntries(Object.entries(HELPER_PRESET_SETTING_KEYS)
        .filter(([, alias]) => Object.hasOwn(oai, alias)).map(([key, alias]) => [key, oai[alias]]));
    const proposed = publicConfiguration(original);
    for (const [alias, value] of Object.entries(patch)) {
        const key = aliases.get(alias);
        if (!key || PRESET_CONNECTION_FIELDS.has(key) || isCredentialField(alias)) throw new ApiError(422, 'unsupported', 'Preset before-change settings may change only public non-connection preset fields.');
        if (value === undefined) delete proposed[key];
        else proposed[key] = value;
    }
    const updated = publicTavernHelperSourceOverride(original, proposed, HELPER_PRESET_SETTING_KEYS);
    // Private leaves remain attached to their original identity. Validate the
    // final state, not an interim value overwritten by the incoming preset.
    const validation = retainPrivatePresetFields(updated, original);
    if (hasCredentialValues(validation)) throw new ApiError(400, 'validation', 'Remove credential fields and custom headers before importing a preset. Configure credentials separately.');
    validatePreset('chat-completion', { ...validation, ...preset }, 'source');
    for (const alias of Object.keys(patch)) {
        const key = aliases.get(alias)!;
        if (Object.hasOwn(updated, key)) oai[alias] = updated[key];
        else delete oai[alias];
    }
    const deleted = new Set<string>(settings.headless_oai_settings_deleted ?? []);
    for (const alias of Object.keys(patch)) {
        if (Object.hasOwn(oai, alias)) deleted.delete(alias);
        else deleted.add(alias);
    }
    settings.headless_oai_settings_deleted = [...deleted];
}

/** Interpret mutable behavior separately from fixed destination authorization. */
function tavernHelperApplicationPreset(settings: TavernHelperApplicationSettings, preset: Record<string, unknown>, controls: TavernHelperPresetControlTable): Record<string, unknown> {
    const aliases = new Map(Object.entries(HELPER_PRESET_SETTING_KEYS).map(([key, alias]) => [alias, key]));
    const effective: Record<string, unknown> = {};
    for (const [key, [, alias, , connection]] of Object.entries(controls)) {
        if (connection && !settings.oai_settings?.bind_preset_to_connection) continue;
        if (key === 'extensions') effective.extensions = preset.extensions || {};
        else if (preset[key] !== undefined) effective[aliases.get(alias)!] = preset[key];
    }
    // Helper's media/quote metadata predates the source control-table API and
    // retains its fixed native mapping; it is not an extensible table alias.
    for (const key of ['image_inlining', 'video_inlining', 'media_inlining', 'wrap_in_quotes', 'main_prompt', 'nsfw_prompt', 'jailbreak_prompt']) {
        if (preset[key] !== undefined) effective[key] = preset[key];
    }
    return effective;
}

function prepareTavernHelperApplication(settings: TavernHelperApplicationSettings, original: Record<string, unknown>, override: Record<string, unknown>, patch: Record<string, unknown> | undefined, controls: TavernHelperPresetControlTable): Record<string, unknown> {
    const proposed = publicTavernHelperSourceOverride(original, override, HELPER_PRESET_SETTING_KEYS);
    const validation = retainPrivatePresetFields(proposed, original);
    const effectiveValidation = tavernHelperApplicationPreset(settings, validation, controls);
    const effective = tavernHelperApplicationPreset(settings, removeCredentials(proposed), controls);
    applyTavernHelperSettingsPatch(settings, patch, effectiveValidation);
    const oai = settings.oai_settings ?? {};
    const final = Object.fromEntries(Object.entries(HELPER_PRESET_SETTING_KEYS)
        .filter(([, alias]) => Object.hasOwn(oai, alias)).map(([key, alias]) => [key, oai[alias]]));
    validatePreset('chat-completion', { ...removeCredentials(final), ...effectiveValidation }, 'source');
    validatePresetConnectionSelection(settings, effective, false);
    return effective;
}

function activatePresetWithOverride(session: HeadlessSession, kind: string, name: string, body: unknown, sourceOverride?: Record<string, unknown>, settingsPatch?: Record<string, unknown>, presetControls?: TavernHelperPresetControlTable, publishNativeEffect?: (publish: () => void) => void, target?: SourcePresetTarget) {
    target?.checkCurrent?.();
    const found = target ?? resolvePreset(session, kind, name);
    const settings = readSettings(session.directories);
    if (!body || typeof body !== 'object' || !('expectedRevision' in body) || !('expectedActiveRevision' in body)
        || body.expectedRevision !== found.revision || body.expectedActiveRevision !== activeRevision(settings, kind)) throw new ApiError(409, 'conflict', 'Preset or active configuration changed. Reload before selecting.');
    const keys: Record<string, string> = sourceOverride === undefined ? PRESET_SETTING_KEYS : HELPER_PRESET_SETTING_KEYS;
    const tableApplication = kind === 'chat-completion' && sourceOverride !== undefined && presetControls !== undefined;
    const source = tableApplication
        ? prepareTavernHelperApplication(settings, found.preset, sourceOverride, settingsPatch, presetControls)
        : sourceOverride === undefined ? found.preset : validateTavernHelperSourceOverride(found.preset, sourceOverride, keys);
    const preset = removeCredentials(source);
    // Helper callbacks already receive the migrated copy. Source applies their
    // deltas directly; migrating again would reinterpret newly added old keys.
    if (kind === 'chat-completion' && !tableApplication) migrateChatCompletionPreset(preset);
    if (!tableApplication) validatePresetSelection(settings, kind, preset, 'allowConnectionChanges' in body && body.allowConnectionChanges === true, kind === 'chat-completion' && sourceOverride !== undefined);
    if (kind === 'chat-completion') {
        const oai = settings.oai_settings ??= {};
        if (!tableApplication) applyTavernHelperSettingsPatch(settings, settingsPatch, preset);
        for (const [key, value] of Object.entries(preset)) if (key !== 'extensions' && Object.hasOwn(keys, key)) oai[keys[key]] = value;
        // Source's special reset belongs to the extensions row, not its alias.
        if (!tableApplication || Object.hasOwn(preset, 'extensions')) oai.extensions = preset.extensions || {};
        for (const [legacyKey, identifier] of [['main_prompt', 'main'], ['nsfw_prompt', 'nsfw'], ['jailbreak_prompt', 'jailbreak']]) {
            if (typeof preset[legacyKey] !== 'string' || !preset[legacyKey]) continue;
            const prompts = structuredClone(Array.isArray(oai.prompts) ? oai.prompts : []);
            const prompt = prompts.find((item: any) => item.identifier === identifier);
            if (prompt) prompt.content = preset[legacyKey];
            else prompts.push({ identifier, content: preset[legacyKey], system_prompt: true, role: 'system' });
            oai.prompts = prompts;
        }
        oai.preset_settings_openai = name;
        settings.main_api = 'openai';
    } else if (kind === 'reasoning') {
        settings.power_user ??= {};
        settings.power_user.reasoning = { ...(settings.power_user.reasoning ?? {}), name, prefix: preset.prefix, suffix: preset.suffix, separator: preset.separator };
    } else {
        settings.power_user ??= {};
        // Selecting context/system/instruct templates does not enable a mode.
        // Enabling text completion still needs a supported provider/runtime.
        const enabled = settings.power_user[kind]?.enabled;
        settings.power_user[kind] = { ...(settings.power_user[kind] ?? {}), ...preset, name, ...(kind === 'instruct' || kind === 'context' ? { preset: name } : {}) };
        if (kind === 'instruct') settings.power_user[kind].enabled = enabled === true;
    }
    if (publishNativeEffect) publishNativeEffect(() => writeSettings(session.directories, settings));
    else writeSettings(session.directories, settings);
    return listPresets(session, kind);
}

export function activatePreset(session: any, kind: any, name: any, body: any, publishNativeEffect?: (publish: () => void) => void) {
    return activatePresetWithOverride(session, kind, name, body, undefined, undefined, undefined, publishNativeEffect);
}

/** Apply a detached public before-change result without editing its named file. */
export function activateTavernHelperSourcePreset(session: HeadlessSession, name: string, body: unknown, preset: Record<string, unknown>, settingsPatch?: Record<string, unknown>, presetControls?: TavernHelperPresetControlTable) {
    return activatePresetWithOverride(session, 'chat-completion', name, body, preset, settingsPatch, presetControls);
}

// power-user.js contextControls: numeric defaults are IN_PROMPT/SYSTEM = 0.
const SOURCE_CONTEXT_CONTROLS: ReadonlyArray<{ property: string; checkbox?: boolean; global?: boolean; defaultValue?: unknown }> = [
    { property: 'story_string' }, { property: 'example_separator' }, { property: 'chat_start' },
    { property: 'use_stop_strings', checkbox: true, defaultValue: false },
    { property: 'names_as_stop_strings', checkbox: true, defaultValue: true },
    { property: 'story_string_position', defaultValue: 0 },
    { property: 'story_string_depth', defaultValue: 1 },
    { property: 'story_string_role', defaultValue: 0 },
    { property: 'always_force_name2', checkbox: true, global: true, defaultValue: true },
    { property: 'trim_sentences', checkbox: true, global: true, defaultValue: false },
    { property: 'single_line', checkbox: true, global: true, defaultValue: false },
];
const SOURCE_CONTEXT_GLOBALS = ['always_force_name2', 'trim_sentences', 'single_line'];
const SOURCE_INSTRUCT_CHECKBOXES = new Set(['wrap', 'macro', 'bind_to_context', 'skip_examples', 'system_same_as_user', 'sequences_as_stop_strings']);
const SOURCE_INSTRUCT_FIELDS = [
    ...SOURCE_INSTRUCT_CHECKBOXES, 'story_string_prefix', 'story_string_suffix', 'input_sequence', 'input_suffix',
    'output_sequence', 'output_suffix', 'system_sequence', 'system_suffix', 'last_system_sequence', 'user_alignment_message',
    'stop_sequence', 'first_output_sequence', 'last_output_sequence', 'first_input_sequence', 'last_input_sequence',
    'activation_regex', 'names_behavior',
];

function sourceContextPreset(source: Record<string, unknown>): Record<string, unknown> {
    const preset: Record<string, unknown> = removeCredentials(source);
    validatePreset('context', preset);
    if (!Object.hasOwn(preset, 'story_string_position')) {
        const originalStory = preset.story_string || '';
        if (typeof originalStory !== 'string') throw new ApiError(400, 'validation', 'Context story string must be text.');
        let story = originalStory;
        for (const field of ['anchorBefore', 'anchorAfter']) {
            if (story.includes(`{{${field}}}`)) continue;
            const insertion = `{{#if ${field}}}{{${field}}}\n{{/if}}`;
            const first = story.includes('{{') ? story.indexOf('{{') : 0;
            const last = story.includes('}}') ? story.lastIndexOf('}}') + 2 : story.length;
            const trim = story.includes('{{trim}}') ? story.lastIndexOf('{{trim}}') : story.length;
            const index = field === 'anchorBefore' ? first : Math.min(trim, last);
            story = story.substring(0, index) + insertion + story.substring(index);
        }
        preset.story_string = story;
    }
    return preset;
}

function applySourceContextPreset(settings: any, preset: Record<string, unknown>, name: string): void {
    settings.power_user ??= {};
    const context = settings.power_user.context ??= {};
    for (const control of SOURCE_CONTEXT_CONTROLS) {
        const value = preset[control.property] ?? control.defaultValue;
        if (value === undefined) continue;
        const target = control.global ? settings.power_user : context;
        target[control.property] = control.checkbox ? Boolean(value) : typeof control.defaultValue === 'number' ? Number(value) : value;
    }
    context.name = context.preset = name;
}

/** Source sysprompt selection reloads the file even when its name is unchanged. */
export function prepareSourceSystemPromptActivation(session: HeadlessSession, name: string): () => void {
    return prepareSourceSystemPromptSelection(session, name);
}

type SourcePresetTarget = { preset: Record<string, unknown>; revision: string; checkCurrent?: () => void; beforeWrite?: () => void };

/** Only an explicitly fenced transient primary may omit its native file lookup. */
function sourcePresetTargetIsCurrent(session: HeadlessSession, kind: string, name: string, found: SourcePresetTarget): boolean {
    if (found.checkCurrent) { found.checkCurrent(); return true; }
    return resolvePreset(session, kind, name).revision === found.revision;
}

function prepareSourceSystemPromptSelection(session: HeadlessSession, name: string, target?: SourcePresetTarget): () => void {
    const settings = readSettings(session.directories);
    const found = target ?? resolvePreset(session, 'sysprompt', name);
    const preset: Record<string, unknown> = removeCredentials(found.preset);
    validatePreset('sysprompt', preset);
    const expectedActiveRevision = activeRevision(settings, 'sysprompt');
    return () => {
        const latest = readSettings(session.directories);
        if (activeRevision(latest, 'sysprompt') !== expectedActiveRevision) throw new ApiError(409, 'conflict', 'System prompt settings changed before selection.');
        if (!sourcePresetTargetIsCurrent(session, 'sysprompt', name, found)) throw new ApiError(409, 'conflict', 'System prompt template changed before selection.');
        latest.power_user ??= {};
        latest.power_user.sysprompt = { ...(latest.power_user.sysprompt ?? {}), enabled: true, name, content: preset.content || '', post_history: preset.post_history || '' };
        target?.beforeWrite?.();
        writeSettings(session.directories, latest);
    };
}

function sourceInstructPreset(source: Record<string, unknown>): Record<string, unknown> {
    const preset: Record<string, unknown> = removeCredentials(source);
    validatePreset('instruct', preset);
    if (preset.separator_sequence !== undefined) {
        preset.output_suffix = preset.separator_sequence || '';
        delete preset.separator_sequence;
    }
    if (preset.names !== undefined) {
        preset.names_behavior = preset.names ? 'always' : preset.names_force_groups ? 'force' : 'none';
        delete preset.names;
        delete preset.names_force_groups;
    }
    const defaults: Record<string, unknown> = {
        input_suffix: '', system_sequence: '', system_suffix: '', user_alignment_message: '', last_system_sequence: '',
        first_input_sequence: '', last_input_sequence: '', skip_examples: false, system_same_as_user: false,
        names_behavior: 'force', sequences_as_stop_strings: true, story_string_prefix: '', story_string_suffix: '',
    };
    for (const [key, value] of Object.entries(defaults)) if (preset[key] === undefined) preset[key] = value;
    return preset;
}

const SOURCE_INSTRUCT_NAME_OPTIONS = ['none', 'force', 'always'];

function applySourceInstructPreset(settings: any, preset: Record<string, unknown>, name: string): void {
    settings.power_user ??= {};
    const active = settings.power_user.instruct ??= {};
    for (const field of SOURCE_INSTRUCT_FIELDS) {
        if (preset[field] === undefined) continue;
        if (field === 'names_behavior') {
            const candidates = Array.isArray(preset[field]) ? preset[field].map(String) : [preset[field]];
            active[field] = SOURCE_INSTRUCT_NAME_OPTIONS.find(option => candidates.includes(option)) ?? null;
        } else {
            active[field] = SOURCE_INSTRUCT_CHECKBOXES.has(field) ? Boolean(preset[field]) : String(preset[field] ?? '');
        }
    }
    active.name = active.preset = name;
}

/** Capture source /context's two-template transaction before an awaited flush. */
export function prepareSourceContextPresetActivation(session: HeadlessSession, name: string): () => void {
    return prepareSourceContextSelection(session, name);
}

function prepareSourceContextSelection(session: HeadlessSession, name: string, target?: SourcePresetTarget): () => void {
    const settings = readSettings(session.directories);
    const found = target ?? resolvePreset(session, 'context', name);
    const preset = sourceContextPreset(found.preset);
    const contextRevision = activeRevision(settings, 'context');
    const globalValues = SOURCE_CONTEXT_GLOBALS.map(property => settings.power_user?.[property]);
    const binding = Boolean(settings.power_user?.instruct?.bind_to_context);
    let paired: { preset: Record<string, unknown>; revision: string } | undefined;
    if (binding) {
        try { paired = resolvePreset(session, 'instruct', name); }
        catch (error) { if (!(error instanceof ApiError) || error.status !== 404) throw error; }
    }
    const instructRevision = paired ? activeRevision(settings, 'instruct') : undefined;
    let instruct: Record<string, unknown> | undefined;
    if (paired) {
        if (settings.power_user?.instruct?.enabled !== true) throw new ApiError(422, 'unsupported', 'Context binding would implicitly enable Instruct mode. Enable it explicitly before selecting this template.');
        instruct = sourceInstructPreset(paired.preset);
    }
    return () => {
        const latest = readSettings(session.directories);
        const latestGlobals = SOURCE_CONTEXT_GLOBALS.map(property => latest.power_user?.[property]);
        const latestBinding = Boolean(latest.power_user?.instruct?.bind_to_context);
        let latestPaired: { preset: Record<string, unknown>; revision: string } | undefined;
        if (latestBinding) {
            try { latestPaired = resolvePreset(session, 'instruct', name); }
            catch (error) { if (!(error instanceof ApiError) || error.status !== 404) throw error; }
        }
        if (!sourcePresetTargetIsCurrent(session, 'context', name, found) || activeRevision(latest, 'context') !== contextRevision
            || !equal(globalValues, latestGlobals) || binding !== latestBinding
            || latestPaired?.revision !== paired?.revision || (paired && activeRevision(latest, 'instruct') !== instructRevision)) {
            throw new ApiError(409, 'conflict', 'Context template, binding or active configuration changed. Reload before selecting.');
        }
        applySourceContextPreset(latest, preset, name);
        // selectInstructPreset does not trigger change when already selected.
        if (instruct && selectedName(latest, 'instruct') !== name) {
            applySourceInstructPreset(latest, instruct, name);
        }
        target?.beforeWrite?.();
        writeSettings(session.directories, latest);
    };
}

/** Explicit /instruct selection may enable the mode and bind its exact context. */
export function prepareSourceInstructPresetActivation(session: HeadlessSession, name: string): () => void {
    return prepareSourceInstructSelection(session, name, true);
}

function prepareSourceInstructSelection(session: HeadlessSession, name: string, enableMode: boolean, target?: SourcePresetTarget): () => void {
    const settings = readSettings(session.directories);
    const found = target ?? resolvePreset(session, 'instruct', name);
    const changing = !enableMode || selectedName(settings, 'instruct') !== name;
    const preset = changing ? sourceInstructPreset(found.preset) : undefined;
    const binding = Boolean(preset?.bind_to_context !== undefined ? preset.bind_to_context : settings.power_user?.instruct?.bind_to_context);
    const readPaired = () => {
        if (!binding) return undefined;
        try { return resolvePreset(session, 'context', name); }
        catch (error) { if (!(error instanceof ApiError) || error.status !== 404) throw error; return undefined; }
    };
    const paired = readPaired();
    const context = paired && selectedName(settings, 'context') !== name ? sourceContextPreset(paired.preset) : undefined;
    if (!enableMode && context && settings.power_user?.instruct?.enabled !== true) throw new ApiError(422, 'unsupported', 'Bound context selection would implicitly enable Instruct mode. Enable it explicitly before selecting this template.');
    const instructRevision = activeRevision(settings, 'instruct');
    const contextRevision = paired ? activeRevision(settings, 'context') : undefined;
    const globals = context ? SOURCE_CONTEXT_GLOBALS.map(property => settings.power_user?.[property]) : undefined;
    return () => {
        const latest = readSettings(session.directories);
        if (!sourcePresetTargetIsCurrent(session, 'instruct', name, found) || activeRevision(latest, 'instruct') !== instructRevision
            || readPaired()?.revision !== paired?.revision || (paired && activeRevision(latest, 'context') !== contextRevision)
            || (globals && !equal(globals, SOURCE_CONTEXT_GLOBALS.map(property => latest.power_user?.[property])))) {
            throw new ApiError(409, 'conflict', 'Instruct template, bound context or active settings changed. Reload before selecting.');
        }
        if (preset) applySourceInstructPreset(latest, preset, name);
        latest.power_user ??= {};
        latest.power_user.instruct ??= {};
        if (enableMode) latest.power_user.instruct.enabled = true;
        if (context) applySourceContextPreset(latest, context, name);
        target?.beforeWrite?.();
        writeSettings(session.directories, latest);
    };
}

type SourcePresetManagerRevision = { kind: string; revision: string | null; activeRevision: string };

function checkSourcePresetManagerRevisions(session: HeadlessSession, kind: string, name: string, revisions: SourcePresetManagerRevision[], expected?: { revision: string | null; activeRevision: string }) {
    const required = kind === 'context' || kind === 'instruct' ? ['context', 'instruct'] : kind === 'sysprompt' || kind === 'reasoning' ? [kind] : [];
    if (!required.length || !Array.isArray(revisions) || revisions.length !== required.length
        || revisions.some(row => !row || Object.keys(row).length !== 3 || Object.keys(row).some(key => !['kind', 'revision', 'activeRevision'].includes(key)) || typeof row.kind !== 'string' || !(row.revision === null || typeof row.revision === 'string' && row.revision.length > 0) || typeof row.activeRevision !== 'string' || !row.activeRevision)
        || required.some(item => revisions.filter(row => row.kind === item).length !== 1)) throw new ApiError(400, 'validation', 'Template selection requires the target and bound template revisions.');
    const target = revisions.find(row => row.kind === kind)!;
    if (expected && (target.revision !== expected.revision || target.activeRevision !== expected.activeRevision)) throw new ApiError(400, 'validation', 'Template selection revisions must match the source save revisions.');
    const settings = readSettings(session.directories);
    for (const row of revisions) {
        let revision: string | null = null;
        try { revision = resolvePreset(session, row.kind, name).revision; }
        catch (error) { if (!(error instanceof ApiError) || error.status !== 404) throw error; }
        if (revision !== row.revision || activeRevision(settings, row.kind) !== row.activeRevision) throw new ApiError(409, 'conflict', 'Template, binding or active settings changed. Inspect the templates before selecting.');
    }
    return settings;
}

/** Source manager selectors use names, reload same-name templates and never grant provider authority. */
export function selectSourcePresetManagerTemplate(session: HeadlessSession, kind: string, name: string, revisions: SourcePresetManagerRevision[]) {
    checkSourcePresetManagerRevisions(session, kind, name, revisions);
    prepareSourcePresetManagerSelection(session, kind, name)();
    return { kind, name };
}

function prepareSourcePresetManagerSelection(session: HeadlessSession, kind: string, name: string, target?: SourcePresetTarget): () => void {
    if (kind === 'context') return prepareSourceContextSelection(session, name, target);
    if (kind === 'instruct') return prepareSourceInstructSelection(session, name, false, target);
    if (kind === 'sysprompt') return prepareSourceSystemPromptSelection(session, name, target);
    const settings = readSettings(session.directories);
    const found = target ?? resolvePreset(session, kind, name);
    const preset = removeCredentials(found.preset);
    validatePreset(kind, preset);
    const expectedActiveRevision = activeRevision(settings, kind);
    return () => {
        const latest = readSettings(session.directories);
        if (activeRevision(latest, kind) !== expectedActiveRevision || !sourcePresetTargetIsCurrent(session, kind, name, found)) throw new ApiError(409, 'conflict', 'Reasoning template or active settings changed before selection.');
        latest.power_user ??= {};
        latest.power_user.reasoning = { ...(latest.power_user.reasoning ?? {}), name, prefix: preset.prefix, suffix: preset.suffix, separator: preset.separator };
        target?.beforeWrite?.();
        writeSettings(session.directories, latest);
    };
}

export type SourcePresetManagerDeletion = {
    kind: string;
    name: string;
    expectedRevision: string;
    expectedActiveRevision: string;
    catalog: Array<{ name: string; revision: string }>;
    selectFallback: boolean;
    revisions: SourcePresetManagerRevision[];
};

export type SourcePresetManagerRename = {
    kind: string;
    name: string;
    newName: string;
    expectedRevision: string;
    expectedNewRevision: string | null;
    expectedActiveRevision: string;
    catalog: Array<{ name: string; revision: string }>;
    preset: Record<string, unknown>;
    revisions: Array<{ kind: string; revision: string | null; activeRevision: string }>;
};

export type SourcePresetManagerListUpdate = {
    kind: string;
    name: string;
    expectedRevision: string | null;
    expectedActiveRevision: string;
    catalog: Array<{ name: string; revision: string }>;
    preset: Record<string, unknown>;
    revisions: SourcePresetManagerRevision[];
};

/** updateList replaces only the detached catalog entry and selects it; it never saves a named file. */
export function prepareSourcePresetManagerListUpdate(session: HeadlessSession, input: SourcePresetManagerListUpdate) {
    const invalid = () => new ApiError(400, 'validation', 'Source preset list updates require exact named, catalog, public preset and active revision inputs.');
    const record = (value: unknown, fields: string[]): Record<string, unknown> => {
        if (!lodash.isPlainObject(value)) throw invalid();
        const object = value as Record<string, unknown>, keys = Reflect.ownKeys(object);
        if (keys.length !== fields.length || keys.some(key => typeof key !== 'string' || !fields.includes(key)
            || !Object.getOwnPropertyDescriptor(object, key)?.enumerable || !Object.hasOwn(Object.getOwnPropertyDescriptor(object, key)!, 'value'))) throw invalid();
        return object;
    };
    const array = (value: unknown, max: number): unknown[] => {
        if (!Array.isArray(value) || value.length > max) throw invalid();
        const keys = Reflect.ownKeys(value);
        if (keys.length !== value.length + 1 || keys.some(key => key !== 'length' && (typeof key !== 'string'
            || !/^(0|[1-9]\d*)$/.test(key) || Number(key) >= value.length || !Object.getOwnPropertyDescriptor(value, key)?.enumerable
            || !Object.hasOwn(Object.getOwnPropertyDescriptor(value, key)!, 'value')))) throw invalid();
        return value;
    };
    let revisionBytes = 0;
    const revision = (value: unknown): value is string => {
        if (typeof value !== 'string' || !value.length) return false;
        revisionBytes += Buffer.byteLength(value);
        if (revisionBytes > MAX_PRESET_BYTES) throw new ApiError(413, 'validation', 'Source preset list revision metadata exceeds 1 MiB.');
        return true;
    };
    const body = record(input, ['kind', 'name', 'expectedRevision', 'expectedActiveRevision', 'catalog', 'preset', 'revisions']);
    if (typeof body.kind !== 'string' || !Object.hasOwn(KINDS, body.kind)
        || !(body.expectedRevision === null || revision(body.expectedRevision)) || !revision(body.expectedActiveRevision)) throw invalid();
    const kind = body.kind, name = requirePresetName(body.name);
    if (name === 'in_use') throw invalid();
    const expectedRevision = body.expectedRevision, expectedActiveRevision = body.expectedActiveRevision;
    const catalog = array(body.catalog, 128).map(value => {
        const row = record(value, ['name', 'revision']);
        if (!revision(row.revision)) throw invalid();
        return { name: requirePresetName(row.name), revision: row.revision };
    });
    if (new Set(catalog.map(row => row.name)).size !== catalog.length
        || (catalog.find(row => row.name === name)?.revision ?? null) !== expectedRevision) throw invalid();
    const revisions = array(body.revisions, 2).map(value => {
        const row = record(value, ['kind', 'revision', 'activeRevision']);
        if (typeof row.kind !== 'string' || !Object.hasOwn(KINDS, row.kind) || !(row.revision === null || revision(row.revision)) || !revision(row.activeRevision)) throw invalid();
        return { kind: row.kind, revision: row.revision, activeRevision: row.activeRevision };
    });
    if (kind === 'chat-completion' && revisions.length) throw invalid();
    const inspectCatalog = () => {
        const observed = listPresets(session, kind);
        if (observed.warnings.length || observed.activeRevision !== expectedActiveRevision
            || !equal(observed.presets.map(row => ({ name: row.name, revision: row.revision })), catalog)) {
            throw new ApiError(409, 'conflict', 'Preset catalog or active settings changed. Inspect the catalog before updating its list.');
        }
        return observed;
    };
    const initial = inspectCatalog();
    const guardedKinds = kind === 'context' || kind === 'instruct' ? ['context', 'instruct'] : [kind];
    const visibility = guardedKinds.map(item => {
        const dirs = folders(session, item);
        const before = JSON.stringify([...hiddenSourcePresets(dirs.user, item)].sort());
        return () => {
            if (before !== JSON.stringify([...hiddenSourcePresets(dirs.user, item)].sort())) throw new ApiError(409, 'conflict', 'Source preset visibility changed before its list update.');
        };
    });
    const globals = kind === 'context' || kind === 'instruct'
        ? JSON.stringify(SOURCE_CONTEXT_GLOBALS.map(property => readSettings(session.directories).power_user?.[property])) : undefined;
    const primary = prepareSourcePresetManagerFile(session, kind, name, expectedRevision, expectedActiveRevision, body.preset, false, true);
    const assertCurrent = () => {
        const observed = inspectCatalog();
        if (!equal(observed.presets, initial.presets)) throw new ApiError(409, 'conflict', 'Named preset storage changed before its list update.');
        for (const check of visibility) check();
        primary.assertCurrent();
        if (kind !== 'chat-completion') checkSourcePresetManagerRevisions(session, kind, name, revisions, { revision: expectedRevision, activeRevision: expectedActiveRevision });
        if (globals !== undefined && globals !== JSON.stringify(SOURCE_CONTEXT_GLOBALS.map(property => readSettings(session.directories).power_user?.[property]))) {
            throw new ApiError(409, 'conflict', 'Context global settings changed before its list update.');
        }
    };
    assertCurrent();
    const target: SourcePresetTarget = { preset: primary.preset, revision: primary.revision, checkCurrent: assertCurrent };
    const activate = kind === 'chat-completion' ? undefined : prepareSourcePresetManagerSelection(session, kind, name, target);
    const visible = publicConfiguration(primary.preset);
    // The source migrates the detached copy before handing it to BEFORE listeners
    // and before applying their returned deltas. Return the same migrated view so
    // callers cannot turn a legacy image/video key back into a live setting.
    if (kind === 'chat-completion') { migrateChatCompletionPreset(visible); validatePreset(kind, removeCredentials(primary.preset), 'source'); }
    let consumed = false, effectAttempted = false;
    target.beforeWrite = () => { assertCurrent(); effectAttempted = true; };
    const unknown = () => new ApiError(409, 'unknown', 'Source preset list selection was already attempted or may be partial. Inspect the catalog and active settings; do not replay.');
    return {
        preset: visible as Record<string, unknown>,
        assertCurrent,
        publish(preset?: Record<string, unknown>, settingsPatch?: Record<string, unknown>, presetControls?: TavernHelperPresetControlTable): { kind: string; name: string; updated: true } {
            if (consumed) throw unknown();
            if (kind !== 'chat-completion' && (preset !== undefined || settingsPatch !== undefined || presetControls !== undefined)) throw invalid();
            assertCurrent();
            consumed = true;
            try {
                if (kind === 'chat-completion') {
                    const override = preset ?? publicConfiguration(primary.preset);
                    if (preset === undefined) migrateChatCompletionPreset(override);
                    activatePresetWithOverride(session, kind, name, { expectedRevision: primary.revision, expectedActiveRevision, allowConnectionChanges: false }, override, settingsPatch, presetControls, publish => {
                        assertCurrent();
                        effectAttempted = true;
                        publish();
                    }, target);
                } else {
                    activate!();
                }
            } catch (error) {
                if (effectAttempted) throw unknown();
                throw error;
            }
            return { kind, name, updated: true };
        },
    };
}

/** Source rename saves current settings under the new name, selects it, then explicitly deletes the old name. */
export function prepareSourcePresetManagerRename(session: HeadlessSession, input: SourcePresetManagerRename) {
    const invalid = () => new ApiError(400, 'validation', 'Source preset rename requires exact named, catalog, public preset and active revision inputs.');
    const record = (value: unknown, fields: string[]): Record<string, unknown> => {
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid();
        const object = value as Record<string, unknown>, keys = Reflect.ownKeys(object);
        if (keys.length !== fields.length || keys.some(key => typeof key !== 'string' || !fields.includes(key)
            || !Object.getOwnPropertyDescriptor(object, key)?.enumerable || !Object.hasOwn(Object.getOwnPropertyDescriptor(object, key)!, 'value'))) throw invalid();
        if (!lodash.isPlainObject(value)) throw invalid();
        return object;
    };
    const array = (value: unknown, max: number): unknown[] => {
        if (!Array.isArray(value) || value.length > max) throw invalid();
        const keys = Reflect.ownKeys(value);
        if (keys.length !== value.length + 1 || keys.some(key => key !== 'length' && (typeof key !== 'string'
            || !/^(0|[1-9]\d*)$/.test(key) || Number(key) >= value.length || !Object.getOwnPropertyDescriptor(value, key)?.enumerable
            || !Object.hasOwn(Object.getOwnPropertyDescriptor(value, key)!, 'value')))) throw invalid();
        return value;
    };
    let revisionBytes = 0;
    const revision = (value: unknown): value is string => {
        if (typeof value !== 'string' || !value.length) return false;
        revisionBytes += Buffer.byteLength(value);
        if (revisionBytes > MAX_PRESET_BYTES) throw new ApiError(413, 'validation', 'Source preset rename revision metadata exceeds 1 MiB.');
        return true;
    };
    const body = record(input, ['kind', 'name', 'newName', 'expectedRevision', 'expectedNewRevision', 'expectedActiveRevision', 'catalog', 'preset', 'revisions']);
    if (typeof body.kind !== 'string' || !Object.hasOwn(KINDS, body.kind) || !revision(body.expectedRevision)
        || !(body.expectedNewRevision === null || revision(body.expectedNewRevision)) || !revision(body.expectedActiveRevision)) throw invalid();
    const kind = body.kind, name = requirePresetName(body.name), newName = requirePresetName(body.newName);
    const normalize = (value: string) => value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
    if (name === 'in_use' || newName === 'in_use' || normalize(name) === normalize(newName)) throw invalid();
    const expectedRevision = body.expectedRevision, expectedNewRevision = body.expectedNewRevision, expectedActiveRevision = body.expectedActiveRevision;
    const catalog = array(body.catalog, 128).map(value => {
        const row = record(value, ['name', 'revision']);
        if (!revision(row.revision)) throw invalid();
        return { name: requirePresetName(row.name), revision: row.revision };
    });
    if (new Set(catalog.map(row => row.name)).size !== catalog.length
        || !catalog.some(row => row.name === name && row.revision === expectedRevision)
        || (catalog.find(row => row.name === newName)?.revision ?? null) !== expectedNewRevision) throw invalid();
    const revisions = array(body.revisions, 2).map(value => {
        const row = record(value, ['kind', 'revision', 'activeRevision']);
        if (typeof row.kind !== 'string' || !Object.hasOwn(KINDS, row.kind) || !(row.revision === null || revision(row.revision)) || !revision(row.activeRevision)) throw invalid();
        return { kind: row.kind, revision: row.revision, activeRevision: row.activeRevision };
    });
    if (kind === 'chat-completion' && revisions.length) throw invalid();
    const dirs = folders(session, kind), visibility = prepareSourceBuiltinHiding(dirs, kind, name);
    const inspectCatalog = () => {
        const observed = listPresets(session, kind);
        if (observed.warnings.length || observed.activeName !== name || observed.activeRevision !== expectedActiveRevision
            || !equal(observed.presets.map(row => ({ name: row.name, revision: row.revision })), catalog)) {
            throw new ApiError(409, 'conflict', 'Preset catalog, selection or active settings changed. Inspect the catalog before renaming.');
        }
        return observed;
    };
    const initial = inspectCatalog();
    const origin = initial.presets.find(row => row.name === name)!.origin;
    const targetOrigin = initial.presets.find(row => row.name === newName)?.origin;
    const globals = kind === 'context' || kind === 'instruct'
        ? JSON.stringify(SOURCE_CONTEXT_GLOBALS.map(property => readSettings(session.directories).power_user?.[property])) : undefined;
    const primary = prepareSourcePresetManagerFile(session, kind, newName, expectedNewRevision, expectedActiveRevision, body.preset, false, true);
    const assertCurrent = () => {
        const observed = inspectCatalog();
        if (observed.presets.find(row => row.name === name)!.origin !== origin || observed.presets.find(row => row.name === newName)?.origin !== targetOrigin) {
            throw new ApiError(409, 'conflict', 'Named preset storage changed. Inspect the catalog before renaming.');
        }
        visibility.assertCurrent();
        primary.assertCurrent();
        if (kind !== 'chat-completion') checkSourcePresetManagerRevisions(session, kind, newName, revisions, { revision: expectedNewRevision, activeRevision: expectedActiveRevision });
        if (globals !== undefined && globals !== JSON.stringify(SOURCE_CONTEXT_GLOBALS.map(property => readSettings(session.directories).power_user?.[property]))) {
            throw new ApiError(409, 'conflict', 'Context global settings changed. Inspect the templates before renaming.');
        }
    };
    assertCurrent();
    const activate = kind === 'chat-completion' ? undefined : prepareSourcePresetManagerSelection(session, kind, newName, primary);
    let publicationAttempted = false, saved = false, deletionAttempted = false;
    const unknown = () => new ApiError(409, 'unknown', 'Source preset rename may be partial. Retain the files and settings, inspect their state, and do not replay.');
    const removeOriginal = (revision: string) => {
        const found = resolvePreset(session, kind, name);
        if (found.revision !== revision || selectedName(readSettings(session.directories), kind) !== newName) {
            throw new ApiError(409, 'conflict', 'Original preset or new selection changed before rename cleanup.');
        }
        visibility.assertCurrent();
        publishSourcePresetRemoval(found, visibility);
    };
    const publishFile = (assertActive?: () => void) => {
        if (publicationAttempted) throw unknown();
        if (assertActive !== undefined && typeof assertActive !== 'function') throw invalid();
        assertActive?.();
        assertCurrent();
        publicationAttempted = true;
        try {
            primary.publish();
            assertActive?.();
            saved = true;
        } catch { throw unknown(); }
        return { kind, name: newName, revision: primary.revision };
    };
    return {
        assertCurrent,
        saveFile(assertActive?: () => void): { kind: string; name: string; revision: string } {
            if (kind !== 'chat-completion') throw invalid();
            return publishFile(assertActive);
        },
        publishTemplate(assertActive?: () => void): { kind: string; name: string; newName: string; revision: string; renamed: true } {
            if (kind === 'chat-completion') throw invalid();
            publishFile(assertActive);
            try {
                primary.assertCurrent(primary.revision);
                checkSourcePresetManagerRevisions(session, kind, newName, revisions.map(row => row.kind === kind ? { ...row, revision: primary.revision } : row));
                visibility.assertCurrent();
                activate!();
                assertActive?.();
                deletionAttempted = true;
                removeOriginal(expectedRevision);
                assertActive?.();
            } catch { throw unknown(); }
            return { kind, name, newName, revision: primary.revision, renamed: true };
        },
        deleteOriginal(revision = expectedRevision): void {
            if (kind !== 'chat-completion' || !saved || deletionAttempted) throw unknown();
            deletionAttempted = true;
            try { removeOriginal(revision); }
            catch { throw unknown(); }
        },
    };
}

/** Source manager removal has distinct explicit-name and implicit-selection lifecycles. */
export function prepareSourcePresetManagerDeletion(session: HeadlessSession, input: SourcePresetManagerDeletion) {
    const invalid = () => new ApiError(400, 'validation', 'Source preset deletion requires exact named, catalog and active revision inputs.');
    const record = (value: unknown, fields: string[]): Record<string, unknown> => {
        if (!lodash.isPlainObject(value)) throw invalid();
        const object = value as Record<string, unknown>, keys = Reflect.ownKeys(object);
        if (keys.length !== fields.length || keys.some(key => typeof key !== 'string' || !fields.includes(key)
            || !Object.getOwnPropertyDescriptor(object, key)?.enumerable || !Object.hasOwn(Object.getOwnPropertyDescriptor(object, key)!, 'value'))) throw invalid();
        return object;
    };
    const array = (value: unknown, max: number): unknown[] => {
        if (!Array.isArray(value) || value.length > max) throw invalid();
        const keys = Reflect.ownKeys(value);
        if (keys.length !== value.length + 1 || keys.some(key => key !== 'length' && (typeof key !== 'string'
            || !/^(0|[1-9]\d*)$/.test(key) || Number(key) >= value.length || !Object.getOwnPropertyDescriptor(value, key)?.enumerable
            || !Object.hasOwn(Object.getOwnPropertyDescriptor(value, key)!, 'value')))) throw invalid();
        return value;
    };
    const revision = (value: unknown): value is string => typeof value === 'string' && value.length > 0;
    const body = record(input, ['kind', 'name', 'expectedRevision', 'expectedActiveRevision', 'catalog', 'selectFallback', 'revisions']);
    if (typeof body.kind !== 'string' || !Object.hasOwn(KINDS, body.kind) || typeof body.selectFallback !== 'boolean'
        || !revision(body.expectedRevision) || !revision(body.expectedActiveRevision)) throw invalid();
    const kind = body.kind, name = requirePresetName(body.name);
    if (name === 'in_use') throw invalid();
    const expectedRevision = body.expectedRevision, expectedActiveRevision = body.expectedActiveRevision;
    const catalog = array(body.catalog, 128).map(value => {
        const row = record(value, ['name', 'revision']);
        if (!revision(row.revision)) throw invalid();
        return { name: requirePresetName(row.name), revision: row.revision };
    });
    if (new Set(catalog.map(row => row.name)).size !== catalog.length || !catalog.some(row => row.name === name && row.revision === expectedRevision)) throw invalid();
    const revisions = array(body.revisions, 2).map(value => {
        const row = record(value, ['kind', 'revision', 'activeRevision']);
        if (typeof row.kind !== 'string' || !Object.hasOwn(KINDS, row.kind) || !(row.revision === null || revision(row.revision)) || !revision(row.activeRevision)) throw invalid();
        return { kind: row.kind, revision: row.revision, activeRevision: row.activeRevision };
    });
    const remaining = catalog.filter(row => row.name !== name);
    // Object.keys(name -> index) enumerates canonical integer names before strings.
    const nextName = body.selectFallback ? (kind === 'chat-completion'
        ? Object.keys(Object.fromEntries(remaining.map((row, index) => [row.name, index])))[0] : remaining[0]?.name) : undefined;
    const next = remaining.find(row => row.name === nextName);
    if ((!next || kind === 'chat-completion') && revisions.length) throw invalid();
    const dirs = folders(session, kind);
    const visibility = prepareSourceBuiltinHiding(dirs, kind, name);
    const inspectCatalog = () => {
        const observed = listPresets(session, kind);
        if (observed.warnings.length || observed.activeRevision !== expectedActiveRevision
            || !equal(observed.presets.map(row => ({ name: row.name, revision: row.revision })), catalog)) {
            throw new ApiError(409, 'conflict', 'Preset catalog or active settings changed. Inspect the catalog before deleting.');
        }
        return observed;
    };
    const origin = inspectCatalog().presets.find(row => row.name === name)!.origin;
    const globals = next && (kind === 'context' || kind === 'instruct')
        ? JSON.stringify(SOURCE_CONTEXT_GLOBALS.map(property => readSettings(session.directories).power_user?.[property])) : undefined;
    const assertCurrent = () => {
        inspectCatalog();
        const current = resolvePreset(session, kind, name);
        if (current.revision !== expectedRevision || current.origin !== origin) throw new ApiError(409, 'conflict', 'Named preset storage changed. Inspect the catalog before deleting.');
        visibility.assertCurrent();
        if (next && kind !== 'chat-completion') {
            checkSourcePresetManagerRevisions(session, kind, next.name, revisions, { revision: next.revision, activeRevision: expectedActiveRevision });
            if (globals !== undefined && globals !== JSON.stringify(SOURCE_CONTEXT_GLOBALS.map(property => readSettings(session.directories).power_user?.[property]))) {
                throw new ApiError(409, 'conflict', 'Context global settings changed. Inspect the templates before deleting.');
            }
        }
    };
    assertCurrent();
    const activateFallback = next && kind !== 'chat-completion' ? prepareSourcePresetManagerSelection(session, kind, next.name) : undefined;
    const fallback = next ? { name: next.name, revision: next.revision, activeRevision: expectedActiveRevision } : undefined;
    let publicationAttempted = false;
    return {
        ...(fallback ? { fallback } : {}),
        assertCurrent,
        publish(activate?: () => void): { kind: string; name: string; deleted: true } {
            if (publicationAttempted) throw new ApiError(409, 'unknown', 'Source preset deletion was already attempted. Inspect the catalog and active settings; do not replay.');
            if (activate !== undefined && (typeof activate !== 'function' || !next || kind !== 'chat-completion')
                || next && kind === 'chat-completion' && activate === undefined) throw invalid();
            assertCurrent();
            try {
                publicationAttempted = true;
                if (activate) activate();
                else activateFallback?.();
                publishSourcePresetRemoval({ origin, file: path.join(dirs.user, `${name}.json`) }, visibility);
            } catch {
                throw new ApiError(409, 'unknown', 'Source preset deletion or fallback activation may be partial. Retain the files and settings, inspect their state, and do not replay.');
            }
            return { kind, name, deleted: true };
        },
    };
}



export function exportPreset(session: any, kind: any, name: any) {
    const document = getPreset(session, kind, name);
    return { fileName: `${name}.json`, mimeType: 'application/json', dataBase64: Buffer.from(JSON.stringify(removeCredentials(document.preset), null, 4)).toString('base64') };
}


/** Read the helper subtree without rewriting or redacting unrelated preset fields. */
export function readTavernHelperPreset(session: HeadlessSession, name: string) {
    const found = resolvePreset(session, 'chat-completion', name);
    const preset = requireObject(found.preset, 'Preset');
    const extensions = preset.extensions === undefined ? {} : requireObject(preset.extensions, 'Preset extensions');
    const helper = extensions.tavern_helper === undefined ? undefined : requireObject(extensions.tavern_helper, 'Tavern Helper preset data');
    const legacy = extensions.TavernHelper === undefined ? undefined : requireObject(extensions.TavernHelper, 'Legacy Tavern Helper preset data');
    return {
        name,
        revision: found.revision,
        hasData: helper !== undefined,
        data: helper ? structuredClone(helper) : {},
        legacyData: legacy ? structuredClone(legacy) : undefined,
        legacyRevision: legacy ? digest(JSON.stringify(legacy)) : undefined,
    };
}

/** Update only the helper subtree; shared templates become private user overrides. */
export function saveTavernHelperPreset(session: HeadlessSession, name: string, data: Record<string, unknown>, expectedRevision: string) {
    return updateTavernHelperPreset(session, name, expectedRevision, () => structuredClone(data));
}

/** Script-library edits preserve the independently stored active and named helper metadata. */
export function saveTavernHelperPresetScripts(session: HeadlessSession, name: string, scripts: unknown[], expectedRevision: string) {
    return updateTavernHelperPreset(session, name, expectedRevision, current => ({ ...current, scripts: structuredClone(scripts) }));
}

function updateTavernHelperPreset(session: HeadlessSession, name: string, expectedRevision: string, update: (current: Record<string, unknown>) => Record<string, unknown>) {
    const dirs = folders(session, 'chat-completion');
    const found = resolvePreset(session, 'chat-completion', name);
    if (found.revision !== expectedRevision) throw new ApiError(409, 'conflict', 'Preset changed since it was opened. Reload before saving.');
    const preset = requireObject(structuredClone(found.preset), 'Preset');
    const extensions = preset.extensions === undefined ? {} : requireObject(preset.extensions, 'Preset extensions');
    extensions.tavern_helper = update(extensions.tavern_helper === undefined ? {} : requireObject(extensions.tavern_helper, 'Tavern Helper preset data'));
    preset.extensions = extensions;
    if (Buffer.byteLength(JSON.stringify(preset)) > MAX_PRESET_BYTES) throw new ApiError(413, 'validation', 'Preset exceeds 1 MiB.');
    const settings = readSettings(session.directories);
    const active = settings.oai_settings?.preset_settings_openai === name;
    if (active) {
        const oai = requireObject(settings.oai_settings, 'Active Chat Completion settings');
        const current = oai.extensions === undefined ? {} : requireObject(oai.extensions, 'Active preset extensions');
        oai.extensions = { ...current, tavern_helper: update(current.tavern_helper === undefined ? {} : requireObject(current.tavern_helper, 'Active Tavern Helper preset data')) };
        if (Buffer.byteLength(JSON.stringify(oai)) > MAX_PRESET_BYTES) throw new ApiError(413, 'validation', 'Active preset exceeds 1 MiB.');
    }
    if (found.origin === 'builtin') fs.mkdirSync(dirs.user, { recursive: true });
    writeFileAtomicSync(path.join(dirs.user, `${requirePresetName(name)}.json`), JSON.stringify(preset, null, 4), 'utf8');
    if (active) {
        try { writeSettings(session.directories, settings); }
        catch {
            throw new ApiError(409, 'unknown', 'Preset data was saved, but active settings synchronization may have failed. Inspect the preset and active settings before taking further action; do not automatically retry.');
        }
    }
    return readTavernHelperPreset(session, name);
}

/** Edit stored rows in place; never copy a projected active preset over private named fields. */
export function prepareSourcePresetRegexEdit(session: HeadlessSession, input: {
    name: string; expectedActiveRevision: string; expectedNamedRevision: string | null;
} & ({ scriptIndex: number; scriptId: unknown; scriptName: string; enabled: boolean } | {
    apply: (scripts: Record<string, unknown>[]) => void;
    updateSettings: (settings: Record<string, any>) => void;
})) {
    const kind = 'chat-completion', name = requirePresetName(input.name), dirs = folders(session, kind);
    const conflict = () => new ApiError(409, 'conflict', 'Selected preset or regex script changed before publication.');
    const capture = () => {
        const settings = readSettings(session.directories);
        if (settings.main_api !== 'openai' || selectedName(settings, kind) !== name
            || activeRevision(settings, kind) !== input.expectedActiveRevision) throw conflict();
        let found: ReturnType<typeof resolvePreset> | undefined;
        try {
            found = resolvePreset(session, kind, name);
        } catch (error) {
            if (!(error instanceof ApiError) || error.status !== 404) throw error;
        }
        if ((found?.revision ?? null) !== input.expectedNamedRevision) throw conflict();
        const scripts = settings.oai_settings?.extensions?.regex_scripts;
        if (!Array.isArray(scripts)) throw conflict();
        if ('scriptIndex' in input) {
            const script = scripts[input.scriptIndex];
            if (!Number.isInteger(input.scriptIndex) || input.scriptIndex < 0 || !script || typeof script !== 'object' || Array.isArray(script)
                || script.scriptName !== input.scriptName || script.id !== input.scriptId) throw conflict();
        }
        return { settings, found, scripts, rawActiveRevision: digest(JSON.stringify(settings.oai_settings)) };
    };
    const snapshot = capture();
    let consumed = false;
    const assertCurrent = () => {
        if (consumed) throw new ApiError(409, 'conflict', 'This preset regex edit has already been published or attempted.');
        const latest = capture();
        if (latest.rawActiveRevision !== snapshot.rawActiveRevision) throw conflict();
        return latest;
    };
    return {
        assertCurrent() { assertCurrent(); },
        publish() {
            const latest = assertCurrent();
            if ('apply' in input) {
                input.apply(latest.scripts);
                input.updateSettings(latest.settings);
            } else latest.scripts[input.scriptIndex].disabled = !input.enabled;
            const namedScripts = latest.found?.preset.extensions?.regex_scripts;
            let namedChanged = false;
            if ('apply' in input) {
                if (namedScripts != null) {
                    if (!Array.isArray(namedScripts)) throw conflict();
                    input.apply(namedScripts);
                    namedChanged = true;
                }
            } else if (Array.isArray(namedScripts)) {
                const candidate = namedScripts[input.scriptIndex];
                const hasId = typeof input.scriptId === 'string' && Boolean(input.scriptId);
                const match = hasId
                    ? namedScripts.find(script => script && typeof script === 'object' && !Array.isArray(script) && script.id === input.scriptId)
                    : candidate && typeof candidate === 'object' && !Array.isArray(candidate)
                        && candidate.scriptName === input.scriptName && (typeof candidate.id !== 'string' || !candidate.id)
                        ? candidate : undefined;
                // A draft-only active script has no named row to mutate; never copy
                // the active array over the named preset's unrelated/private data.
                if (match) { match.disabled = !input.enabled; namedChanged = true; }
            }
            const serialized = namedChanged ? JSON.stringify(latest.found!.preset, null, 4) : undefined;
            if (Buffer.byteLength(JSON.stringify(latest.settings.oai_settings)) > MAX_PRESET_BYTES
                || serialized && Buffer.byteLength(serialized) > MAX_PRESET_BYTES) throw new ApiError(413, 'validation', 'Preset exceeds 1 MiB.');
            consumed = true;
            try {
                if (serialized && latest.found!.origin === 'builtin') fs.mkdirSync(dirs.user, { recursive: true });
                writeSettings(session.directories, latest.settings);
                if (serialized) writeFileAtomicSync(path.join(dirs.user, `${name}.json`), serialized, 'utf8');
            } catch {
                throw new ApiError(409, 'unknown', 'Preset regex publication may be partial. Inspect active settings and the named file; do not replay.', { retryable: false });
            }
        },
    };
}

/** Source extension edits patch active and named data independently; partial publication is never replayable. */
export function writeSourcePresetExtensionField(session: HeadlessSession, kind: string, name: string, expectedRevision: string | null, expectedActiveRevision: string, fieldPath: string | string[], value: unknown, preserveHelperScope = false) {
    const dirs = folders(session, kind), settings = readSettings(session.directories);
    if (activeRevision(settings, kind) !== expectedActiveRevision) throw new ApiError(409, 'conflict', 'Active preset settings changed. Reload before writing extension fields.');
    let found: ReturnType<typeof resolvePreset> | undefined;
    try { found = resolvePreset(session, kind, name); }
    catch (error) { if (!(error instanceof ApiError) || error.status !== 404) throw error; }
    if ((found?.revision ?? null) !== expectedRevision) throw new ApiError(409, 'conflict', 'Named preset changed. Reload before writing extension fields.');
    const active = selectedName(settings, kind) === name;
    if (!found && !active) throw new ApiError(404, 'not_found', 'Preset not found.');
    const forbidden = (key: string) => ['__proto__', 'prototype', 'constructor'].includes(key) || isCredentialField(key);
    if (lodash.toPath(fieldPath).some(forbidden) || hasCredentialValues(value)) throw new ApiError(400, 'validation', 'Extension writes cannot change credentials or prototype paths.');
    const bounded = (input: unknown, depth = 0, budget = { nodes: 0 }): void => {
        if (depth > 64 || ++budget.nodes > 200_000 || Array.isArray(input) && input.length > 200_000) throw new ApiError(413, 'validation', 'Preset extension structure exceeds its bounded budget.');
        if (input && typeof input === 'object') for (const item of Object.values(input)) bounded(item, depth + 1, budget);
    };
    const patch = (target: Record<string, any>) => {
        const original = { extensions: target.extensions };
        const visible = publicConfiguration(original);
        const extensions = lodash.isPlainObject(visible.extensions) ? visible.extensions : {};
        const proposed = { extensions: fieldPath ? lodash.setWith(extensions, fieldPath, structuredClone(value), (nested, key, container) => {
            if (!Object.hasOwn(container, key) && nested !== undefined) throw new ApiError(400, 'validation', 'Extension paths cannot traverse inherited members.');
            return undefined;
        }) : structuredClone(value) };
        if (preserveHelperScope && !fieldPath) {
            for (const key of ['tavern_helper', 'TavernHelper']) {
                if (!equal(visible.extensions?.[key], proposed.extensions?.[key])) throw new ApiError(422, 'unsupported', 'Use the Helper scope APIs for script data.');
            }
        }
        bounded(proposed);
        // Keep write-only leaves on their original identities, never in browser JSON.
        retainPrivatePresetFields(proposed, original, publicConfiguration(original));
        bounded(proposed);
        target.extensions = proposed.extensions;
    };
    const target = active ? (kind === 'chat-completion' ? settings.oai_settings : settings.power_user?.[kind]) : undefined;
    if (target) patch(target);
    if (found) patch(found.preset);
    const serialized = found && JSON.stringify(found.preset, null, 4);
    if ((serialized && Buffer.byteLength(serialized) > MAX_PRESET_BYTES) || (target && Buffer.byteLength(JSON.stringify(target)) > MAX_PRESET_BYTES)) throw new ApiError(413, 'validation', 'Preset exceeds 1 MiB.');
    if (found?.origin === 'builtin') fs.mkdirSync(dirs.user, { recursive: true });
    try {
        if (target) writeSettings(session.directories, settings);
        if (serialized) writeFileAtomicSync(path.join(dirs.user, `${requirePresetName(name)}.json`), serialized, 'utf8');
    } catch {
        throw new ApiError(409, 'unknown', 'Preset extension publication may be partial. Inspect active settings and the named file; do not replay.');
    }
    return { kind, name, revision: found ? getPreset(session, kind, name).revision : null };
}

const privateKey = /^(?:api[_-]?key|.*[_-]api[_-]?key|authorization|access[_-]?token|refresh[_-]?token|token|key|.*password|secret|.*[_-]secret|custom_include_headers|custom_include_body|custom_exclude_body|custom_url|reverse_proxy|apiurl|api_server|server_urls|streaming_url|azure_base_url|azure_deployment_name|vertexai_region|vertexai_express_project_id|workers_ai_account_id|proxy_preset|proxies|proxy|headers|url)$/i;

/** Match the opaque extension frame's projection, including fields nested in extension data. */
export function projectSourcePreset(value: Record<string, unknown>, budget = { bytes: 0, nodes: 0 }): Record<string, unknown> {
    const size = Buffer.byteLength(JSON.stringify(value));
    budget.bytes += size;
    if (size > MAX_PRESET_BYTES || budget.bytes > 8_388_608) throw new ApiError(413, 'validation', 'Source preset snapshot exceeds its byte limit.');
    const visit = (item: unknown, depth: number): unknown => {
        if (++budget.nodes > 200_000 || depth > 64) throw new ApiError(413, 'validation', 'Source preset snapshot exceeds its structural limit.');
        if (Array.isArray(item)) return item.map(child => visit(child, depth + 1));
        if (!item || typeof item !== 'object') return item;
        return Object.fromEntries(Object.entries(item).filter(([key]) => !privateKey.test(key) && !['__proto__', 'prototype', 'constructor'].includes(key))
            .map(([key, child]) => [key, visit(child, depth + 1)]));
    };
    return visit(value, 0) as Record<string, unknown>;
}

/** Detach native script input before the host waits for pending settings writes. */
export function prepareSourcePresetExtensionEdit(path: string | string[], value: unknown) {
    if (path.length > 4096 || JSON.stringify(path).length > 4096) throw new ApiError(400, 'validation', 'Preset extension path exceeds its limit.');
    const keys = lodash.toPath(path);
    if (keys.length > 64 || keys.some(key => privateKey.test(key) || ['__proto__', 'prototype', 'constructor'].includes(key))) {
        throw new ApiError(400, 'validation', 'Invalid preset extension path.');
    }
    if (value !== undefined) validateSourcePresetJson(value, true);
    if (keys[0] === 'tavern_helper' || keys[0] === 'TavernHelper') throw new ApiError(422, 'unsupported', 'Use the Helper scope APIs for script data.');
    return { path: Array.isArray(path) ? [...path] : path, value: structuredClone(value) };
}

function validateSourcePresetJson(input: unknown, publicOnly: boolean): void {
    let nodes = 0;
    const ancestors = new Set<object>();
    const visit = (item: unknown, depth: number): void => {
        if (++nodes > 200_000 || depth > 64 || Array.isArray(item) && item.length > 200_000 - nodes) throw new ApiError(413, 'validation', 'Source preset structure exceeds its bounded budget.');
        if (item === null || typeof item === 'string' || typeof item === 'boolean' || typeof item === 'number' && Number.isFinite(item)) return;
        if (!item || typeof item !== 'object' || Object.getOwnPropertySymbols(item).length || !Array.isArray(item) && !lodash.isPlainObject(item) || ancestors.has(item)) throw new ApiError(400, 'validation', 'Source presets must contain only acyclic JSON values.');
        ancestors.add(item);
        const keys = Object.keys(item);
        if (Object.getOwnPropertyNames(item).length !== keys.length + (Array.isArray(item) ? 1 : 0)) throw new ApiError(400, 'validation', 'Source presets must contain only enumerable JSON fields.');
        if (Array.isArray(item) && (keys.length !== item.length || keys.some((key, index) => key !== String(index)))) throw new ApiError(400, 'validation', 'Source preset arrays must contain only JSON slots.');
        for (const key of keys) {
            if (['__proto__', 'prototype', 'constructor'].includes(key) || publicOnly && privateKey.test(key)) throw new ApiError(400, 'validation', 'Source presets cannot supply credentials, private connection fields or prototype keys.');
            const descriptor = Object.getOwnPropertyDescriptor(item, key)!;
            if (!Object.hasOwn(descriptor, 'value')) throw new ApiError(400, 'validation', 'Source presets cannot contain accessors.');
            visit(descriptor.value, depth + 1);
        }
        ancestors.delete(item);
    };
    visit(input, 0);
    if (Buffer.byteLength(JSON.stringify(input)) > MAX_PRESET_BYTES) throw new ApiError(413, 'validation', 'Source preset exceeds 1 MiB.');
}

/** Validate a detached source file completely, without publishing it. */
function prepareSourcePresetManagerFile(session: HeadlessSession, kind: string, name: string, expectedRevision: string | null, expectedActiveRevision: string, value: unknown, extractSystemPrompt = false, implicitCurrentSettings = false) {
    const dirs = folders(session, kind);
    requirePresetName(name);
    if (name === 'in_use' || !(expectedRevision === null || typeof expectedRevision === 'string' && expectedRevision.length > 0) || typeof expectedActiveRevision !== 'string' || !expectedActiveRevision) throw new ApiError(400, 'validation', 'Source preset saves require a named file and explicit file and active revisions.');
    const input = requireObject(value, 'Source preset');
    validateSourcePresetJson(input, true);
    if (hasCredentialValues(input)) throw new ApiError(400, 'validation', 'Source presets cannot supply credentials.');
    const proposed = structuredClone(input);
    const embeddedSystemPrompt = kind === 'instruct' ? proposed.system_prompt : undefined;
    if (embeddedSystemPrompt && !implicitCurrentSettings) {
        if (!extractSystemPrompt) throw new ApiError(422, 'unsupported', 'An embedded instruction system_prompt requires separate source confirmation and extraction before saving.');
        delete proposed.system_prompt;
    }
    const assertCurrent = (revision = expectedRevision, active = expectedActiveRevision) => {
        if (activeRevision(readSettings(session.directories), kind) !== active) throw new ApiError(409, 'conflict', 'Active preset settings changed. Reload before saving.');
        let current: SourcePresetTarget | undefined;
        try { current = resolvePreset(session, kind, name); }
        catch (error) { if (!(error instanceof ApiError) || error.status !== 404) throw error; }
        if ((current?.revision ?? null) !== revision) throw new ApiError(409, 'conflict', 'Named preset changed or already exists. Reload before saving.');
        return current;
    };
    const found = assertCurrent();
    const project = (item: unknown): unknown => Array.isArray(item) ? item.map(project) : item && typeof item === 'object'
        ? Object.fromEntries(Object.entries(item).filter(([key]) => !privateKey.test(key)).map(([key, nested]) => [key, project(nested)])) : item;
    const retain = (target: Record<string, unknown>, original: Record<string, unknown>, visible: Record<string, unknown>, parent = ''): void => {
        for (const [key, stored] of Object.entries(original)) {
            if (privateKey.test(key)) { target[key] = stored; continue; }
            if (equal(stored, visible[key]) || !Object.hasOwn(target, key)) continue;
            const failure = new ApiError(422, 'unsupported', 'Private source preset leaves must retain their original identities.');
            const incoming = target[key];
            if (!parent && key === 'prompts' && Array.isArray(stored)) {
                if (!Array.isArray(incoming) || !Array.isArray(visible[key])) throw failure;
                const visiblePrompts = visible[key];
                const targets = new Map<string, Record<string, unknown>>();
                for (const item of incoming) {
                    const prompt = requireObject(item, 'Source prompt');
                    if (typeof prompt.identifier !== 'string' || targets.has(prompt.identifier)) throw failure;
                    targets.set(prompt.identifier, prompt);
                }
                const ids = new Set<string>();
                for (const [index, item] of stored.entries()) {
                    const prompt = requireObject(item, 'Stored source prompt');
                    if (typeof prompt.identifier !== 'string' || ids.has(prompt.identifier)) throw failure;
                    ids.add(prompt.identifier);
                    const destination = targets.get(prompt.identifier);
                    if (destination) retain(destination, prompt, requireObject(visiblePrompts[index], 'Public source prompt'), 'prompts');
                }
            } else if (stored && typeof stored === 'object' && !Array.isArray(stored)) {
                if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) throw failure;
                retain(requireObject(incoming, 'Source field'), requireObject(stored, 'Stored source field'), requireObject(visible[key], 'Public source field'), key);
            } else {
                // Arrays without stable identities and credential-bearing URLs are atomic.
                if (!equal(incoming, visible[key])) throw failure;
                target[key] = stored;
            }
        }
    };
    if (found) {
        validateSourcePresetJson(found.preset, false);
        retain(proposed, found.preset, requireObject(project(publicConfiguration(found.preset)), 'Public source preset'));
    }
    validateSourcePresetJson(proposed, false);
    const serialized = JSON.stringify(proposed, null, 4);
    if (Buffer.byteLength(serialized) > MAX_PRESET_BYTES) throw new ApiError(413, 'validation', 'Source preset exceeds 1 MiB.');
    return {
        preset: proposed, revision: digest(serialized), embeddedSystemPrompt, assertCurrent,
        publish() {
            fs.mkdirSync(dirs.user, { recursive: true });
            writeFileAtomicSync(path.join(dirs.user, `${name}.json`), serialized, 'utf8');
        },
    };
}

type SourceSystemPromptMigration = { save: false } | { save: true; revision: string | null; activeRevision: string };

function sourceSystemPromptMigration(value: unknown): SourceSystemPromptMigration {
    const migration = requireObject(value, 'System prompt migration');
    const keys = Reflect.ownKeys(migration);
    if (!lodash.isPlainObject(migration) || keys.some(key => typeof key !== 'string' || !Object.getOwnPropertyDescriptor(migration, key)?.enumerable || !Object.hasOwn(Object.getOwnPropertyDescriptor(migration, key)!, 'value'))
        || (migration.save !== false && migration.save !== true)
        || keys.length !== (migration.save ? 3 : 1)
        || keys.some(key => !['save', ...(migration.save ? ['revision', 'activeRevision'] : [])].includes(key as string))
        || migration.save && (!(migration.revision === null || typeof migration.revision === 'string' && migration.revision.length > 0) || typeof migration.activeRevision !== 'string' || !migration.activeRevision)) {
        throw new ApiError(400, 'validation', 'System prompt migration requires exactly save: false, or save: true with explicit file and active revisions.');
    }
    return migration as SourceSystemPromptMigration;
}

/** Preflight every file and selector before the source-ordered, non-replayable publication. */
function saveSourcePresetManagerOperation(session: HeadlessSession, kind: string, name: string, expectedRevision: string | null, expectedActiveRevision: string, value: unknown, revisions: SourcePresetManagerRevision[] | undefined, systemPromptMigration: unknown, assertActive: (() => void) | undefined, selecting: boolean) {
    const migration = systemPromptMigration === undefined ? undefined : sourceSystemPromptMigration(systemPromptMigration);
    if (selecting) checkSourcePresetManagerRevisions(session, kind, name, revisions!, { revision: expectedRevision, activeRevision: expectedActiveRevision });
    const primary = prepareSourcePresetManagerFile(session, kind, name, expectedRevision, expectedActiveRevision, value, migration !== undefined);
    if (migration && (kind !== 'instruct' || !primary.embeddedSystemPrompt)) throw new ApiError(400, 'validation', 'System prompt migration is only valid for an Instruct preset with a truthy embedded system_prompt.');
    const activatePrimary = selecting ? prepareSourcePresetManagerSelection(session, kind, name, primary) : undefined;
    const migratedName = `[Migrated] ${name}`;
    const system = migration?.save ? prepareSourcePresetManagerFile(session, 'sysprompt', migratedName, migration.revision, migration.activeRevision, { name: migratedName, content: primary.embeddedSystemPrompt }) : undefined;
    const activateSystem = system ? prepareSourceSystemPromptSelection(session, migratedName, system) : undefined;
    let primaryRevision = expectedRevision;
    let systemRevision = migration?.save ? migration.revision : null;
    let systemActiveRevision = migration?.save ? migration.activeRevision : '';
    let mayHaveWritten = false;
    const beforeEffect = () => {
        assertActive?.();
        primary.assertCurrent(primaryRevision);
        if (revisions) checkSourcePresetManagerRevisions(session, kind, name, revisions.map(row => row.kind === kind ? { ...row, revision: primaryRevision } : row));
        system?.assertCurrent(systemRevision, systemActiveRevision);
    };
    try {
        beforeEffect();
        mayHaveWritten = true;
        if (system) {
            system.publish();
            systemRevision = system.revision;
            beforeEffect();
            activateSystem!();
            systemActiveRevision = activeRevision(readSettings(session.directories), 'sysprompt');
            beforeEffect();
        }
        primary.publish();
        primaryRevision = primary.revision;
        if (activatePrimary) {
            beforeEffect();
            activatePrimary();
        }
        assertActive?.();
    } catch (error) {
        if (!mayHaveWritten) throw error;
        throw new ApiError(409, 'unknown', 'Source preset publication or selection may be partial. Retain the files and settings, inspect their state, and do not replay.');
    }
    return { kind, name, revision: primary.revision };
}

/** Source skipUpdate publishes only supplied public data, except explicitly approved system prompt extraction. */
export function saveSourcePresetManagerFile(session: HeadlessSession, kind: string, name: string, expectedRevision: string | null, expectedActiveRevision: string, value: unknown, systemPromptMigration?: unknown, assertActive?: () => void) {
    return saveSourcePresetManagerOperation(session, kind, name, expectedRevision, expectedActiveRevision, value, undefined, systemPromptMigration, assertActive, false);
}

/** Save and select are one durable operation; published files are never rolled back or replayed. */
export function saveAndSelectSourcePresetManagerTemplate(session: HeadlessSession, kind: string, name: string, expectedRevision: string | null, expectedActiveRevision: string, preset: unknown, revisions: SourcePresetManagerRevision[], systemPromptMigration?: unknown, assertActive?: () => void) {
    return saveSourcePresetManagerOperation(session, kind, name, expectedRevision, expectedActiveRevision, preset, revisions, systemPromptMigration, assertActive, true);
}

/** Update public source fields while preserving private leaves server-side. */
export function saveTavernHelperSourcePreset(session: HeadlessSession, name: string, value: unknown, expectedRevision?: string, observePublication?: (phase: 'publishing' | 'published') => void) {
    let found = null;
    try { found = resolvePreset(session, 'chat-completion', name); }
    catch (error) { if (!(error instanceof ApiError) || error.status !== 404) throw error; }
    if (found ? found.revision !== expectedRevision : expectedRevision !== undefined) throw new ApiError(409, 'conflict', 'Preset changed since it was opened. Reload before saving.');
    const proposed = structuredClone(requireObject(value, 'source preset'));
    const validation = retainPrivatePresetFields(proposed, found?.preset ?? {});
    validatePreset('chat-completion', validation, 'nullable');
    const serialized = JSON.stringify(proposed, null, 4);
    if (Buffer.byteLength(serialized) > MAX_PRESET_BYTES) throw new ApiError(413, 'validation', 'Preset exceeds 1 MiB.');
    const dirs = folders(session, 'chat-completion');
    fs.mkdirSync(dirs.user, { recursive: true });
    observePublication?.('publishing');
    writeFileAtomicSync(path.join(dirs.user, `${requirePresetName(name)}.json`), serialized, 'utf8');
    observePublication?.('published');
    return getPreset(session, 'chat-completion', name);
}

/** Capture the source Helper round-trip before any deletion callback can edit it. */
export function prepareTavernHelperSourcePresetCopy(session: HeadlessSession, name: string, expectedRevision: string, value: Record<string, unknown>): TavernHelperPresetCopy {
    const found = resolvePreset(session, 'chat-completion', name);
    if (found.revision !== expectedRevision) throw new ApiError(409, 'conflict', 'Preset changed before its renamed copy could be prepared.');
    const preset = structuredClone(value), visible = publicConfiguration(found.preset);
    // Preserve write-only leaves without retaining public-only legacy fields
    // that the source getter/fromPreset conversion deliberately leaves out.
    for (const [key, stored] of Object.entries(found.preset)) {
        if (!Object.hasOwn(preset, key) && !equal(stored, visible[key])) preset[key] = visible[key];
    }
    validatePreset('chat-completion', retainPrivatePresetFields(preset, found.preset, visible));
    const serialized = JSON.stringify(preset, null, 4);
    if (Buffer.byteLength(serialized) > MAX_PRESET_BYTES) throw new ApiError(413, 'validation', 'Preset exceeds 1 MiB.');
    return { preset: publicConfiguration(preset), nativePreset: preset, serialized, revision: digest(serialized) };
}

function writeTavernHelperPresetCopy(destination: string, copy: TavernHelperPresetCopy): void {
    const file = fs.openSync(destination, 'wx');
    try { fs.writeFileSync(file, copy.serialized, 'utf8'); }
    catch { throw new ApiError(409, 'unknown', 'The renamed preset may be incomplete. Inspect both names before taking further action; do not automatically retry.'); }
    finally { fs.closeSync(file); }
}

/** Create the normalized inactive copy, then remove only the inspected source. */
function renameTavernHelperSourcePreset(session: HeadlessSession, oldName: string, newName: string, expectedRevision: string, copy: TavernHelperPresetCopy) {
    const dirs = folders(session, 'chat-completion');
    requirePresetName(newName);
    const found = resolvePreset(session, 'chat-completion', oldName);
    if (found.revision !== expectedRevision) throw new ApiError(409, 'conflict', 'Preset changed. Reload before renaming.');
    if (selectedName(readSettings(session.directories), 'chat-completion') === oldName) throw new ApiError(409, 'conflict', 'Select a different preset before renaming the active preset.');
    const fileName = `${newName}.json`, destination = path.join(dirs.user, fileName);
    const hidden = hiddenSourcePresets(dirs.user, 'chat-completion');
    if (fs.lstatSync(destination, { throwIfNoEntry: false }) || (!hidden.has(newName) && fs.lstatSync(path.join(dirs.builtin, fileName), { throwIfNoEntry: false }))) throw new ApiError(409, 'conflict', 'The destination preset already exists.');
    fs.mkdirSync(dirs.user, { recursive: true });
    writeTavernHelperPresetCopy(destination, copy);
    try { removeTavernHelperSourcePreset(session, oldName, expectedRevision); }
    catch { throw new ApiError(409, 'unknown', 'The renamed preset was created, but source removal could not be confirmed. Inspect both names; do not automatically retry.'); }
}

function removeTavernHelperSourcePreset(session: HeadlessSession, name: string, expectedRevision: string): void {
    const dirs = folders(session, 'chat-completion');
    const found = resolvePreset(session, 'chat-completion', name);
    if (found.revision !== expectedRevision) throw new ApiError(409, 'conflict', 'Preset changed. Reload before deleting.');
    if (selectedName(readSettings(session.directories), 'chat-completion') === name) throw new ApiError(409, 'conflict', 'Select a different preset before deleting the active preset.');
    publishSourcePresetRemoval(found, prepareSourceBuiltinHiding(dirs, 'chat-completion', name));
}


/** Source deletion selects the first remaining catalog entry, including during rename. */
export async function mutateTavernHelperSourcePreset(session: HeadlessSession, name: string, expectedRevision: string, select: (name: string, activate: () => void) => Promise<void>, renameTo?: string, prepared?: TavernHelperPresetMutationSelection): Promise<void> {
    const found = resolvePreset(session, 'chat-completion', name);
    if (found.revision !== expectedRevision) throw new ApiError(409, 'conflict', 'Preset changed. Reload before changing its identity.');
    const settings = readSettings(session.directories);
    if (prepared && prepared.expectedActiveRevision !== activeRevision(settings, 'chat-completion')) throw new ApiError(409, 'conflict', 'Active preset configuration changed before its identity could be changed.');
    if (selectedName(settings, 'chat-completion') !== name) {
        if (renameTo === undefined) removeTavernHelperSourcePreset(session, name, expectedRevision);
        else renameTavernHelperSourcePreset(session, name, renameTo, expectedRevision, prepared!.renamedPreset!);
        return;
    }
    const dirs = folders(session, 'chat-completion');
    let destination: string | undefined;
    if (renameTo !== undefined) {
        requirePresetName(renameTo);
        const fileName = `${renameTo}.json`;
        destination = path.join(dirs.user, fileName);
        const hidden = hiddenSourcePresets(dirs.user, 'chat-completion');
        if (fs.lstatSync(destination, { throwIfNoEntry: false }) || (!hidden.has(renameTo) && fs.lstatSync(path.join(dirs.builtin, fileName), { throwIfNoEntry: false }))) throw new ApiError(409, 'conflict', 'The destination preset already exists.');
    }
    const nextName = (prepared?.fallbackOrder ?? listPresets(session, 'chat-completion').presets.map(item => item.name)).find(candidate => candidate !== name) ?? renameTo;
    if (!nextName) throw new ApiError(409, 'conflict', 'No replacement preset is available. Keep the active preset until a replacement exists.');
    const next = nextName === renameTo ? { ...found, preset: prepared!.renamedPreset!.nativePreset, revision: prepared!.renamedPreset!.revision } : resolvePreset(session, 'chat-completion', nextName);
    if (prepared && (prepared.nextName !== nextName || prepared.expectedNextRevision !== next.revision)) throw new ApiError(409, 'conflict', 'The replacement preset changed before its identity could be changed.');
    if (prepared?.preset !== undefined && prepared.presetControls !== undefined) {
        prepareTavernHelperApplication({ ...settings, oai_settings: structuredClone(settings.oai_settings ?? {}) }, next.preset, prepared.preset, prepared.settingsPatch, prepared.presetControls);
    } else {
        const nextPreset = prepared?.preset === undefined ? next.preset : validateTavernHelperSourceOverride(next.preset, prepared.preset, HELPER_PRESET_SETTING_KEYS);
        validatePresetSelection(settings, 'chat-completion', removeCredentials(nextPreset), false, true);
        if (prepared?.settingsPatch) applyTavernHelperSettingsPatch({ ...settings, oai_settings: structuredClone(settings.oai_settings ?? {}) }, prepared.settingsPatch, removeCredentials(nextPreset));
    }
    const expectedActiveRevision = activeRevision(settings, 'chat-completion');
    if (destination) {
        fs.mkdirSync(dirs.user, { recursive: true });
        writeTavernHelperPresetCopy(destination, prepared!.renamedPreset!);
    }
    let activationAttempted = false, removalError: unknown;
    try {
        await select(nextName, () => {
            if (resolvePreset(session, 'chat-completion', name).revision !== expectedRevision) throw new ApiError(409, 'conflict', 'Preset changed before its identity could be changed.');
            if (prepared && ((prepared.fallbackOrder ?? listPresets(session, 'chat-completion').presets.map(item => item.name)).find(candidate => candidate !== name && candidate !== renameTo) ?? renameTo) !== prepared.nextName) throw new ApiError(409, 'conflict', 'The replacement preset changed before its identity could be changed.');
            activationAttempted = true;
            activatePresetWithOverride(session, 'chat-completion', nextName, { expectedRevision: nextName === renameTo ? prepared!.renamedPreset!.revision : next.revision, expectedActiveRevision, allowConnectionChanges: false }, prepared?.preset, prepared?.settingsPatch, prepared?.presetControls);
            // Once settings have switched, finish the runtime handoff even if
            // removal fails. Never leave live scripts bound to the old name.
            try { removeTavernHelperSourcePreset(session, name, expectedRevision); }
            catch (error) { removalError = error; }
        });
    } catch (error) {
        // Only undo an unchanged copy when activation never began. A settings
        // write failure can be uncertain and must not trigger compensation.
        if (destination && !activationAttempted && readFile(dirs.user, renameTo)?.revision === prepared!.renamedPreset!.revision) fs.unlinkSync(destination);
        throw error;
    }
    if (removalError !== undefined) throw removalError;
}
