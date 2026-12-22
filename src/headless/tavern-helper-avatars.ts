import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Blob } from 'node:buffer';
import extractPngChunks from 'png-chunks-extract';
import encodePngChunks from '../png/encode.js';
import mime from 'mime-types';
import { read as readCharacterCard } from '../character-card-parser.js';
import { isPathUnderParent } from '../util.js';
import { ApiError, requireSafeId } from './contract.js';
import { listCharacters, readSettings, type HeadlessSession } from './session.js';
import { listPersonas } from './persona-management.js';
import type { NativeHelperHost } from './tavern-helper-host-types.js';
import { serverDirectory } from '../server-directory.js';
import { acquireGenerationOwner } from './generation-owner.js';
import { lookupNativeRawCharacter } from './tavern-helper-raw-character.js';

type PersonaCatalog = { revision: string; selectedId: string; personas: Array<{ id: string; name: string }> };

const MAX_AVATAR_BYTES = 4 * 1024 * 1024;
const MAX_AVATAR_PIXELS = 16 * 1024 * 1024;
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
type AvatarDirectory = 'characters' | 'avatars';
type AvatarDirectorySnapshot = { directory: string; identities: fs.Stats[] };

export type AvatarDocument = {
    id: string;
    fileName: string;
    mimeType: 'image/png';
    byteLength: number;
    revision: string;
    /** A stable read of the original PNG bytes, including any card metadata chunks. */
    bytes: Buffer;
};

function failPath(message: string): never {
    throw new ApiError(400, 'validation', message);
}

function sameIdentity(left: fs.Stats, right: fs.Stats) {
    return left.dev === right.dev && left.ino === right.ino;
}

function sameFileVersion(left: fs.Stats, right: fs.Stats) {
    return sameIdentity(left, right) && left.isFile() && right.isFile()
        && left.size === right.size && left.mtimeMs === right.mtimeMs && left.ctimeMs === right.ctimeMs;
}

/** Check every user-directory component below the authenticated user root without following links. */
function checkedDirectory(session: HeadlessSession, key: AvatarDirectory): AvatarDirectorySnapshot {
    const root = path.resolve(session.directories.root);
    const directory = path.resolve(session.directories[key]);
    if (directory === root || !isPathUnderParent(root, directory)) failPath('Avatar directory is outside the authenticated user directory.');

    let current = root;
    const identities: fs.Stats[] = [];
    const components = [root, ...path.relative(root, directory).split(path.sep).filter(Boolean)];
    for (let index = 0; index < components.length; index++) {
        if (index > 0) current = path.join(current, components[index]);
        let stat: fs.Stats;
        try { stat = fs.lstatSync(current); } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new ApiError(404, 'not_found', 'Avatar directory was not found.');
            throw error;
        }
        if (stat.isSymbolicLink() || !stat.isDirectory()) failPath('Avatar parent path is not a regular directory.');
        identities.push(stat);
    }
    const realRoot = fs.realpathSync(root);
    const realDirectory = fs.realpathSync(directory);
    if (!isPathUnderParent(realRoot, realDirectory)) failPath('Avatar directory resolves outside the authenticated user directory.');
    return { directory, identities };
}

function checkDirectoryIdentity(session: HeadlessSession, key: AvatarDirectory, before: AvatarDirectorySnapshot): AvatarDirectorySnapshot {
    const after = checkedDirectory(session, key);
    if (before.identities.length !== after.identities.length || before.identities.some((stat, index) => !sameIdentity(stat, after.identities[index]))) {
        throw new ApiError(409, 'conflict', 'Avatar directory changed while the file was being accessed.');
    }
    return after;
}

