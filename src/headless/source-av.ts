import { ApiError } from './contract.js';
import { readSourceMediaFile } from './source-image.js';
import type { HeadlessSession } from './session.js';

export type SourceAVKind = 'audio' | 'video';
export type SourceAV = { kind: SourceAVKind; mimeType: string; base64: string; byteLength: number; duration?: number };
export const MAX_SOURCE_AV_BYTES = 16 * 1024 * 1024;
const MAX_BASE64 = Math.ceil(MAX_SOURCE_AV_BYTES / 3) * 4;
const mimeAliases: Readonly<Record<string, string>> = { 'audio/x-wav': 'audio/wav', 'audio/wave': 'audio/wav', 'audio/mp3': 'audio/mpeg', 'audio/x-flac': 'audio/flac', 'audio/x-m4a': 'audio/mp4' };
type Container = { kind: SourceAVKind; mimeType: string; duration?: number };
function invalid(message = 'Audio/video data is not a valid supported media container.'): never { throw new ApiError(422, 'validation', message); }
function bounded(bytes: Buffer, offset: number, size: number, end = bytes.length) {
    if (!Number.isSafeInteger(size) || size < 0 || offset < 0 || offset + size > end) invalid();
}
function text(bytes: Buffer, offset: number, size: number) { bounded(bytes, offset, size); return bytes.toString('latin1', offset, offset + size); }
function duration(value: number): number { if (!Number.isFinite(value) || value <= 0) invalid('Media duration is invalid.'); return value; }

function wave(bytes: Buffer): Container {
    if (bytes.length < 12 || bytes.readUInt32LE(4) + 8 !== bytes.length) invalid();
    let rate = 0, block = 0, data = 0;
    for (let offset = 12; offset < bytes.length;) {
        bounded(bytes, offset, 8);
        const size = bytes.readUInt32LE(offset + 4), id = text(bytes, offset, 4), start = offset + 8;
        bounded(bytes, start, size);
        if (id === 'fmt ') {
            if (size < 16) invalid();
            const format = bytes.readUInt16LE(start), channels = bytes.readUInt16LE(start + 2), sampleRate = bytes.readUInt32LE(start + 4), bits = bytes.readUInt16LE(start + 14);
            rate = bytes.readUInt32LE(start + 8); block = bytes.readUInt16LE(start + 12);
            if (![1, 3, 0xfffe].includes(format) || !channels || !sampleRate || !bits || !block || rate !== sampleRate * block || block !== channels * bits / 8) invalid();
            if (format === 0xfffe && (size < 40 || ![1, 3].includes(bytes.readUInt32LE(start + 24)))) invalid();
        }
        if (id === 'data') data += size;
        offset = start + size + (size & 1);
        if (offset > bytes.length) invalid();
    }
    if (!rate || !data || data % block) invalid();
    return { kind: 'audio', mimeType: 'audio/wav', duration: duration(data / rate) };
}

function mp3(bytes: Buffer): Container {
    let offset = 0, seconds = 0, frames = 0;
    if (text(bytes, 0, 3) === 'ID3') {
        bounded(bytes, 0, 10);
        if (bytes[3] < 2 || bytes[3] > 4 || bytes.subarray(6, 10).some(value => value & 128)) invalid();
        offset = 10 + ((bytes[6] << 21) | (bytes[7] << 14) | (bytes[8] << 7) | bytes[9]) + (bytes[3] === 4 && bytes[5] & 16 ? 10 : 0);
        bounded(bytes, 0, offset);
    }
    const high = [[0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448], [0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384], [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320]];
    const low = [[0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256], [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160]];
    while (offset < bytes.length) {
        if (bytes.length - offset === 128 && text(bytes, offset, 3) === 'TAG') { offset += 128; break; }
        bounded(bytes, offset, 4);
        const header = bytes.readUInt32BE(offset), version = (header >>> 19) & 3, layer = 4 - ((header >>> 17) & 3), index = (header >>> 12) & 15, frequency = (header >>> 10) & 3;
        if ((header >>> 21) !== 0x7ff || version === 1 || layer === 4 || !index || index === 15 || frequency === 3) invalid();
        const sampleRate = [44100, 48000, 32000][frequency] / (version === 3 ? 1 : version === 2 ? 2 : 4);
        const bitrate = (version === 3 ? high[layer - 1][index] : low[layer === 1 ? 0 : 1][index]) * 1000;
        const padding = (header >>> 9) & 1, samples = layer === 1 ? 384 : layer === 3 && version !== 3 ? 576 : 1152;
        const size = layer === 1 ? (Math.floor(12 * bitrate / sampleRate) + padding) * 4 : Math.floor(samples / 8 * bitrate / sampleRate) + padding;
        bounded(bytes, offset, size);
        offset += size; seconds += samples / sampleRate; frames++;
    }
    if (!frames) invalid();
    return { kind: 'audio', mimeType: 'audio/mpeg', duration: duration(seconds) };
}

