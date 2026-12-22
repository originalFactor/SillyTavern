import crypto from 'node:crypto';
import { readBoundedFile } from './bounded-file.js';
import path from 'node:path';
import { sync as writeFileAtomicSync } from 'write-file-atomic';
import { SETTINGS_FILE } from '../constants.js';
import { ApiError } from './contract.js';
import { acquireGenerationOwner } from './generation-owner.js';
import { getGroup, listGroups } from './group-management.js';
import { listCharacters, readSettings, type HeadlessSession } from './session.js';
import { findNativeSlashCharacter } from './slash-character-lookup.js';
import type { NativeHelperHost } from './tavern-helper-host-types.js';

type Tag = { id: string; name: string; sort_order?: number; [key: string]: unknown };
type TagCatalog = { definitions: Tag[]; map: Record<string, string[]> };
type TagEntity = { key: string; id: string; kind: 'character' | 'group'; revision: string };
const MAX_SETTINGS_BYTES = 16 * 1024 * 1024;
const MAX_TAG_BYTES = 4_194_304;
const own = (value: object, key: string) => Object.hasOwn(value, key);
const normalizeTagName = (name: string) => name.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
const object = (value: unknown): value is Record<string, any> => value !== null && typeof value === 'object' && !Array.isArray(value);

/** The source tag catalog permits duplicate definitions/assignments and opaque tag fields. */
function tagCatalog(settings: Record<string, any>): TagCatalog {
    const definitions: Tag[] = settings.tags === undefined ? [] : settings.tags;
    const map = settings.tag_map === undefined ? {} : settings.tag_map;
    if (!Array.isArray(definitions) || definitions.length > 4096 || !object(map)) throw Error('Invalid or oversized tag settings.');
    for (const tag of definitions) {
        if (!object(tag) || typeof tag.id !== 'string' || !tag.id || tag.id.length > 256
            || typeof tag.name !== 'string' || tag.name.length > 65_536
            || (tag.sort_order !== undefined && !Number.isFinite(tag.sort_order))) throw Error('Invalid tag definition.');
    }
    let entries = 0;
    for (const mapKey in map) {
        if (!own(map, mapKey)) continue;
        const ids = map[mapKey];
        if (++entries > 10000 || mapKey.length > 256 || !Array.isArray(ids) || ids.length > 4096
            || ids.some(id => typeof id !== 'string' || id.length > 256)) throw Error('Invalid or oversized tag assignments.');
    }
    if (Buffer.byteLength(JSON.stringify([definitions, map]), 'utf8') > MAX_TAG_BYTES) throw Error('Oversized tag settings.');
    return { definitions, map };
}

/** searchCharByName: character first, named group second, otherwise the selected entity. */
async function tagEntity(host: NativeHelperHost, name: string | undefined): Promise<TagEntity | undefined> {
    host.assertActive();
    if (name !== undefined && typeof name !== 'string') throw Error('name must be text.');
    const session = host.session();
    if (name) {
        const character = await findNativeSlashCharacter(host, name);
        host.assertActive();
        if (character) return { key: character.avatar, id: character.id, kind: 'character', revision: character.revision };
        const groups = await listGroups(session);
        host.assertActive();
        const normalized = normalizeTagName(name);
        const group = groups.find(row => row.group && normalizeTagName(row.group.name) === normalized);
        return group?.revision ? { key: group.id, id: group.id, kind: 'group', revision: group.revision } : undefined;
    }
    const selection = host.selection();
    if (selection.groupId) {
        try {
            const group = await getGroup(session, selection.groupId);
            host.assertActive();
            return { key: group.id, id: group.id, kind: 'group', revision: group.revision };
        } catch (error) {
            host.assertActive();
            if (error instanceof ApiError && error.status === 404) return undefined;
            throw error;
        }
    }
    if (!selection.characterId) return undefined;
    const characters = await listCharacters(session);
    host.assertActive();
    const character = characters.find(character => character.id === selection.characterId);
    return character && { key: character.avatar, id: character.id, kind: 'character', revision: character.revision };
}

/** Read-only commands intentionally retain their existing settings/defaults behavior. */
export async function readNativeSlashTags(host: NativeHelperHost, exists: boolean, name: string | undefined, tagName: string | (() => string)): Promise<string> {
    const entity = await tagEntity(host, name);
    host.assertActive();
    if (!entity?.key) return exists ? 'false' : '';
    const settings = readSettings(host.session().directories);
    const { definitions, map } = tagCatalog(settings);
    const assigned = own(map, entity.key) ? map[entity.key] : [];
    if (exists) {
        const text = typeof tagName === 'function' ? tagName() : tagName;
        if (!text) return 'false';
        const normalized = normalizeTagName(text);
        const tag = definitions.find(tag => normalizeTagName(tag.name) === normalized);
        return String(!!tag && assigned.includes(tag.id));
    }
    const tags = assigned.map(id => definitions.find(tag => tag.id === id)).filter((tag): tag is Tag => !!tag);
    const mode = settings.power_user?.tag_sort_mode;
    tags.sort((a, b) => {
        // /tag-list never supplies counts, so by_entries falls back to alphabetical order.
        if (mode !== 'alphabetical' && mode !== 'by_entries') {
            if (a.sort_order !== undefined && b.sort_order !== undefined) return a.sort_order - b.sort_order;
            if (a.sort_order !== undefined) return -1;
            if (b.sort_order !== undefined) return 1;
        }
        return a.name.toLowerCase().localeCompare(b.name.toLowerCase());
    });
    return tags.map(tag => tag.name).join(', ');
}

