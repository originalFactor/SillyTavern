import crypto from 'node:crypto';
import extractPngChunks from 'png-chunks-extract';
import { ApiError, requireObject, requireSafeId } from './contract.js';
import { listCharactersSync, listChats, readCharacterSync, writeSettings, type HeadlessSession } from './session.js';
import { readCharacterChatSnapshot } from './chat-snapshot.js';
import { getGroupSync, readGroupConversation } from './group-management.js';
import { editableSettings } from './macro-management.js';
import { deleteCharacter, duplicateCharacter, prepareCharacterSave } from './character-management.js';
import sanitize from 'sanitize-filename';
import { buildSlashCharacterCard } from './slash-character-create.js';
import { updatedSlashCharacterCard, SLASH_CHARACTER_FORM_FIELDS } from './slash-character-update.js';
import { readNativeSlashCharacterImage } from './slash-character-avatar.js';
import { avatarImage, readCharacterAvatar } from './tavern-helper-avatars.js';
import { characterFromSource, characterToSource } from './tavern-helper-resource-api.js';
import { hasCredentialValues, isCredentialField, publicConfiguration } from './redaction.js';
import {
    admitBrowserExecutionOperation, assertBrowserExecutionOwner, finishBrowserExecutionOperation,
    type BrowserExecutionOwnerIdentity, type BrowserExecutionOperationReceipt,
} from './tavern-helper-browser-owner.js';
import type { HelperSelection } from './tavern-helper-runtime-types.js';
import { syncDirectory } from './generation-journal.js';
import { importSourceCharacter } from './source-character-import.js';
import { refreshCharacterGreeting } from './persona-greeting.js';
import { validateHelperData } from './tavern-helper.js';

export const BROWSER_CHARACTER_OPERATIONS: Record<string, true> = { 'characters.read': true, 'characters.select': true, 'chats.select': true, 'characters.release': true, 'characters.commit': true, 'characters.create': true, 'characters.duplicate': true, 'characters.delete': true, 'characters.source-delete': true, 'characters.source-avatar': true, 'characters.source-create': true, 'characters.source-update': true, 'characters.import-raw': true, 'characters.source-settings': true };
const MAX_READ_BINDINGS = 128;
const MAX_RETAINED_READ_BYTES = 32 * 1024 * 1024;
const MAX_AVATAR_BYTES = 4 * 1024 * 1024;
type Data = Record<string, unknown>;
type Snapshot = { id: string; avatar: string; raw: Data; revision: string };
type ReadBinding = { snapshot: Snapshot; source: Data; scope: string; bytes: number; catalog: string };
type Host = {
    session: HeadlessSession;
    characterAt(index: number): { avatar: string; revision: string } | undefined;
    groupRevision(id: string): string | undefined;
    identity: BrowserExecutionOwnerIdentity;
    selection: HelperSelection;
    signal: AbortSignal;
    assertActive(): void;
    selectionNow(): HelperSelection;
    beforeCommit(): Promise<void>;
};

export interface BrowserCharacterService {
    dispatch(operation: string, args: Data, requestId: string): Promise<BrowserExecutionOperationReceipt>;
}