/** Filename inventory only: match source image MIME filtering without reading pixels. */
export function readPersonaAvatarNames(session: HeadlessSession): string[] {
    const before = checkedDirectory(session, 'avatars');
    const directory = fs.opendirSync(before.directory);
    const names: string[] = [];
    let entries = 0;
    try {
        for (let entry = directory.readSync(); entry; entry = directory.readSync()) {
            if (++entries > 10_000) throw new ApiError(413, 'validation', 'Persona avatar directory exceeds 10000 entries. Nothing has been truncated.');
            if (!entry.isFile()) continue;
            const type = mime.lookup(entry.name);
            if (!type || !type.startsWith('image/')) continue;
            if (entry.name.length > 512 || /[\\/\x00-\x1f\x7f]/.test(entry.name)) throw new ApiError(422, 'storage', 'Persona avatar filename is invalid or oversized.');
            names.push(entry.name);
            if (names.length > 512) throw new ApiError(413, 'validation', 'Persona avatar inventory exceeds 512 images. Nothing has been truncated.');
        }
    } finally { directory.closeSync(); }
    const after = checkDirectoryIdentity(session, 'avatars', before);
    const initial = before.identities.at(-1)!, final = after.identities.at(-1)!;
    if (initial.mtimeMs !== final.mtimeMs || initial.ctimeMs !== final.ctimeMs) throw new ApiError(409, 'conflict', 'Persona avatar directory changed during inventory.');
    return names.sort(Intl.Collator().compare);
}

function snapshotAvatar(session: HeadlessSession, key: AvatarDirectory, fileName: string): Buffer {
    const parent = checkedDirectory(session, key);
    const filePath = path.resolve(parent.directory, fileName);
    if (!isPathUnderParent(parent.directory, filePath) || path.dirname(filePath) !== parent.directory) failPath('Avatar path is invalid.');

    let entry: fs.Stats;
    try { entry = fs.lstatSync(filePath); } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new ApiError(404, 'not_found', 'Avatar was not found.');
        throw error;
    }
    if (entry.isSymbolicLink() || !entry.isFile()) failPath('Avatar path is not a regular file.');
    if (entry.size > MAX_AVATAR_BYTES) throw new ApiError(413, 'validation', 'Avatar image exceeds 4 MiB.');
    if (entry.size < 1) throw new ApiError(422, 'validation', 'Avatar image is empty.');

    const noFollow = fs.constants.O_NOFOLLOW ?? 0;
    let descriptor: number;
    try { descriptor = fs.openSync(filePath, fs.constants.O_RDONLY | noFollow); } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT' || (error as NodeJS.ErrnoException).code === 'ELOOP') {
            throw new ApiError(409, 'conflict', 'Avatar changed while the file was being opened.');
        }
        throw error;
    }
    try {
        const before = fs.fstatSync(descriptor);
        if (!sameFileVersion(entry, before)) throw new ApiError(409, 'conflict', 'Avatar changed while the file was being opened.');
        if (before.size > MAX_AVATAR_BYTES) throw new ApiError(413, 'validation', 'Avatar image exceeds 4 MiB.');
        const bytes = Buffer.allocUnsafe(before.size);
        let offset = 0;
        while (offset < bytes.length) {
            const count = fs.readSync(descriptor, bytes, offset, bytes.length - offset, offset);
            if (count === 0) break;
            offset += count;
        }
        if (offset !== bytes.length) throw new ApiError(409, 'conflict', 'Avatar changed while the file was being read.');
        const after = fs.fstatSync(descriptor);
        if (!sameFileVersion(before, after)) throw new ApiError(409, 'conflict', 'Avatar changed while the file was being read.');
        const current = fs.lstatSync(filePath);
        if (current.isSymbolicLink() || !sameFileVersion(after, current)) throw new ApiError(409, 'conflict', 'Avatar path changed while the file was being read.');
        checkDirectoryIdentity(session, key, parent);
        return bytes;
    } finally {
        fs.closeSync(descriptor);
    }
}

function digest(bytes: Buffer) {
    return crypto.createHash('sha256').update(bytes).digest('hex');
}

