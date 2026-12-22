import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import sanitize from 'sanitize-filename';
import { imageSize } from 'image-size';
import { read as readCard } from '../character-card-parser.js';
import { humanizedDateTime } from '../util.js';
import { ApiError, requireSafeId } from './contract.js';
import { prepareCharacterSave } from './character-management.js';
import { assertCharacterIdle } from './generation-store.js';
import { acquireGenerationOwner } from './generation-owner.js';
import { syncDirectory } from './generation-journal.js';
import { normalizeCharacterData, type HeadlessSession } from './session.js';
import { inspectSourceImage } from './source-image.js';
import type { HelperSelection } from './tavern-helper-runtime-types.js';
import { getWorldBook, preflightWorldBookSave, saveWorldBook } from './world-info-management.js';
import { convertCharacterBook } from './world-info-runtime/compat/engine.js';

export type SourceCharacterImportInput = { name: string; dataBase64: string };
export type SourceCharacterImportResult = {
    id: string; revision: string; requestedAvatar: string;
    response: { status: number; statusText: string; headers: Record<string, string>; body: string };
    requiresReview: true;
};
type Data = Record<string, any>;
type Directory = { chain: string[]; files: string[] };
type CatalogCard = { id: string; avatar: string; name: string; revision: string; raw: Data };
const MAX_BYTES = 4 * 1024 * 1024;
const MAX_INVENTORY_BYTES = 32 * 1024 * 1024;
const object = (value: unknown): value is Data => !!value && typeof value === 'object' && !Array.isArray(value);
const hash = (bytes: Buffer) => crypto.createHash('sha256').update(bytes).digest('hex');
const missing = (error: unknown) => !!error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT';
const conflict = () => new ApiError(409, 'conflict', 'Character import inputs changed during preparation. Inspect saved state before importing again.');
const unsafe = () => new ApiError(422, 'storage', 'Character import storage is unsafe, unreadable or exceeds its inventory limit.');
const identity = (stat: fs.BigIntStats) => `${stat.dev}:${stat.ino}`;
const version = (stat: fs.BigIntStats) => `${identity(stat)}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;

function safeName(value: unknown, label: string): string {
    const name = requireSafeId(value, label);
    if (sanitize(name) !== name || name.trim() !== name || /[. ]$/.test(name)) throw new ApiError(400, 'validation', `${label} is not a safe filename.`);
    return name;
}

function safeAssetName(value: unknown, label: string): string {
    if (typeof value !== 'string' || !value || Buffer.byteLength(value) > 240 || sanitize(value) !== value || value.trim() !== value || /[. ]$/.test(value)) {
        throw new ApiError(400, 'validation', `${label} is not a safe filename.`);
    }
    return value;
}

function decode(value: unknown): Buffer {
    if (typeof value !== 'string' || value.length > Math.ceil(MAX_BYTES / 3) * 4) throw new ApiError(413, 'validation', 'Imported images may not exceed 4 MiB.');
    if (!value || value.length % 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) throw new ApiError(400, 'validation', 'Images require canonical base64.');
    const bytes = Buffer.from(value, 'base64');
    if (bytes.toString('base64') !== value) throw new ApiError(400, 'validation', 'Images require canonical base64.');
    if (!bytes.length || bytes.length > MAX_BYTES) throw new ApiError(413, 'validation', 'Imported images may not exceed 4 MiB.');
    return bytes;
}

/** Capture every ancestor without following links; absent leaves are preparation-only. */
function directoryChain(directory: string): string[] {
    const absolute = path.resolve(directory), root = path.parse(absolute).root;
    let current = root;
    const chain: string[] = [];
    for (const part of [root, ...absolute.slice(root.length).split(path.sep).filter(Boolean)]) {
        current = part === root ? root : path.join(current, part);
        let stat;
        try { stat = fs.lstatSync(current, { bigint: true }); }
        catch (error) { if (missing(error)) { chain.push(`${current}:missing`); break; } throw unsafe(); }
        if (!stat.isDirectory() || stat.isSymbolicLink()) throw unsafe();
        chain.push(`${current}:${identity(stat)}`);
    }
    return chain;
}

function ownedDirectory(session: HeadlessSession, directory: string): void {
    const relative = path.relative(path.resolve(session.directories.root), path.resolve(directory));
    if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw unsafe();
    if (directoryChain(session.directories.root).at(-1)?.endsWith(':missing')) throw unsafe();
    directoryChain(directory);
}

function readBounded(file: string): Buffer {
    let descriptor: number | undefined;
    try {
        const before = fs.lstatSync(file, { bigint: true });
        if (before.isSymbolicLink() || !before.isFile() || before.size > BigInt(MAX_BYTES)) throw unsafe();
        descriptor = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
        const opened = fs.fstatSync(descriptor, { bigint: true });
        if (!opened.isFile() || version(before) !== version(opened)) throw conflict();
        const bytes = Buffer.alloc(Number(opened.size) + 1);
        let offset = 0;
        while (offset < bytes.length) { const count = fs.readSync(descriptor, bytes, offset, bytes.length - offset, null); if (!count) break; offset += count; }
        const after = fs.fstatSync(descriptor, { bigint: true }), linked = fs.lstatSync(file, { bigint: true });
        if (offset !== Number(opened.size) || linked.isSymbolicLink() || version(opened) !== version(after) || version(after) !== version(linked)) throw conflict();
        return bytes.subarray(0, offset);
    } catch (error) { if (error instanceof ApiError) throw error; throw unsafe(); }
    finally { if (descriptor !== undefined) fs.closeSync(descriptor); }
}

function inventory(directory: string, accepts: (name: string) => boolean, contents: boolean): Directory {
    const chain = directoryChain(directory);
    if (chain.at(-1)?.endsWith(':missing')) return { chain, files: [] };
    let names;
    try { names = fs.readdirSync(directory).filter(accepts); } catch { throw unsafe(); }
    if (names.length > 512) throw unsafe();
    let total = 0;
    const files = names.map(name => {
        const file = path.join(directory, name), stat = fs.lstatSync(file, { bigint: true });
        if (stat.isSymbolicLink() || !stat.isFile() || stat.size > BigInt(MAX_BYTES)) throw unsafe();
        total += Number(stat.size);
        if (total > MAX_INVENTORY_BYTES) throw unsafe();
        return `${name}:${version(stat)}${contents ? `:${hash(readBounded(file))}` : ''}`;
    });
    if (JSON.stringify(chain) !== JSON.stringify(directoryChain(directory))) throw conflict();
    return { chain, files };
}

function same(left: Directory, right: Directory): void {
    if (JSON.stringify(left) !== JSON.stringify(right)) throw conflict();
}

/** Advance only the path we published; never adopt unrelated concurrent changes. */
function advance(before: Directory, after: Directory, name?: string, revision?: string): Directory {
    if (before.chain.filter(item => !item.endsWith(':missing')).some((item, index) => after.chain[index] !== item)) throw conflict();
    const prefix = name === undefined ? undefined : `${name}:`;
    const prior = before.files.filter(item => !prefix || !item.startsWith(prefix));
    const current = after.files.filter(item => !prefix || !item.startsWith(prefix));
    if (JSON.stringify(prior) !== JSON.stringify(current)) throw conflict();
    if (prefix && revision && !after.files.some(item => item.startsWith(prefix) && item.endsWith(`:${revision}`))) throw conflict();
    return after;
}

/** Exclusively create only missing descendants and immediately pin each new real directory. */
function createDirectory(directory: string, expected: Directory): Directory {
    let current = expected;
    same(current, inventory(directory, () => true, true));
    while (current.chain.at(-1)?.endsWith(':missing')) {
        const missingPath = current.chain.at(-1)!.slice(0, -':missing'.length);
        fs.mkdirSync(missingPath, { mode: 0o700 });
        const after = inventory(directory, () => true, true);
        const next = after.chain[current.chain.length];
        if (next && !next.endsWith(':missing')) throw conflict();
        current = advance(current, after);
    }
    return current;
}

function catalog(session: HeadlessSession): CatalogCard[] {
    const directory = session.directories.characters;
    if (directoryChain(directory).at(-1)?.endsWith(':missing')) return [];
    return fs.readdirSync(directory).filter(name => name.endsWith('.png')).map(avatar => {
        const id = safeName(avatar.slice(0, -4), 'Character ID'), bytes = readBounded(path.join(directory, avatar));
        let raw;
        try { raw = JSON.parse(readCard(bytes)); } catch { throw new ApiError(422, 'storage', 'An existing character contains corrupt PNG metadata.'); }
        if (!object(raw)) throw new ApiError(422, 'storage', 'An existing character contains invalid card data.');
        return { id, avatar, raw, name: String(normalizeCharacterData(raw).name || id), revision: hash(bytes) };
    });
}

/** Source public normalization, without converting away the supplied card schema. */
function normalize(raw: Data): Data {
    const data = object(raw.data) ? raw.data : undefined;
    if (data?.name) {
        if (typeof data.name !== 'string') throw new ApiError(400, 'validation', 'Character name must be text.');
        data.name = sanitize(data.name);
    }
    const name = data?.name || raw.name;
    if (typeof name !== 'string') throw new ApiError(400, 'validation', 'Character name must be text.');
    raw.name = sanitize(name);
    delete raw.json_data;
    raw.create_date = new Date().toISOString();
    raw.chat = `${raw.name} - ${humanizedDateTime()}`;
    raw.fav = false;
    if (raw.spec !== undefined) {
        if (!data) throw new ApiError(422, 'validation', 'Versioned cards require a data object.');
        if (!object(data.extensions)) data.extensions = {};
        data.extensions.fav = false;
        const fields: Record<string, unknown> = {
            name: data.name, description: data.description, personality: data.personality, scenario: data.scenario,
            first_mes: data.first_mes, mes_example: data.mes_example, talkativeness: data.extensions.talkativeness,
            fav: data.extensions.fav, tags: data.tags,
        };
        // readFromV2 assigns even absent values; JSON serialization omits them.
        Object.assign(raw, fields);
    } else {
        if (typeof raw.creator_notes === 'string') raw.creator_notes = raw.creator_notes.replace("Creator's notes go here.", '');
        for (const field of ['description', 'personality', 'scenario', 'first_mes', 'mes_example']) raw[field] = raw[field] ?? '';
        raw.creatorcomment = raw.creatorcomment ?? raw.creator_notes ?? '';
        raw.avatar = 'none';
        raw.talkativeness = raw.talkativeness || 0.5;
        raw.creator = raw.creator ?? '';
        raw.tags = typeof raw.tags === 'string' ? raw.tags.split(',').map((tag: string) => tag.trim()).filter(Boolean) : raw.tags || [];
    }
    return raw;
}

type SpritePlan = { directory: string; writes: Array<{ name: string; bytes: Buffer }> };
function prepareSprites(session: HeadlessSession, raw: Data): SpritePlan | null {
    const data = raw.spec !== undefined && object(raw.data) ? raw.data : undefined;
    const risu = object(data?.extensions?.risuai) ? data.extensions.risuai : undefined;
    if (!risu || !data?.name) return null;
    const images: unknown[] = [];
    for (const key of ['additionalAssets', 'emotions']) {
        if (Array.isArray(risu[key])) {
            if (images.length + risu[key].length > 256) throw new ApiError(413, 'validation', 'Embedded sprite inventory exceeds 256 images.');
            images.push(...risu[key]);
        }
    }
    if (!images.length) return null;
    const directory = path.join(session.directories.characters, safeAssetName(data.name, 'Sprite directory'));
    ownedDirectory(session, directory);
    const snapshot = inventory(directory, () => true, true);
    const existing = snapshot.chain.at(-1)?.endsWith(':missing') ? [] : fs.readdirSync(directory).map(name => path.parse(name).name);
    const writes: SpritePlan['writes'] = [];
    const labels = new Set(existing);
    let total = 0;
    for (const image of images) {
        if (!Array.isArray(image) || image.length < 2 || typeof image[0] !== 'string') throw new ApiError(400, 'validation', 'Embedded sprites must contain label/base64 pairs.');
        const label = safeAssetName(image[0], 'Sprite label');
        // Source matches exact labels against any existing extension before decoding.
        if (labels.has(label)) continue;
        const bytes = decode(image[1]);
        total += bytes.length;
        if (total > MAX_BYTES) throw new ApiError(413, 'validation', 'Embedded sprites exceed 4 MiB in total.');
        let type;
        try { type = imageSize(bytes).type; } catch { throw new ApiError(422, 'validation', 'Embedded sprite is not a supported image.'); }
        const mime = type === 'jpg' ? 'jpeg' : type === 'tif' ? 'tiff' : type;
        inspectSourceImage(`data:image/${mime};base64,${image[1]}`);
        const duplicate = writes.findIndex(sprite => sprite.name === `${label}.png`);
        if (duplicate < 0) writes.push({ name: `${label}.png`, bytes });
        else writes[duplicate] = { name: `${label}.png`, bytes };
    }
    delete risu.additionalAssets;
    delete risu.emotions;
    return { directory, writes };
}

/** Effect-free preparation followed by source sprite → PNG → render → embedded-WI publication. */
export async function importSourceCharacter(
    session: HeadlessSession, input: SourceCharacterImportInput,
    options: {
        selection: Readonly<HelperSelection>; assertActive(): void; beforePublish?(): Promise<void>;
        afterCard?(saved: { id: string; revision: string; requestedAvatar: string }): Promise<void>;
        protectCard?(card: Record<string, unknown>, previous: Record<string, unknown> | null): Record<string, unknown>;
    },
): Promise<SourceCharacterImportResult> {
    options.assertActive();
    if (typeof input.name !== 'string') throw new ApiError(400, 'validation', 'Character import name must be text.');
    // Helper and backend strip independently; e.g. A.json.png requests A.json.png but saves A.png.
    const preserved = safeName(input.name.replace(/\.(?:png|json)$/, ''), 'Preserved character name');
    const requestedAvatar = `${preserved}.png`, id = safeName(path.parse(preserved).name, 'Character ID');
    const image = decode(input.dataBase64);
    inspectSourceImage(`data:image/png;base64,${input.dataBase64}`);
    let raw;
    try { raw = JSON.parse(readCard(image)); } catch { throw new ApiError(422, 'validation', 'Imported PNG does not contain valid character metadata.'); }
    if (!object(raw)) throw new ApiError(400, 'validation', 'A character card object is required.');
    ownedDirectory(session, session.directories.characters);
    ownedDirectory(session, session.directories.worlds);
    let characterInventory = inventory(session.directories.characters, name => name.endsWith('.png'), true);
    const cards = catalog(session);
    same(characterInventory, inventory(session.directories.characters, name => name.endsWith('.png'), true));
    const destination = cards.find(card => card.id === id);
    const old = preserved === 'current' ? cards.find(card => card.id === options.selection.characterId)
        : cards.find(card => card.name.toLowerCase() === preserved.toLowerCase() || card.avatar.toLowerCase() === preserved.toLowerCase());
    const oldWorld = old ? normalizeCharacterData(old.raw).extensions?.world : undefined;
    let worldInventory = inventory(session.directories.worlds, name => name.endsWith('.json'), false);
    let oldBook: { name: string; revision: string } | undefined;
    if (oldWorld) {
        try { oldBook = getWorldBook(session, oldWorld); }
        catch (error) { if (!(error instanceof ApiError) || error.status !== 404) throw error; }
    }
    raw = normalize(raw);
    const sprites = prepareSprites(session, raw);
    let spriteInventory = sprites ? inventory(sprites.directory, () => true, true) : undefined;
    if (options.protectCard) raw = options.protectCard(raw, destination?.raw ?? null);
    let worldPlan: { name: string; body: { expectedRevision: string | null; book: unknown } } | undefined;
    // A requested avatar need not equal the backend destination after its second suffix removal.
    const postCard = requestedAvatar === `${id}.png` ? raw : cards.find(card => card.avatar === requestedAvatar)?.raw;
    const embedded = postCard ? normalizeCharacterData(postCard).character_book : undefined;
    if (oldBook && embedded) {
        if (!object(embedded) || !Array.isArray(embedded.entries) || embedded.entries.length > 20000) throw new ApiError(400, 'validation', 'Embedded character book entries must be a bounded array.');
        const name = safeName(embedded.name, 'Embedded World Info name');
        let current;
        try { current = getWorldBook(session, name); } catch (error) { if (!(error instanceof ApiError) || error.status !== 404) throw error; }
        let book;
        try { book = convertCharacterBook(structuredClone(embedded)); }
        catch { throw new ApiError(400, 'validation', 'Embedded character book cannot be converted.'); }
        worldPlan = { name, body: { expectedRevision: current?.revision ?? null, book } };
        preflightWorldBookSave(session, name, worldPlan.body);
    }
    const guard = () => {
        options.assertActive();
        if (globalThis.DATA_ROOT) acquireGenerationOwner(globalThis.DATA_ROOT);
        assertCharacterIdle(session.handle, id, session.directories);
        same(characterInventory, inventory(session.directories.characters, name => name.endsWith('.png'), true));
        same(worldInventory, inventory(session.directories.worlds, name => name.endsWith('.json'), false));
        if (sprites && spriteInventory) same(spriteInventory, inventory(sprites.directory, () => true, true));
        if (oldBook && getWorldBook(session, oldBook.name).revision !== oldBook.revision) throw conflict();
        if (worldPlan) preflightWorldBookSave(session, worldPlan.name, worldPlan.body);
    };
    const publishCard = prepareCharacterSave(session, {
        characterId: id, card: raw, image, create: !destination, expectedRevision: destination?.revision, assertActive: guard,
    });
    guard();
    if (options.beforePublish) { await options.beforePublish(); guard(); }
    let attempted = false;
    try {
        guard();
        if (sprites && sprites.writes.length) {
            // No await between the final fences and each exclusive file publication.
            if (spriteInventory!.chain.at(-1)?.endsWith(':missing')) {
                attempted = true;
                spriteInventory = createDirectory(sprites.directory, spriteInventory!);
                characterInventory = advance(characterInventory, inventory(session.directories.characters, name => name.endsWith('.png'), true));
            }
            for (const sprite of sprites.writes) {
                guard(); attempted = true;
                const file = path.join(sprites.directory, sprite.name);
                const descriptor = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0), 0o600);
                try { fs.writeFileSync(descriptor, sprite.bytes); fs.fsyncSync(descriptor); } finally { fs.closeSync(descriptor); }
                syncDirectory(sprites.directory);
                spriteInventory = advance(spriteInventory!, inventory(sprites.directory, () => true, true), sprite.name, hash(sprite.bytes));
            }
        }
        if (characterInventory.chain.at(-1)?.endsWith(':missing')) {
            attempted = true;
            characterInventory = createDirectory(session.directories.characters, characterInventory);
        }
        guard(); attempted = true;
        const saved = publishCard();
        characterInventory = advance(characterInventory, inventory(session.directories.characters, name => name.endsWith('.png'), true), `${id}.png`, saved.revision);
        const result = { id, revision: saved.revision, requestedAvatar };
        guard();
        if (options.afterCard) { await options.afterCard(result); guard(); }
        if (worldPlan) {
            guard();
            if (worldInventory.chain.at(-1)?.endsWith(':missing')) {
                createDirectory(session.directories.worlds, worldInventory);
                worldInventory = advance(worldInventory, inventory(session.directories.worlds, name => name.endsWith('.json'), false));
            }
            const published = saveWorldBook(session, worldPlan.name, worldPlan.body, guard);
            // Own writes establish the new expected book/catalog; never compare to an obsolete digest.
            if (published.revision !== hash(Buffer.from(JSON.stringify(worldPlan.body.book)))) throw conflict();
            if (oldBook?.name === worldPlan.name) oldBook = published;
            worldInventory = advance(worldInventory, inventory(session.directories.worlds, name => name.endsWith('.json'), false), `${worldPlan.name}.json`);
            worldPlan = undefined;
            guard();
        }
        return { ...result, response: { status: 200, statusText: 'OK', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ file_name: id }) }, requiresReview: true };
    } catch (error) {
        if (!attempted) throw error;
        throw new ApiError(409, 'unknown', 'Character import publication was attempted and may be partially applied, including sprites, PNG, greeting or World Info. Inspect saved state. Do not automatically retry.', { details: { id, requestedAvatar }, retryable: false });
    }
}
