import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { sync as writeFileAtomicSync } from 'write-file-atomic';
import { ApiError, requireSafeId } from './contract.js';
import { assertCharacterIdle } from './generation-store.js';
import { normalizeCharacterData, readCharacter } from './session.js';
import { serverDirectory } from '../server-directory.js';
import { getUniqueName, isPathUnderParent } from '../util.js';
import { parseCharX, buildCharX, stripCardMetadata } from './charx.js';
import { read, write } from '../character-card-parser.js';
import type { HeadlessSession } from './session.js';
import { acquireGenerationOwner } from './generation-owner.js';
import { syncDirectory } from './generation-journal.js';

type CharacterSaveInput = {
    characterId: string;
    card: unknown;
    expectedRevision?: string;
    image?: Buffer;
    create?: boolean;
    assertActive?: () => void;
};
type CharacterImportInput = {
    characterId: string;
    format: 'json' | 'png' | 'charx';
    dataBase64: string;
    assertActive?: () => void;
};
type ImportedCharacterAsset = { type: string; path: string; name: string; extension: string; bytes: Uint8Array };

export function safeCharacterDirectory(directory: string, create = false, allowMissing = false) {
    const absolute = path.resolve(directory);
    const root = path.parse(absolute).root;
    let current = root;
    for (const part of absolute.slice(root.length).split(path.sep).filter(Boolean)) {
        current = path.join(current, part);
        try {
            const stat = fs.lstatSync(current);
            if (stat.isSymbolicLink() || !stat.isDirectory()) throw new ApiError(422, 'storage', 'Character storage is not a regular directory.');
        } catch (error) {
            if (error instanceof ApiError) throw error;
            if ((error as NodeJS.ErrnoException).code === 'ENOENT' && allowMissing) return;
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || !create) throw new ApiError(422, 'storage', 'Character storage could not be verified.');
            try { fs.mkdirSync(current, { mode: 0o700 }); } catch { throw new ApiError(422, 'storage', 'Character storage could not be created.'); }
        }
    }
}

const MAX_CARD_BYTES = 1024 * 1024;
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const MAX_CHARX_BYTES = 7 * 1024 * 1024;
const DEFAULT_IMAGE = path.join(serverDirectory, 'default', 'content', 'default_Seraphina.png');

/**
 * Validates an opaque card without discarding version-specific or extension data.
 * @param {unknown} card Card
 * @returns {Record<string, any>} Validated card
 */
function validateCard(card: unknown) {
    if (!card || typeof card !== 'object' || Array.isArray(card)) throw new ApiError(400, 'validation', 'A character card object is required.');
    const cardObject = card as Record<string, any>;
    if (Buffer.byteLength(JSON.stringify(card)) > MAX_CARD_BYTES) throw new ApiError(413, 'validation', 'Character card exceeds 1 MiB.');
    if (cardObject.spec !== undefined && !['chara_card_v2', 'chara_card_v3'].includes(cardObject.spec)) throw new ApiError(422, 'unsupported', 'Only V1/V2/V3 character cards are supported.');
    if (cardObject.spec && (!cardObject.data || typeof cardObject.data !== 'object' || Array.isArray(cardObject.data))) throw new ApiError(422, 'validation', 'Versioned cards require a data object.');
    const data = cardObject.data ?? cardObject;
    if (typeof data.name !== 'string' || !data.name.trim() || data.name.length > 200) throw new ApiError(400, 'validation', 'Character name must contain 1–200 characters.');
    for (const key of ['description', 'personality', 'scenario', 'first_mes', 'mes_example']) {
        if (data[key] !== undefined && typeof data[key] !== 'string') throw new ApiError(400, 'validation', `Character ${key} must be text.`);
    }
    return cardObject;
}

/**
 * Validates bounded canonical base64; Buffer.from alone silently ignores invalid input.
 * @param {unknown} value Base64
 * @param {number} limit Decoded limit
 * @returns {Buffer} Bytes
 */
function decode(value: unknown, limit: number) {
    if (typeof value !== 'string' || value.length > Math.ceil(limit / 3) * 4 || value.length % 4 !== 0 || /[^A-Za-z0-9+/=]/.test(value)) {
        throw new ApiError(400, 'validation', 'Invalid or oversized base64 file.');
    }
    const bytes = Buffer.from(value, 'base64');
    if (bytes.toString('base64') !== value) throw new ApiError(400, 'validation', 'Invalid base64 encoding.');
    if (!bytes.length || bytes.length > limit) throw new ApiError(413, 'validation', 'Imported file exceeds its size limit.');
    return bytes;
}