function aac(bytes: Buffer): Container {
    const rates = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];
    let seconds = 0;
    for (let offset = 0; offset < bytes.length;) {
        bounded(bytes, offset, 7);
        const rate = rates[(bytes[offset + 2] >>> 2) & 15], size = ((bytes[offset + 3] & 3) << 11) | (bytes[offset + 4] << 3) | (bytes[offset + 5] >>> 5);
        if (bytes[offset] !== 255 || (bytes[offset + 1] & 0xf6) !== 0xf0 || !rate || size < (bytes[offset + 1] & 1 ? 7 : 9)) invalid();
        bounded(bytes, offset, size);
        seconds += 1024 * ((bytes[offset + 6] & 3) + 1) / rate; offset += size;
    }
    return { kind: 'audio', mimeType: 'audio/aac', duration: duration(seconds) };
}

function flac(bytes: Buffer): Container {
    let offset = 4, last = false, seconds: number | undefined;
    while (!last) {
        bounded(bytes, offset, 4);
        last = !!(bytes[offset] & 128);
        const type = bytes[offset] & 127, size = bytes.readUIntBE(offset + 1, 3), start = offset + 4;
        bounded(bytes, start, size);
        if (offset === 4 && (type !== 0 || size !== 34)) invalid();
        if (type === 0) {
            if (size !== 34) invalid();
            const packed = bytes.readBigUInt64BE(start + 10), rate = Number(packed >> 44n), samples = Number(packed & 0xfffffffffn);
            if (!rate) invalid();
            if (samples) seconds = duration(samples / rate);
        }
        offset = start + size;
    }
    if (offset + 2 > bytes.length || bytes[offset] !== 255 || (bytes[offset + 1] & 0xfc) !== 0xf8) invalid();
    return { kind: 'audio', mimeType: 'audio/flac', duration: seconds };
}

function ogg(bytes: Buffer): Container {
    let offset = 0, rate = 0, lastGranule = 0n, preSkip = 0, serial: number | undefined;
    while (offset < bytes.length) {
        bounded(bytes, offset, 27);
        if (text(bytes, offset, 4) !== 'OggS' || bytes[offset + 4] !== 0) invalid();
        const count = bytes[offset + 26], start = offset + 27 + count;
        bounded(bytes, offset + 27, count);
        let size = 0;
        for (let index = 0; index < count; index++) size += bytes[offset + 27 + index];
        bounded(bytes, start, size);
        const pageSerial = bytes.readUInt32LE(offset + 14);
        if (serial === undefined) {
            serial = pageSerial;
            if (size >= 19 && text(bytes, start, 8) === 'OpusHead') { rate = 48000; preSkip = bytes.readUInt16LE(start + 10); }
            else if (size >= 30 && bytes[start] === 1 && text(bytes, start + 1, 6) === 'vorbis') rate = bytes.readUInt32LE(start + 12);
            else invalid('Only Opus and Vorbis Ogg audio are supported.');
        }
        if (pageSerial !== serial) invalid('Multiplexed Ogg input is not supported.');
        const granule = bytes.readBigUInt64LE(offset + 6);
        if (granule !== 0xffffffffffffffffn) lastGranule = granule;
        offset = start + size;
    }
    if (!rate || lastGranule <= BigInt(preSkip)) invalid();
    return { kind: 'audio', mimeType: 'audio/ogg', duration: duration((Number(lastGranule) - preSkip) / rate) };
}

