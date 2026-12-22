import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, test } from '@jest/globals';
import { SourceImageJimp as Jimp } from '../dist/src/headless/source-image-codecs.js';
import { inspectSourceImage, readSourceImage, thumbnailSourceImage } from '../dist/src/headless/source-image.js';
import { ApiError } from '../dist/src/headless/contract.js';
import { configurePromptRuntime, sourceHelperImageParts } from '../dist/src/headless/prompt-runtime/platform.js';
import { Message } from '../dist/src/headless/prompt-runtime/compat/engine.js';

const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const RASTER_MIMES = ['image/png', 'image/jpeg', 'image/webp', 'image/bmp', 'image/gif', 'image/tiff'];
const roots = [];
let fixtures;
let root;
let session;
let largeJpeg;

beforeAll(async () => {
    fixtures = new Map();
    for (const mimeType of RASTER_MIMES) {
        const image = new Jimp({ width: 8, height: 4, color: 0x4b8fdfff });
        const bytes = await image.getBuffer(mimeType);
        fixtures.set(mimeType, { bytes, dataUrl: `data:${mimeType};base64,${bytes.toString('base64')}` });
    }

    const noise = new Jimp({ width: 512, height: 512, color: 0xffffffff });
    let seed = 0x6d2b79f5;
    for (let offset = 0; offset < noise.bitmap.data.length; offset += 4) {
        seed ^= seed << 13;
        seed ^= seed >>> 17;
        seed ^= seed << 5;
        noise.bitmap.data[offset] = seed & 0xff;
        seed ^= seed << 13;
        seed ^= seed >>> 17;
        seed ^= seed << 5;
        noise.bitmap.data[offset + 1] = seed & 0xff;
        seed ^= seed << 13;
        seed ^= seed >>> 17;
        seed ^= seed << 5;
        noise.bitmap.data[offset + 2] = seed & 0xff;
        noise.bitmap.data[offset + 3] = 255;
    }
    const encoded = await noise.getBuffer('image/jpeg', { quality: 100 });
    const eoi = encoded.lastIndexOf(Buffer.from([0xff, 0xd9]));
    const targetLength = Math.max(2 * 1024 * 1024 + 128 * 1024, encoded.length + 5);
    const comments = [];
    for (let remaining = targetLength - encoded.length; remaining > 0;) {
        const size = Math.min(65_537, remaining);
        const segment = Buffer.alloc(size, 0x41);
        segment[0] = 0xff;
        segment[1] = 0xfe;
        segment.writeUInt16BE(size - 2, 2);
        comments.push(segment);
        remaining -= size;
    }
    const bytes = Buffer.concat([encoded.subarray(0, eoi), ...comments, encoded.subarray(eoi)]);
    largeJpeg = { bytes, dataUrl: `data:image/jpeg;base64,${bytes.toString('base64')}` };
});

function makeSession() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'source-image-'));
    roots.push(root);
    const directories = { root, files: path.join(root, 'user', 'files'), userImages: path.join(root, 'user', 'images') };
    fs.mkdirSync(directories.files, { recursive: true });
    fs.mkdirSync(directories.userImages, { recursive: true });
    return { root, directories, session: { directories } };
}

function expectApiError(action, status) {
    let error;
    try { action(); } catch (caught) { error = caught; }
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status });
}

function crc32(bytes) {
    let crc = 0xffffffff;
    for (const byte of bytes) {
        crc ^= byte;
        for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
    }
    return (crc ^ 0xffffffff) >>> 0;
}

function pngWithDimensions(width, height) {
    const bytes = Buffer.from(fixtures.get('image/png').bytes);
    bytes.writeUInt32BE(width, 16);
    bytes.writeUInt32BE(height, 20);
    bytes.writeUInt32BE(crc32(bytes.subarray(12, 29)), 29);
    return `data:image/png;base64,${bytes.toString('base64')}`;
}

beforeEach(() => {
    const fixture = makeSession();
    root = fixture.root;
    session = fixture.session;
});