function charxDirectory(session: any, characterId: any) {
    const id = requireSafeId(characterId, 'characterId');
    const root = path.resolve(session.directories.userImages);
    const directory = path.resolve(root, 'charx', id);
    if (!isPathUnderParent(root, directory)) throw new ApiError(400, 'validation', 'Invalid CHARX asset directory.');
    return directory;
}

/** Persist only normalized, bounded CHARX image bytes under the character's owned asset directory. */
function saveCharXAssets(session: any, characterId: any, assets: any) {
    const directory = charxDirectory(session, characterId);
    const auxiliary = assets.filter((asset: any) => asset.type.toLowerCase() !== 'icon' && asset.type.toLowerCase() !== 'user_icon');
    if (!auxiliary.length) return;
    fs.mkdirSync(directory, { recursive: true });
    if (fs.lstatSync(directory).isSymbolicLink() || !fs.statSync(directory).isDirectory()) {
        throw new ApiError(400, 'validation', 'Invalid CHARX asset directory.');
    }
    const manifest = auxiliary.map((asset: any) => ({
        path: path.posix.basename(asset.path), type: asset.type, name: asset.name, extension: asset.extension,
    }));
    manifest.forEach((item: any) => {
        if (!/^\d{3}\.[a-z0-9]+$/.test(item.path)) {
            throw new ApiError(422, 'validation', 'Invalid CHARX asset name.');
        }
    });
    for (const asset of auxiliary) {
        const target = path.resolve(directory, path.posix.basename(asset.path));
        if (!isPathUnderParent(directory, target)) throw new ApiError(422, 'validation', 'Invalid CHARX asset path.');
        writeFileAtomicSync(target, Buffer.from(asset.bytes));
    }
    writeFileAtomicSync(path.join(directory, 'manifest.json'), JSON.stringify(manifest));
}

function loadCharXAssets(session: any, characterId: any) {
    const directory = charxDirectory(session, characterId);
    const manifestFile = path.join(directory, 'manifest.json');
    if (!fs.existsSync(manifestFile)) return [];
    if (fs.lstatSync(manifestFile).isSymbolicLink() || !fs.statSync(manifestFile).isFile()) {
        throw new ApiError(400, 'validation', 'Invalid CHARX asset manifest.');
    }
    const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
    if (!Array.isArray(manifest) || manifest.length > 64) throw new ApiError(400, 'validation', 'Invalid CHARX asset manifest.');
    let total = 0;
    return manifest.map(item => {
        const name = path.posix.basename(String(item?.path ?? ''));
        const target = path.resolve(directory, name);
        if (name !== item.path || !isPathUnderParent(directory, target) || !fs.existsSync(target) || fs.lstatSync(target).isSymbolicLink()) {
            throw new ApiError(400, 'validation', 'Invalid CHARX asset manifest entry.');
        }
        const bytes = fs.readFileSync(target);
        total += bytes.length;
        if (!bytes.length || bytes.length > MAX_IMAGE_BYTES || total > MAX_CHARX_BYTES) {
            throw new ApiError(413, 'validation', 'CHARX assets exceed 7 MiB.');
        }
        return {
            path: `assets/${name}`, bytes: Uint8Array.from(bytes), extension: String(item.extension ?? path.extname(name).slice(1)),
            type: String(item.type ?? ''), name: String(item.name ?? ''),
        };
    });
}

/** Discover a source create filename in verified storage; publication still reserves it exclusively. */
export function findAvailableCharacterId(session: HeadlessSession, name: string): string {
    requireSafeId(name, 'Character name');
    safeCharacterDirectory(session.directories.characters);
    const id = getUniqueName(name, (candidate: string) => fs.existsSync(path.join(session.directories.characters, `${candidate}.png`)), {
        nameBuilder: (base: string, index: number) => index === 0 ? base : `${base}${index}`, startIndex: 0, maxTries: 10000,
    });
    if (id === null) throw new ApiError(409, 'conflict', 'Character name suffix limit reached.');
    return id;
}