function invalid(message: string): never { throw new ApiError(400, 'validation', message); }
function boundedName(value: unknown): string {
    if (typeof value !== 'string' || !value || value.length > 512 || value.includes('\0')) invalid('A bounded character name or avatar ID is required.');
    return value;
}
function renderOption(value: unknown): 'debounced' | 'immediate' | 'none' {
    if (value === undefined) return 'debounced';
    if (value !== 'debounced' && value !== 'immediate' && value !== 'none') invalid('Unsupported source character render option.');
    return value;
}
function rejectBlobEnvelopes(value: unknown): void {
    if (!value || typeof value !== 'object') return;
    if (Object.hasOwn(value, '$browserBlob')) invalid('Browser Blob envelopes are accepted only at character.avatar.');
    for (const item of Object.values(value)) rejectBlobEnvelopes(item);
}
function sourceInput(value: unknown): { input: Data; image?: Buffer } {
    const input = { ...requireObject(value, 'Source character') };
    if (Object.keys(input).some(key => !['avatar', 'version', 'creator', 'creator_notes', 'description', 'first_messages', 'worldbook', 'extensions'].includes(key))) invalid('Unexpected source character field.');
    let image: Buffer | undefined;
    if (input.avatar !== undefined && input.avatar !== null) {
        if (typeof input.avatar === 'string') {
            // A source filename is observation-only, never an upload or a filesystem read.
            requireSafeId(input.avatar, 'Character avatar');
        } else {
            const envelope = requireObject(input.avatar, 'Character Blob avatar');
            if (Object.keys(envelope).length !== 1 || !Object.hasOwn(envelope, '$browserBlob')) throw new ApiError(422, 'unsupported', 'Character Blob avatar requires an exact browser Blob envelope.');
            const blob = requireObject(envelope.$browserBlob, 'Character Blob');
            if (Object.keys(blob).length !== 2 || blob.encoding !== 'base64' || !Object.hasOwn(blob, 'data')) invalid('Invalid browser Blob avatar envelope.');
            const data = blob.data;
            if (typeof data !== 'string' || !data.length || data.length > Math.ceil(MAX_AVATAR_BYTES / 3) * 4 || data.length % 4 !== 0 || /[^A-Za-z0-9+/=]/.test(data)) invalid('Invalid or oversized base64 character avatar.');
            image = Buffer.from(data, 'base64');
            if (image.toString('base64') !== data) invalid('Invalid base64 character avatar encoding.');
            if (image.length > MAX_AVATAR_BYTES) throw new ApiError(413, 'validation', 'Character avatar exceeds 4 MiB.');
            try {
                const chunks = extractPngChunks(image);
                if (chunks[0]?.name !== 'IHDR' || chunks[0].data.length !== 13 || !chunks.some(chunk => chunk.name === 'IDAT') || chunks.at(-1)?.name !== 'IEND') throw new Error('Invalid PNG structure');
            } catch { throw new ApiError(422, 'validation', 'Character Blob avatar must contain valid PNG/APNG bytes.'); }
        }
    }
    delete input.avatar;
    rejectBlobEnvelopes(input);
    for (const key of ['version', 'creator', 'creator_notes', 'description']) {
        if (input[key] != null && typeof input[key] !== 'string') invalid(`Character ${key} must be text or null.`);
    }
    if (input.worldbook !== undefined && input.worldbook !== null && typeof input.worldbook !== 'string') invalid('Character worldbook must be text or null.');
    if (input.first_messages != null && (!Array.isArray(input.first_messages) || input.first_messages.some(item => item != null && typeof item !== 'string'))) invalid('Character first_messages must contain text or null.');
    if (input.extensions !== undefined) requireObject(input.extensions, 'Character extensions');
    return { input, image };
}

