import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { read as readCard } from '../character-card-parser.js';
import { z } from 'zod';
import { ApiError, requireSafeId } from './contract.js';
import { assertCharacterIdle, assertChatIdle } from './generation-store.js';
import { getGroupSync, readGroupConversation } from './group-management.js';
import { persistMacroEffects } from './macros.js';
import { listExtensions, runNativeText } from './prompt.js';
import { listCharactersSync, normalizeCharacterData, readSettings, writeChat, type HeadlessSession } from './session.js';
import { event_types } from './extension-runtime/events.js';
import type { HelperSelection } from './tavern-helper-runtime-types.js';
import { publicConfiguration } from './redaction.js';

type JsonObject = Record<string, unknown>;
type HookEffects = { before: { metadata: JsonObject; globals: JsonObject }; after: { metadata: JsonObject; globals: JsonObject }; metadataSaved?: boolean };
export type StagedHook = {
    metadata: JsonObject; globals: JsonObject; messages: readonly JsonObject[]; greeting?: JsonObject;
    stageMacroEffects(effects: { localDirty: boolean; globalDirty: boolean; metadata: JsonObject; globals: JsonObject }): void;
};
export type Options = { assertActive(): void; liveGreetings?: boolean; emit?: (event: string, args: unknown[], staged?: StagedHook) => Promise<void | HookEffects> };
export type Reload = { groupId: string; chatId: string; chatRevision: string; messages: JsonObject[]; metadata: JsonObject; created: boolean };
const hash = (value: unknown) => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const object = (value: unknown): value is JsonObject => !!value && typeof value === 'object' && !Array.isArray(value);
const statKeys = ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'] as const;
const MAX_CATALOG_CARDS = 512, MAX_CATALOG_BYTES = 32 * 1024 * 1024, MAX_CATALOG_INPUT_BYTES = 16 * 1024 * 1024;
const nativeResult = z.object({ text: z.string(), macroEffects: z.object({ localDirty: z.boolean(), globalDirty: z.boolean(),
    metadata: z.record(z.string(), z.unknown()), globals: z.record(z.string(), z.unknown()) }) });
const characterSchema = z.object({ name: z.string(), avatar: z.string(), first_mes: z.string(),
    data: z.object({ alternate_greetings: z.array(z.string()).optional() }).passthrough() }).passthrough();
type CatalogSnapshot = { characters: z.infer<typeof characterSchema>[]; check(): void };
const hookState = z.object({ metadata: z.record(z.string(), z.unknown()), globals: z.record(z.string(), z.unknown()) });
const hookEffects = z.object({ before: hookState, after: hookState, metadataSaved: z.boolean().optional() });
function conflict(): never { throw new ApiError(409, 'conflict', 'The owner, Persona, selected group conversation, character catalog, settings or transcript changed during group reload. Inspect it again before another attempt.'); }
function storage(): never { throw new ApiError(422, 'storage', 'Source group reload storage is invalid or unsafe.'); }

/** Pin both bytes and file identity, rejecting linked ancestors before opening. */
function resource(root: string, file: string, max: number, optional = false) {
    const relative = path.relative(path.resolve(root), path.resolve(file));
    if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) storage();
    let descriptor: number | undefined;
    try {
        let directory = root;
        for (const part of ['.', ...relative.split(path.sep).slice(0, -1)]) {
            directory = path.join(directory, part);
            const stat = fs.lstatSync(directory);
            if (stat.isSymbolicLink() || !stat.isDirectory()) storage();
        }
        let entry: fs.BigIntStats;
        try { entry = fs.lstatSync(file, { bigint: true }); } catch (error) { if (optional && object(error) && error.code === 'ENOENT') return null; throw error; }
        if (entry.isSymbolicLink() || !entry.isFile() || entry.size > BigInt(max)) storage();
        descriptor = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
        const before = fs.fstatSync(descriptor, { bigint: true });
        if (!before.isFile() || before.size > BigInt(max)) storage();
        const buffer = Buffer.alloc(Number(before.size) + 1);
        let length = 0;
        while (length < buffer.length) {
            const count = fs.readSync(descriptor, buffer, length, buffer.length - length, null);
            if (!count) break;
            length += count;
        }
        const after = fs.fstatSync(descriptor, { bigint: true }), current = fs.lstatSync(file, { bigint: true });
        if (current.isSymbolicLink() || length !== Number(before.size) || statKeys.some(key =>
            entry[key] !== before[key] || before[key] !== after[key] || after[key] !== current[key])) conflict();
        const bytes = buffer.subarray(0, length);
        return { bytes, identity: hash([statKeys.map(key => String(current[key])), crypto.createHash('sha256').update(bytes).digest('hex')]) };
    } catch (error) {
        if (error instanceof ApiError) throw error;
        return storage();
    } finally { if (descriptor !== undefined) fs.closeSync(descriptor); }
}