export function personaAvatarRevision(session: HeadlessSession, id: string): string | undefined {
    try { return digest(snapshotAvatar(session, 'avatars', requireSafeId(id, 'personaId'))); }
    catch (error) {
        if (error instanceof ApiError && error.status === 404) return undefined;
        throw error;
    }
}

function assertPngHeader(bytes: Buffer) {
    if (bytes.length < 33 || !bytes.subarray(0, 8).equals(PNG_SIGNATURE)
        || bytes.readUInt32BE(8) !== 13 || bytes.toString('ascii', 12, 16) !== 'IHDR') {
        throw new ApiError(422, 'validation', 'Avatar must be a valid PNG or APNG image.');
    }
    const width = bytes.readUInt32BE(16);
    const height = bytes.readUInt32BE(20);
    if (!width || !height) throw new ApiError(422, 'validation', 'Avatar PNG dimensions are invalid.');
    if (width * height > MAX_AVATAR_PIXELS) throw new ApiError(413, 'validation', 'Avatar image dimensions exceed the supported limit.');
}

/** Validate PNG chunk structure without altering or executing ancillary metadata. */
function validatePng(bytes: Buffer) {
    assertPngHeader(bytes);
    try {
        extractPngChunks(bytes);
    } catch {
        throw new ApiError(422, 'validation', 'Avatar must be a valid PNG or APNG image.');
    }
}

function envelope(id: string, fileName: string, bytes: Buffer): AvatarDocument {
    return { id, fileName, mimeType: 'image/png', byteLength: bytes.length, revision: digest(bytes), bytes };
}

/** Read a character's original PNG, preserving its card metadata and card revision. */
export async function readCharacterAvatar(session: HeadlessSession, characterId: string): Promise<AvatarDocument> {
    const id = requireSafeId(characterId, 'characterId');
    const fileName = `${id}.png`;
    const bytes = snapshotAvatar(session, 'characters', fileName);
    try {
        const card = JSON.parse(readCharacterCard(bytes));
        if (!card || typeof card !== 'object' || Array.isArray(card)) throw new Error('Invalid card metadata');
    } catch {
        throw new ApiError(422, 'validation', 'Character image does not contain a valid character card.');
    }
    await validatePng(bytes);
    return envelope(id, fileName, bytes);
}

/** Read a registered persona avatar; arbitrary owned files are never addressable by this API. */
export async function readPersonaAvatar(session: HeadlessSession, personaId: string): Promise<AvatarDocument> {
    const id = requireSafeId(personaId, 'personaId');
    const catalog = listPersonas(session);
    if (!catalog.personas.some(persona => persona.id === id)) throw new ApiError(404, 'not_found', 'Persona not found.');
    const bytes = snapshotAvatar(session, 'avatars', id);
    await validatePng(bytes);
    const current = listPersonas(session);
    if (current.revision !== catalog.revision || !current.personas.some(persona => persona.id === id)) {
        throw new ApiError(409, 'conflict', 'Persona catalog changed while the avatar was being read.');
    }
    return envelope(id, id, bytes);
}

export function decodeAvatarBase64(value: unknown) {
    if (typeof value !== 'string' || value.length > Math.ceil(MAX_AVATAR_BYTES / 3) * 4 || value.length === 0
        || value.length % 4 !== 0 || /[^A-Za-z0-9+/=]/.test(value)) {
        throw new ApiError(400, 'validation', 'Invalid or oversized base64 avatar.');
    }
    const bytes = Buffer.from(value, 'base64');
    if (bytes.toString('base64') !== value) throw new ApiError(400, 'validation', 'Invalid base64 avatar encoding.');
    if (!bytes.length || bytes.length > MAX_AVATAR_BYTES) throw new ApiError(413, 'validation', 'Avatar image exceeds 4 MiB.');
    return bytes;
}