function storage(): never {
    throw new ApiError(422, 'storage', 'Stored tag settings or target are unreadable, invalid or oversized. Existing state has not been changed.');
}
function conflict(): never {
    throw new ApiError(409, 'conflict', 'Tag settings or target changed while the operation was pending. Existing state has not been changed.');
}

function strictSettings(session: HeadlessSession): Record<string, any> {
    const bytes = readBoundedFile(path.join(session.directories.root, SETTINGS_FILE), MAX_SETTINGS_BYTES, storage, true);
    if (!bytes) return {};
    let settings: unknown;
    try {
        settings = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes), (_key, value) => {
            // JSON.parse accepts overflowing exponents; serializing them would silently destroy opaque fields.
            if (typeof value === 'number' && !Number.isFinite(value)) storage();
            return value;
        });
    } catch { return storage(); }
    if (!object(settings) || ['power_user', 'oai_settings', 'extension_settings', 'world_info_settings'].some(key => settings[key] !== undefined && !object(settings[key]))) storage();
    return settings;
}
function tagRevision(settings: Record<string, any>): string {
    return JSON.stringify([own(settings, 'tags'), settings.tags, own(settings, 'tag_map'), settings.tag_map]);
}
function checkedCatalog(settings: Record<string, any>): TagCatalog {
    try { return tagCatalog(settings); } catch { return storage(); }
}

/** /random matches only assigned tags, without the accent folding used by /tag-exists. */
export function randomChatCandidates(session: HeadlessSession, avatars: string[], name: string): string[] {
    if (!name) return avatars;
    const { definitions, map } = checkedCatalog(strictSettings(session));
    const assigned = new Set<string>();
    for (const ids of Object.values(map)) for (const id of ids) assigned.add(id);
    const query = name.toLowerCase();
    let prefix: string | undefined, substring: string | undefined, exact: string | undefined;
    for (const tag of definitions) {
        if (!assigned.has(tag.id)) continue;
        const text = tag.name.toLowerCase();
        if (text === query) { exact = tag.id; break; }
        if (!prefix && text.startsWith(query)) prefix = tag.id;
        if (!substring && text.includes(query)) substring = tag.id;
    }
    const id = exact ?? prefix ?? substring;
    if (!id) return [];
    const available = new Set(avatars);
    return Object.keys(map).filter(key => available.has(key) && map[key].includes(id));
}

/** Each settings read owns its arrays; only the definitions need projecting. */
export function readSourceTagCatalog(session: HeadlessSession, field: 'tags' | 'tagMap') {
    const { definitions, map } = checkedCatalog(readSettings(session.directories));
    if (field === 'tagMap') return map;
    return definitions.map(tag => {
        const result: Tag = { id: tag.id, name: tag.name };
        for (const key of ['folder_type', 'filter_state', 'color', 'color2', 'class', 'icon', 'title']) {
            if (typeof tag[key] === 'string') result[key] = tag[key];
        }
        if (tag.sort_order !== undefined) result.sort_order = tag.sort_order;
        if (Number.isFinite(tag.create_date)) result.create_date = tag.create_date;
        if (typeof tag.is_hidden_on_character_card === 'boolean') result.is_hidden_on_character_card = tag.is_hidden_on_character_card;
        return result;
    });
}

export type NativeTagSnapshot = {
    host: NativeHelperHost;
    session: HeadlessSession;
    entity: TagEntity;
    settings: Record<string, any>;
    catalog: TagCatalog;
    assertActive(): void;
};

/** A private native snapshot, never an account-data response. */
export async function inspectNativeTagSettings(host: NativeHelperHost, name: string | undefined): Promise<NativeTagSnapshot | undefined> {
    host.assertActive();
    const session = host.session(), selection = { ...host.selection() }, handle = session.handle, root = session.directories.root;
    const assertActive = () => {
        host.assertActive();
        const current = host.selection();
        if (host.session() !== session || session.handle !== handle || session.directories.root !== root
            || current.characterId !== selection.characterId || current.groupId !== selection.groupId
            || current.chatId !== selection.chatId || current.presetName !== selection.presetName) conflict();
    };
    const guardedHost = { ...host, assertActive };
    const entity = await tagEntity(guardedHost, name);
    assertActive();
    if (!entity?.key) return undefined;
    const settings = strictSettings(session);
    return { host: guardedHost, session, entity, settings, catalog: checkedCatalog(settings), assertActive };
}

