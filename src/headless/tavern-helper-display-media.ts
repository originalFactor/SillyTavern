import fs from 'node:fs';
import type { BigIntStats } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { TextDecoder } from 'node:util';
import { imageSize } from 'image-size';
import { ApiError } from './contract.js';
import type { HeadlessSession } from './session.js';
import { inspectSourceImage } from './source-image.js';
import { inspectSourceWebm } from './source-av.js';

const MAX_MEDIA_BYTES = 8 * 1024 * 1024;
const MAX_VALIDATED_IMAGE_BYTES = 4 * 1024 * 1024;
const UTF8_DECODER = new TextDecoder('utf-8');
const WINDOWS_RESERVED = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?$/i;
const EXTRA_WINDOWS_RESERVED = /^(?:CONIN\$|CONOUT\$|CLOCK\$|COM[¹²³]|LPT[¹²³])$/iu;
const IMAGE_MIME_BY_TYPE: Readonly<Record<string, string>> = Object.freeze({
    bmp: 'image/bmp',
    gif: 'image/gif',
    jpeg: 'image/jpeg',
    jpg: 'image/jpeg',
    png: 'image/png',
    tif: 'image/tiff',
    tiff: 'image/tiff',
    webp: 'image/webp',
});
const MP4_SUPPORTED_BRANDS: Readonly<Record<string, true>> = Object.freeze({
    isom: true,
    iso2: true,
    mp41: true,
    mp42: true,
    avc1: true,
    'M4V ': true,
    dash: true,
    MSNV: true,
    '3gp4': true,
    '3gp5': true,
});

type DirectorySnapshot = { identities: string[] };
type FileStats = BigIntStats;

function validationError(message: string): ApiError {
    return new ApiError(400, 'validation', message);
}

function errorCode(error: unknown): unknown {
    return error && typeof error === 'object' && 'code' in error ? error.code : undefined;
}