/** New cards may copy public projections, but must never inherit another card's private leaves. */
function withoutRedactedCredentials(value: unknown): unknown {
    if (!hasCredentialValues(value)) return value;
    if (Array.isArray(value)) return value.map(withoutRedactedCredentials);
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(Object.entries(value).filter(([key, item]) => !isCredentialField(key) || item !== '[redacted]').map(([key, item]) => [key, withoutRedactedCredentials(item)]));
}
function protectedValue(value: unknown, original: unknown): unknown {
    if (!hasCredentialValues(original)) {
        const clean = withoutRedactedCredentials(value);
        if (hasCredentialValues(clean)) throw new ApiError(422, 'unsupported', 'Character credentials must remain outside the browser bridge.');
        return clean;
    }
    if (typeof original === 'string') {
        if (value !== publicConfiguration(original)) throw new ApiError(422, 'unsupported', 'Credential-bearing character URLs cannot be edited through the browser bridge.');
        return original;
    }
    if (Array.isArray(original)) {
        if (!Array.isArray(value) || value.length !== original.length) throw new ApiError(422, 'unsupported', 'Credential-bearing character arrays must preserve their private entries.');
        return value.map((item, index) => protectedValue(item, original[index]));
    }
    const input = requireObject(value, 'Credential-bearing character field');
    const previous = original as Data;
    const result: Data = Object.create(null);
    for (const [key, item] of Object.entries(input)) {
        if (isCredentialField(key) && previous[key] !== undefined && previous[key] !== null && previous[key] !== '') {
            if (JSON.stringify(item) !== JSON.stringify(publicConfiguration(previous)[key])) throw new ApiError(422, 'unsupported', 'Credential-bearing character fields cannot be edited through the browser bridge. Preserve their public projection unchanged.');
            result[key] = previous[key];
        } else if (isCredentialField(key) && item === '[redacted]') continue;
        else {
            result[key] = protectedValue(item, previous[key]);
            if (isCredentialField(key) && hasCredentialValues({ [key]: result[key] })) throw new ApiError(422, 'unsupported', 'Character credentials must remain outside the browser bridge.');
        }
    }
    for (const [key, item] of Object.entries(previous)) {
        if (!Object.hasOwn(input, key) && ((isCredentialField(key) && item !== null && item !== '') || hasCredentialValues(item))) result[key] = item;
    }
    return result;
}
function protectedInput(input: Data, source?: Data): Data {
    for (const key of Object.keys(input)) input[key] = protectedValue(input[key], source?.[key]);
    return input;
}

