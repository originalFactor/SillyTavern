import crypto from 'node:crypto';
import { types as utilTypes } from 'node:util';
import { ApiError } from './contract.js';
import { readCharacter } from './session.js';
import { commitNativeTagSettings, inspectNativeTagSettings, type NativeTagSnapshot } from './slash-tags.js';
import type { NativeHelperHost } from './tavern-helper-host-types.js';

export type NativeTagImportMode = 'all' | 'existing' | 'none' | 'ask';
export type NativeTagImportCandidate = { kind: 'existing' | 'new' | 'folder'; name: string };
export type NativeTagImportPreview = { revision: string; characterName: string; mode: NativeTagImportMode; candidates: NativeTagImportCandidate[] };
export type NativeTagImportDecision = { action: 'selected' | 'all' | 'existing' | 'none' | 'cancel'; selected: number[]; remember: boolean };
const settingsModes: Record<NativeTagImportMode, number> = { ask: 1, none: 2, all: 3, existing: 4 };
const fold = (name: string) => name.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
const preference = (settings: Record<string, any>) => JSON.stringify([Object.hasOwn(settings.power_user ?? {}, 'tag_import_setting'), settings.power_user?.tag_import_setting]);
function conflict(): never { throw new ApiError(409, 'conflict', 'Tag import settings or character changed. Reload and review the import again; nothing has been replayed.'); }
function invalid(): never { throw new ApiError(400, 'validation', 'Invalid tag import decision.'); }

async function inspect(host: NativeHelperHost, name?: string, mode?: string): Promise<{ snapshot: NativeTagSnapshot; preview: NativeTagImportPreview } | null> {
    host.assertActive();
    if (name !== undefined && (typeof name !== 'string' || name.length > 65_536)) invalid();
    if (mode !== undefined && typeof mode !== 'string') invalid();
    if (host.selection().groupId) {
        host.diagnostic('Tag import does not support group chats.');
        return null;
    }
    if (mode && !Object.hasOwn(settingsModes, mode)) {
        host.diagnostic('Invalid tag import mode. Valid modes are: all, existing, none, ask.');
        return null;
    }
    const snapshot = await inspectNativeTagSettings(host, name);
    host.assertActive();
    if (!snapshot || snapshot.entity.kind !== 'character') {
        host.diagnostic('Character not found for tag import.');
        return null;
    }
    const current = await readCharacter(snapshot.session, snapshot.entity.id);
    snapshot.assertActive();
    if (current.revision !== snapshot.entity.revision) conflict();
    const tags = current.data.tags ?? [];
    if (!Array.isArray(tags) || tags.some(tag => typeof tag !== 'string' || tag.length > 65_536)) {
        throw new ApiError(422, 'storage', 'Character card tags are invalid or oversized.');
    }
    const { definitions, map } = snapshot.catalog;
    const byName = new Map<string, typeof definitions[number]>();
    for (const tag of definitions) { const key = fold(tag.name); if (!byName.has(key)) byName.set(key, tag); }
    const assigned = Object.hasOwn(map, snapshot.entity.key) ? map[snapshot.entity.key] : [];
    const imported: { name: string; tag: typeof definitions[number] | undefined }[] = [];
    // The source cap applies after trimming, exclusions and already-assigned filtering.
    for (const value of tags) {
        const name = value.trim();
        if (!name || name === 'ROOT' || name === 'TAVERN') continue;
        const tag = byName.get(fold(name));
        if (tag && assigned.includes(tag.id)) continue;
        imported.push({ name, tag });
        if (imported.length === 50) break;
    }
    const existing = imported.flatMap(({ tag }) => tag ? [tag] : []);
    const candidates: NativeTagImportCandidate[] = existing.map(tag => ({ kind: 'existing', name: tag.name }));
    // Source new-tag grouping deliberately uses lowercase equality, not accent folding.
    for (const { name } of imported) if (!existing.some(tag => tag.name.toLowerCase() === name.toLowerCase())) candidates.push({ kind: 'new', name });
    // Headless has no active character-list folder navigation; there are no open folder tags.
    const selectedMode = mode || Object.keys(settingsModes).find(key => settingsModes[key as NativeTagImportMode] === snapshot.settings.power_user?.tag_import_setting) || 'ask';
    const revision = crypto.createHash('sha256').update(JSON.stringify([
        snapshot.entity, Object.hasOwn(snapshot.settings, 'tags'), snapshot.settings.tags,
        Object.hasOwn(snapshot.settings, 'tag_map'), snapshot.settings.tag_map, preference(snapshot.settings), selectedMode,
    ])).digest('hex');
    const preview: NativeTagImportPreview = { revision, characterName: current.name, mode: selectedMode as NativeTagImportMode, candidates };
    if (Buffer.byteLength(JSON.stringify(preview), 'utf8') > 16 * 1024 * 1024) throw new ApiError(422, 'storage', 'Tag import candidates exceed the display limit.');
    return { snapshot, preview };
}