/** Publish exactly one inspected tag transaction; unrelated settings retain their latest values. */
export async function commitNativeTagSettings(snapshot: NativeTagSnapshot, name: string | undefined, transform: (settings: Record<string, any>) => void, checkSettings?: (settings: Record<string, any>) => void): Promise<void> {
    const { host, session, entity, settings, assertActive } = snapshot;
    const revision = tagRevision(settings);
    const encode = (value: Record<string, any>) => {
        checkSettings?.(value);
        transform(value);
        checkedCatalog(value);
        const encoded = JSON.stringify(value, null, 4);
        if (Buffer.byteLength(encoded, 'utf8') > MAX_SETTINGS_BYTES) storage();
        return encoded;
    };
    assertActive();
    encode({ ...settings });
    await host.flushSettings?.();
    assertActive();
    const current = await tagEntity(host, name);
    assertActive();
    if (!current || current.kind !== entity.kind || current.id !== entity.id || current.key !== entity.key || current.revision !== entity.revision) conflict();
    const targetFile = entity.kind === 'character' ? path.join(session.directories.characters, entity.key) : path.join(session.directories.groups, `${entity.id}.json`);
    const target = readBoundedFile(targetFile, entity.kind === 'character' ? 4 * 1024 * 1024 : 512 * 1024, storage);
    if (!target || crypto.createHash('sha256').update(target).digest('hex') !== entity.revision) conflict();
    const latest = strictSettings(session);
    checkedCatalog(latest);
    if (tagRevision(latest) !== revision) conflict();
    const encoded = encode(latest);
    assertActive();
    const publish = () => {
        try {
            if (globalThis.DATA_ROOT) acquireGenerationOwner(globalThis.DATA_ROOT);
            writeFileAtomicSync(path.join(session.directories.root, SETTINGS_FILE), encoded, 'utf8');
        } catch { throw new ApiError(500, 'storage', 'Tag settings could not be saved. Inspect stored state before retrying.'); }
    };
    if (host.publishNativeEffect) host.publishNativeEffect(publish);
    else publish();
}

/** Fixed tag assignment mutation shared by native callbacks and the managed browser operation. */
export async function mutateNativeSlashTag(host: NativeHelperHost, action: 'add' | 'remove', name: string | undefined, tagName: string): Promise<string> {
    host.assertActive();
    if (action !== 'add' && action !== 'remove') throw Error('Invalid tag action.');
    if (name !== undefined && typeof name !== 'string') throw Error('name must be text.');
    if (typeof tagName !== 'string' || tagName.length > 65_536) throw Error('Tag name must be bounded text.');
    const snapshot = await inspectNativeTagSettings(host, name);
    if (!snapshot) {
        host.diagnostic(`Character ${name} not found.`);
        return 'false';
    }
    if (!tagName) {
        host.diagnostic('Tag name must be provided.');
        return 'false';
    }
    const { entity, catalog: { definitions, map } } = snapshot;
    const normalized = normalizeTagName(tagName);
    const existing = definitions.find(tag => normalizeTagName(tag.name) === normalized);
    const assigned = own(map, entity.key) ? map[entity.key] : [];
    if (action === 'remove' && !existing) {
        host.diagnostic(`Tag ${tagName} not found.`);
        return 'false';
    }
    const index = existing ? assigned.indexOf(existing.id) : -1;
    if (action === 'add' ? index !== -1 : index === -1) return 'false';
    let created: Tag | undefined;
    if (!existing) {
        let sortOrder = 0;
        // Legacy tags can omit sort_order. Never persist the source NaN/JSON-null result.
        for (const tag of definitions) if (tag.sort_order !== undefined) sortOrder = Math.max(sortOrder, tag.sort_order);
        created = { id: crypto.randomUUID(), name: tagName, folder_type: 'NONE', filter_state: 'UNDEFINED', sort_order: sortOrder + 1,
            is_hidden_on_character_card: false, color: '', color2: '', create_date: Date.now() };
    }
    const tag = existing ?? created!;
    const nextAssignments = action === 'add' ? [...new Set([...assigned, tag.id])] : [...assigned.slice(0, index), ...assigned.slice(index + 1)];
    await commitNativeTagSettings(snapshot, name, settings => {
        if (created) settings.tags = [...definitions, created];
        // Object spread defines own data properties even for __proto__, constructor and toString keys.
        settings.tag_map = { ...(settings.tag_map ?? {}), [entity.key]: nextAssignments };
    });
    return 'true';
}