const PNG_IMAGE_CHUNKS = new Set(['IHDR', 'PLTE', 'tRNS', 'IDAT', 'IEND']);
/** Never expose private card JSON or other metadata through a browser preview. */
export function avatarImage(bytes: Buffer): string {
    const png = encodePngChunks(extractPngChunks(bytes).filter(chunk => PNG_IMAGE_CHUNKS.has(chunk.name)));
    return `data:image/png;base64,${Buffer.from(png.buffer, png.byteOffset, png.byteLength).toString('base64')}`;
}

/** Replace only a registered persona's avatar behind both file and catalog revision fences. */
export async function savePersonaAvatar(
    session: HeadlessSession,
    personaId: string,
    input: { expectedRevision: string; expectedPersonaRevision: string; dataBase64: string },
    assertActive: () => void = () => {},
): Promise<AvatarDocument> {
    const id = requireSafeId(personaId, 'personaId');
    if (!input || typeof input !== 'object' || typeof input.expectedRevision !== 'string' || !input.expectedRevision
        || typeof input.expectedPersonaRevision !== 'string' || !input.expectedPersonaRevision) {
        throw new ApiError(400, 'validation', 'Avatar and persona catalog revisions are required.');
    }
    const initialCatalog = listPersonas(session);
    if (initialCatalog.revision !== input.expectedPersonaRevision) throw new ApiError(409, 'conflict', 'Personas changed. Reload before saving the avatar.');
    if (!initialCatalog.personas.some(persona => persona.id === id)) throw new ApiError(404, 'not_found', 'Persona not found.');
    const previous = snapshotAvatar(session, 'avatars', id);
    if (digest(previous) !== input.expectedRevision) throw new ApiError(409, 'conflict', 'Persona avatar changed. Reload before saving.');

    const bytes = decodeAvatarBase64(input.dataBase64);
    await validatePng(bytes);
    assertActive();

    const currentCatalog = listPersonas(session);
    if (currentCatalog.revision !== input.expectedPersonaRevision || !currentCatalog.personas.some(persona => persona.id === id)) {
        throw new ApiError(409, 'conflict', 'Persona catalog changed. Reload before saving the avatar.');
    }
    const currentBytes = snapshotAvatar(session, 'avatars', id);
    if (digest(currentBytes) !== input.expectedRevision) throw new ApiError(409, 'conflict', 'Persona avatar changed. Reload before saving.');
    const parent = checkedDirectory(session, 'avatars');
    const target = path.join(parent.directory, id);
    const temporary = path.join(parent.directory, `.avatar-${crypto.randomUUID()}.tmp`);
    assertActive();
    let descriptor: number | undefined;
    let created = false;
    try {
        descriptor = fs.openSync(temporary, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0), 0o600);
        created = true;
        fs.writeFileSync(descriptor, bytes);
        fs.fsyncSync(descriptor);
        fs.closeSync(descriptor);
        descriptor = undefined;
        checkDirectoryIdentity(session, 'avatars', parent);
        const latest = snapshotAvatar(session, 'avatars', id);
        if (digest(latest) !== input.expectedRevision) throw new ApiError(409, 'conflict', 'Persona avatar changed. Reload before saving.');
        assertActive();
        fs.renameSync(temporary, target);
        created = false;
    } finally {
        if (descriptor !== undefined) fs.closeSync(descriptor);
        if (created) fs.unlinkSync(temporary);
    }
    return envelope(id, id, bytes);
}