/** Share the source order (readdir, filtered by suffix) with the managed catalogs. */
function catalogInventory(session: HeadlessSession, kind: 'characters' | 'groups' = 'characters') {
    const root = path.resolve(session.directories.root), directory = path.resolve(session.directories[kind]);
    const cards = kind === 'characters', suffix = cards ? '.png' : '.json';
    const relative = path.relative(root, directory);
    if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) storage();
    try {
        let current = root;
        const chain = ['.', ...relative.split(path.sep)].map(part => {
            current = path.join(current, part);
            const stat = fs.lstatSync(current, { bigint: true });
            if (stat.isSymbolicLink() || !stat.isDirectory()) storage();
            return current === directory ? statKeys.map(key => String(stat[key])) : [String(stat.dev), String(stat.ino)];
        });
        const names = fs.readdirSync(directory).filter(name => name.endsWith(suffix));
        if (names.length > MAX_CATALOG_CARDS) storage();
        let bytes = 0;
        const files = names.map(avatar => {
            requireSafeId(avatar.slice(0, -suffix.length), cards ? 'characterId' : 'groupId');
            const file = path.join(directory, avatar), stat = fs.lstatSync(file, { bigint: true });
            if (stat.isSymbolicLink() || !stat.isFile() || stat.size > BigInt(cards ? 4 * 1024 * 1024 : 512 * 1024)) storage();
            bytes += Number(stat.size);
            if (bytes > MAX_CATALOG_BYTES) storage();
            return { avatar, file, version: statKeys.map(key => String(stat[key])) };
        });
        return { files, identity: hash([chain, files]) };
    } catch (error) { if (error instanceof ApiError) throw error; return storage(); }
}

/** Enumerate managed filenames without requiring unrelated cards to decode. */
export function sourceCharacterAvatars(session: HeadlessSession) {
    return catalogInventory(session).files.map(entry => entry.avatar);
}

/** Script getters are observations, not reloads: no generation fence or retained card bytes. */
export function readSourceCatalog(session: HeadlessSession, selection: HelperSelection, kind: 'characters' | 'groups') {
    return readCatalogEntries(session, selection, kind);
}

/** Native catalogs are eager. Check the requested full records without decoding unrelated PNGs. */
export function loadSourceCards(session: HeadlessSession, target: { characterId: string | number } | { groupId: string | number } | { avatar: string }) {
    if ('avatar' in target) {
        readCatalogEntries(session, {}, 'characters', name => name === target.avatar);
        return;
    }
    if ('characterId' in target) {
        const index = Number(target.characterId);
        if (!Number.isSafeInteger(index) || index < 0 || String(index) !== String(target.characterId)) return;
        readCatalogEntries(session, {}, 'characters', (_, position) => position === index);
        return;
    }
    const { groupId } = target;
    // Source groups.find uses loose equality: only numeric callers coerce catalog IDs.
    const [group] = readCatalogEntries(session, {}, 'groups', name => {
        const id = name.slice(0, -5);
        return typeof groupId === 'number' ? Number(id) === groupId : id === groupId;
    });
    if (!group?.members?.length) return;
    const members = new Set<string>(group.members);
    readCatalogEntries(session, {}, 'characters', avatar => members.has(avatar));
}

