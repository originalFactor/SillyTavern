import fs from 'node:fs';
import type { BigIntStats } from 'node:fs';
import path from 'node:path';
import { imageSize } from 'image-size';
import { SourceImageJimp } from './source-image-codecs.js';
import { ApiError } from './contract.js';
import type { HeadlessSession } from './session.js';

const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const MAX_IMAGE_PIXELS = 16_000_000;
const MAX_BASE64_LENGTH = Math.ceil(MAX_IMAGE_BYTES / 3) * 4;
const DATA_URL_LENGTH_ALLOWANCE = 64;
const WINDOWS_RESERVED = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?$/i;
const EXTRA_WINDOWS_RESERVED = /^(?:CONIN\$|CONOUT\$|CLOCK\$|COM[¹²³]|LPT[¹²³])$/iu;
const MIME_BY_IMAGE_TYPE: Readonly<Record<string, string>> = Object.freeze({
    bmp: 'image/bmp',
    gif: 'image/gif',
    jpeg: 'image/jpeg',
    jpg: 'image/jpeg',
    png: 'image/png',
    tif: 'image/tiff',
    tiff: 'image/tiff',
    webp: 'image/webp',
});

type ParsedDataUrl = { declaredMimeType: string; base64: string; bytes: Buffer };
export type SourceImage = { mimeType: string; base64: string; width: number; height: number; orientation: number; byteLength: number };
type ImageDimensions = { width: number; height: number; type?: string; orientation?: number };
type FileIdentity = { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint };

function validationError(message: string) {
    return new ApiError(400, 'validation', message);
}

function parseDataUrl(dataUrl: string): ParsedDataUrl {
    if (typeof dataUrl !== 'string') throw validationError('Image input must be a strict base64 data URL.');
    if (dataUrl.length > MAX_BASE64_LENGTH + DATA_URL_LENGTH_ALLOWANCE) {
        throw new ApiError(413, 'validation', 'Images may not exceed 4 MiB.');
    }
    const match = /^data:(image\/(?:bmp|gif|jpeg|png|tiff|webp));base64,([A-Za-z0-9+/]*={0,2})$/i.exec(dataUrl);
    if (!match || !match[2]) throw validationError('Image input must be a strict supported raster data URL.');

    const declaredMimeType = match[1].toLowerCase();
    const base64 = match[2];
    if (base64.length > MAX_BASE64_LENGTH) throw new ApiError(413, 'validation', 'Images may not exceed 4 MiB.');
    if (base64.length % 4 !== 0) {
        throw validationError('Image data must use canonical base64.');
    }

    const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0;
    if (padding) {
        const last = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'.indexOf(base64[base64.length - padding - 1]);
        if (last < 0 || (last & (padding === 2 ? 15 : 3)) !== 0) throw validationError('Image data must use canonical base64.');
    }
    const expectedLength = base64.length / 4 * 3 - padding;
    if (!Number.isSafeInteger(expectedLength) || expectedLength < 1) throw validationError('Image data must contain bytes.');
    if (expectedLength > MAX_IMAGE_BYTES) throw new ApiError(413, 'validation', 'Images may not exceed 4 MiB.');
    const bytes = Buffer.from(base64, 'base64');
    if (bytes.length !== expectedLength) throw validationError('Image data must use canonical base64.');
    return { declaredMimeType, base64, bytes };
}

function inspectBytes(bytes: Buffer, declaredMimeType?: string, base64?: string): SourceImage {
    if (bytes.length < 1) throw validationError('Image data must contain bytes.');
    if (bytes.length > MAX_IMAGE_BYTES) throw new ApiError(413, 'validation', 'Images may not exceed 4 MiB.');

    let dimensions: ImageDimensions;
    try {
        dimensions = imageSize(bytes);
    } catch {
        throw new ApiError(422, 'validation', 'Image data is not a supported raster image.');
    }
    const mimeType = MIME_BY_IMAGE_TYPE[String(dimensions.type ?? '').toLowerCase()];
    if (!mimeType || (declaredMimeType !== undefined && declaredMimeType !== mimeType)) {
        throw new ApiError(422, 'validation', 'Image MIME type does not match its image data.');
    }
    const { width, height } = dimensions;
    if (!Number.isSafeInteger(width) || width <= 0 || !Number.isSafeInteger(height) || height <= 0) {
        throw new ApiError(422, 'validation', 'Image dimensions are invalid.');
    }
    if (width * height > MAX_IMAGE_PIXELS) throw new ApiError(413, 'validation', 'Images may not exceed 16 megapixels.');
    return { mimeType, base64: base64 ?? bytes.toString('base64'), width, height, orientation: dimensions.orientation ?? 1, byteLength: bytes.length };
}