/** Prepare source Blob/file-name input without publication; the returned write is single-use. */
export async function prepareSourcePersonaAvatar(
    session: HeadlessSession, personaId: string, avatar: unknown, assertActive: () => void,
): Promise<() => boolean> {
    const id = requireSafeId(personaId, 'personaId');
    const parent = checkedDirectory(session, 'avatars');
    const optionalSnapshot = (fileName: string) => {
        try { return snapshotAvatar(session, 'avatars', fileName); }
        catch (error) { if (error instanceof ApiError && error.status === 404) return null; throw error; }
    };
    const previous = optionalSnapshot(id);
    const previousRevision = previous ? digest(previous) : null;
    let bytes: Buffer;
    let sourceId: string | undefined;
    let sourceRevision: string | undefined;
    assertActive();
    if ((!avatar || avatar === id) && previous) {
        bytes = previous;
    } else if (avatar instanceof Blob) {
        if (avatar.size > MAX_AVATAR_BYTES) throw new ApiError(413, 'validation', 'Avatar image exceeds 4 MiB.');
        bytes = Buffer.from(await Blob.prototype.arrayBuffer.call(avatar));
        assertActive();
    } else if (typeof avatar === 'string' && avatar) {
        sourceId = requireSafeId(avatar, 'Persona avatar filename');
        bytes = snapshotAvatar(session, 'avatars', sourceId);
        sourceRevision = digest(bytes);
    } else if (!avatar) {
        bytes = fs.readFileSync(path.join(serverDirectory, 'default/content/companion-user.png'));
    } else {
        throw new ApiError(400, 'validation', 'Persona avatar must be a Blob or an owned PNG filename.');
    }
    if (bytes.length > MAX_AVATAR_BYTES) throw new ApiError(413, 'validation', 'Avatar image exceeds 4 MiB.');
    if (bytes !== previous) validatePng(bytes);
    const changed = !previous || !bytes.equals(previous);
    let consumed = false;
    return () => {
        if (consumed) throw new ApiError(409, 'conflict', 'A prepared Persona avatar write cannot be replayed.');
        consumed = true;
        const recheck = () => {
            assertActive();
            checkDirectoryIdentity(session, 'avatars', parent);
            const current = optionalSnapshot(id);
            if ((current ? digest(current) : null) !== previousRevision) throw new ApiError(409, 'conflict', 'Persona avatar changed before publication.');
            if (sourceId && digest(snapshotAvatar(session, 'avatars', sourceId)) !== sourceRevision) throw new ApiError(409, 'conflict', 'Source Persona avatar changed before publication.');
            if (globalThis.DATA_ROOT) acquireGenerationOwner(globalThis.DATA_ROOT);
        };
        if (!changed) { recheck(); return false; }
        const temporary = path.join(parent.directory, `.avatar-${crypto.randomUUID()}.tmp`);
        let descriptor: number | undefined;
        let staged = false;
        try {
            checkDirectoryIdentity(session, 'avatars', parent);
            assertActive();
            descriptor = fs.openSync(temporary, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0), 0o600);
            staged = true;
            fs.writeFileSync(descriptor, bytes);
            fs.fsyncSync(descriptor);
            fs.closeSync(descriptor);
            descriptor = undefined;
            recheck();
            try { fs.renameSync(temporary, path.join(parent.directory, id)); }
            catch { throw new ApiError(409, 'unknown', 'Persona avatar publication could not be confirmed. Inspect the avatar and Personas before taking another action. Do not automatically retry.'); }
            staged = false;
            return true;
        } finally {
            if (descriptor !== undefined) fs.closeSync(descriptor);
            if (staged) {
                try { fs.unlinkSync(temporary); }
                catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
            }
        }
    };
}

function normalizeCharacterId(value: string) {
    return value.toLowerCase().endsWith('.png') ? value.slice(0, -4) : value;
}

function resolvePersona(catalog: PersonaCatalog, nameOrId: string) {
    if (!nameOrId || nameOrId === 'current') return catalog.personas.find(persona => persona.id === catalog.selectedId) ?? null;
    const exact = catalog.personas.find(persona => persona.id === nameOrId);
    if (exact) return exact;
    const matches = catalog.personas.filter(persona => persona.name.toLowerCase() === nameOrId.toLowerCase());
    if (matches.length > 1) throw new Error(`Persona '${nameOrId}' is ambiguous.`);
    return matches[0] ?? null;
}