function readCatalogEntries(session: HeadlessSession, selection: HelperSelection, kind: 'characters' | 'groups',
    include?: (filename: string, index: number) => boolean) {
    const inventory = catalogInventory(session, kind);
    let size = 0;
    const files = include ? [] : inventory.files;
    if (include) {
        for (const [index, item] of inventory.files.entries()) {
            if (!include(item.avatar, index)) continue;
            files.push(item);
            if (kind === 'groups') break;
        }
    }
    const result = files.map(({ avatar: filename, file }) => {
        let entry: Record<string, any>;
        if (kind === 'characters') {
            const id = filename.slice(0, -4);
            const card = resource(session.directories.root, file, 4 * 1024 * 1024)!;
            let raw: unknown;
            try { raw = JSON.parse(readCard(card.bytes)); } catch { storage(); }
            if (!object(raw)) storage();
            const data = normalizeCharacterData(raw);
            entry = { ...data, data, name: data.name || id, avatar: filename };
            if (id === selection.characterId && selection.chatId) entry.chat = selection.chatId;
        } else {
            const id = filename.slice(0, -5);
            const descriptor = resource(session.directories.root, file, 512 * 1024)!;
            const { group, revision } = getGroupSync(session, id);
            if (crypto.createHash('sha256').update(descriptor.bytes).digest('hex') !== revision) conflict();
            entry = { ...group, id };
            if (id === selection.groupId && selection.chatId) entry.chat_id = selection.chatId;
        }
        const copy = publicConfiguration(entry);
        size += Buffer.byteLength(JSON.stringify(copy));
        if (size > MAX_CATALOG_INPUT_BYTES) throw new ApiError(413, 'validation', 'Source catalog exceeds its aggregate input limit.');
        return copy;
    });
    if (catalogInventory(session, kind).identity !== inventory.identity) conflict();
    return result;
}

function catalogSnapshot(session: HeadlessSession) {
    const inventory = catalogInventory(session);
    const snapshots = new Map(inventory.files.map(({ avatar, file }) => [avatar, resource(session.directories.root, file, 4 * 1024 * 1024)!]));
    const identities = new Map<string, string>();
    // The managed catalog deliberately skips unreadable cards. Reload cannot:
    // an omitted earlier name collision would change source first-match lookup.
    const catalog = listCharactersSync(session);
    if (catalog.length !== inventory.files.length || catalog.some(card => !snapshots.has(card.avatar))) storage();
    const characters = catalog.map(card => {
        const snapshot = snapshots.get(card.avatar)!;
        identities.set(card.avatar, snapshot.identity);
        if (crypto.createHash('sha256').update(snapshot.bytes).digest('hex') !== card.revision) conflict();
        let raw: unknown;
        try { raw = JSON.parse(readCard(snapshot.bytes)); } catch { storage(); }
        if (!object(raw)) storage();
        const data = normalizeCharacterData(raw);
        return publicConfiguration(characterSchema.parse({ ...data, name: String(data.name || raw.name || card.id), avatar: card.avatar, data }));
    });
    snapshots.clear();
    const check = () => {
        if (catalogInventory(session).identity !== inventory.identity) conflict();
        for (const { avatar, file } of inventory.files) {
            assertCharacterIdle(session.handle, avatar.slice(0, -4), session.directories);
            if (resource(session.directories.root, file, 4 * 1024 * 1024)!.identity !== identities.get(avatar)) conflict();
        }
        let bytes = 0;
        for (const character of characters) {
            bytes += Buffer.byteLength(JSON.stringify(character));
            if (bytes > MAX_CATALOG_INPUT_BYTES) throw new ApiError(413, 'validation', 'Source group character catalog exceeds its aggregate input limit.');
        }
    };
    check();
    return { characters, check };
}
function settingsSnapshot(session: HeadlessSession) {
    const file = path.join(session.directories.root, 'settings.json');
    const before = resource(session.directories.root, file, 16 * 1024 * 1024)!;
    try {
        const stored: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(before.bytes));
        if (!object(stored) || ['power_user', 'oai_settings', 'extension_settings'].some(key => stored[key] !== undefined && !object(stored[key]))) storage();
    } catch { storage(); }
    const settings = readSettings(session.directories);
    if (resource(session.directories.root, file, 16 * 1024 * 1024)!.identity !== before.identity) conflict();
    return settings;
}
function settingsIdentity(settings: JsonObject) {
    const extensions = object(settings.extension_settings) ? settings.extension_settings : {};
    const variables = object(extensions.variables) ? extensions.variables : {};
    return hash({ ...settings, extension_settings: { ...extensions, variables: { ...variables, global: undefined } } });
}