/**
 * Saves a new card or replaces the exact revision explicitly edited by the client.
 * @param {import('./session.js').HeadlessSession} session Session
 * @param {object} input Input
 * @param {string} input.characterId Stable identifier
 * @param {unknown} input.card Card object
 * @param {string} [input.expectedRevision] Previous file digest, required for replacement
 * @param {Buffer} [input.image] Imported PNG
 * @param {boolean} [input.create=true] Creation or revision-checked update
 * @returns {Promise<Record<string, any>>} Saved card document
 */
export async function saveCharacter(session: HeadlessSession, input: CharacterSaveInput) {
    return prepareCharacterSave(session, input)();
}

/** Prepare once without publication; commit rechecks ownership, admission and the PNG digest. */
export function prepareCharacterSave(session: HeadlessSession, { characterId, card, expectedRevision, image, create = true, assertActive }: CharacterSaveInput) {
    const id = requireSafeId(characterId, 'characterId');
    if (id.trim() !== id || /[. ]$/.test(id) || /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?$/i.test(id)) throw new ApiError(400, 'validation', 'Character ID is invalid.');
    const validated = validateCard(card);
    safeCharacterDirectory(session.directories.characters, false, create);
    const file = path.join(session.directories.characters, `${id}.png`);
    assertCharacterIdle(session.handle, id, session.directories);
    const exists = fs.existsSync(file);
    if (exists && (fs.lstatSync(file).isSymbolicLink() || !fs.statSync(file).isFile())) throw new ApiError(400, 'validation', 'Character path is not a regular file.');
    if (create && exists) throw new ApiError(409, 'conflict', 'Character ID already exists.');
    if (!create && !exists) throw new ApiError(404, 'not_found', 'Character not found.');
    const previous = exists ? fs.readFileSync(file) : null;
    if (!create && (!expectedRevision || !previous || crypto.createHash('sha256').update(previous).digest('hex') !== expectedRevision)) {
        throw new ApiError(409, 'conflict', 'Character changed since it was opened. Reload before saving.');
    }
    const avatar = image ?? previous ?? fs.readFileSync(DEFAULT_IMAGE);
    if (avatar.length > MAX_IMAGE_BYTES) throw new ApiError(413, 'validation', 'Character image exceeds 4 MiB.');
    let bytes;
    try { bytes = write(avatar, JSON.stringify(validated), { preserveSpec: true }); } catch { throw new ApiError(422, 'validation', 'Invalid PNG character image.'); }
    if (bytes.length > MAX_IMAGE_BYTES) throw new ApiError(413, 'validation', 'Character image including metadata exceeds 4 MiB.');
    let consumed = false;
    return () => {
    if (consumed) throw new ApiError(409, 'conflict', 'A prepared character save cannot be replayed.');
    consumed = true;
    assertActive?.();
    assertCharacterIdle(session.handle, id, session.directories);
    safeCharacterDirectory(session.directories.characters, true);
    const temporary = path.join(session.directories.characters, `.native-character-${crypto.randomUUID()}.tmp`);
    let descriptor: number | undefined;
    let created = false;
    try {
        try {
            descriptor = fs.openSync(temporary, 'wx', 0o600);
            fs.writeFileSync(descriptor, bytes);
            fs.fsyncSync(descriptor);
            fs.closeSync(descriptor);
            descriptor = undefined;
        } catch {
            throw new ApiError(422, 'storage', 'Character could not be staged safely.');
        }
        assertActive?.();
        safeCharacterDirectory(session.directories.characters);
        if (globalThis.DATA_ROOT) acquireGenerationOwner(globalThis.DATA_ROOT);
        assertCharacterIdle(session.handle, id, session.directories);
        try {
            if (create) {
                descriptor = fs.openSync(file, 'wx', 0o600);
                created = true;
                fs.writeFileSync(descriptor, bytes);
                fs.fsyncSync(descriptor);
                fs.closeSync(descriptor);
                descriptor = undefined;
            } else {
                if (fs.lstatSync(file).isSymbolicLink() || crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex') !== expectedRevision) {
                    throw new ApiError(409, 'conflict', 'Character changed since it was opened. Reload before saving.');
                }
                fs.renameSync(temporary, file);
            }
            syncDirectory(session.directories.characters);
        } catch (error) {
            if (descriptor !== undefined) { fs.closeSync(descriptor); descriptor = undefined; }
            if (created) { try { fs.unlinkSync(file); } catch { /* Preserve an incomplete card for explicit inspection. */ } }
            if (error instanceof ApiError) throw error;
            if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new ApiError(409, 'conflict', 'Character ID already exists.');
            throw new ApiError(422, 'storage', 'Character could not be committed safely.');
        }
    } finally {
        if (descriptor !== undefined) fs.closeSync(descriptor);
        try { fs.unlinkSync(temporary); } catch { /* The temporary file has already been consumed. */ }
    }
    const data = normalizeCharacterData(validated);
    return { id, avatar: `${id}.png`, name: data.name, data, raw: validated, revision: crypto.createHash('sha256').update(bytes).digest('hex') };
    };
}

