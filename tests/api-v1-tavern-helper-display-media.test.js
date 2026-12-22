import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, jest, test } from '@jest/globals';
import { tinyWebm } from './fixtures/source-av.js';
import { USER_DIRECTORY_TEMPLATE } from '../dist/src/constants.js';
import { readSourceDisplayFileText, readSourceDisplayMedia } from '../dist/src/headless/tavern-helper-display-media.js';

const temporaryRoots = [];
afterEach(() => {
    jest.restoreAllMocks();
    for (const root of temporaryRoots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function fixture() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'native-display-media-'));
    temporaryRoots.push(root);
    const directories = Object.fromEntries(Object.entries(USER_DIRECTORY_TEMPLATE).map(([key, value]) => [key, path.join(root, value)]));
    for (const directory of Object.values(directories)) fs.mkdirSync(directory, { recursive: true });
    const session = { handle: 'native-display-media-test', directories, settings: {}, extensionSettings: {}, userName: 'Media test', characterAvatar: '' };
    return { root, directories, session };
}

function wavBytes(data = Buffer.from([0x00, 0x00])) {
    const bytes = Buffer.alloc(44 + data.length + (data.length & 1));
    bytes.write('RIFF', 0, 'ascii');
    bytes.writeUInt32LE(bytes.length - 8, 4);
    bytes.write('WAVE', 8, 'ascii');
    bytes.write('fmt ', 12, 'ascii');
    bytes.writeUInt32LE(16, 16);
    bytes.writeUInt16LE(1, 20);
    bytes.writeUInt16LE(1, 22);
    bytes.writeUInt32LE(44100, 24);
    bytes.writeUInt32LE(44100 * 2, 28);
    bytes.writeUInt16LE(2, 32);
    bytes.writeUInt16LE(16, 34);
    bytes.write('data', 36, 'ascii');
    bytes.writeUInt32LE(data.length, 40);
    data.copy(bytes, 44);
    return bytes;
}

function mp3Bytes() {
    const bytes = Buffer.alloc(417);
    bytes.writeUInt32BE(0xfffb9064, 0);
    return bytes;
}

function oggBytes() {
    const packet = Buffer.from('OpusHead\x01\x02\x00\x00\x80\xbb\x00\x00\x00\x00\x00', 'binary');
    const bytes = Buffer.alloc(27 + 1 + packet.length);
    bytes.write('OggS', 0, 'ascii');
    bytes[4] = 0;
    bytes[5] = 2;
    bytes[26] = 1;
    bytes[27] = packet.length;
    packet.copy(bytes, 28);
    return bytes;
}

function flacBytes() {
    const bytes = Buffer.alloc(48);
    bytes.write('fLaC', 0, 'ascii');
    bytes[4] = 0x80;
    bytes.writeUIntBE(34, 5, 3);
    bytes.writeUIntBE(44100 * 16, 18, 3);
    bytes[42] = 0xff;
    bytes[43] = 0xf8;
    return bytes;
}

function mp4Bytes() {
    const bytes = Buffer.alloc(25);
    bytes.writeUInt32BE(16, 0);
    bytes.write('ftyp', 4, 'ascii');
    bytes.write('isom', 8, 'ascii');
    bytes.writeUInt32BE(0, 12);
    bytes.writeUInt32BE(9, 16);
    bytes.write('mdat', 20, 'ascii');
    return bytes;
}


function mp4Box(kind, payload, sizeMode = 'normal') {
    const header = Buffer.alloc(sizeMode === 'extended' ? 16 : 8);
    header.writeUInt32BE(sizeMode === 'extended' ? 1 : sizeMode === 'to-end' ? 0 : header.length + payload.length, 0);
    header.write(kind, 4, 'ascii');
    if (sizeMode === 'extended') header.writeBigUInt64BE(BigInt(header.length + payload.length), 8);
    return Buffer.concat([header, payload]);
}

function storeFile(f, name, bytes, directory = f.directories.files) {
    const file = path.join(directory, name);
    fs.writeFileSync(file, bytes);
    return file;
}