/** Source path strings and separately authorized, validated avatar bytes. */
export function createNativeAvatarApi(host: NativeHelperHost): Record<string, unknown> {
    const getCharacterAvatar = async (nameOrId = 'current'): Promise<AvatarDocument | null> => {
        host.assertActive();
        const before = { ...host.selection() };
        const session = host.session();
        const isCurrent = !nameOrId || nameOrId === 'current';
        let id: string | null;
        if (isCurrent) id = before.characterId ?? null;
        else {
            try { checkedDirectory(session, 'characters'); } catch (error) {
                if (error instanceof ApiError && error.status === 404) return null;
                throw error;
            }
            const all = await listCharacters(session);
            host.assertActive();
            const sought = nameOrId.toLowerCase();
            const normalized = normalizeCharacterId(sought);
            const exact = all.filter(character => character.id.toLowerCase() === normalized || character.avatar.toLowerCase() === sought);
            const matches = exact.length ? exact : all.filter(character => character.name.toLowerCase() === sought);
            if (matches.length > 1) throw new Error(`Character name '${nameOrId}' is ambiguous.`);
            id = matches[0]?.id ?? null;
        }
        if (isCurrent && host.selection().characterId !== before.characterId) throw new Error('The selected character changed while the avatar was being read.');
        if (!id) return null;
        const avatar = await readCharacterAvatar(session, id);
        host.assertActive();
        if (isCurrent && host.selection().characterId !== before.characterId) throw new Error('The selected character changed while the avatar was being read.');
        return avatar;
    };

    const getPersonaAvatar = async (nameOrId = 'current'): Promise<AvatarDocument | null> => {
        host.assertActive();
        const session = host.session();
        const before = listPersonas(session);
        const isCurrent = !nameOrId || nameOrId === 'current';
        const persona = resolvePersona(before, nameOrId);
        if (!persona) return null;
        const avatar = await readPersonaAvatar(session, persona.id);
        host.assertActive();
        if (isCurrent && listPersonas(session).selectedId !== persona.id) throw new Error('The selected Persona changed while the avatar was being read.');
        return avatar;
    };

    const getCharAvatarPath = (nameOrId = 'current'): string | null => {
        const { item } = lookupNativeRawCharacter(host, nameOrId || 'current', 'speaker');
        return item ? `/characters/${encodeURIComponent(item.avatar)}` : null;
    };
    const getPersonaAvatarPath = (nameOrId = 'current'): string | null => {
        host.assertActive();
        const settings = readSettings(host.session().directories), personas = settings.power_user?.personas ?? {};
        let id: string | null = null;
        if (!nameOrId || nameOrId === 'current') id = settings.user_avatar || null;
        else if (Object.hasOwn(personas, nameOrId)) id = nameOrId;
        else {
            const sought = nameOrId.toLowerCase();
            for (const [avatarId, name] of Object.entries(personas)) {
                if (String(name).toLowerCase() !== sought) continue;
                if (id !== null) return null;
                id = avatarId;
            }
        }
        return id ? `./User Avatars/${id}` : null;
    };

    const savePersonaAvatarValue = async (nameOrId: string, input: { expectedRevision: string; expectedPersonaRevision: string; dataBase64: string }) => {
        host.assertActive();
        const session = host.session();
        const catalog = listPersonas(session);
        const isCurrent = !nameOrId || nameOrId === 'current';
        const persona = resolvePersona(catalog, nameOrId);
        if (!persona) throw new ApiError(404, 'not_found', 'Persona not found.');
        const selectionCheck = () => {
            host.assertActive();
            if (isCurrent && listPersonas(session).selectedId !== persona.id) throw new Error('The selected Persona changed while the avatar was being saved.');
        };
        const saved = await savePersonaAvatar(session, persona.id, input, selectionCheck);
        host.assertActive();
        if (isCurrent && listPersonas(session).selectedId !== persona.id) throw new Error('The selected Persona changed while the avatar was being saved.');
        return saved;
    };

    return {
        getCharAvatarPath,
        getPersonaAvatarPath,
        getCharacterAvatar,
        getPersonaAvatar,
        savePersonaAvatar: savePersonaAvatarValue,
    };
}
