import crypto from 'node:crypto';
import fs from 'node:fs';
import type { BigIntStats } from 'node:fs';
import path from 'node:path';
import { Blob } from 'node:buffer';
import mime from 'mime-types';
import sanitize from 'sanitize-filename';
import { syncDirectory } from './generation-journal.js';
import { ApiError } from './contract.js';
import type { HeadlessSession } from './session.js';
import type { NativeHelperHost } from './tavern-helper-host-types.js';
import { importSourceCharacter } from './source-character-import.js';
import { refreshCharacterGreeting } from './persona-greeting.js';
import { acquireGenerationOwner } from './generation-owner.js';
import { importNativeChat } from './chat-import.js';
import { resolveSourceDisplayMediaPath, validateSourceDisplayMedia } from './tavern-helper-display-media.js';
const MAX_MEDIA_UPLOAD_BYTES = 4 * 1024 * 1024;
const MAX_FILE_BYTES = 4 * 1024 * 1024;
const MAX_SOURCE_QUIET_PREFIX_BYTES = 8 * 1024 * 1024;
const WINDOWS_RESERVED = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?$/i;

type FileIdentity = { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint };
export type NativeFileInput = { fileName: string; mimeType: string; dataBase64: string; byteLength: number; revision?: string };
export type SourceFileDocument = { fileName: string; mimeType: string; dataBase64: string; byteLength: number };

function isObject(value: unknown): value is Record<string, unknown> {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}

function errorCode(error: unknown) {
    return error && typeof error === 'object' && 'code' in error ? error.code : undefined;
}