type Box = { type: string; start: number; end: number };
function boxes(bytes: Buffer, start: number, end: number): Box[] {
    const result: Box[] = [];
    for (let offset = start; offset < end;) {
        bounded(bytes, offset, 8, end);
        let size = bytes.readUInt32BE(offset), header = 8;
        if (size === 1) { bounded(bytes, offset, 16, end); size = Number(bytes.readBigUInt64BE(offset + 8)); header = 16; }
        if (size === 0) size = end - offset;
        if (size < header) invalid();
        bounded(bytes, offset, size, end);
        result.push({ type: text(bytes, offset + 4, 4), start: offset + header, end: offset + size });
        if (result.length > 65536) invalid('Media container has too many elements.');
        offset += size;
    }
    return result;
}
function mp4(bytes: Buffer): Container {
    const top = boxes(bytes, 0, bytes.length), ftyp = top.find(box => box.type === 'ftyp'), moov = top.find(box => box.type === 'moov');
    if (!ftyp || ftyp.end - ftyp.start < 8 || !moov || !top.some(box => box.type === 'mdat' && box.end > box.start)) invalid();
    let video = false, audio = false, seconds: number | undefined;
    for (const box of boxes(bytes, moov.start, moov.end)) {
        if (box.type === 'mvhd') {
            bounded(bytes, box.start, 20, box.end);
            const version = bytes[box.start];
            if (version !== 0 && version !== 1) invalid();
            const position = box.start + (version === 1 ? 20 : 12);
            bounded(bytes, position, version === 1 ? 12 : 8, box.end);
            const scale = bytes.readUInt32BE(position), ticks = version === 1 ? Number(bytes.readBigUInt64BE(position + 4)) : bytes.readUInt32BE(position + 4);
            if (scale && ticks) seconds = duration(ticks / scale);
        }
        if (box.type !== 'trak') continue;
        for (const child of boxes(bytes, box.start, box.end)) if (child.type === 'mdia') {
            const handler = boxes(bytes, child.start, child.end).find(entry => entry.type === 'hdlr');
            if (!handler) continue;
            bounded(bytes, handler.start, 12, handler.end);
            const type = text(bytes, handler.start + 8, 4);
            video ||= type === 'vide'; audio ||= type === 'soun';
        }
    }
    if (!video && !audio) invalid();
    const kind = video ? 'video' : 'audio';
    return { kind, mimeType: video && text(bytes, ftyp.start, 4) === 'qt  ' ? 'video/quicktime' : `${kind}/mp4`, duration: seconds };
}

// EBML element sizes are checked before descending; unknown-size Segment/Cluster
// elements are legal in streaming WebM. No external process or URL is consulted.
type Element = { id: number; start: number; end: number };
function vint(bytes: Buffer, offset: number, id = false): { value: number; width: number; unknown: boolean } {
    bounded(bytes, offset, 1);
    let width = 1, mask = 128;
    while (!(bytes[offset] & mask) && width <= 8) { width++; mask >>= 1; }
    if (width > (id ? 4 : 8)) invalid();
    bounded(bytes, offset, width);
    let value = id ? bytes[offset] : bytes[offset] & (mask - 1), unknown = !id && value === mask - 1;
    for (let index = 1; index < width; index++) { value = value * 256 + bytes[offset + index]; unknown &&= bytes[offset + index] === 255; }
    if (!unknown && !Number.isSafeInteger(value)) invalid();
    return { value, width, unknown };
}
function elements(bytes: Buffer, start: number, end: number): Element[] {
    const result: Element[] = [];
    for (let offset = start; offset < end;) {
        const id = vint(bytes, offset, true), size = vint(bytes, offset + id.width), payload = offset + id.width + size.width;
        if (size.unknown && id.value !== 0x18538067 && id.value !== 0x1f43b675) invalid('Only streaming Segment/Cluster elements may omit a WebM size.');
        const finish = size.unknown ? end : payload + size.value;
        if (finish > end || finish < payload) invalid();
        result.push({ id: id.value, start: payload, end: finish });
        if (result.length > 65536) invalid('Media container has too many elements.');
        offset = finish;
    }
    return result;
}
function uint(bytes: Buffer, element: Element): number {
    const size = element.end - element.start;
    if (size < 1 || size > 6) invalid();
    return bytes.readUIntBE(element.start, size);
}
export function inspectSourceWebm(bytes: Buffer): Container {
    const top = elements(bytes, 0, bytes.length), header = top.find(element => element.id === 0x1a45dfa3), segment = top.find(element => element.id === 0x18538067);
    if (!header || !segment || !elements(bytes, header.start, header.end).some(element => element.id === 0x4282 && text(bytes, element.start, element.end - element.start) === 'webm')) invalid();
    let scale = 1_000_000, ticks: number | undefined, audio = false, video = false, cluster = false;
    for (const element of elements(bytes, segment.start, segment.end)) {
        if (element.id === 0x1549a966) for (const info of elements(bytes, element.start, element.end)) {
            if (info.id === 0x2ad7b1) scale = uint(bytes, info);
            if (info.id === 0x4489) {
                const size = info.end - info.start;
                if (size !== 4 && size !== 8) invalid();
                ticks = size === 4 ? bytes.readFloatBE(info.start) : bytes.readDoubleBE(info.start);
            }
        }
        if (element.id === 0x1654ae6b) for (const track of elements(bytes, element.start, element.end)) if (track.id === 0xae) {
            const fields = elements(bytes, track.start, track.end);
            const typeField = fields.find(field => field.id === 0x83), codec = fields.find(field => field.id === 0x86), number = fields.find(field => field.id === 0xd7);
            if (!typeField || !codec || !number || !uint(bytes, number) || codec.start === codec.end) invalid();
            const type = uint(bytes, typeField), codecId = text(bytes, codec.start, codec.end - codec.start);
            if (type === 1 && !codecId.startsWith('V_') || type === 2 && !codecId.startsWith('A_')) invalid();
            video ||= type === 1; audio ||= type === 2;
        }
        if (element.id === 0x1f43b675) for (const entry of elements(bytes, element.start, element.end)) {
            const blocks = entry.id === 0xa0 ? elements(bytes, entry.start, entry.end).filter(block => block.id === 0xa1) : entry.id === 0xa3 ? [entry] : [];
            for (const block of blocks) {
                const track = vint(bytes, block.start);
                if (!track.value || track.unknown || block.end - block.start <= track.width + 3) invalid();
                cluster = true;
            }
        }
    }
    if (!cluster || (!video && !audio) || !scale) invalid();
    const kind = video ? 'video' : 'audio';
    return { kind, mimeType: `${kind}/webm`, duration: ticks === undefined ? undefined : duration(ticks * scale / 1e9) };
}