/** Revision-bound source character operations; private cards and filesystem paths stay native. */
export function createBrowserCharacterService(host: Host): BrowserCharacterService {
    const identity = { ...host.identity };
    const selection = { ...host.selection };
    const scopeKey = (value: HelperSelection) => JSON.stringify([value.presetName ?? null, value.characterId ?? null, value.groupId ?? null, value.chatId ?? null]);
    const scope = scopeKey(selection);
    const reads = new Map<string, ReadBinding>();
    let retainedReadBytes = 0;
    const clearReads = () => { reads.clear(); retainedReadBytes = 0; };
    let requiresReview = false;
    function conflict(message: string): never { throw new ApiError(409, 'conflict', message); }
    const assertOwner = () => {
        assertBrowserExecutionOwner(host.session, identity, 'dom');
        return assertBrowserExecutionOwner(host.session, identity, 'data');
    };
    const assertActive = () => {
        if (host.signal.aborted || requiresReview) conflict('This browser character bridge has stopped or requires new approval. Do not replay its requests.');
        const owner = assertOwner();
        host.assertActive();
        if (host.signal.aborted || scopeKey(host.selectionNow()) !== scope || scopeKey(owner.selection) !== scope) conflict('The browser character read scope changed. Inspect and approve a new realm.');
    };
    host.signal.addEventListener('abort', clearReads, { once: true });

    const catalogKey = (items: Array<{ id: string; avatar: string; name: string; revision: string }>) => JSON.stringify(items.map(item => [item.id, item.avatar, item.name, item.revision]));
    const resolve = (name: string, items: Array<{ id: string; avatar: string; name: string }>) => name === 'current'
        ? selection.characterId
        : items.find(item => item.name.toLowerCase() === name.toLowerCase() || item.avatar.toLowerCase() === name.toLowerCase())?.id;
    const assertCatalog = (expected: string) => {
        if (catalogKey(listCharactersSync(host.session)) !== expected) conflict('Character catalog or PNG changed after inspection. Reload before saving.');
    };
    const render = (requested: 'debounced' | 'immediate' | 'none') => ({ requested, performed: false, reason: 'approval-required' });
    const retire = () => { requiresReview = true; clearReads(); };
    const read = (args: Data) => {
        const exact = Object.hasOwn(args, 'avatar');
        if (exact ? Object.keys(args).length !== 2 || typeof args.expectedName !== 'string' : Object.keys(args).some(key => key !== 'name')) invalid('Unexpected browser character read field.');
        const name = boundedName(exact ? args.avatar : args.name);
        if (reads.size >= MAX_READ_BINDINGS) throw new ApiError(413, 'validation', 'Browser character read bindings exceeded their bounded budget. Inspect existing state or recreate the approved realm.');
        const items = listCharactersSync(host.session);
        const id = exact ? items.find(item => item.avatar === name)?.id : resolve(name, items);
        if (!id) throw new ApiError(404, 'not_found', `Character '${name}' does not exist.`);
        const snapshot = readCharacterSync(host.session, id);
        if (exact && snapshot.name !== args.expectedName) conflict('Character name changed before inspection. Reload before continuing.');
        const source = characterToSource(snapshot);
        assertActive();
        const readId = crypto.randomUUID();
        const bytes = Buffer.byteLength(JSON.stringify(snapshot.raw)) + Buffer.byteLength(JSON.stringify(source));
        if (retainedReadBytes + bytes > MAX_RETAINED_READ_BYTES) throw new ApiError(413, 'validation', 'Browser character read snapshots exceeded their 32 MiB retained budget. Inspect existing state or recreate the approved realm.');
        reads.set(readId, { snapshot, source, scope, bytes, catalog: catalogKey(items) });
        retainedReadBytes += bytes;
        return { readId, id: snapshot.id, revision: snapshot.revision, scope: { ...selection }, data: publicConfiguration(source) };
    };
    const release = (args: Data) => {
        if (Object.keys(args).some(key => key !== 'readId') || typeof args.readId !== 'string') invalid('A character read binding is required.');
        const binding = reads.get(args.readId);
        if (!binding) return { released: false };
        reads.delete(args.readId);
        retainedReadBytes -= binding.bytes;
        return { released: true };
    };
    const publish = async (snapshot: Snapshot | null, id: string, card: Data, image: Buffer | undefined, expectedCatalog: string) => {
        try {
            const publisher = prepareCharacterSave(host.session, {
                characterId: id, card, image, create: !snapshot, expectedRevision: snapshot?.revision,
                assertActive() { assertActive(); assertCatalog(expectedCatalog); },
            });
            await host.beforeCommit();
            try { return publisher(); }
            catch (error) {
                if (error instanceof ApiError && error.code !== 'storage') throw error;
                throw new ApiError(500, 'unknown', 'Character publication could not be confirmed. Inspect saved state; do not replay it.');
            }
        } finally {
            // Preparation, plan drift and uncertain acknowledgement all consume this write authority.
            // Do not set this gate before the native publisher, which asserts activity itself.
            retire();
        }
    };
    const consumeRead = (args: Data) => {
        if (typeof args.readId !== 'string') invalid('A character read binding is required.');
        const binding = reads.get(args.readId);
        reads.delete(args.readId);
        if (binding) retainedReadBytes -= binding.bytes;
        if (!binding || binding.scope !== scope || args.id !== binding.snapshot.id || args.expectedRevision !== binding.snapshot.revision) conflict('Character write does not match an unused read owned by this browser scope.');
        return binding;
    };
    const commit = async (args: Data) => {
        if (Object.keys(args).some(key => !['readId', 'id', 'expectedRevision', 'character', 'render'].includes(key))) invalid('Unexpected browser character commit field.');
        const binding = consumeRead(args);
        const requested = renderOption(args.render);
        const { input, image } = sourceInput(args.character);
        const card = characterFromSource(binding.snapshot.raw, binding.snapshot.id, protectedInput(input, binding.source));
        const saved = await publish(binding.snapshot, binding.snapshot.id, card, image, binding.catalog);
        return { id: saved.id, revision: saved.revision, requiresReview: true, render: render(requested) };
    };
    const sourceSettings = async (args: Data) => {
        if (Object.keys(args).some(key => key !== 'avatar' && key !== 'settings')) invalid('Source character settings require only avatar and Helper settings.');
        if (!selection.characterId || args.avatar !== `${selection.characterId}.png`) conflict('Source Helper settings must target the inspected selected character.');
        const snapshot = readCharacterSync(host.session, selection.characterId);
        const card = structuredClone(snapshot.raw);
        const data = requireObject(card.data ?? card, 'Character data');
        const extensions = requireObject(data.extensions ?? {}, 'Character extensions');
        extensions.tavern_helper = validateHelperData('character', protectedValue(args.settings, extensions.tavern_helper));
        data.extensions = extensions;
        const saved = await publish(snapshot, snapshot.id, card, undefined, catalogKey(listCharactersSync(host.session)));
        return { id: saved.id, revision: saved.revision, requiresReview: true, render: render('none') };
    };
    const create = async (args: Data) => {
        if (Object.keys(args).some(key => !['name', 'character', 'mode', 'render'].includes(key))) invalid('Unexpected browser character create field.');
        const name = boundedName(args.name);
        if (args.mode !== 'create' && args.mode !== 'upsert') invalid('Character mode must be create or upsert.');
        const requested = renderOption(args.render);
        const { input, image } = sourceInput(args.character);
        const items = listCharactersSync(host.session);
        const id = resolve(name, items);
        const snapshot = id ? readCharacterSync(host.session, id) : null;
        const result = (value: boolean, requiresReview: boolean, saved: { id: string; revision: string } | null, intent: 'debounced' | 'immediate' | 'none') => ({ value, id: saved?.id ?? null, revision: saved?.revision ?? null, requiresReview, render: render(intent) });
        if (args.mode === 'create' && (snapshot || name === 'current')) {
            protectedInput(input);
            return result(false, false, snapshot, 'immediate');
        }
        // Source upsert returns true even though createCharacter('current') makes no mutation.
        if (!snapshot && name === 'current') {
            protectedInput(input);
            return result(true, false, null, 'immediate');
        }
        const expectedCatalog = catalogKey(items);
        const source = snapshot ? characterToSource(snapshot) : undefined;
        const safeInput = protectedInput(input, source);
        // The installed source checks .png case-sensitively and removes its first occurrence for display.
        const isId = name.endsWith('.png');
        const targetId = snapshot?.id ?? (isId ? name.slice(0, -4) : name);
        const card = characterFromSource(snapshot?.raw ?? null, targetId, safeInput);
        if (!snapshot) {
            const displayName = isId ? name.replace('.png', '') : name;
            (card.data as Data).name = displayName;
            card.name = displayName;
        }
        const saved = await publish(snapshot, targetId, card, image, expectedCatalog);
        return result(!snapshot, true, saved, snapshot ? requested : 'immediate');
    };
    const sourceForm = async (args: Data, creating: boolean) => {
        const allowed = creating ? ['fields', 'select'] : ['fields', 'readId', 'id', 'expectedRevision'];
        if (Object.keys(args).some(key => !allowed.includes(key)) || creating && typeof args.select !== 'boolean') invalid('Character creation requires a boolean select flag; edits require an inspected target.');
        const fields = requireObject(args.fields, 'Slash character fields');
        if (Object.entries(fields).some(([key, value]) => !SLASH_CHARACTER_FORM_FIELDS.includes(key) || typeof value !== 'string')) invalid('Only named text character fields are supported.');
        const binding = creating ? null : consumeRead(args);
        const catalog = binding?.catalog ?? catalogKey(listCharactersSync(host.session));
        let image: Buffer | undefined;
        try { image = await readNativeSlashCharacterImage({ session: () => host.session, assertActive }, fields, creating ? 'char-create' : 'char-update'); }
        catch (error) {
            if (error instanceof ApiError) throw error;
            invalid('Slash character avatar requires an owned PNG or validated inline image after picking and cropping.');
        }
        assertActive();
        if (!binding) {
            const name = requireSafeId(sanitize(boundedName(fields.name).trim()), 'Character name');
            const warnings: string[] = [];
            const { characterId, card } = buildSlashCharacterCard(host.session, name, fields, { diagnostic: message => warnings.push(message) });
            const saved = await publish(null, characterId, protectedValue(card, undefined) as Data, image, catalog);
            return { avatar: saved.avatar, warnings, ...(args.select ? { selectRevision: saved.revision } : {}), requiresReview: true };
        }
        const { snapshot } = binding;
        const update = updatedSlashCharacterCard(publicConfiguration(snapshot.raw), fields, image);
        if (!update) invalid('No character fields to update.');
        const saved = await publish(snapshot, snapshot.id, protectedValue(update, snapshot.raw) as Data, image, catalog);
        const character = publicConfiguration({ ...saved.raw, ...saved.data, data: saved.raw.data ?? saved.data, name: saved.name, avatar: saved.avatar, shallow: false });
        if (!selection.groupId && saved.id === selection.characterId) {
            if (selection.chatId === undefined) delete character.chat;
            else character.chat = selection.chatId;
        }
        return { avatar: saved.avatar, character, requiresReview: true };
    };
    const select = (args: Data, openChat = false) => {
        const explicit = openChat && Object.hasOwn(args, 'chatId');
        if (openChat && Object.hasOwn(args, 'groupId')) {
            if (Object.keys(args).length !== (explicit ? 2 : 1)) invalid('Expected a group and optional conversation.');
            const groupId = requireSafeId(args.groupId, 'groupId');
            const expected = host.groupRevision(groupId);
            if (!expected) conflict('Group selection requires the inspected catalog.');
            const { group, revision } = getGroupSync(host.session, groupId);
            if (revision !== expected) conflict('The selected group changed. Inspect the catalog again.');
            const chatId = requireSafeId(explicit ? args.chatId : group.chat_id, 'chatId');
            if (!group.chats.includes(chatId)) conflict('The conversation is not attached to this group.');
            readGroupConversation(host.session, groupId, chatId, false);
            if (selection.groupId === groupId && selection.chatId === chatId) return { requiresReview: false };
            retire();
            return { groupId, chatId, selectRevision: revision, requiresReview: true };
        }
        if (Object.keys(args).length !== (explicit ? 3 : 2) || typeof args.index !== 'number' || !Number.isSafeInteger(args.index) || args.index < 0
            || typeof args.avatar !== 'string' || !args.avatar.endsWith('.png')) invalid('Character selection requires an index and PNG avatar.');
        const expected = host.characterAt(args.index);
        if (!expected || expected.avatar !== args.avatar) conflict('Character selection does not match the inspected catalog.');
        const target = listCharactersSync(host.session)[args.index];
        if (target?.avatar !== expected.avatar || target.revision !== expected.revision) conflict('The selected character changed. Inspect the catalog again.');
        const current = !selection.groupId && selection.characterId === target.id;
        if (explicit && !current) invalid('A named chat must belong to the selected character.');
        if (current && (!openChat || !explicit && selection.chatId)) return { requiresReview: false };
        let chatId: string | undefined;
        if (openChat) {
            const card = readCharacterSync(host.session, target.id);
            if (card.revision !== target.revision) conflict('The selected character changed before opening its chat.');
            const pointer = explicit ? args.chatId : card.raw.chat;
            if (explicit || pointer != null && pointer !== '') {
                chatId = requireSafeId(pointer, 'chatId');
                readCharacterChatSnapshot(host.session, target.id, chatId);
                if (current && chatId === selection.chatId) return { requiresReview: false };
            }
        }
        retire();
        return { avatar: target.avatar, ...(chatId ? { chatId } : {}), selectRevision: target.revision, requiresReview: true };
    };
    const duplicate = async (args: Data) => {
        if (Object.keys(args).some(key => key !== 'avatar' && key !== 'select') || args.select !== undefined && typeof args.select !== 'boolean'
            || typeof args.avatar !== 'string' || !args.avatar.endsWith('.png')) invalid('Character duplication requires an exact PNG avatar filename and optional boolean select flag.');
        const id = requireSafeId(args.avatar.slice(0, -4), 'characterId');
        const items = listCharactersSync(host.session);
        // Slash lookup already chose the avatar. Never rebind it by display name or case-folding.
        const target = items.find(item => item.id === id && item.avatar === args.avatar);
        if (!target) throw new ApiError(404, 'not_found', 'Character avatar is not in the current catalog.');
        const expectedCatalog = catalogKey(items);
        try {
            const source = await readCharacterAvatar(host.session, id);
            assertActive();
            if (source.revision !== target.revision) conflict('Character PNG changed during inspection. Reload before duplicating.');
            await host.beforeCommit();
            try {
                const saved = duplicateCharacter(host.session, source, () => { assertActive(); assertCatalog(expectedCatalog); });
                assertActive();
                return { oldAvatar: source.fileName, newAvatar: saved.avatar, ...(args.select ? { selectRevision: source.revision } : {}), requiresReview: true };
            } catch (error) {
                if (error instanceof ApiError && error.code !== 'storage') throw error;
                throw new ApiError(500, 'unknown', 'Character duplication could not be confirmed. Inspect saved state; do not replay it.');
            }
        } finally { retire(); }
    };
    const remove = async (args: Data, source: boolean) => {
        const allowed = source ? ['readId', 'id', 'expectedRevision', 'deleteChats'] : ['name', 'deleteChats'];
        if (Object.keys(args).some(key => !allowed.includes(key)) || typeof args.deleteChats !== 'boolean') invalid('Character deletion requires a target and explicit boolean deleteChats.');
        let snapshot: Snapshot, expectedCatalog: string;
        if (source) {
            const binding = consumeRead(args);
            snapshot = binding.snapshot;
            expectedCatalog = binding.catalog;
        } else {
            const name = boundedName(args.name);
            const items = listCharactersSync(host.session);
            const id = resolve(name, items);
            if (!id) return { value: false, requiresReview: false, render: render('immediate') };
            snapshot = readCharacterSync(host.session, id);
            expectedCatalog = catalogKey(items);
        }
        try {
            await host.beforeCommit();
            assertActive();
            const chats = source && args.deleteChats ? await listChats(host.session, snapshot.id) : [];
            if (chats.length > 512) invalid('Character deletion exceeds 512 chat notifications.');
            const deletedChats = chats.sort((a, b) => b.fileName.localeCompare(a.fileName)).map(chat => requireSafeId(chat.id, 'chatId'));
            const settings = source ? editableSettings(host.session, false) : undefined;
            assertActive();
            assertCatalog(expectedCatalog);
            try {
                deleteCharacter(host.session, snapshot.id, snapshot.revision, args.deleteChats, { preserveChats: !args.deleteChats, assertActive });
                if (args.deleteChats) syncDirectory(host.session.directories.chats);
                syncDirectory(host.session.directories.characters);
            }
            catch (error) {
                // Native validation/admission errors precede all effects. Filesystem failures may
                // instead follow recursive chat removal or card unlink, and are never clean failures.
                if (error instanceof ApiError && ['conflict', 'not_found', 'validation'].includes(error.code)) throw error;
                throw new ApiError(500, 'unknown', 'Character or chat deletion could not be confirmed. Inspect saved state; do not replay it.');
            }
            if (source) {
                if (settings.tag_map && Object.hasOwn(settings.tag_map, snapshot.avatar)) {
                    delete settings.tag_map[snapshot.avatar];
                    try { writeSettings(host.session.directories, settings); }
                    catch { throw new ApiError(500, 'unknown', 'Character was deleted but tag cleanup could not be confirmed. Inspect saved state; do not replay it.'); }
                }
                return { avatar: snapshot.avatar, deletedChats, requiresReview: true };
            }
            return { value: true, requiresReview: true, render: render('immediate') };
        } finally { retire(); }
    };
    const importRaw = async (args: Data) => {
        if (Object.keys(args).some(key => key !== 'name' && key !== 'dataBase64') || typeof args.dataBase64 !== 'string') invalid('Raw character import requires only a name and PNG bytes.');
        const name = boundedName(args.name);
        try {
            return await importSourceCharacter(host.session, { name, dataBase64: args.dataBase64 }, {
                selection, assertActive, beforePublish: host.beforeCommit,
                protectCard: (card, previous) => protectedValue(card, previous) as Data,
                async afterCard(saved) {
                    assertActive();
                    if (!selection.groupId && selection.characterId && selection.chatId && `${selection.characterId}.png` === saved.requestedAvatar) {
                        await refreshCharacterGreeting(host.session, { characterId: selection.characterId, chatId: selection.chatId }, { assertActive });
                        assertActive();
                    }
                },
            });
        } finally { retire(); }
    };
    const observation = (receipt: BrowserExecutionOperationReceipt, fresh: boolean) => ({ ...receipt, result: receipt.result === undefined ? undefined : { ...receipt.result as Data, fresh } });

    return {
        async dispatch(operation: string, args: Data, requestId: string) {
            if (!Object.hasOwn(BROWSER_CHARACTER_OPERATIONS, operation)) throw new ApiError(422, 'unsupported', 'Unsupported browser character operation.');
            // Admission precedes reads as well: observing a duplicate read receipt must never authorize another updater.
            assertOwner();
            const admitted = admitBrowserExecutionOperation(host.session, identity, { requestId, operation, args });
            if (!admitted.dispatchAuthorized) return observation(admitted, false);
            let result: unknown;
            try {
                assertActive();
                switch (operation) {
                    case 'characters.read': result = read(args); break;
                    case 'characters.select': result = select(args); break;
                    case 'chats.select': result = select(args, true); break;
                    case 'characters.release': result = release(args); break;
                    case 'characters.commit': result = await commit(args); break;
                    case 'characters.source-settings': result = await sourceSettings(args); break;
                    case 'characters.create': result = await create(args); break;
                    case 'characters.source-avatar': {
                        if (Object.keys(args).length !== 1 || typeof args.avatar !== 'string' || !args.avatar) invalid('Expected one Slash avatar input.');
                        const image = await readNativeSlashCharacterImage({ session: () => host.session, assertActive }, { avatar: args.avatar, avatarPromptResize: 'false' }, 'char-update');
                        if (!image) invalid('Missing avatar image.');
                        result = { image: avatarImage(image) };
                        break;
                    }
                    case 'characters.source-create': result = await sourceForm(args, true); break;
                    case 'characters.source-update': result = await sourceForm(args, false); break;
                    case 'characters.duplicate': result = await duplicate(args); break;
                    case 'characters.import-raw': result = await importRaw(args); break;
                    case 'characters.delete': result = await remove(args, false); break;
                    case 'characters.source-delete': result = await remove(args, true); break;
                    default: throw new ApiError(422, 'unsupported', 'Unsupported browser character operation.');
                }
                assertBrowserExecutionOwner(host.session, identity, 'data');
            } catch (error) {
                const failure = error instanceof ApiError ? { code: error.code, message: error.message } : { code: 'unknown', message: 'Character operation failed or its outcome is uncertain. Inspect state; do not replay it.' };
                return observation(finishBrowserExecutionOperation(host.session, identity, { requestId, error: failure }), false);
            }
            // Receipt persistence failure escapes, never gets retried or overwritten by a failure receipt.
            return observation(finishBrowserExecutionOperation(host.session, identity, { requestId, result }), true);
        },
    };
}