/** Apply only keys that an acknowledged hook actually changed, retaining staged effects. */
function mergeHookMap(staged: JsonObject, before: JsonObject, after: JsonObject, visible = staged) {
    const merged = { ...staged };
    // A hook can delete a staged-only key or reset it to its durable value.
    // The staged view identifies touched keys; only the checked disk receipt supplies values.
    const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
    if (visible !== staged) {
        for (const key of Object.keys(staged)) keys.add(key);
        for (const key of Object.keys(visible)) keys.add(key);
    }
    for (const key of keys) {
        if (Object.hasOwn(before, key) === Object.hasOwn(after, key) && isDeepStrictEqual(before[key], after[key])
            && (visible === staged || Object.hasOwn(staged, key) === Object.hasOwn(visible, key) && isDeepStrictEqual(staged[key], visible[key]))) continue;
        if (Object.hasOwn(after, key)) Object.defineProperty(merged, key, { value: after[key], enumerable: true, writable: true, configurable: true });
        else delete merged[key];
    }
    return merged;
}

/** Source getGroupChat(reload): reload precisely the approved attachment, never group.chat_id. */
export async function reloadSourceGroupConversation(session: HeadlessSession, selection: HelperSelection, options: Options): Promise<Reload> {
    if (selection.characterId !== undefined) throw new ApiError(422, 'validation', 'Source group reload requires a selected group conversation, not a character.');
    const groupId = requireSafeId(selection.groupId, 'groupId'), chatId = requireSafeId(selection.chatId, 'chatId');
    const scope = () => hash([session.handle, session.directories, session.characterAvatar, session.userName, session.settings, session.extensionSettings, selection]);
    const owner = scope();
    const active = () => { options.assertActive(); if (scope() !== owner) conflict(); };
    const idle = () => {
        assertCharacterIdle(session.handle, groupId, session.directories, 'group');
        // Group chat admissions are shared across descriptors that attach the same file.
        assertChatIdle(session.handle, groupId, chatId, session.directories, 'group');
    };
    active(); idle();
    const groupFile = path.join(session.directories.groups, `${groupId}.json`);
    const groupResource = resource(session.directories.root, groupFile, 512 * 1024)!;
    const group = getGroupSync(session, groupId);
    if (!group.group.chats.includes(chatId)) throw new ApiError(404, 'not_found', 'Group chat is not attached to this group.');
    if (resource(session.directories.root, groupFile, 512 * 1024)!.identity !== groupResource.identity) conflict();
    const file = path.join(session.directories.groupChats, `${chatId}.jsonl`);
    const initialTranscript = resource(session.directories.root, file, 8 * 1024 * 1024, true);
    const snapshot = initialTranscript ? readGroupConversation(session, groupId, chatId).snapshot : {
        revision: crypto.createHash('sha256').update('').digest('hex'), headerPresent: false,
        chatMetadata: {} as JsonObject, messages: [] as JsonObject[], header: null,
    };
    let transcriptIdentity = initialTranscript?.identity ?? null;
    const settings = settingsSnapshot(session), settingsRevision = settingsIdentity(settings);
    const originalGlobals = hash(settings.extension_settings?.variables?.global ?? {});
    let expectedGlobals = originalGlobals;
    const memberFiles = [...new Set<string>(group.group.members)].map(avatar => {
        if (!avatar.endsWith('.png')) throw new ApiError(422, 'unsupported', 'Group member avatar format is not supported.');
        const file = path.join(session.directories.characters, avatar);
        return { file, avatar, identity: resource(session.directories.root, file, 4 * 1024 * 1024, true)?.identity ?? null };
    });
    let catalog: CatalogSnapshot | undefined;
    const check = () => {
        active(); idle();
        for (const member of memberFiles) {
            assertCharacterIdle(session.handle, member.avatar.slice(0, -4), session.directories);
            if ((resource(session.directories.root, member.file, 4 * 1024 * 1024, true)?.identity ?? null) !== member.identity) conflict();
        }
        catalog?.check();
        const latestSettings = settingsSnapshot(session);
        if (settingsIdentity(latestSettings) !== settingsRevision || hash(latestSettings.extension_settings?.variables?.global ?? {}) !== expectedGlobals
            || resource(session.directories.root, groupFile, 512 * 1024)!.identity !== groupResource.identity
            || (resource(session.directories.root, file, 8 * 1024 * 1024, true)?.identity ?? null) !== transcriptIdentity) conflict();
    };
    check();
    const metadata: JsonObject = { ...snapshot.chatMetadata };
    if (!metadata.integrity) metadata.integrity = crypto.randomUUID();
    // Freshness is measured BEFORE shifting a header. Header-only files are not
    // fresh, and neither they nor historical headerless files get rewritten.
    const created = !metadata.tainted && !snapshot.headerPresent && snapshot.messages.length === 0;
    if (!created) return { groupId, chatId, chatRevision: snapshot.revision, messages: snapshot.messages, metadata, created: false };

    catalog = catalogSnapshot(session);
    // Hooks share the entire live source catalog, in managed catalog order.
    // Resolve later members against mutated avatar/name, never an initial map.
    const { characters } = catalog;
    check();
    const messages: JsonObject[] = [];
    const header = { user_name: 'unused', character_name: 'unused', chat_metadata: metadata };
    let workingMetadata = metadata, globals: JsonObject = settings.extension_settings?.variables?.global ?? {};
    let diskMetadata: JsonObject = snapshot.chatMetadata, diskGlobals = globals;
    let globalDirty = false, publicationAttempted = false;
    const extensions = listExtensions({ ...session, extensionSettings: settings.extension_settings ?? {} });
    const emit = async (event: string, args: unknown[], greeting?: JsonObject) => {
        publicationAttempted = true;
        const staged: StagedHook = {
            metadata: workingMetadata, globals, messages, ...(greeting ? { greeting } : {}),
            // Native macro calls share the greeting's pending state, not the browser's
            // independently acknowledged durable variable edits.
            stageMacroEffects(effects) {
                if (effects.localDirty) workingMetadata = staged.metadata = effects.metadata;
                if (effects.globalDirty) {
                    globals = staged.globals = effects.globals;
                    globalDirty = true;
                }
            },
        };
        const acknowledged = await options.emit!(event, args, staged);
        active();
        if (acknowledged) {
            const receipt = hookEffects.parse(acknowledged);
            if (!isDeepStrictEqual(receipt.before.metadata, diskMetadata) || !isDeepStrictEqual(receipt.before.globals, diskGlobals)) conflict();
            const { variables: beforeVariables, ...beforeOther } = receipt.before.metadata;
            const { variables: afterVariables, ...afterOther } = receipt.after.metadata;
            if (!isDeepStrictEqual(beforeOther, afterOther) || (beforeVariables !== undefined && !object(beforeVariables))
                || (afterVariables !== undefined && !object(afterVariables))) conflict();
            if (!receipt.metadataSaved && !isDeepStrictEqual(receipt.before.metadata, receipt.after.metadata)) conflict();
            if (receipt.metadataSaved) {
                const expectedRows = [{ ...(snapshot.header ?? { chat_metadata: {} }), chat_metadata: receipt.after.metadata }, ...snapshot.messages];
                const expected = Buffer.from(expectedRows.map(row => JSON.stringify(row)).join('\n'));
                const saved = resource(session.directories.root, file, 8 * 1024 * 1024)!;
                if (!saved.bytes.equals(expected)) conflict();
                transcriptIdentity = saved.identity;
                const local = object(workingMetadata.variables) ? workingMetadata.variables : {};
                if (staged.metadata !== workingMetadata || !isDeepStrictEqual(beforeVariables, afterVariables)) workingMetadata = { ...workingMetadata,
                    variables: mergeHookMap(local, object(beforeVariables) ? beforeVariables : {}, object(afterVariables) ? afterVariables : {},
                        object(staged.metadata.variables) ? staged.metadata.variables : local) };
            }
            globals = mergeHookMap(globals, receipt.before.globals, receipt.after.globals, staged.globals);
            diskMetadata = receipt.after.metadata;
            diskGlobals = receipt.after.globals;
            expectedGlobals = hash(diskGlobals);
        }
        check();
    };
    try {
        for (const member of group.group.members) {
            const characterIndex = characters.findIndex(character => character.avatar === member || character.name === member);
            if (characterIndex < 0) continue;
            const character = characters[characterIndex]!;
            let messageText = character.first_mes;
            if (Array.isArray(character.data?.alternate_greetings)) {
                const greetings = [character.first_mes, ...character.data.alternate_greetings].filter(Boolean);
                messageText = greetings[Math.floor(Math.random() * greetings.length)];
            }
            const eventArgs = { input: messageText, output: '', character };
            if (options.emit) await emit(event_types.CHARACTER_FIRST_MESSAGE_SELECTED, [eventArgs]);
            if (eventArgs.output) messageText = eventArgs.output;
            const extra = { gen_id: Date.now() * Math.random() * 1000000 };
            const message: JsonObject = { is_user: false, is_system: false, name: character.name,
                send_date: new Date().toISOString(), original_avatar: character.avatar,
                extra, mes: '',
                force_avatar: character.avatar != 'none' ? `/thumbnail?type=avatar&file=${encodeURIComponent(character.avatar)}` : 'img/ai4.png' };
            if (messageText) {
                const workingSettings = { ...settings, extension_settings: { ...settings.extension_settings,
                    variables: { ...settings.extension_settings?.variables, global: globals } } };
                // Macro-only mode deliberately does not apply greeting/output regex.
                const result = nativeResult.parse(await runNativeText({ ...session, directories: {}, settings: workingSettings,
                    extensionSettings: workingSettings.extension_settings ?? {}, userName: String(settings.username || 'User') },
                character, [{ ...header, chat_metadata: workingMetadata }, ...messages], { mode: 'macro', text: messageText.trim(), type: '',
                    characterId: member.slice(0, -4), chatId, characterOverride: character.name, extensions,
                    groupContext: { group: { ...group.group, id: groupId }, characters, characterIndex, characterName: character.name } }));
                check();
                message.mes = result.text;
                workingMetadata = result.macroEffects.metadata;
                globals = result.macroEffects.globals;
                globalDirty ||= result.macroEffects.globalDirty;
            }
            if (!message.mes) continue;
            const index = messages.push(message) - 1;
            if (options.emit && options.liveGreetings) {
                const greeting = publicConfiguration(message);
                await emit(event_types.MESSAGE_RECEIVED, [index, 'first_message'], greeting);
                await emit(event_types.CHARACTER_MESSAGE_RENDERED, [index, 'first_message'], greeting);
            }
        }
        check();
        const rows = [{ ...header, chat_metadata: workingMetadata }, ...messages];
        let bytes = -1;
        for (const row of rows) {
            bytes += Buffer.byteLength(JSON.stringify(row)) + 1;
            if (bytes > 8 * 1024 * 1024) throw new ApiError(413, 'validation', 'Source group greetings exceed the transcript size limit.');
        }
        if (globalDirty) publicationAttempted = true;
        persistMacroEffects(session, null, rows, { localDirty: false, globalDirty, metadata: workingMetadata, globals, originalGlobalDigest: expectedGlobals });
        if (globalDirty) expectedGlobals = hash(globals);
        check();
        publicationAttempted = true;
        writeChat(file, rows);
        // Accept only the bytes just published, not a concurrent replacement.
        const published = resource(session.directories.root, file, 8 * 1024 * 1024)!;
        const expectedRevision = crypto.createHash('sha256').update(rows.map(row => JSON.stringify(row)).join('\n')).digest('hex');
        const chatRevision = crypto.createHash('sha256').update(published.bytes).digest('hex');
        if (chatRevision !== expectedRevision) conflict();
        transcriptIdentity = published.identity;
        check();
        return { groupId, chatId, chatRevision, messages, metadata: workingMetadata, created: true };
    } catch (error) {
        if (!publicationAttempted) throw error;
        throw new ApiError(409, 'unknown', 'Source group reload may be partially applied, including first-message hooks or global variables. Inspect the group conversation, Persona and variables. Do not automatically retry.', { details: { groupId, chatId } });
    }
}