function inspectBytes(bytes: Buffer, declared?: string, base64?: string, expected?: SourceAVKind): SourceAV {
    if (!bytes.length) invalid();
    if (bytes.length > MAX_SOURCE_AV_BYTES) throw new ApiError(413, 'validation', 'Audio/video inputs may not exceed 16 MiB.');
    let container: Container;
    if (bytes.length >= 12 && text(bytes, 0, 4) === 'RIFF' && text(bytes, 8, 4) === 'WAVE') container = wave(bytes);
    else if (bytes.length >= 4 && text(bytes, 0, 4) === 'fLaC') container = flac(bytes);
    else if (bytes.length >= 4 && text(bytes, 0, 4) === 'OggS') container = ogg(bytes);
    else if (bytes.length >= 4 && bytes.readUInt32BE(0) === 0x1a45dfa3) container = inspectSourceWebm(bytes);
    else if (bytes.length >= 8 && text(bytes, 4, 4) === 'ftyp') container = mp4(bytes);
    else if (bytes.length >= 3 && (text(bytes, 0, 3) === 'ID3' || bytes[0] === 255 && (bytes[1] & 0xe0) === 0xe0)) {
        container = bytes[0] === 255 && (bytes[1] & 0xf6) === 0xf0 ? aac(bytes) : mp3(bytes);
    } else invalid();
    if (declared && (mimeAliases[declared] ?? declared) !== container.mimeType || expected && expected !== container.kind) invalid('Audio/video MIME type or attachment kind does not match its container.');
    return { ...container, base64: base64 ?? bytes.toString('base64'), byteLength: bytes.length };
}

/** Strict canonical base64, bounded bytes, and container-derived kind/MIME. */
export function inspectSourceAV(dataUrl: string, expected?: SourceAVKind): SourceAV {
    if (typeof dataUrl !== 'string') invalid('Audio/video input must be a strict base64 data URL.');
    if (dataUrl.length > MAX_BASE64 + 80) throw new ApiError(413, 'validation', 'Audio/video inputs may not exceed 16 MiB.');
    const match = /^data:((?:audio|video)\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/]+={0,2})$/i.exec(dataUrl);
    if (!match || match[2].length % 4) invalid('Audio/video input must use canonical base64.');
    const base64 = match[2], padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0;
    if (base64.length / 4 * 3 - padding > MAX_SOURCE_AV_BYTES) throw new ApiError(413, 'validation', 'Audio/video inputs may not exceed 16 MiB.');
    if (padding) {
        const last = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'.indexOf(base64[base64.length - padding - 1]);
        if (last < 0 || last & (padding === 2 ? 15 : 3)) invalid('Audio/video input must use canonical base64.');
    }
    return inspectBytes(Buffer.from(base64, 'base64'), match[1].toLowerCase(), base64, expected);
}

/** Uses the same account root, path/identity and no-follow protections as images. */
export function readSourceAV(session: HeadlessSession, url: string): string {
    if (typeof url === 'string' && url.startsWith('data:')) { inspectSourceAV(url); return url; }
    const media = inspectBytes(readSourceMediaFile(session, url, MAX_SOURCE_AV_BYTES));
    return `data:${media.mimeType};base64,${media.base64}`;
}