/** A read-only, credential-free import plan. Observation never initializes tag settings. */
export async function previewNativeTagImport(host: NativeHelperHost, name?: string, mode?: string): Promise<NativeTagImportPreview | null> {
    return (await inspect(host, name, mode))?.preview ?? null;
}

function decision(value: NativeTagImportDecision, count: number): NativeTagImportDecision {
    if (!value || typeof value !== 'object' || Array.isArray(value) || utilTypes.isProxy(value)) invalid();
    const descriptors = Object.getOwnPropertyDescriptors(value);
    const keys = Reflect.ownKeys(descriptors);
    if (keys.length !== 3 || keys.some(key => typeof key !== 'string' || !['action', 'selected', 'remember'].includes(key) || !Object.hasOwn(descriptors[key], 'value'))) invalid();
    const action = descriptors.action.value, selected = descriptors.selected.value, remember = descriptors.remember.value;
    if (typeof action !== 'string' || !['selected', 'all', 'existing', 'none', 'cancel'].includes(action) || typeof remember !== 'boolean'
        || !Array.isArray(selected) || utilTypes.isProxy(selected) || selected.length > count) invalid();
    const items = Object.getOwnPropertyDescriptors(selected);
    if (Reflect.ownKeys(items).length !== selected.length + 1) invalid();
    const seen = new Set<number>();
    for (let index = 0; index < selected.length; index++) {
        const entry = items[String(index)];
        if (!entry || !Object.hasOwn(entry, 'value') || !Number.isSafeInteger(entry.value) || entry.value < 0 || entry.value >= count || seen.has(entry.value)) invalid();
        seen.add(entry.value);
    }
    return { action, selected: [...seen], remember };
}

/** Commit one exact reviewed plan, with no dialog, provider request or transcript mutation. */
export async function applyNativeTagImport(host: NativeHelperHost, name: string | undefined, mode: string | undefined, revision: string, input: NativeTagImportDecision): Promise<string> {
    host.assertActive();
    if (typeof revision !== 'string' || !/^[0-9a-f]{64}$/u.test(revision)) invalid();
    const inspected = await inspect(host, name, mode);
    host.assertActive();
    if (!inspected || inspected.preview.revision !== revision) conflict();
    const { snapshot, preview } = inspected;
    const choice = decision(input, preview.candidates.length);
    if (choice.action === 'cancel') return 'false';
    if (preview.mode !== 'ask' && (choice.action !== preview.mode || choice.remember)) invalid();
    if (!preview.candidates.length || preview.mode === 'none') return 'false';
    const selected = new Set(choice.selected);
    const names = choice.action === 'none' ? [] : preview.candidates.filter((candidate, index) =>
        (preview.mode !== 'ask' || selected.has(index)) && (choice.action !== 'existing' || candidate.kind !== 'new')).map(candidate => candidate.name);
    const definitions = [...snapshot.catalog.definitions];
    const byName = new Map<string, typeof definitions[number]>();
    for (const tag of definitions) { const key = fold(tag.name); if (!byName.has(key)) byName.set(key, tag); }
    let assigned = Object.hasOwn(snapshot.catalog.map, snapshot.entity.key) ? snapshot.catalog.map[snapshot.entity.key] : [];
    let added = false;
    for (const name of names) {
        const normalized = fold(name);
        let tag = byName.get(normalized);
        if (!tag) {
            let sortOrder = 0;
            for (const item of definitions) if (item.sort_order !== undefined) sortOrder = Math.max(sortOrder, item.sort_order);
            tag = { id: crypto.randomUUID(), name, folder_type: 'NONE', filter_state: 'UNDEFINED', sort_order: sortOrder + 1,
                is_hidden_on_character_card: false, color: '', color2: '', create_date: Date.now() };
            definitions.push(tag);
            byName.set(normalized, tag);
        }
        if (assigned.includes(tag.id)) continue;
        assigned = [...new Set([...assigned, tag.id])];
        added = true;
    }
    const remembered = choice.action === 'selected' ? 1 : settingsModes[choice.action];
    const remember = preview.mode === 'ask' && choice.remember && snapshot.settings.power_user?.tag_import_setting !== remembered;
    if (!added && !remember) return 'false';
    const expectedPreference = preference(snapshot.settings);
    await commitNativeTagSettings(snapshot, name, settings => {
        if (definitions.length !== snapshot.catalog.definitions.length) settings.tags = definitions;
        if (added) settings.tag_map = { ...(settings.tag_map ?? {}), [snapshot.entity.key]: assigned };
        if (remember) settings.power_user = { ...(settings.power_user ?? {}), tag_import_setting: remembered };
    }, settings => { if (preference(settings) !== expectedPreference) conflict(); });
    return String(added);
}
