import _ from 'lodash';
import { ApiError } from './contract.js';
import { listCharacters, readSettings } from './session.js';
import type { NativeHelperHost } from './tavern-helper-host-types.js';
import { getWorldBook, saveWorldBook } from './world-info-management.js';
import { newWorldInfoEntryDefinition, newWorldInfoEntryTemplate } from './world-info-runtime/compat/engine.js';
import { event_types } from './extension-runtime/events.js';

type Data = Record<string, any>;
type Book = ReturnType<typeof getWorldBook>;
const definitions = newWorldInfoEntryDefinition as Record<string, { default: unknown; arrayFilter?: (value: string) => boolean }>;
const trueBoolean = (value: string) => ['on', 'true', '1'].includes(value.trim().toLowerCase());
// Fixed source mappings only; field arguments never become object paths.
const originalKeys: Record<string, string> = {
    displayIndex: 'extensions.display_index', excludeRecursion: 'extensions.exclude_recursion', preventRecursion: 'extensions.prevent_recursion',
    delayUntilRecursion: 'extensions.delay_until_recursion', selectiveLogic: 'selectiveLogic', comment: 'comment', constant: 'constant',
    order: 'insertion_order', depth: 'extensions.depth', probability: 'extensions.probability', position: 'extensions.position', role: 'extensions.role',
    content: 'content', enabled: 'enabled', key: 'keys', keysecondary: 'secondary_keys', selective: 'selective',
    matchWholeWords: 'extensions.match_whole_words', useGroupScoring: 'extensions.use_group_scoring', caseSensitive: 'extensions.case_sensitive',
    matchPersonaDescription: 'extensions.match_persona_description', matchCharacterDescription: 'extensions.match_character_description',
    matchCharacterPersonality: 'extensions.match_character_personality', matchCharacterDepthPrompt: 'extensions.match_character_depth_prompt',
    matchScenario: 'extensions.match_scenario', matchCreatorNotes: 'extensions.match_creator_notes', scanDepth: 'extensions.scan_depth',
    automationId: 'extensions.automation_id', vectorized: 'extensions.vectorized', groupOverride: 'extensions.group_override', groupWeight: 'extensions.group_weight',
    sticky: 'extensions.sticky', cooldown: 'extensions.cooldown', delay: 'extensions.delay', triggers: 'extensions.triggers', ignoreBudget: 'extensions.ignore_budget',
};
function stringArray(value: string): string[] {
    try {
        const parsed: unknown = JSON.parse(value);
        if (Array.isArray(parsed)) return parsed.map(String);
    } catch { /* Source comma-list fallback. */ }
    return value.split(',').map(item => item.trim()).filter(Boolean);
}
function readBook(host: NativeHelperHost, file: unknown): Book | undefined {
    host.assertActive();
    if (typeof file !== 'string' || !file) { host.diagnostic('A valid World Info file name is required.'); return; }
    try { return getWorldBook(host.session(), file); }
    catch (error) {
        if (!(error instanceof ApiError) || error.status !== 404) throw error;
        host.diagnostic('A valid World Info file name is required.');
        return;
    }
}
function updateOriginal(book: Data, uid: string, key: string, value: unknown): void {
    if (!Array.isArray(book.originalData?.entries)) return;
    // The source compares the command's string UID without numeric coercion.
    const entry = book.originalData.entries.find((item: any) => item && item.uid === uid);
    if (entry) _.set(entry, key, value);
}
function characterFilter(entry: Data): Data {
    if (!entry.characterFilter) entry.characterFilter = { isExclude: false, names: [], tags: [] };
    if (typeof entry.characterFilter !== 'object' || Array.isArray(entry.characterFilter)) throw new ApiError(422, 'storage', 'World Info character filter is invalid.');
    return entry.characterFilter;
}
async function publish(host: NativeHelperHost, current: Book): Promise<void> {
    host.assertActive();
    saveWorldBook(host.session(), current.name, { expectedRevision: current.revision, book: current.book });
    await host.emit(event_types.WORLDINFO_UPDATED, [current.name, current.book]);
    host.assertActive();
}

export async function createNativeSlashWorldbookEntry(host: NativeHelperHost, file: unknown, key: unknown, content: string): Promise<string> {
    const current = readBook(host, file);
    if (!current) return '';
    if (key !== undefined && typeof key !== 'string') throw new ApiError(400, 'validation', 'World Info entry key must be text.');
    let uid = 0;
    while (uid < 1_000_000 && uid in current.book.entries) uid++;
    if (uid === 1_000_000) throw new ApiError(409, 'conflict', 'No World Info entry UID is available.');
    const entry: Data = { uid, ...structuredClone(newWorldInfoEntryTemplate) };
    if (typeof key === 'string' && key) { entry.key.push(key); entry.addMemo = true; entry.comment = key; }
    if (content) entry.content = content;
    current.book.entries[uid] = entry;
    await publish(host, current);
    return String(uid);
}

export async function setNativeSlashWorldbookEntryField(host: NativeHelperHost, file: unknown, uid: unknown, fieldValue: unknown, value: string | undefined): Promise<string> {
    if (value === undefined) { host.diagnostic('A World Info entry value is required.'); return ''; }
    const current = readBook(host, file);
    if (!current) return '';
    if (typeof uid !== 'string' || !Object.hasOwn(current.book.entries, uid)) { host.diagnostic('A valid World Info entry UID is required.'); return ''; }
    const field = String(fieldValue || 'content');
    if (!Object.hasOwn(definitions, field)) { host.diagnostic('A valid World Info entry field is required.'); return ''; }
    const entry = current.book.entries[uid] as Data;
    if (!Object.hasOwn(entry, field)) entry[field] = structuredClone(definitions[field].default);
    value = value.replace(/\\([{}|])/g, '$1');
    switch (field) {
        case 'characterFilterNames': {
            const names = stringArray(value);
            const characters = await listCharacters(host.session());
            host.assertActive();
            const selected = host.selection().characterId;
            characterFilter(entry).names = [...new Set(names.map(name => {
                const found = (name ? characters.find(item => item.avatar === name || !name.endsWith('.png') && item.avatar === `${name}.png`) : undefined)
                    ?? characters.find(item => !name || item.name.localeCompare(name, undefined, { sensitivity: 'base' }) === 0)
                    ?? characters.find(item => item.id === selected);
                return found?.avatar.replace(/\.[^/.]+$/, '');
            }).filter(Boolean))];
            updateOriginal(current.book, uid, 'character_filter', entry.characterFilter);
            break;
        }
        case 'characterFilterTags': {
            const names = stringArray(value);
            const tags = (readSettings(host.session().directories).tags ?? []) as Array<{ id: unknown; name: string }>;
            characterFilter(entry).tags = tags.filter(tag => names.includes(tag.name)).map(tag => tag.id);
            updateOriginal(current.book, uid, 'character_filter', entry.characterFilter);
            break;
        }
        case 'characterFilterExclude':
            characterFilter(entry).isExclude = trueBoolean(value);
            updateOriginal(current.book, uid, 'character_filter', entry.characterFilter);
            break;
        default:
            if (Array.isArray(entry[field])) {
                const values = stringArray(value);
                const filter = definitions[field].arrayFilter;
                entry[field] = filter ? values.filter(filter) : values;
            } else if (typeof entry[field] === 'boolean') entry[field] = trueBoolean(value);
            else if (typeof entry[field] === 'number') entry[field] = Number(value);
            else entry[field] = value;
            if (Object.hasOwn(originalKeys, field)) updateOriginal(current.book, uid, originalKeys[field], entry[field]);
    }
    await publish(host, current);
    return '';
}