/** Copy one inspected PNG byte-for-byte into a source-named, exclusively reserved character file. */
export function duplicateCharacter(session: HeadlessSession, source: { id: string; revision: string; bytes: Buffer }, assertActive: () => void) {
    const id = requireSafeId(source.id, 'characterId');
    if (source.bytes.length > MAX_IMAGE_BYTES) throw new ApiError(413, 'validation', 'Character image exceeds 4 MiB.');
    assertActive();
    safeCharacterDirectory(session.directories.characters);
    if (globalThis.DATA_ROOT) acquireGenerationOwner(globalThis.DATA_ROOT);
    assertCharacterIdle(session.handle, id, session.directories);
    const file = path.join(session.directories.characters, `${id}.png`);
    const stat = fs.lstatSync(file);
    if (stat.isSymbolicLink() || !stat.isFile() || stat.size > MAX_IMAGE_BYTES || crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex') !== source.revision) {
        throw new ApiError(409, 'conflict', 'Character changed before duplication.');
    }
    const parts = id.split('_');
    const last = parts.at(-1)!;
    const numbered = parts.length > 1 && !isNaN(Number(last));
    const base = numbered ? parts.slice(0, -1).join('_') : id;
    let suffix = numbered ? parseInt(last) + 1 : 1;
    let copyId: string, destination: string;
    for (;;) {
        copyId = requireSafeId(`${base}_${suffix}`, 'Duplicated character ID');
        destination = path.join(session.directories.characters, `${copyId}.png`);
        try { fs.lstatSync(destination); } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') break;
            throw error;
        }
        const next = suffix + 1;
        if (!Number.isFinite(next) || next === suffix) throw new ApiError(409, 'conflict', 'Character duplicate suffix cannot advance safely.');
        suffix = next;
    }
    assertActive();
    assertCharacterIdle(session.handle, copyId, session.directories);
    let descriptor: number;
    try { descriptor = fs.openSync(destination, 'wx', 0o600); } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new ApiError(409, 'conflict', 'Duplicated character ID was claimed concurrently.');
        throw error;
    }
    try {
        fs.writeFileSync(descriptor, source.bytes);
        fs.fsyncSync(descriptor);
    } catch (error) {
        fs.closeSync(descriptor);
        fs.unlinkSync(destination);
        throw error;
    }
    fs.closeSync(descriptor);
    syncDirectory(session.directories.characters);
    return { id: copyId, avatar: `${copyId}.png` };
}

/** Replace a character image while retaining the inspected card and revision fence. */
export async function replaceCharacterAvatar(session: any, characterId: any, expectedRevision: any, dataBase64: any) {
    const image = decode(dataBase64, MAX_IMAGE_BYTES);
    const character = await readCharacter(session, characterId);
    return saveCharacter(session, { characterId, card: character.raw, expectedRevision, image, create: false });
}

/**
 * Imports JSON or a PNG/APNG carrying character metadata. No scripts are executed.
 * @param {import('./session.js').HeadlessSession} session Session
 * @param {object} input Input
 * @param {string} input.characterId Stable caller-owned ID
 * @param {string} input.format json or png
 * @param {string} input.dataBase64 File data
 * @returns {Promise<Record<string, any>>} Imported card
 */