afterEach(() => {
    for (const directory of roots.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

describe('inspectSourceImage', () => {
    test.each(RASTER_MIMES)('sniffs valid %s bytes and returns canonical dimensions', mimeType => {
        const source = fixtures.get(mimeType);
        expect(inspectSourceImage(source.dataUrl)).toMatchObject({
            mimeType,
            base64: source.bytes.toString('base64'),
            width: 8,
            height: 4,
            byteLength: source.bytes.length,
        });
    });

    test('rejects MIME mismatches and noncanonical base64', () => {
        const jpeg = fixtures.get('image/jpeg');
        expectApiError(() => inspectSourceImage(`data:image/png;base64,${jpeg.bytes.toString('base64')}`), 422);
        expectApiError(() => inspectSourceImage('data:image/png;base64,Zh=='), 400);
        expectApiError(() => inspectSourceImage('data:image/png;base64,AAAA\n'), 400);
    });

    test('enforces byte and pixel limits before any image decode', () => {
        const oversize = Buffer.alloc(MAX_IMAGE_BYTES + 1).toString('base64');
        expectApiError(() => inspectSourceImage(`data:image/png;base64,${oversize}`), 413);
        expect(inspectSourceImage(pngWithDimensions(4000, 4000))).toMatchObject({ width: 4000, height: 4000 });
        expectApiError(() => inspectSourceImage(pngWithDimensions(4001, 4000)), 413);
    });
});

describe('readSourceImage', () => {
    test('validates data URLs and returns them unchanged', () => {
        const source = fixtures.get('image/png').dataUrl;
        expect(readSourceImage(session, source)).toBe(source);
    });

    test('reads a single account file and chooses canonical MIME from its bytes', () => {
        const source = fixtures.get('image/webp');
        fs.writeFileSync(path.join(session.directories.files, 'photo.data'), source.bytes);
        const result = readSourceImage(session, '/user/files/photo.data');
        expect(result).toBe(`data:image/webp;base64,${source.bytes.toString('base64')}`);
        expect(inspectSourceImage(result)).toMatchObject({ width: 8, height: 4, byteLength: source.bytes.length });
    });

    test.each(['user/images/Aria/photo.png', '/user/images/Aria/photo.png', '/user/images/%E8%A7%92%E8%89%B2%20A/photo%201.png'])('reads the source saved image path %s only in its own account', url => {
        const relative = decodeURIComponent(url.replace(/^\//, ''));
        const target = path.join(root, relative);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, fixtures.get('image/png').bytes);
        const other = makeSession(), otherTarget = path.join(other.root, relative);
        fs.mkdirSync(path.dirname(otherTarget), { recursive: true });
        fs.writeFileSync(otherTarget, fixtures.get('image/jpeg').bytes);
        expect(readSourceImage(session, url)).toBe(fixtures.get('image/png').dataUrl);
        expect(readSourceImage(other.session, url)).toBe(fixtures.get('image/jpeg').dataUrl);
        expectApiError(() => readSourceImage({ directories: { ...session.directories, userImages: other.directories.userImages } }, url), 422);
    });

    test.each([
        'https://example.invalid/image.png',
        '/user/files/../secret.png',
        '/user/files/%2e%2e%2fsecret.png',
        '/user/files/folder/photo.png',
        '/user/files/CON.png',
        '/user/files/aux.txt',
        '/user/files/CLOCK$.png',
        '/user/files/photo.png?download=1',
        '/user/files/photo.png#fragment',
        '/user/images/../secret.png',
        '/user/images/%2e%2e/secret.png',
        '/user/images/Aria%2f..%2fsecret.png',
        '/user/images/Aria%5csecret.png',
        '/user/images//photo.png',
        '/user/images/Aria/CON.png',
        '/user/images/Aria/CON%20.png',
        '/user/images/COM1%20.tmp/photo.png',
        '/user/images/Aria%20/photo.png',
        '/user/images/Aria/photo.png?download=1',
        '/user/images/%FF/photo.png',
    ])('rejects unsafe or remote source path %s', url => {
        expectApiError(() => readSourceImage(session, url), 400);
    });

    test('refuses symlinked image files and account file directories when symlinks are available', () => {
        const valid = fixtures.get('image/png').bytes;
        const outsideFile = path.join(root, 'outside.png');
        fs.writeFileSync(outsideFile, valid);
        const fileLink = path.join(session.directories.files, 'linked.png');
        let fileLinkCreated = false;
        try { fs.symlinkSync(outsideFile, fileLink); fileLinkCreated = true; } catch { /* Symlink creation may be unavailable on this platform. */ }
        if (fileLinkCreated) expectApiError(() => readSourceImage(session, '/user/files/linked.png'), 422);

        const second = makeSession();
        const outsideDirectory = path.join(second.root, 'outside');
        fs.mkdirSync(outsideDirectory);
        fs.writeFileSync(path.join(outsideDirectory, 'photo.png'), valid);
        fs.rmdirSync(second.directories.files);
        let directoryLinkCreated = false;
        try {
            fs.symlinkSync(outsideDirectory, second.directories.files, process.platform === 'win32' ? 'junction' : 'dir');
            directoryLinkCreated = true;
        } catch { /* Symlink creation may be unavailable on this platform. */ }
        if (directoryLinkCreated) expectApiError(() => readSourceImage(second.session, '/user/files/photo.png'), 422);

        const imageLink = path.join(second.directories.userImages, 'linked');
        let imageLinkCreated = false;
        try {
            fs.symlinkSync(outsideDirectory, imageLink, process.platform === 'win32' ? 'junction' : 'dir');
            imageLinkCreated = true;
        } catch { /* Symlink creation may be unavailable on this platform. */ }
        if (imageLinkCreated) expectApiError(() => readSourceImage(second.session, '/user/images/linked/photo.png'), 422);
    });
});

describe('thumbnailSourceImage', () => {
    test('resizes within bounds while preserving aspect ratio and emits JPEG', async () => {
        const result = await thumbnailSourceImage(fixtures.get('image/png').dataUrl, 4, 3);
        expect(inspectSourceImage(result)).toMatchObject({ mimeType: 'image/jpeg', width: 4, height: 2 });
    });

    test.each(['image/bmp', 'image/gif', 'image/tiff', 'image/webp'])('converts %s without resizing when bounds are null', async mimeType => {
        const result = await thumbnailSourceImage(fixtures.get(mimeType).dataUrl, null, null);
        expect(inspectSourceImage(result)).toMatchObject({ mimeType: 'image/jpeg', width: 8, height: 4 });
    });

    test.each([5, 6, 7, 8])('fits JPEG pixels after EXIF orientation %s without rejecting the rotated dimensions', async orientation => {
        const app1 = Buffer.alloc(36);
        app1.writeUInt16BE(0xffe1, 0); app1.writeUInt16BE(34, 2);
        app1.write('Exif\0\0', 4, 'ascii'); app1.write('II', 10, 'ascii');
        app1.writeUInt16LE(42, 12); app1.writeUInt32LE(8, 14);
        app1.writeUInt16LE(1, 18); app1.writeUInt16LE(0x112, 20);
        app1.writeUInt16LE(3, 22); app1.writeUInt32LE(1, 24); app1.writeUInt16LE(orientation, 28);
        const bytes = fixtures.get('image/jpeg').bytes;
        const image = `data:image/jpeg;base64,${Buffer.concat([bytes.subarray(0, 2), app1, bytes.subarray(2)]).toString('base64')}`;
        expect(inspectSourceImage(image)).toMatchObject({ width: 8, height: 4, orientation });
        expect(inspectSourceImage(await thumbnailSourceImage(image, 10, 10))).toMatchObject({ width: 4, height: 8 });
        expect(inspectSourceImage(await thumbnailSourceImage(image, 4, 3))).toMatchObject({ width: 2, height: 3 });
    });

    test('re-encodes a deterministic noisy JPEG larger than 2 MiB when bounded', async () => {
        expect(largeJpeg.bytes.length).toBeGreaterThan(2 * 1024 * 1024);
        expect(largeJpeg.bytes.length).toBeLessThanOrEqual(MAX_IMAGE_BYTES);
        const result = await thumbnailSourceImage(largeJpeg.dataUrl, 2048, 2048);
        const output = inspectSourceImage(result);
        expect(output).toMatchObject({ mimeType: 'image/jpeg', width: 512, height: 512 });
        expect(output.byteLength).toBeLessThan(largeJpeg.bytes.length);
    });
    test('rejects invalid resize bounds', async () => {
        await expect(thumbnailSourceImage(fixtures.get('image/png').dataUrl, 0, 10)).rejects.toMatchObject({ status: 400, code: 'validation' });
    });
});

describe('source Message image preparation', () => {
    test.each([undefined, ''])('uses the source auto quality when saved detail is %s', async detail => {
        configurePromptRuntime({ oai: { chat_completion_source: 'custom', inline_image_quality: detail }, sourceQuiet: true, warnings: [] });
        const message = new Message('system', 'Inspect', 'quietPrompt');
        await message.addImage(fixtures.get('image/png').dataUrl);
        expect(message.content[1]).toEqual({ type: 'image_url', image_url: { url: fixtures.get('image/png').dataUrl, detail: 'auto' } });
    });
    test.each(['makersuite', 'vertexai', 'openrouter'])('compresses large %s input through the source size branch', async source => {
        configurePromptRuntime({ oai: { chat_completion_source: source, inline_image_quality: 'low' }, sourceQuiet: true, warnings: [] });
        const message = new Message('system', 'Inspect', 'quietPrompt');
        await message.addImage(largeJpeg.dataUrl);
        expect(message.content[0]).toEqual({ type: 'text', text: 'Inspect' });
        const part = message.content[1];
        expect(part.image_url.detail).toBe('low');
        expect(inspectSourceImage(part.image_url.url)).toMatchObject({ mimeType: 'image/jpeg', width: 512, height: 512 });
        expect(part.image_url.url.length).toBeLessThan(largeJpeg.dataUrl.length);
    });
    test('retains safe custom image bytes and converts unsupported raster MIME through source addImage', async () => {
        configurePromptRuntime({ oai: { chat_completion_source: 'custom', inline_image_quality: 'low' }, sourceQuiet: true, warnings: [] });
        const message = new Message('system', 'Inspect', 'quietPrompt');
        await message.addImage(fixtures.get('image/png').dataUrl);
        expect(message.content[1].image_url.url).toBe(fixtures.get('image/png').dataUrl);
        await message.addImage(fixtures.get('image/gif').dataUrl);
        expect(inspectSourceImage(message.content[2].image_url.url)).toMatchObject({ mimeType: 'image/jpeg', width: 8, height: 4 });
    });
    test.each([undefined, '', 'high'])('Helper arrays preserve bytes without source single-image compression (quality=%s)', async detail => {
        configurePromptRuntime({ oai: { chat_completion_source: 'makersuite', inline_image_quality: detail, media_inlining: false }, warnings: [] });
        const images = [largeJpeg.dataUrl, fixtures.get('image/gif').dataUrl];
        expect(await sourceHelperImageParts(images)).toEqual(images.map(url => ({ type: 'image_url', image_url: { url, detail: detail || 'low' } })));
    });
});