describe('native source display media reader', () => {
    test('returns source identity and validated MIME for supported raster, audio, and video signatures', () => {
        const f = fixture();
        const imageBytes = fs.readFileSync(path.join(process.cwd(), 'default', 'content', 'default_Seraphina.png'));
        const imageFile = storeFile(f, 'display.png', imageBytes, f.directories.userImages);
        const cases = [
            { name: 'tone.wav', bytes: wavBytes(), mimeType: 'audio/wav', url: 'user/files/tone.wav' },
            { name: 'track.mp3', bytes: mp3Bytes(), mimeType: 'audio/mpeg', url: '/user/files/track.mp3' },
            { name: 'track.ogg', bytes: oggBytes(), mimeType: 'audio/ogg', url: '/user/files/track.ogg' },
            { name: 'track.flac', bytes: flacBytes(), mimeType: 'audio/flac', url: '/user/files/track.flac' },
            { name: 'clip.mp4', bytes: mp4Bytes(), mimeType: 'video/mp4', url: '/user/files/clip.mp4' },
            { name: 'clip.webm', bytes: tinyWebm, mimeType: 'video/webm', url: '/user/files/clip.webm' },
        ];
        for (const item of cases) storeFile(f, item.name, item.bytes);

        const image = readSourceDisplayMedia(f.session, '/user/images/display.png');
        expect(image).toMatchObject({ url: '/user/images/display.png', mimeType: 'image/png', byteLength: imageBytes.length });
        expect(image.dataUrl).toBe(`data:image/png;base64,${imageBytes.toString('base64')}`);
        expect(fs.statSync(imageFile).isFile()).toBe(true);
        for (const item of cases) {
            const media = readSourceDisplayMedia(f.session, item.url);
            expect(media).toEqual({
                url: item.url,
                dataUrl: `data:${item.mimeType};base64,${item.bytes.toString('base64')}`,
                mimeType: item.mimeType,
                byteLength: item.bytes.length,
            });
        }
    });

    test.each(['extended ftyp', 'extended media', 'media to EOF', 'compatible brand'])('reads MP4 box lengths without changing bytes: %s', mode => {
        const f = fixture();
        const brands = mode === 'compatible brand' ? Buffer.from('xxxx\0\0\0\0isom', 'binary') : Buffer.from('isom\0\0\0\0', 'binary');
        const bytes = Buffer.concat([
            mp4Box('ftyp', brands, mode === 'extended ftyp' ? 'extended' : 'normal'),
            mp4Box('free', Buffer.from([0])),
            mp4Box('mdat', Buffer.from([1]), mode === 'extended media' ? 'extended' : mode === 'media to EOF' ? 'to-end' : 'normal'),
        ]);
        storeFile(f, 'sized.mp4', bytes);
        expect(readSourceDisplayMedia(f.session, '/user/files/sized.mp4')).toEqual({
            url: '/user/files/sized.mp4', mimeType: 'video/mp4', byteLength: bytes.length,
            dataUrl: `data:video/mp4;base64,${bytes.toString('base64')}`,
        });
    });

    test.each(['truncated header', 'short extended box', 'past EOF', 'unsafe integer', 'short ftyp', 'unaligned ftyp', 'empty media'])('rejects malformed MP4 box lengths: %s', mode => {
        const f = fixture(), normal = mp4Bytes();
        let bytes;
        if (mode === 'short ftyp' || mode === 'unaligned ftyp') {
            bytes = Buffer.concat([mp4Box('ftyp', Buffer.from(mode === 'short ftyp' ? 'isom' : 'isom\0\0\0\0x', 'binary')), mp4Box('mdat', Buffer.from([1]))]);
        } else if (mode === 'empty media') {
            bytes = Buffer.concat([normal.subarray(0, 16), mp4Box('free', Buffer.from([0])), mp4Box('mdat', Buffer.alloc(0), 'extended')]);
        } else {
            const media = mp4Box('mdat', Buffer.from([1]), 'extended');
            if (mode === 'short extended box') media.writeBigUInt64BE(15n, 8);
            if (mode === 'past EOF') media.writeBigUInt64BE(BigInt(media.length + 1), 8);
            if (mode === 'unsafe integer') media.writeBigUInt64BE(2n ** 63n, 8);
            bytes = Buffer.concat([normal.subarray(0, 16), mode === 'truncated header' ? media.subarray(0, 15) : media]);
        }
        storeFile(f, 'broken.mp4', bytes);
        expect(() => readSourceDisplayMedia(f.session, '/user/files/broken.mp4')).toThrow(/format is not supported/i);
    });

    test('sniffs bytes rather than trusting a filename extension and rejects non-media payloads', () => {
        const f = fixture();
        const imageBytes = fs.readFileSync(path.join(process.cwd(), 'default', 'content', 'default_Seraphina.png'));
        storeFile(f, 'actually-image.wav', imageBytes);
        expect(readSourceDisplayMedia(f.session, '/user/files/actually-image.wav').mimeType).toBe('image/png');
        storeFile(f, 'page.html', Buffer.from('<!doctype html><title>not media</title>'));
        expect(() => readSourceDisplayMedia(f.session, '/user/files/page.html')).toThrow(/format is not supported/i);
        storeFile(f, 'bad.wav', Buffer.from('RIFF but not a wave file'));
        expect(() => readSourceDisplayMedia(f.session, '/user/files/bad.wav')).toThrow(/format is not supported/i);
        storeFile(f, 'empty-cluster.webm', Buffer.from('1a45dfa3874282847765626d18538067ff1f43b67583e78100', 'hex'));
        expect(() => readSourceDisplayMedia(f.session, '/user/files/empty-cluster.webm')).toThrow(/format is not supported/i);
        storeFile(f, 'truncated.webm', tinyWebm.subarray(0, tinyWebm.length - 1));
        expect(() => readSourceDisplayMedia(f.session, '/user/files/truncated.webm')).toThrow(/format is not supported/i);
    });

    test('rejects remote, query-bearing, malformed, traversal, encoded separator, and device paths', () => {
        const f = fixture();
        const invalidUrls = [
            'https://example.invalid/media.wav',
            'data:audio/wav;base64,AAAA',
            'blob:https://example.invalid/id',
            '/user/files/audio.wav?download=1',
            '/user/files/audio.wav#fragment',
            '/user/files/../audio.wav',
            '/user/files/%2e%2e/audio.wav',
            '/user/files/folder%2faudio.wav',
            '/user/files/folder%5caudio.wav',
            '/user/files/%00audio.wav',
            '/user/files/%E0%A4%A.wav',
            '/user/files/CON.wav',
            '/user/files/LPT1.txt',
            '/user/assets/audio.wav',
        ];
        for (const url of invalidUrls) expect(() => readSourceDisplayMedia(f.session, url)).toThrow();
    });

    test('rejects missing files, directories, and files larger than 8 MiB', () => {
        const f = fixture();
        expect(() => readSourceDisplayMedia(f.session, '/user/files/missing.wav')).toThrow(/not found/i);
        fs.mkdirSync(path.join(f.directories.userImages, 'not-a-file'));
        expect(() => readSourceDisplayMedia(f.session, '/user/images/not-a-file')).toThrow(/regular file/i);
        const maxBytes = wavBytes(Buffer.alloc(8 * 1024 * 1024 - 44));
        storeFile(f, 'exact-limit.wav', maxBytes);
        expect(readSourceDisplayMedia(f.session, '/user/files/exact-limit.wav').byteLength).toBe(8 * 1024 * 1024);
        storeFile(f, 'oversized.bin', Buffer.alloc(8 * 1024 * 1024 + 1));
        expect(() => readSourceDisplayMedia(f.session, '/user/files/oversized.bin')).toThrow(/8 MiB/i);
    });

    test('resolves encoded nested image names but does not allow nested file names', () => {
        const f = fixture(), image = fs.readFileSync(path.join(process.cwd(), 'default', 'content', 'companion-user.png'));
        const folder = path.join(f.directories.userImages, '人物'); fs.mkdirSync(folder);
        fs.writeFileSync(path.join(folder, 'original image.png'), image);
        const url = '/user/images/%E4%BA%BA%E7%89%A9/original%20image.png';
        expect(readSourceDisplayMedia(f.session, url)).toEqual({ url, dataUrl: `data:image/png;base64,${image.toString('base64')}`, mimeType: 'image/png', byteLength: image.length });
        expect(() => readSourceDisplayMedia(f.session, '/user/files/folder/audio.wav')).toThrow(/safe account path/i);
    });

    test('keeps the existing raster validator limit and never exposes filesystem paths on read failure', () => {
        const f = fixture(), original = fs.readFileSync(path.join(process.cwd(), 'default', 'content', 'companion-user.png'));
        const oversized = Buffer.alloc(4 * 1024 * 1024 + 1); original.copy(oversized);
        storeFile(f, 'large.png', oversized, f.directories.userImages);
        expect(() => readSourceDisplayMedia(f.session, '/user/images/large.png')).toThrow(/4 MiB/);
        try { readSourceDisplayMedia(f.session, '/user/files/missing.wav'); throw Error('Missing media was accepted.'); }
        catch (error) { expect(error.status).toBe(404); expect(error.message).not.toContain(f.root); }
    });

    test.each([readSourceDisplayMedia, readSourceDisplayFileText])('%p detects file growth during the bounded read', (read) => {
        const f = fixture();
        const bytes = wavBytes();
        const file = storeFile(f, 'growing.wav', bytes);
        const originalRead = fs.readSync.bind(fs);
        let appended = false;
        jest.spyOn(fs, 'readSync').mockImplementation((...args) => {
            const count = originalRead(...args);
            if (!appended && count > 0) {
                appended = true;
                fs.appendFileSync(file, Buffer.from([0]));
            }
            return count;
        });
        expect(() => read(f.session, '/user/files/growing.wav')).toThrow(/changed while being read/i);
    });

    test.each([readSourceDisplayMedia, readSourceDisplayFileText])('%p rejects file symlinks where supported', (read) => {
        const f = fixture();
        const outside = path.join(f.root, 'outside.wav');
        fs.writeFileSync(outside, wavBytes());
        try {
            fs.symlinkSync(outside, path.join(f.directories.files, 'linked.wav'), 'file');
        } catch {
            return;
        }
        expect(() => read(f.session, '/user/files/linked.wav')).toThrow(/regular file/i);
    });

    test.each([
        [readSourceDisplayMedia, 'userImages', '/user/images/display.png'],
        [readSourceDisplayFileText, 'files', '/user/files/display.png'],
    ])('%p rejects unsafe account directory symlinks where supported', (read, directoryKey, url) => {
        const f = fixture();
        const replacement = path.join(f.root, 'outside-images');
        fs.mkdirSync(replacement);
        fs.rmSync(f.directories[directoryKey], { recursive: true, force: true });
        try {
            fs.symlinkSync(replacement, f.directories[directoryKey], process.platform === 'win32' ? 'junction' : 'dir');
        } catch {
            return;
        }
        fs.writeFileSync(path.join(replacement, 'display.png'), Buffer.from('not a safe read'));
        expect(() => read(f.session, url)).toThrow(/regular directory/i);
    });
});