export async function importCharacter(session: HeadlessSession, { characterId, format, dataBase64, assertActive }: CharacterImportInput) {
    if (!['json', 'png', 'charx'].includes(format)) throw new ApiError(422, 'unsupported', 'Import supports JSON, PNG/APNG and CHARX character cards.');
    const bytes = decode(dataBase64, format === 'json' ? MAX_CARD_BYTES : format === 'charx' ? MAX_CHARX_BYTES : MAX_IMAGE_BYTES);
    let card;
    let image;
    let charxAssets: ImportedCharacterAsset[] = [];
    if (format === 'charx') {
        const parsed = await parseCharX(bytes);
        card = parsed.card;
        image = parsed.icon;
        charxAssets = parsed.assets;
    } else {
        try {
            if (format === 'png') {
                card = JSON.parse(read(bytes));
                image = bytes;
            } else card = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes).replace(/^\uFEFF/, ''));
        } catch { throw new ApiError(422, 'validation', 'File does not contain a valid character card.'); }
    }
    let createdAssetDirectory: string | undefined;
    try {
        return await saveCharacter(session, {
            characterId, card, image,
            assertActive: () => {
                assertActive?.();
                const auxiliary = charxAssets.filter(asset => asset.type.toLowerCase() !== 'icon' && asset.type.toLowerCase() !== 'user_icon');
                if (!auxiliary.length) return;
                const directory = charxDirectory(session, characterId);
                safeCharacterDirectory(path.dirname(directory), true);
                try { fs.mkdirSync(directory, { mode: 0o700 }); } catch (error) {
                    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new ApiError(409, 'conflict', 'Character asset ID already exists.');
                    throw new ApiError(422, 'storage', 'Character assets could not be created safely.');
                }
                createdAssetDirectory = directory;
                saveCharXAssets(session, characterId, auxiliary);
            },
        });
    } catch (error) {
        if (createdAssetDirectory) fs.rmSync(createdAssetDirectory, { recursive: true, force: true });
        throw error;
    }
}

/**
 * Exports the current card in a credential-free envelope consumable by native file pickers.
 * @param {import('./session.js').HeadlessSession} session Session
 * @param {string} characterId ID
 * @param {string} format json or png
 * @returns {Promise<{fileName:string,mimeType:string,dataBase64:string}>} File envelope
 */
export async function exportCharacter(session: import('./session.js').HeadlessSession, characterId: string, format: string) {
    const card = await readCharacter(session, characterId);
    if (!['json', 'png', 'charx'].includes(format)) throw new ApiError(422, 'unsupported', 'Export format must be json, png or charx.');
    const png = fs.readFileSync(path.join(session.directories.characters, card.avatar));
    const bytes: Buffer = whenFormat(format, {
        json: () => Buffer.from(JSON.stringify(card.raw, null, 2)),
        png: () => png,
        charx: () => buildCharX(card.raw, stripCardMetadata(png), loadCharXAssets(session, card.id)),
    });
    const mimeType = format === 'json' ? 'application/json' : format === 'png' ? 'image/png' : 'application/zip';
    return { fileName: `${card.id}.${format}`, mimeType, dataBase64: bytes.toString('base64') };
}

function whenFormat(format: any, actions: any) {
    const action = actions[format];
    if (!action) throw new ApiError(422, 'unsupported', 'Unsupported character card format.');
    return action();
}

/**
 * Deletes a revision-checked character. Chat deletion requires a separate explicit flag.
 * @param {import('./session.js').HeadlessSession} session Session
 * @param {string} characterId ID
 * @param {string} expectedRevision Current file digest
 * @param {boolean} deleteChats Explicit destructive authorization
 * @returns {void}
 */
export function deleteCharacter(session: HeadlessSession, characterId: string, expectedRevision: string, deleteChats: boolean, options: { preserveChats?: boolean; assertActive?: () => void } = {}) {
    const id = requireSafeId(characterId, 'characterId');
    options.assertActive?.();
    assertCharacterIdle(session.handle, id, session.directories);
    const file = path.join(session.directories.characters, `${id}.png`);
    if (!fs.existsSync(file)) throw new ApiError(404, 'not_found', 'Character not found.');
    if (fs.lstatSync(file).isSymbolicLink()) throw new ApiError(400, 'validation', 'Character path is not a regular file.');
    if (!expectedRevision || crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex') !== expectedRevision) throw new ApiError(409, 'conflict', 'Character changed. Refresh before deleting.');
    const chats = path.join(session.directories.chats, id);
    if (!options.preserveChats && fs.existsSync(chats) && fs.readdirSync(chats).length) {
        if (!deleteChats) throw new ApiError(409, 'conflict', 'Character has chats. Explicit chat deletion is required.');
        fs.rmSync(chats, { recursive: true });
    }
    fs.unlinkSync(file);
}