function safeFileName(value: unknown) {
    if (typeof value !== 'string' || !value || Buffer.byteLength(value, 'utf8') > 255 || value === '.' || value === '..'
        || value.includes('/') || value.includes('\\') || /[<>:"|?*\u0000-\u001f\u007f-\u009f]/.test(value) || /[. ]$/.test(value)
        || WINDOWS_RESERVED.test(value)) {
        throw new ApiError(400, 'validation', 'File name is invalid.');
    }
    return value;
}

function decodeBase64(value: unknown) {
    if (typeof value !== 'string' || value.length % 4 !== 0 || /[^A-Za-z0-9+/=]/.test(value)) {
        throw new ApiError(400, 'validation', 'File data must be canonical base64.');
    }
    if (value.length > Math.ceil(MAX_FILE_BYTES / 3) * 4) throw new ApiError(413, 'validation', 'Files may not exceed 4 MiB.');
    const bytes = Buffer.from(value, 'base64');
    if (bytes.toString('base64') !== value) throw new ApiError(400, 'validation', 'File data must be canonical base64.');
    if (bytes.length > MAX_FILE_BYTES) throw new ApiError(413, 'validation', 'Files may not exceed 4 MiB.');
    return bytes;
}

function fileDirectory(session: HeadlessSession) {
    const root = path.resolve(session.directories.root);
    const directory = path.resolve(session.directories.files);
    if (directory !== path.resolve(root, 'user', 'files')) throw new ApiError(422, 'storage', 'Owned file storage is unavailable.');
    return directory;
}

function safeDirectoryChain(directory: string, create: boolean, chain?: string[]) {
    const absolute = path.resolve(directory);
    const root = path.parse(absolute).root;
    let current = root;
    for (const part of absolute.slice(root.length).split(path.sep).filter(Boolean)) {
        current = path.join(current, part);
        let stat: BigIntStats;
        try {
            stat = fs.lstatSync(current, { bigint: true });
        } catch (error) {
            if (errorCode(error) !== 'ENOENT' || !create) {
                if (errorCode(error) === 'ENOENT') return false;
                throw new ApiError(422, 'storage', 'Owned file directory could not be verified.');
            }
            try { fs.mkdirSync(current, { mode: 0o700 }); } catch (mkdirError) {
                if (errorCode(mkdirError) !== 'EEXIST') throw new ApiError(422, 'storage', 'Owned file directory could not be created.');
            }
            try { stat = fs.lstatSync(current, { bigint: true }); } catch { throw new ApiError(422, 'storage', 'Owned file directory could not be verified.'); }
        }
        if (stat.isSymbolicLink() || !stat.isDirectory()) throw new ApiError(422, 'storage', 'Owned file directory is not a regular directory.');
        chain?.push(`${stat.dev}:${stat.ino}`);
    }
    return true;
}

function identity(stat: FileIdentity) {
    return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

function sourceFileName(value: unknown) {
    const name = safeFileName(value);
    const deviceName = name.split('.')[0].replace(/[. ]+$/, '');
    if (name.includes('#') || /[\uD800-\uDFFF]/u.test(name) || WINDOWS_RESERVED.test(deviceName)
        || /^(?:CONIN\$|CONOUT\$|CLOCK\$|COM[¹²³]|LPT[¹²³])$/iu.test(deviceName)) {
        throw new ApiError(400, 'validation', 'File name is invalid.');
    }
    return name;
}

function sourceFilePath(session: HeadlessSession, filePath: unknown, allowUrl: boolean) {
    let name = filePath;
    if (allowUrl && typeof name === 'string') {
        const prefix = /^\/?users?\/files\//.exec(name);
        if (prefix) {
            if (/[?#]/.test(name)) throw new ApiError(400, 'validation', 'File URL is invalid.');
            try { name = decodeURIComponent(name.slice(prefix[0].length)); } catch {
                throw new ApiError(400, 'validation', 'File URL is invalid.');
            }
        }
    }
    const fileName = sourceFileName(name);
    const directory = fileDirectory(session);
    const file = path.resolve(directory, fileName);
    if (path.dirname(file) !== directory) throw new ApiError(400, 'validation', 'File name is invalid.');
    return { fileName, directory, file };
}

function verifyDirectory(directory: string, expected: readonly string[]) {
    const current: string[] = [];
    if (!safeDirectoryChain(directory, false, current) || current.length !== expected.length
        || current.some((entry, index) => entry !== expected[index])) {
        throw new ApiError(409, 'conflict', 'Owned file directory changed during I/O.');
    }
}

function inspectSourceFile(file: string, maxBytes: number | null = MAX_FILE_BYTES): BigIntStats | null {
    let stat: BigIntStats;
    try { stat = fs.lstatSync(file, { bigint: true }); } catch (error) {
        if (errorCode(error) === 'ENOENT') return null;
        throw new ApiError(422, 'storage', 'Owned file could not be inspected safely.');
    }
    if (stat.isSymbolicLink() || !stat.isFile()) throw new ApiError(422, 'storage', 'Owned file is not a regular file.');
    if (maxBytes !== null && stat.size > BigInt(maxBytes)) throw new ApiError(413, 'storage', 'Owned files may not exceed 4 MiB.');
    return stat;
}

function assertFileIdentity(file: string, expected: BigIntStats | null, maxBytes: number | null = MAX_FILE_BYTES) {
    const current = inspectSourceFile(file, maxBytes);
    if ((current === null) !== (expected === null) || current && expected && identity(current) !== identity(expected)) {
        throw new ApiError(409, 'conflict', 'Owned file changed during I/O.');
    }
}

/** Reads real flat account-file bytes; URL filenames are decoded exactly once. */
function readSourceFileBytes(session: HeadlessSession, filePath: string) {
    const { fileName, directory, file } = sourceFilePath(session, filePath, true);
    if (globalThis.DATA_ROOT) acquireGenerationOwner(globalThis.DATA_ROOT);
    const chain: string[] = [];
    if (!safeDirectoryChain(directory, false, chain)) return null;
    const initial = inspectSourceFile(file);
    if (!initial) { verifyDirectory(directory, chain); return null; }
    let descriptor: number | undefined;
    try {
        descriptor = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
        const before = fs.fstatSync(descriptor, { bigint: true });
        if (!before.isFile() || identity(initial) !== identity(before)) throw new ApiError(409, 'conflict', 'Owned file changed while being read.');
        const buffer = Buffer.alloc(Number(before.size) + 1);
        let length = 0;
        while (length < buffer.length) {
            const count = fs.readSync(descriptor, buffer, length, buffer.length - length, null);
            if (!count) break;
            length += count;
        }
        const after = fs.fstatSync(descriptor, { bigint: true });
        verifyDirectory(directory, chain);
        if (length !== Number(before.size) || identity(before) !== identity(after)) throw new ApiError(409, 'conflict', 'Owned file changed while being read.');
        assertFileIdentity(file, after);
        return { fileName, bytes: buffer.subarray(0, length) };
    } catch (error) {
        if (error instanceof ApiError) throw error;
        throw new ApiError(422, 'storage', 'Owned file could not be read safely.');
    } finally {
        if (descriptor !== undefined) fs.closeSync(descriptor);
    }
}

export function readSourceFile(session: HeadlessSession, filePath: string): SourceFileDocument | null {
    const result = readSourceFileBytes(session, filePath);
    if (!result) return null;
    return { fileName: result.fileName, mimeType: mime.lookup(result.fileName) || 'application/octet-stream', dataBase64: result.bytes.toString('base64'), byteLength: result.bytes.length };
}

function sourceQuietFilePath(session: HeadlessSession, url: unknown) {
    const match = typeof url === 'string' ? /^\/users?\/files\/([^%?#]+)$/.exec(url) : null;
    if (!match) {
        throw new ApiError(400, 'validation', 'Source quiet attachment URL is invalid or unsafe.');
    }
    const name = safeFileName(match[1]);
    const deviceName = name.split('.')[0].replace(/[. ]+$/, '');
    if (name.length <= 4 || !name.endsWith('.txt') || /[\uD800-\uDFFF]/u.test(name)
        || WINDOWS_RESERVED.test(deviceName) || /^(?:CONIN\$|CONOUT\$|CLOCK\$|COM[¹²³]|LPT[¹²³])$/iu.test(deviceName)) {
        throw new ApiError(400, 'validation', 'Source quiet attachment URL is invalid or unsafe.');
    }
    const directory = fileDirectory(session);
    const file = path.resolve(directory, name);
    if (path.dirname(file) !== directory) throw new ApiError(400, 'validation', 'Source quiet attachment URL is invalid or unsafe.');
    return { directory, file };
}

function sourceQuietTextBytes(text: string) {
    const bytes = Buffer.byteLength(text, 'utf8');
    if (bytes > MAX_FILE_BYTES) throw new ApiError(413, 'validation', 'Source quiet attachments may not exceed 4 MiB.');
    if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\uD800-\uDFFF]/u.test(text)) {
        throw new ApiError(422, 'validation', 'Source quiet attachment must be valid UTF-8 text, not binary data.');
    }
    return bytes;
}

function readSourceQuietFile(session: HeadlessSession, url: unknown) {
    const { directory, file } = sourceQuietFilePath(session, url);
    const chain: string[] = [];
    if (!safeDirectoryChain(directory, false, chain)) throw new ApiError(422, 'storage', 'Source quiet attachment storage is unavailable.');
    let initial: BigIntStats;
    try { initial = fs.lstatSync(file, { bigint: true }); } catch {
        throw new ApiError(422, 'storage', 'Source quiet attachment could not be inspected safely.');
    }
    if (initial.isSymbolicLink() || !initial.isFile()) throw new ApiError(422, 'storage', 'Source quiet attachment is not a regular file.');
    if (initial.size > BigInt(MAX_FILE_BYTES)) throw new ApiError(413, 'validation', 'Source quiet attachments may not exceed 4 MiB.');

    let descriptor: number | undefined;
    try {
        const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
        descriptor = fs.openSync(file, flags);
        const before = fs.fstatSync(descriptor, { bigint: true });
        if (!before.isFile()) throw new ApiError(422, 'storage', 'Source quiet attachment is not a regular file.');
        if (before.size > BigInt(MAX_FILE_BYTES)) throw new ApiError(413, 'validation', 'Source quiet attachments may not exceed 4 MiB.');
        if (identity(initial) !== identity(before)) throw new ApiError(409, 'conflict', 'Source quiet attachment changed while being read.');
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
            if (!safeDirectoryChain(directory, false, currentChain)) throw new Error('missing directory');
            current = fs.lstatSync(file, { bigint: true });
        } catch {
            throw new ApiError(409, 'conflict', 'Source quiet attachment directory or file changed while being read.');
        }
        if (chain.length !== currentChain.length || chain.some((entry, index) => entry !== currentChain[index])
            || length !== Number(before.size) || identity(before) !== identity(after) || identity(after) !== identity(current)
            || current.isSymbolicLink() || !current.isFile()) {
            throw new ApiError(409, 'conflict', 'Source quiet attachment directory or file changed while being read.');
        }
        try { return new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, length)); } catch {
            throw new ApiError(422, 'storage', 'Source quiet attachment contains invalid UTF-8.');
        }
    } catch (error) {
        if (error instanceof ApiError) throw error;
        throw new ApiError(422, 'storage', 'Source quiet attachment could not be read safely.');
    } finally {
        if (descriptor !== undefined) fs.closeSync(descriptor);
    }
}

/** Resolves source attachment prefixes without migrating chat metadata. */
export function resolveSourceQuietFilePrefixes(session: HeadlessSession, chat: readonly Record<string, any>[], omitLastHistory = false): Record<string, string> {
    const prefixes: Record<string, string> = {};
    let totalBytes = 0;
    const includeToolHistory = session.settings.oai_settings?.function_calling === true;
    let historyEnd = chat.length;
    if (omitLastHistory) while (historyEnd > 0) {
        const message = chat[--historyEnd];
        if (typeof message?.mes === 'string' && (!message.is_system || includeToolHistory && Array.isArray(message.extra?.tool_invocations))) break;
    }
    for (let index = 0; index < historyEnd; index++) {
        const message = chat[index];
        if (typeof message?.mes !== 'string' || message.is_system && !(includeToolHistory && Array.isArray(message.extra?.tool_invocations))) continue;
        const extra: unknown = chat[index]?.extra;
        if (!isObject(extra)) continue;
        if (extra.files && !Array.isArray(extra.files)) throw new ApiError(400, 'validation', 'Source quiet attachment files declaration must be an array.');
        const files: unknown[] = Array.isArray(extra.files) ? extra.files : [];
        const legacy = extra.file;
        if (files.length === 0 && !legacy) continue;
        const texts: string[] = [];
        let prefixBytes = 2;
        for (let attachmentIndex = 0; attachmentIndex < files.length + (legacy ? 1 : 0); attachmentIndex++) {
            const attachment: unknown = attachmentIndex < files.length ? files[attachmentIndex] : legacy;
            if (!isObject(attachment)) throw new ApiError(400, 'validation', 'Source quiet attachment declaration must be an object.');
            const text = typeof attachment.text === 'string' && attachment.text ? attachment.text : readSourceQuietFile(session, attachment.url);
            const bytes = sourceQuietTextBytes(text);
            if (text) {
                prefixBytes += bytes + (texts.length ? 2 : 0);
                if (totalBytes + prefixBytes > MAX_SOURCE_QUIET_PREFIX_BYTES) throw new ApiError(413, 'validation', 'Source quiet attachment prefixes may not exceed 8 MiB.');
                texts.push(text);
            }
        }
        totalBytes += prefixBytes;
        if (totalBytes > MAX_SOURCE_QUIET_PREFIX_BYTES) throw new ApiError(413, 'validation', 'Source quiet attachment prefixes may not exceed 8 MiB.');
        prefixes[String(index)] = texts.join('\n\n') + '\n\n';
    }
    return prefixes;
}

function discardOwnedTemporary(file: string, expected: FileIdentity) {
    try {
        const current = fs.lstatSync(file, { bigint: true });
        if (current.isSymbolicLink() || current.dev !== expected.dev || current.ino !== expected.ino) return false;
        fs.unlinkSync(file);
        return true;
    } catch (error) { return errorCode(error) === 'ENOENT'; }
}

function writeTemporary(directory: string, bytes: Buffer) {
    const file = path.join(directory, `.source-file-${crypto.randomUUID()}.tmp`);
    let descriptor: number | undefined;
    let owned: BigIntStats | undefined;
    try {
        descriptor = fs.openSync(file, 'wx', 0o600);
        owned = fs.fstatSync(descriptor, { bigint: true });
        fs.writeFileSync(descriptor, bytes);
        fs.fsyncSync(descriptor);
        const stat = fs.fstatSync(descriptor, { bigint: true });
        fs.closeSync(descriptor);
        descriptor = undefined;
        return { file, stat };
    } catch {
        if (descriptor !== undefined) fs.closeSync(descriptor);
        if (owned) discardOwnedTemporary(file, owned);
        throw new ApiError(422, 'storage', 'Owned file could not be staged safely.');
    }
}

function withFileMutation<T>(target: { directory: string; file: string }, createDirectory: boolean, assertActive: () => void, mutate: (file: string, directory: string, recheck: () => void, exists: boolean) => T) {
    assertActive();
    const { directory, file } = target;
    if (globalThis.DATA_ROOT) acquireGenerationOwner(globalThis.DATA_ROOT);
    const chain: string[] = [];
    const exists = safeDirectoryChain(directory, createDirectory, chain);
    const recheck = () => {
        if (globalThis.DATA_ROOT) acquireGenerationOwner(globalThis.DATA_ROOT);
        assertActive();
        verifyDirectory(directory, chain);
    };
    if (!exists) return mutate(file, directory, recheck, false);
    const fileName = path.basename(file);
    const key = process.platform === 'win32' ? fileName.toLowerCase() : fileName;
    const lock = path.join(directory, `.source-file-${crypto.createHash('sha256').update(key).digest('hex')}.lock`);
    let descriptor: number;
    try { descriptor = fs.openSync(lock, 'wx', 0o600); } catch (error) {
        if (errorCode(error) === 'EEXIST') throw new ApiError(409, 'conflict', 'Another file mutation is in progress.');
        throw new ApiError(422, 'storage', 'Owned file could not be locked safely.');
    }
    let lockStat: BigIntStats | undefined;
    let completed = false;
    try {
        lockStat = fs.fstatSync(descriptor, { bigint: true });
        recheck();
        const result = mutate(file, directory, recheck, true);
        completed = true;
        return result;
    } finally {
        let released = true;
        try { fs.closeSync(descriptor); } catch { released = false; }
        if (lockStat && !discardOwnedTemporary(lock, lockStat)) released = false;
        if (completed && !released) throw new ApiError(503, 'unknown', 'File I/O completed but its lock could not be released. The file may already be changed; inspect it before retrying.');
    }
}

/** Trusted filename replacement; no caller revision authorizes this operation. */
export function writeSourceFile(session: HeadlessSession, fileName: string, dataBase64: string, assertActive: () => void): string {
    assertActive();
    const target = sourceFilePath(session, fileName, false);
    const bytes = decodeBase64(dataBase64);
    return withFileMutation(target, true, assertActive, (file, directory, recheck) => {
        const previous = inspectSourceFile(file);
        const temporary = writeTemporary(directory, bytes);
        try {
            recheck();
            assertFileIdentity(file, previous);
            assertFileIdentity(temporary.file, temporary.stat);
            try { fs.renameSync(temporary.file, file); } catch {
                throw new ApiError(422, 'storage', 'Owned file could not be committed safely.');
            }
            try { recheck(); syncDirectory(directory); syncDirectory(path.dirname(directory)); } catch {
                throw new ApiError(503, 'unknown', 'File publication could not be confirmed. The file may already be changed; inspect it before retrying.');
            }
            return fileName;
        } finally {
            discardOwnedTemporary(temporary.file, temporary.stat);
        }
    });
}

/** Read gallery metadata only. Never create a missing album or open the media. */
export function listSourceGallery(session: HeadlessSession, value: unknown, sort: unknown): string[] {
    if (typeof value !== 'string' || !value) return [];
    const folder = sanitize(value);
    if (!folder) return [];
    const byName = sort === 'nameAsc' || sort === 'nameDesc';
    const items: { name: string; modified: number }[] = [];
    try {
        const directory = resolveSourceDisplayMediaPath(session, '/user/images/' + encodeURIComponent(folder), true);
        const chain: string[] = [];
        if (!safeDirectoryChain(directory, false, chain)) return [];
        const dir = fs.opendirSync(directory);
        try {
            let scanned = 0;
            for (let entry; (entry = dir.readSync()) !== null;) {
                if (++scanned > 10_000) throw new ApiError(413, 'validation', 'Gallery exceeds 10000 directory entries.');
                if (!entry.isFile()) continue;
                const type = mime.lookup(entry.name);
                if (!type || !(type.startsWith('image/') || type.startsWith('video/'))) continue;
                const stat = byName ? undefined : fs.lstatSync(path.join(directory, entry.name), { throwIfNoEntry: false });
                if (!byName && !stat?.isFile()) continue;
                items.push({ name: entry.name, modified: stat?.mtimeMs ?? 0 });
            }
        } finally { dir.closeSync(); }
        verifyDirectory(directory, chain);
    } catch (error) {
        if (error instanceof ApiError && error.status === 413) throw error;
        if (error instanceof ApiError || errorCode(error)) return [];
        throw error;
    }
    if (byName) {
        const compare = Intl.Collator().compare;
        items.sort((a, b) => compare(a.name, b.name));
    } else {
        // readdirSync in the source returns filenames in lexical order before its stable date sort.
        items.sort((a, b) => a.modified - b.modified || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    }
    if (sort === 'nameDesc' || sort === 'dateDesc') items.reverse();
    return items.map(item => 'user/images/' + folder + '/' + item.name);
}

/** Atomically stores validated source images/audio/video under the account image directory. */
export function writeSourceMedia(session: HeadlessSession, input: { dataBase64: string; format: string; subFolder: string; fileName: string }, assertActive: () => void): string {
    assertActive();
    const { dataBase64, format, subFolder, fileName } = input;
    if (typeof format !== 'string' || !/^(?:bmp|png|jpe?g|jfif|gif|tiff?|webp|mp4|webm|mp3|wav|ogg|flac)$/i.test(format)) throw new ApiError(400, 'validation', 'Media format is unsupported.');
    if (typeof subFolder !== 'string') throw new ApiError(400, 'validation', 'Media folder is invalid.');
    const sanitizedFolder = sanitize(subFolder);
    const folder = sanitizedFolder ? sourceFileName(sanitizedFolder) : '';
    if (typeof fileName !== 'string' || !fileName || Buffer.byteLength(fileName, 'utf8') > 180) throw new ApiError(400, 'validation', 'Media filename is invalid.');
    const extension = format.toLowerCase();
    const sanitizedName = sanitize(fileName);
    if (!sanitizedName) throw new ApiError(400, 'validation', 'Media filename is invalid.');
    const name = sourceFileName(`${sanitizedName}.${extension}`);
    if (typeof dataBase64 !== 'string' || dataBase64.length % 4 !== 0 || /[^A-Za-z0-9+/=]/.test(dataBase64)
        || dataBase64.length > Math.ceil(MAX_MEDIA_UPLOAD_BYTES / 3) * 4) throw new ApiError(400, 'validation', 'Media data must be bounded canonical base64.');
    const bytes = Buffer.from(dataBase64, 'base64');
    if (bytes.toString('base64') !== dataBase64) throw new ApiError(400, 'validation', 'Media data must be canonical base64.');
    if (!bytes.length || bytes.length > MAX_MEDIA_UPLOAD_BYTES) throw new ApiError(413, 'validation', 'Media files may not exceed 4 MiB.');
    const mimeType = validateSourceDisplayMedia(bytes);
    const compatible = extension === 'jpg' || extension === 'jpeg' || extension === 'jfif' ? mimeType === 'image/jpeg'
        : extension === 'tif' || extension === 'tiff' ? mimeType === 'image/tiff'
            : extension === 'bmp' || extension === 'png' || extension === 'gif' || extension === 'webp' ? mimeType === `image/${extension}`
                : extension === 'mp3' ? mimeType === 'audio/mpeg' : extension === 'wav' ? mimeType === 'audio/wav'
                    : extension === 'ogg' ? mimeType === 'audio/ogg' : extension === 'flac' ? mimeType === 'audio/flac'
                        : extension === 'mp4' ? mimeType === 'video/mp4' : extension === 'webm' ? mimeType === 'video/webm' : false;
    if (!compatible) throw new ApiError(415, 'unsupported', 'Media bytes do not match the supplied format.');
    const root = path.resolve(session.directories.root);
    const directory = path.resolve(session.directories.userImages);
    if (directory !== path.resolve(root, 'user', 'images')) throw new ApiError(422, 'storage', 'Owned media storage is unavailable.');
    const targetDirectory = path.resolve(directory, ...(folder ? [folder] : []));
    const url = `/user/images/${folder ? `${encodeURIComponent(folder)}/` : ''}${encodeURIComponent(name)}`;
    const file = resolveSourceDisplayMediaPath(session, url, true);
    return withFileMutation({ directory: targetDirectory, file }, true, assertActive, (target, parent, recheck) => {
        const previous = inspectSourceFile(target, MAX_MEDIA_UPLOAD_BYTES);
        const temporary = writeTemporary(parent, bytes);
        try {
            recheck();
            assertFileIdentity(target, previous, MAX_MEDIA_UPLOAD_BYTES);
            assertFileIdentity(temporary.file, temporary.stat, MAX_MEDIA_UPLOAD_BYTES);
            try { fs.renameSync(temporary.file, target); } catch { throw new ApiError(422, 'storage', 'Owned media could not be committed safely.'); }
            try { recheck(); syncDirectory(parent); syncDirectory(path.dirname(parent)); } catch {
                throw new ApiError(503, 'unknown', 'Media publication could not be confirmed. Inspect it before retrying.');
            }
            return url;
        } finally { discardOwnedTemporary(temporary.file, temporary.stat); }
    });
}


function removeOwnedFile(target: { directory: string; file: string }, assertActive: () => void): boolean {
    return withFileMutation(target, false, assertActive, (file, directory, recheck, exists) => {
        if (!exists) return false;
        const previous = inspectSourceFile(file, null);
        if (!previous) { recheck(); return false; }
        recheck();
        assertFileIdentity(file, previous, null);
        try { fs.unlinkSync(file); } catch {
            throw new ApiError(422, 'storage', 'Owned file could not be deleted safely.');
        }
        try { recheck(); syncDirectory(directory); } catch {
            throw new ApiError(503, 'unknown', 'File deletion could not be confirmed. The file may already be changed; inspect it before retrying.');
        }
        return true;
    });
}

/** Removes the current regular account file without reading its payload or applying an upload-size limit. */
export function removeSourceFile(session: HeadlessSession, fileName: string, assertActive: () => void): boolean {
    return removeOwnedFile(sourceFilePath(session, fileName, false), assertActive);
}
/** Validates a source attachment URL against the account files directory without reading its payload. */
export function validateSourceFileRemoval(session: HeadlessSession, fileUrl: string): string {
    const { fileName, directory, file } = sourceFilePath(session, fileUrl, true);
    if (globalThis.DATA_ROOT) acquireGenerationOwner(globalThis.DATA_ROOT);
    const chain: string[] = [];
    if (safeDirectoryChain(directory, false, chain)) {
        inspectSourceFile(file, null);
        verifyDirectory(directory, chain);
    }
    return fileName;
}

/** Deletes only owned image paths without opening, reading or allocating their payload. */
export function removeSourceMedia(session: HeadlessSession, url: string, assertActive: () => void): boolean {
    const file = resolveSourceDisplayMediaPath(session, url, true);
    return removeOwnedFile({ file, directory: path.dirname(file) }, assertActive);
}

/** Native helper API over user-owned files and safe raw imports. */
export function createNativeFileApi(host: NativeHelperHost) {
    const assertOwner = (session: HeadlessSession) => () => {
        host.assertActive();
        const current = host.session();
        if (current.handle !== session.handle || current.directories.root !== session.directories.root) {
            throw new ApiError(409, 'conflict', 'The authenticated account changed during file I/O.');
        }
    };
    const getTavernFile = async (filePath: string): Promise<Response> => {
        host.assertActive();
        const session = host.session();
        const result = readSourceFileBytes(session, filePath);
        assertOwner(session)();
        if (!result) return new Response(null, { status: 404, statusText: 'Not Found' });
        const { fileName, bytes } = result;
        return new Response(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength), {
            status: 200, statusText: 'OK', headers: { 'Content-Type': mime.lookup(fileName) || 'application/octet-stream', 'Content-Length': String(bytes.length) },
        });
    };
    const uploadTavernFile = async (fileName: string, dataBase64: string): Promise<string> => {
        host.assertActive();
        const session = host.session();
        return writeSourceFile(session, fileName, dataBase64, assertOwner(session));
    };
    const deleteTavernFile = async (fileName: string): Promise<boolean> => {
        host.assertActive();
        const session = host.session();
        return removeSourceFile(session, fileName, assertOwner(session));
    };
    const importRawCharacter = async (name: string, content: Blob): Promise<Response> => {
        host.assertActive();
        const session = host.session();
        const account = JSON.stringify([session.handle, session.directories]);
        const selection = { ...host.selection() };
        const assertActive = () => {
            assertOwner(session)();
            const currentSession = host.session();
            if (JSON.stringify([currentSession.handle, currentSession.directories]) !== account) {
                throw new ApiError(409, 'conflict', 'The authenticated account changed before character import.');
            }
            const current = host.selection();
            if (current.characterId !== selection.characterId || current.groupId !== selection.groupId
                || current.chatId !== selection.chatId || current.presetName !== selection.presetName) {
                throw new ApiError(409, 'conflict', 'The selected conversation changed before character import.');
            }
        };
        let size: number;
        try { size = Object.getOwnPropertyDescriptor(Blob.prototype, 'size')!.get!.call(content); }
        catch { throw new ApiError(400, 'validation', 'Character import requires a Blob containing a PNG card.'); }
        if (size > MAX_FILE_BYTES) throw new ApiError(413, 'validation', 'Character PNG exceeds 4 MiB.');
        const bytes = Buffer.from(await Blob.prototype.arrayBuffer.call(content));
        assertActive();
        if (bytes.length !== size || bytes.length > MAX_FILE_BYTES) throw new ApiError(413, 'validation', 'Character PNG exceeds 4 MiB.');
        if (host.flushSettings) { await host.flushSettings(); assertActive(); }
        const result = await importSourceCharacter(session, { name, dataBase64: bytes.toString('base64') }, {
            selection, assertActive,
            afterCard: async saved => {
                if (!selection.groupId && selection.characterId && selection.chatId && `${selection.characterId}.png` === saved.requestedAvatar) {
                    await refreshCharacterGreeting(session, selection, { assertActive, emit: (event, args) => host.emit(event, args) });
                }
            },
        });
        return new Response(result.response.body, result.response);
    };
    const importRawChat = async (name: string, content: string) => {
        host.assertActive();
        const session = host.session();
        const selection = host.selection();
        if (!selection.characterId) throw new ApiError(409, 'conflict', 'Select a character before importing a chat.');
        const assertSelectedOwner = () => {
            host.assertActive();
            const currentSession = host.session();
            if (currentSession.handle !== session.handle || currentSession.directories.root !== session.directories.root) {
                throw new ApiError(409, 'conflict', 'The authenticated account changed before chat import.');
            }
            const current = host.selection();
            if (current.characterId !== selection.characterId || current.groupId !== selection.groupId || current.chatId !== selection.chatId) {
                throw new ApiError(409, 'conflict', 'The selected conversation changed before chat import.');
            }
        };
        return importNativeChat(session, selection.characterId, { chatId: name, content }, assertSelectedOwner);
    };
    return { getTavernFile, uploadTavernFile, deleteTavernFile, importRawCharacter, importRawChat };
}