/** Validates canonical base64 data URLs, sniffed raster MIME, dimensions, and the shared image budgets. */
export function inspectSourceImage(dataUrl: string): SourceImage {
    const parsed = parseDataUrl(dataUrl);
    return inspectBytes(parsed.bytes, parsed.declaredMimeType, parsed.base64);
}

function errorCode(error: unknown): unknown {
    return error && typeof error === 'object' && 'code' in error ? error.code : undefined;
}

function safeDirectoryChain(directory: string, chain?: string[]) {
    const absolute = path.resolve(directory);
    const root = path.parse(absolute).root;
    let current = root;
    for (const part of absolute.slice(root.length).split(path.sep).filter(Boolean)) {
        current = path.join(current, part);
        let stat: BigIntStats;
        try {
            stat = fs.lstatSync(current, { bigint: true });
        } catch (error) {
            if (errorCode(error) === 'ENOENT') return false;
            throw new ApiError(422, 'storage', 'Image storage could not be verified safely.');
        }
        if (stat.isSymbolicLink() || !stat.isDirectory()) throw new ApiError(422, 'storage', 'Image storage is not a regular directory.');
        chain?.push(`${stat.dev}:${stat.ino}`);
    }
    return true;
}

function fileIdentity(stat: FileIdentity) {
    return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

function safeImageFilePath(session: HeadlessSession, url: string) {
    if (typeof url !== 'string' || url.length > 2048 || /[?#]/.test(url)) {
        throw validationError('Image URL must be a local account image or file path.');
    }
    const local = url.startsWith('/') ? url : `/${url}`;
    const images = local.startsWith('/user/images/');
    const prefix = images ? '/user/images/' : '/user/files/';
    if (!local.startsWith(prefix) || (!images && local.includes('%'))) {
        throw validationError('Image URL must be a local account image or file path.');
    }
    let names: string[];
    try { names = local.slice(prefix.length).split('/').map(name => decodeURIComponent(name)); }
    catch { throw validationError('Image URL contains invalid path encoding.'); }
    if (names.length > (images ? 16 : 1) || names.some(name => {
        const deviceName = name.split('.')[0].replace(/[. ]+$/, '');
        return !name || Buffer.byteLength(name, 'utf8') > 255 || name === '.' || name === '..'
            || name.includes('/') || name.includes('\\') || /[<>:"|?*\u0000-\u001f\u007f-\u009f]/.test(name)
            || /[. ]$/.test(name) || Buffer.from(name, 'utf8').toString('utf8') !== name
            || WINDOWS_RESERVED.test(deviceName) || EXTRA_WINDOWS_RESERVED.test(deviceName);
    })) throw validationError('Image URL must contain safe account path segments.');

    let file: string;
    try {
        const root = path.resolve(session.directories.root);
        const directory = path.resolve(images ? session.directories.userImages : session.directories.files);
        if (directory !== path.resolve(root, 'user', images ? 'images' : 'files')) throw new Error('invalid account directory');
        file = path.resolve(directory, ...names);
    } catch {
        throw new ApiError(422, 'storage', 'Image storage is unavailable.');
    }
    return { directory: path.dirname(file), file };
}

function readImageFile(session: HeadlessSession, url: string): Buffer {
    const { directory, file } = safeImageFilePath(session, url);
    return readRasterFile(directory, file);
}

/** Accept only catalogued backgrounds. The generic source image API remains confined to user media. */
export function readBackgroundImage(session: HeadlessSession, choice: { custom: boolean; bgfile: string }): Buffer {
    const name = choice.bgfile;
    if (choice.custom && /^\/?user\/images\//.test(name)) return readImageFile(session, name);
    const directory = path.resolve(session.directories.backgrounds);
    if (choice.custom || directory !== path.resolve(session.directories.root, 'backgrounds') || !name || name === '.' || name === '..'
        || /[\\/:\x00-\x1f]/.test(name) || WINDOWS_RESERVED.test(name) || EXTRA_WINDOWS_RESERVED.test(name)) {
        throw validationError('Invalid account background.');
    }
    return readRasterFile(directory, path.join(directory, name));
}

function readRasterFile(directory: string, file: string, maxBytes = MAX_IMAGE_BYTES): Buffer {
    const initialChain: string[] = [];
    if (!safeDirectoryChain(directory, initialChain)) throw new ApiError(422, 'storage', 'Image storage is unavailable.');

    let initial: BigIntStats;
    try {
        initial = fs.lstatSync(file, { bigint: true });
    } catch (error) {
        if (errorCode(error) === 'ENOENT') throw new ApiError(404, 'not_found', 'Image file was not found.');
        throw new ApiError(422, 'storage', 'Image file could not be inspected safely.');
    }
    if (initial.isSymbolicLink() || !initial.isFile()) throw new ApiError(422, 'storage', 'Image file is not a regular file.');
    if (initial.size > BigInt(maxBytes)) throw new ApiError(413, 'validation', 'Media file exceeds its byte limit.');

    let descriptor: number | undefined;
    try {
        const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
        descriptor = fs.openSync(file, flags);
        const before = fs.fstatSync(descriptor, { bigint: true });
        if (!before.isFile()) throw new ApiError(422, 'storage', 'Image file is not a regular file.');
        if (before.size > BigInt(maxBytes)) throw new ApiError(413, 'validation', 'Media file exceeds its byte limit.');
        if (fileIdentity(initial) !== fileIdentity(before)) throw new ApiError(409, 'conflict', 'Image file changed while being read.');

        const buffer = Buffer.alloc(Number(before.size) + 1);
        let length = 0;
        while (length < buffer.length) {
            const count = fs.readSync(descriptor, buffer, length, buffer.length - length, null);
            if (!count) break;
            length += count;
        }
        const after = fs.fstatSync(descriptor, { bigint: true });
        const currentChain: string[] = [];
        let current: BigIntStats;
        try {
            if (!safeDirectoryChain(directory, currentChain)) throw new Error('missing directory');
            current = fs.lstatSync(file, { bigint: true });
        } catch {
            throw new ApiError(409, 'conflict', 'Image storage changed while being read.');
        }
        if (initialChain.length !== currentChain.length || initialChain.some((entry, index) => entry !== currentChain[index])
            || length !== Number(before.size) || fileIdentity(before) !== fileIdentity(after) || fileIdentity(after) !== fileIdentity(current)
            || current.isSymbolicLink() || !current.isFile()) {
            throw new ApiError(409, 'conflict', 'Image storage changed while being read.');
        }
        return buffer.subarray(0, length);
    } catch (error) {
        if (error instanceof ApiError) throw error;
        throw new ApiError(422, 'storage', 'Image file could not be read safely.');
    } finally {
        if (descriptor !== undefined) {
            try { fs.closeSync(descriptor); } catch { /* Keep filesystem errors inside the API error boundary. */ }
        }
    }
}

/** Resolves validated data URLs or no-follow files in the authenticated account's user/files or user/images tree. */
export function readSourceImage(session: HeadlessSession, url: string): string {
    if (typeof url === 'string' && url.startsWith('data:')) {
        inspectSourceImage(url);
        return url;
    }
    const bytes = readImageFile(session, url);
    const image = inspectBytes(bytes);
    return `data:${image.mimeType};base64,${image.base64}`;
}

/** Shared account-local no-follow reader; callers must validate the returned media container. */
export function readSourceMediaFile(session: HeadlessSession, url: string, maxBytes: number): Buffer {
    const { directory, file } = safeImageFilePath(session, url);
    return readRasterFile(directory, file, maxBytes);
}

function validateThumbnailBound(value: number | null, name: string): number | null {
    if (value === null) return null;
    if (!Number.isSafeInteger(value) || value <= 0) throw validationError(`${name} must be a positive safe integer or null.`);
    return value;
}

function thumbnailDimensions(width: number, height: number, maxWidth: number | null, maxHeight: number | null) {
    const scale = Math.min(1, maxWidth === null ? 1 : maxWidth / width, maxHeight === null ? 1 : maxHeight / height);
    return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

function flattenTransparency(data: Buffer) {
    for (let offset = 0; offset < data.length; offset += 4) {
        const alpha = data[offset + 3];
        if (alpha !== 255) {
            const inverseAlpha = 255 - alpha;
            data[offset] = Math.round((data[offset] * alpha + 255 * inverseAlpha) / 255);
            data[offset + 1] = Math.round((data[offset + 1] * alpha + 255 * inverseAlpha) / 255);
            data[offset + 2] = Math.round((data[offset + 2] * alpha + 255 * inverseAlpha) / 255);
            data[offset + 3] = 255;
        }
    }
}

async function decodeRaster(bytes: Buffer, image: SourceImage) {
    const decoded = await SourceImageJimp.read(bytes).catch(() => {
        throw new ApiError(422, 'validation', 'Image data could not be decoded safely.');
    });
    const { width, height } = decoded.bitmap;
    // Jimp normalizes its EXIF orientation to 1 after rotating; retain the inspected header value.
    const swapsDimensions = image.mimeType === 'image/jpeg' && image.orientation >= 5 && image.orientation <= 8;
    const expectedWidth = swapsDimensions ? image.height : image.width;
    const expectedHeight = swapsDimensions ? image.width : image.height;
    if (!Number.isSafeInteger(width) || width <= 0 || !Number.isSafeInteger(height) || height <= 0
        || width * height > MAX_IMAGE_PIXELS || width !== expectedWidth || height !== expectedHeight) {
        throw new ApiError(422, 'validation', 'Decoded image dimensions are invalid.');
    }
    return decoded;
}

/** Source ThemeGenerator samples the longest side at 150px without flattening transparency. */
export async function backgroundPixels(bytes: Buffer) {
    const decoded = await decodeRaster(bytes, inspectBytes(bytes, undefined, ''));
    const { width, height } = decoded.bitmap;
    const scale = Math.min(1, 150 / Math.max(width, height));
    if (scale < 1) {
        const w = Math.floor(width * scale), h = Math.floor(height * scale);
        if (!w || !h) return Buffer.alloc(0);
        decoded.resize({ w, h });
    }
    return decoded.bitmap.data;
}

/** Creates a source-compatible aspect-preserving JPEG thumbnail; null bounds retain the corresponding source dimension. */
export async function thumbnailSourceImage(dataUrl: string, maxWidth: number | null, maxHeight: number | null): Promise<string> {
    const parsed = parseDataUrl(dataUrl);
    const image = inspectBytes(parsed.bytes, parsed.declaredMimeType, parsed.base64);
    maxWidth = validateThumbnailBound(maxWidth, 'maxWidth');
    maxHeight = validateThumbnailBound(maxHeight, 'maxHeight');

    // JPEG with no requested resize already satisfies the output format without decoding.
    if (image.mimeType === 'image/jpeg' && maxWidth === null && maxHeight === null) {
        return `data:image/jpeg;base64,${parsed.base64}`;
    }

    const decoded = await decodeRaster(parsed.bytes, image);
    const { width, height } = decoded.bitmap;
    const target = thumbnailDimensions(width, height, maxWidth, maxHeight);
    if (target.width !== width || target.height !== height) decoded.resize({ w: target.width, h: target.height });
    flattenTransparency(decoded.bitmap.data);

    let output: Buffer;
    try {
        output = await decoded.getBuffer('image/jpeg', { quality: 92 });
    } catch {
        throw new ApiError(422, 'validation', 'Image could not be converted to JPEG.');
    }
    if (output.length > MAX_IMAGE_BYTES) throw new ApiError(413, 'validation', 'Converted images may not exceed 4 MiB.');
    return `data:image/jpeg;base64,${output.toString('base64')}`;
}