/** Resolve source account media URLs exactly once; mutations may restrict ownership to images. */
export function resolveSourceDisplayMediaPath(session: HeadlessSession, url: string, imagesOnly = false) {
    if (typeof url !== 'string' || url.length > 2048 || /[?#]/.test(url)) {
        throw validationError('Media URL must identify a local account image or file.');
    }

    const local = url.startsWith('/') ? url : `/${url}`;
    const isImage = local.startsWith('/user/images/');
    const prefix = isImage ? '/user/images/' : '/user/files/';
    if (imagesOnly && !isImage || !local.startsWith(prefix) || /%(?:2f|5c|00)/i.test(local)) {
        throw validationError('Media URL must identify a local account image or file.');
    }

    let names: string[];
    try {
        names = local.slice(prefix.length).split('/').map(segment => decodeURIComponent(segment));
    } catch {
        throw validationError('Media URL contains invalid path encoding.');
    }
    if (names.length > (isImage ? 16 : 1) || names.some(name => {
        const deviceName = name.split('.')[0].replace(/[. ]+$/, '');
        return !name || Buffer.byteLength(name, 'utf8') > 255 || name === '.' || name === '..'
            || name.includes('/') || name.includes('\\') || /%(?:2f|5c|00)/i.test(name)
            || /[<>:"|?*\u0000-\u001f\u007f-\u009f]/.test(name) || /[. ]$/.test(name)
            || Buffer.from(name, 'utf8').toString('utf8') !== name
            || WINDOWS_RESERVED.test(deviceName) || EXTRA_WINDOWS_RESERVED.test(deviceName);
    })) {
        throw validationError('Media URL must contain safe account path segments.');
    }

    let directory: string;
    let file: string;
    try {
        const root = path.resolve(session.directories.root);
        const key = isImage ? 'userImages' : 'files';
        directory = path.resolve(session.directories[key]);
        const expectedDirectory = path.resolve(root, 'user', isImage ? 'images' : 'files');
        if (directory !== expectedDirectory) throw new Error('invalid account directory');
        file = path.resolve(directory, ...names);
        if (path.relative(directory, file).startsWith(`..${path.sep}`) || path.relative(directory, file) === '..') {
            throw new Error('invalid account file');
        }
    } catch {
        throw new ApiError(422, 'storage', 'Media storage is unavailable.');
    }
    return file;
}

/** Check every directory component without following links and retain its identity for the final fence. */
function snapshotDirectoryChain(directory: string): DirectorySnapshot {
    const absolute = path.resolve(directory);
    const root = path.parse(absolute).root;
    let current = root;
    const identities: string[] = [];
    for (const part of absolute.slice(root.length).split(path.sep).filter(Boolean)) {
        current = path.join(current, part);
        let stat: FileStats;
        try {
            stat = fs.lstatSync(current, { bigint: true });
        } catch {
            throw new ApiError(422, 'storage', 'Media storage could not be verified safely.');
        }
        if (stat.isSymbolicLink() || !stat.isDirectory()) {
            throw new ApiError(422, 'storage', 'Media storage is not a regular directory.');
        }
        identities.push(`${stat.dev}:${stat.ino}`);
    }
    return { identities };
}

function fileIdentity(stat: FileStats): string {
    return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

function missingFileError(error: unknown): never {
    if (errorCode(error) === 'ENOENT') throw new ApiError(404, 'not_found', 'Media file was not found.');
    throw new ApiError(422, 'storage', 'Media file could not be inspected safely.');
}

function readFileSnapshot(session: HeadlessSession, url: string): Buffer {
    const file = resolveSourceDisplayMediaPath(session, url);
    const initialDirectory = snapshotDirectoryChain(path.dirname(file));

    let initial: FileStats;
    try {
        initial = fs.lstatSync(file, { bigint: true });
    } catch (error) {
        missingFileError(error);
    }
    if (initial.isSymbolicLink() || !initial.isFile()) {
        throw new ApiError(422, 'storage', 'Media file is not a regular file.');
    }
    if (initial.size > BigInt(MAX_MEDIA_BYTES)) {
        throw new ApiError(413, 'validation', 'Media files may not exceed 8 MiB.');
    }

    let descriptor: number | undefined;
    try {
        const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
        try {
            descriptor = fs.openSync(file, flags);
        } catch (error) {
            if (errorCode(error) === 'ENOENT' || errorCode(error) === 'ELOOP') {
                throw new ApiError(409, 'conflict', 'Media file changed while being opened.');
            }
            throw error;
        }

        const before = fs.fstatSync(descriptor, { bigint: true });
        if (!before.isFile()) throw new ApiError(422, 'storage', 'Media file is not a regular file.');
        if (before.size > BigInt(MAX_MEDIA_BYTES)) {
            throw new ApiError(413, 'validation', 'Media files may not exceed 8 MiB.');
        }
        if (fileIdentity(initial) !== fileIdentity(before)) {
            throw new ApiError(409, 'conflict', 'Media file changed while being opened.');
        }

        // One byte beyond the observed size detects growth while keeping the read bounded by the cap.
        const buffer = Buffer.allocUnsafe(Math.min(MAX_MEDIA_BYTES + 1, Number(before.size) + 1));
        let length = 0;
        while (length < buffer.length) {
            const count = fs.readSync(descriptor, buffer, length, buffer.length - length, null);
            if (!count) break;
            length += count;
        }

        const after = fs.fstatSync(descriptor, { bigint: true });
        let current: FileStats;
        let finalDirectory: DirectorySnapshot;
        try {
            finalDirectory = snapshotDirectoryChain(path.dirname(file));
            current = fs.lstatSync(file, { bigint: true });
        } catch {
            throw new ApiError(409, 'conflict', 'Media storage changed while being read.');
        }
        if (initialDirectory.identities.length !== finalDirectory.identities.length
            || initialDirectory.identities.some((identity, index) => identity !== finalDirectory.identities[index])
            || length !== Number(before.size)
            || fileIdentity(before) !== fileIdentity(after)
            || fileIdentity(after) !== fileIdentity(current)
            || current.isSymbolicLink() || !current.isFile()) {
            throw new ApiError(409, 'conflict', 'Media storage changed while being read.');
        }
        return buffer.subarray(0, length);
    } catch (error) {
        if (error instanceof ApiError) throw error;
        throw new ApiError(422, 'storage', 'Media file could not be read safely.');
    } finally {
        if (descriptor !== undefined) {
            try { fs.closeSync(descriptor); } catch { /* Keep filesystem details inside the API boundary. */ }
        }
    }
}

function sniffWav(bytes: Buffer): boolean {
    if (bytes.length < 44 || bytes.toString('ascii', 0, 4) !== 'RIFF' || bytes.toString('ascii', 8, 12) !== 'WAVE'
        || bytes.readUInt32LE(4) !== bytes.length - 8) return false;

    let hasFormat = false;
    let hasData = false;
    let offset = 12;
    while (offset < bytes.length) {
        if (offset + 8 > bytes.length) return false;
        const kind = bytes.toString('ascii', offset, offset + 4);
        const size = bytes.readUInt32LE(offset + 4);
        const body = offset + 8;
        const end = body + size;
        if (end > bytes.length) return false;
        if (kind === 'fmt ') {
            if (size < 16) return false;
            const format = bytes.readUInt16LE(body);
            const channels = bytes.readUInt16LE(body + 2);
            const sampleRate = bytes.readUInt32LE(body + 4);
            const byteRate = bytes.readUInt32LE(body + 8);
            const blockAlign = bytes.readUInt16LE(body + 12);
            const bitsPerSample = bytes.readUInt16LE(body + 14);
            if (![1, 3, 6, 7, 0xfffe].includes(format) || !channels || !sampleRate || !byteRate || !blockAlign || !bitsPerSample) return false;
            hasFormat = true;
        } else if (kind === 'data' && size > 0) {
            hasData = true;
        }
        offset = end + (size & 1);
        if (offset > bytes.length) return false;
    }
    return hasFormat && hasData;
}

const MPEG1_BITRATES: Readonly<Record<number, readonly number[]>> = Object.freeze({
    1: [0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448],
    2: [0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384],
    3: [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320],
});
const MPEG2_BITRATES: Readonly<Record<number, readonly number[]>> = Object.freeze({
    1: [0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256],
    2: [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
    3: [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
});

function hasMpegFrame(bytes: Buffer, offset: number): boolean {
    if (offset + 4 > bytes.length) return false;
    const header = bytes.readUInt32BE(offset);
    const version = (header >>> 19) & 0b11;
    const layer = (header >>> 17) & 0b11;
    const bitrateIndex = (header >>> 12) & 0b1111;
    const sampleRateIndex = (header >>> 10) & 0b11;
    if ((header >>> 21) !== 0x7ff || version === 1 || layer === 0
        || bitrateIndex === 0 || bitrateIndex === 15 || sampleRateIndex === 3) return false;
    const layerNumber = 4 - layer;
    const bitrate = (version === 3 ? MPEG1_BITRATES : MPEG2_BITRATES)[layerNumber]?.[bitrateIndex];
    if (bitrate === undefined) return false;
    const baseSampleRate = [44100, 48000, 32000][sampleRateIndex];
    const sampleRate = version === 3 ? baseSampleRate : version === 2 ? baseSampleRate / 2 : baseSampleRate / 4;
    const padding = (header >>> 9) & 1;
    const frameLength = layerNumber === 1
        ? Math.floor(12 * bitrate * 1000 / sampleRate + padding) * 4
        : Math.floor((layerNumber === 3 && version !== 3 ? 72 : 144) * bitrate * 1000 / sampleRate + padding);
    return frameLength >= 4 && offset + frameLength <= bytes.length;
}

function sniffMp3(bytes: Buffer): boolean {
    let frameOffset = 0;
    if (bytes.length >= 10 && bytes.toString('ascii', 0, 3) === 'ID3') {
        const majorVersion = bytes[3];
        const flags = bytes[5];
        if (majorVersion < 2 || majorVersion > 4 || (flags & 0x0f) !== 0
            || (majorVersion === 2 && (flags & 0x40) !== 0)) return false;
        const tagSize = bytes[6] * 0x200000 + bytes[7] * 0x4000 + bytes[8] * 0x80 + bytes[9];
        if ((bytes[6] | bytes[7] | bytes[8] | bytes[9]) & 0x80) return false;
        frameOffset = 10 + tagSize + (majorVersion === 4 && (flags & 0x10) !== 0 ? 10 : 0);
    }
    return hasMpegFrame(bytes, frameOffset);
}

function sniffOgg(bytes: Buffer): boolean {
    if (bytes.length < 28 || bytes.toString('ascii', 0, 4) !== 'OggS' || bytes[4] !== 0 || (bytes[5] & 0xf8) !== 0) return false;
    const segmentCount = bytes[26];
    const tableEnd = 27 + segmentCount;
    if (segmentCount === 0 || tableEnd >= bytes.length) return false;
    let packetLength = 0;
    let firstPacketComplete = false;
    for (let index = 0; index < segmentCount; index++) {
        packetLength += bytes[27 + index];
        if (bytes[27 + index] < 255) {
            firstPacketComplete = true;
            break;
        }
    }
    if (!firstPacketComplete || packetLength > bytes.length - tableEnd) return false;
    const packet = bytes.subarray(tableEnd, tableEnd + packetLength);
    return packet.subarray(0, 8).equals(Buffer.from('OpusHead'))
        || (packet.length >= 7 && packet[0] === 1 && packet.subarray(1, 7).equals(Buffer.from('vorbis')))
        || (packet.length >= 5 && packet[0] === 0x7f && packet.subarray(1, 5).equals(Buffer.from('FLAC')));
}

function sniffFlac(bytes: Buffer): boolean {
    if (bytes.length < 48 || bytes.toString('ascii', 0, 4) !== 'fLaC') return false;
    let offset = 4;
    let blockIndex = 0;
    let hasLastBlock = false;
    let sampleRate = 0;
    while (!hasLastBlock) {
        if (offset + 4 > bytes.length) return false;
        const header = bytes[offset];
        const kind = header & 0x7f;
        const size = bytes.readUIntBE(offset + 1, 3);
        const body = offset + 4;
        if (body + size > bytes.length || (blockIndex === 0 && (kind !== 0 || size !== 34))) return false;
        if (kind === 0) sampleRate = bytes.readUIntBE(body + 10, 3) >>> 4;
        offset = body + size;
        hasLastBlock = (header & 0x80) !== 0;
        blockIndex++;
    }
    return sampleRate > 0 && offset + 6 <= bytes.length
        && bytes[offset] === 0xff && (bytes[offset + 1] & 0xfc) === 0xf8;
}
function sniffMp4(bytes: Buffer): boolean {
    if (bytes.length < 25 || bytes.toString('ascii', 4, 8) !== 'ftyp') return false;
    let hasBrand = false, hasMedia = false;
    for (let offset = 0; offset < bytes.length;) {
        if (bytes.length - offset < 8) return false;
        let size = bytes.readUInt32BE(offset), header = 8;
        if (size === 1) {
            if (bytes.length - offset < 16) return false;
            size = Number(bytes.readBigUInt64BE(offset + 8));
            header = 16;
        } else if (size === 0) size = bytes.length - offset;
        if (!Number.isSafeInteger(size) || size < header || size > bytes.length - offset) return false;
        const kind = bytes.toString('ascii', offset + 4, offset + 8);
        if (offset === 0) {
            if (size - header < 8 || (size - header) % 4 !== 0) return false;
            hasBrand = MP4_SUPPORTED_BRANDS[bytes.toString('ascii', header, header + 4)] === true;
            // Compatible brands follow major_brand and minor_version. Avoid
            // allocating an array for the potentially large compatible list.
            for (let brand = header + 8; !hasBrand && brand < size; brand += 4) {
                hasBrand = MP4_SUPPORTED_BRANDS[bytes.toString('ascii', brand, brand + 4)] === true;
            }
            if (!hasBrand) return false;
        } else if ((kind === 'mdat' || kind === 'moov') && size > header) hasMedia = true;
        offset += size;
    }
    return hasMedia;
}

function sniffWebm(bytes: Buffer): string | undefined {
    if (bytes.length < 4 || bytes.readUInt32BE(0) !== 0x1a45dfa3) return undefined;
    try { return inspectSourceWebm(bytes).mimeType; } catch (error) {
        if (error instanceof ApiError && error.code === 'validation') return undefined;
        throw error;
    }
}

function inspectMedia(bytes: Buffer): { mimeType: string; base64: string } {
    if (!bytes.length) throw new ApiError(422, 'unsupported', 'Source media is empty.');

    try {
        const image = imageSize(bytes);
        const imageMimeType = IMAGE_MIME_BY_TYPE[String(image.type ?? '').toLowerCase()];
        if (!imageMimeType) throw new ApiError(422, 'unsupported', 'Source image format is not supported.');
        if (bytes.length > MAX_VALIDATED_IMAGE_BYTES) {
            throw new ApiError(413, 'validation', 'Images may not exceed 4 MiB.');
        }
        const validated = inspectSourceImage(`data:${imageMimeType};base64,${bytes.toString('base64')}`);
        return { mimeType: validated.mimeType, base64: validated.base64 };
    } catch (error) {
        if (error instanceof ApiError) throw error;
    }

    let mimeType: string | undefined;
    if (sniffWav(bytes)) mimeType = 'audio/wav';
    else if (sniffMp3(bytes)) mimeType = 'audio/mpeg';
    else if (sniffOgg(bytes)) mimeType = 'audio/ogg';
    else if (sniffFlac(bytes)) mimeType = 'audio/flac';
    else if (sniffMp4(bytes)) mimeType = 'video/mp4';
    else mimeType = sniffWebm(bytes);
    if (!mimeType) throw new ApiError(415, 'unsupported', 'Source media format is not supported.');
    return { mimeType, base64: bytes.toString('base64') };
}

/** Compare original bytes, not a rendered image or decoded text, before linking an upload. */
export function sourceUploadDigest(session: HeadlessSession, url: string) {
    return createHash('sha256').update(readFileSnapshot(session, url.replace(/^\/users\/files\//, '/user/files/'))).digest('hex');
}

/** Validate uploaded media using the same sniffing and pixel bounds as display reads. */
export function validateSourceDisplayMedia(bytes: Buffer): string {
    return inspectMedia(bytes).mimeType;
}

/** Read a stable, bounded image/audio/video file from the authenticated account's media directories. */
export function readSourceDisplayMedia(session: HeadlessSession, url: string): { url: string; dataUrl: string; mimeType: string; byteLength: number } {
    const bytes = readFileSnapshot(session, url);
    const media = inspectMedia(bytes);
    return {
        url,
        dataUrl: `data:${media.mimeType};base64,${media.base64}`,
        mimeType: media.mimeType,
        byteLength: bytes.length,
    };
}

/** Read inert UTF-8 attachment text only from the authenticated account's flat files directory. */
export function readSourceDisplayFileText(session: HeadlessSession, url: string): { url: string; text: string; byteLength: number } {
    if (typeof url !== 'string' || !/^\/?user\/files\//.test(url)) {
        throw validationError('File URL must identify a local account file.');
    }
    const bytes = readFileSnapshot(session, url);
    return { url, text: UTF8_DECODER.decode(bytes), byteLength: bytes.length };
}