describe('native source display attachment text reader', () => {
    test.each([
        ['empty.txt', Buffer.alloc(0), ''],
        ['bom.txt', Buffer.from([0xef, 0xbb, 0xbf]), ''],
        ['double-bom.txt', Buffer.from('\uFEFF\uFEFFtext'), '\uFEFFtext'],
        ['malformed.txt', Buffer.from([0xc3, 0x28, 0xff, 0xe2, 0x82]), '\uFFFD(\uFFFD\uFFFD'],
        ['utf16.txt', Buffer.from([0xff, 0xfe, 0x41, 0x00]), '\uFFFD\uFFFDA\u0000'],
        ['literal.html', Buffer.from('<script>throw Error("inert")</script>\u0000日本語'), '<script>throw Error("inert")</script>\u0000日本語'],
    ])('decodes %s with Response.text UTF-8 semantics', (name, bytes, text) => {
        const f = fixture();
        storeFile(f, name, bytes);
        const url = `/user/files/${name}`;
        expect(readSourceDisplayFileText(f.session, url)).toEqual({ url, text, byteLength: bytes.length });
    });

    test('accepts encoded flat filenames with either source URL spelling', () => {
        const f = fixture();
        const bytes = Buffer.from('\uFEFFattachment text');
        storeFile(f, '日本 notes.txt', bytes);
        for (const url of ['/user/files/%E6%97%A5%E6%9C%AC%20notes.txt', 'user/files/%E6%97%A5%E6%9C%AC%20notes.txt']) {
            expect(readSourceDisplayFileText(f.session, url)).toEqual({ url, text: 'attachment text', byteLength: bytes.length });
        }
    });

    test('rejects unsafe paths, image URLs, and other resources before touching storage', () => {
        const f = fixture();
        const inspect = jest.spyOn(fs, 'lstatSync');
        const open = jest.spyOn(fs, 'openSync');
        const invalidUrls = [
            undefined, null, 1, '',
            'https://example.invalid/user/files/note.txt', 'data:text/plain,notes',
            '//user/files/note.txt', '/user/images/note.txt', 'user/images/note.txt',
            '/user/avatars/note.txt', '/user/assets/note.txt', '/settings.json',
            '/user/files/', '/user/files/note.txt?download=1', '/user/files/note.txt#fragment',
            '/user/files/../note.txt', '/user/files/%2e%2e', '/user/files/%2e%2e/note.txt',
            '/user/files/folder/note.txt', '/user/files/folder%2fnote.txt', '/user/files/folder%5cnote.txt',
            '/user/files/folder\\note.txt', '/user/files/folder%252fnote.txt', '/user/files/%00note.txt',
            '/user/files/%E0%A4%A.txt', '/user/files/CON.txt', '/user/files/LPT1.txt',
            '/user/files/note.txt.', '/user/files/note.txt%20', `/user/files/${'a'.repeat(256)}`,
        ];
        for (const url of invalidUrls) expect(() => readSourceDisplayFileText(f.session, url)).toThrow();
        expect(inspect).not.toHaveBeenCalled();
        expect(open).not.toHaveBeenCalled();
    });

    test('accepts exactly 8 MiB of text and rejects one additional byte', () => {
        const f = fixture();
        const limit = 8 * 1024 * 1024;
        storeFile(f, 'exact.txt', Buffer.alloc(limit, 0x61));
        const result = readSourceDisplayFileText(f.session, '/user/files/exact.txt');
        expect(result.byteLength).toBe(limit);
        expect(result.text.length).toBe(limit);
        expect(result.text.charCodeAt(0)).toBe(0x61);
        expect(result.text.charCodeAt(limit - 1)).toBe(0x61);
        storeFile(f, 'oversized.txt', Buffer.alloc(limit + 1));
        expect(() => readSourceDisplayFileText(f.session, '/user/files/oversized.txt')).toThrow(/8 MiB/i);
    });

    test('reads without modifying account state, file contents, or file metadata', () => {
        const f = fixture();
        f.session.settings = Object.freeze({ theme: 'unchanged' });
        f.session.extensionSettings = Object.freeze({ attachments: Object.freeze({ enabled: true }) });
        Object.freeze(f.session);
        const file = storeFile(f, 'readonly.txt', Buffer.from('unchanged'));
        const before = fs.statSync(file, { bigint: true });
        const names = fs.readdirSync(f.directories.files);
        const open = jest.spyOn(fs, 'openSync');
        const write = jest.spyOn(fs, 'writeSync');
        const writeFile = jest.spyOn(fs, 'writeFileSync');
        expect(readSourceDisplayFileText(f.session, '/user/files/readonly.txt').text).toBe('unchanged');
        expect(open).toHaveBeenCalledTimes(1);
        expect(open.mock.calls[0][1] & (fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_APPEND)).toBe(0);
        expect(write).not.toHaveBeenCalled();
        expect(writeFile).not.toHaveBeenCalled();
        const after = fs.statSync(file, { bigint: true });
        expect([after.ino, after.size, after.mtimeNs, after.ctimeNs]).toEqual([before.ino, before.size, before.mtimeNs, before.ctimeNs]);
        expect(fs.readdirSync(f.directories.files)).toEqual(names);
        expect(fs.readFileSync(file, 'utf8')).toBe('unchanged');
        expect(f.session.settings).toEqual({ theme: 'unchanged' });
        expect(f.session.extensionSettings).toEqual({ attachments: { enabled: true } });
    });
});
