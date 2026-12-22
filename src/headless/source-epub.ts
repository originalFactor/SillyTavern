import type { unzipSync } from 'fflate';

/** Extracts bounded, inert EPUB spine text; kept self-contained for browser serialization. */
export async function extractSourceEpub(w: {
    TextDecoder: typeof TextDecoder;
    DOMParser: typeof DOMParser;
    fflate: { unzipSync: typeof unzipSync };
}, blob: Blob): Promise<string> {
    const limit = 4 * 1024 * 1024;
    const fail = (message: string): never => { throw new Error(`Invalid EPUB: ${message}`); };
    if (blob.size > limit) fail('input exceeds 4 MiB');
    const bytes = new Uint8Array(await blob.arrayBuffer());
    if (bytes.length > limit) fail('input exceeds 4 MiB');
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const range = (offset: number, size: number) => {
        if (offset < 0 || size < 0 || offset + size > bytes.length) fail('truncated ZIP');
    };
    const u16 = (offset: number) => { range(offset, 2); return view.getUint16(offset, true); };
    const u32 = (offset: number) => { range(offset, 4); return view.getUint32(offset, true); };
    const decoder = new w.TextDecoder('utf-8', { fatal: true });
    const decode = (data: Uint8Array): string => decoder.decode(data);
    const canonical = (name: string) => {
        if (!name || /[\\\u0000-\u001f\u007f:?#]/.test(name) || name.startsWith('/')) fail('noncanonical archive path');
        const parts = (name.endsWith('/') ? name.slice(0, -1) : name).split('/');
        if (parts.some(part => !part || part === '.' || part === '..')) fail('noncanonical archive path');
    };
    // Validate central/local records as well as fflate metadata: its filter does not expose flags or CRCs.
    let end = bytes.length - 22;
    while (end >= 0 && bytes.length - end <= 65558 && u32(end) !== 0x06054b50) end--;
    if (end < 0 || bytes.length - end > 65558 || end + 22 + u16(end + 20) !== bytes.length) fail('missing ZIP directory');
    if (end >= 20 && u32(end - 20) === 0x07064b50) fail('ZIP64 is unsupported');
    const count = u16(end + 10), directorySize = u32(end + 12), directoryOffset = u32(end + 16);
    if (u16(end + 4) || u16(end + 6) || u16(end + 8) !== count) fail('split ZIP is unsupported');
    if (!count || count > 2048) fail('archive must contain 1 to 2048 entries');
    if (directoryOffset + directorySize !== end) fail('invalid ZIP directory bounds');
    range(directoryOffset, directorySize);
    type Entry = { name: string; size: number; originalSize: number; compression: number; crc: number; start: number; end: number };
    const entries = new Map<string, Entry>();
    const records: Entry[] = [];
    let cursor = directoryOffset, total = 0;
    for (let index = 0; index < count; index++) {
        range(cursor, 46);
        if (u32(cursor) !== 0x02014b50) fail('invalid ZIP directory entry');
        const flags = u16(cursor + 8), compression = u16(cursor + 10);
        if (flags & ~0x080e) fail('encrypted or unsupported ZIP flags');
        if (compression !== 0 && compression !== 8) fail('unsupported ZIP compression');
        const size = u32(cursor + 20), originalSize = u32(cursor + 24), local = u32(cursor + 42);
        if (size === 0xffffffff || originalSize === 0xffffffff || local === 0xffffffff) fail('ZIP64 is unsupported');
        if (u16(cursor + 34)) fail('split ZIP is unsupported');
        total += originalSize;
        if (originalSize > limit) fail('entry expansion exceeds 4 MiB');
        if (total > 32 * 1024 * 1024) fail('archive expansion exceeds 32 MiB');
        if (compression === 0 && size !== originalSize) fail('invalid stored ZIP size');
        const nameSize = u16(cursor + 28), extraSize = u16(cursor + 30), commentSize = u16(cursor + 32);
        const next = cursor + 46 + nameSize + extraSize + commentSize;
        if (next > end) fail('truncated ZIP directory entry');
        const nameBytes = bytes.subarray(cursor + 46, cursor + 46 + nameSize);
        let name = '';
        if (flags & 0x0800) name = decode(nameBytes);
        else for (const byte of nameBytes) name += String.fromCharCode(byte);
        canonical(name);
        if (entries.has(name)) fail('duplicate archive path');
        range(local, 30);
        if (u32(local) !== 0x04034b50 || u16(local + 6) !== flags || u16(local + 8) !== compression) fail('invalid local ZIP header');
        const localNameSize = u16(local + 26), localExtraSize = u16(local + 28);
        const start = local + 30 + localNameSize + localExtraSize;
        range(local + 30, localNameSize + localExtraSize);
        if (localNameSize !== nameSize || nameBytes.some((byte, i) => bytes[local + 30 + i] !== byte)) fail('mismatched ZIP path');
        const crc = u32(cursor + 16);
        if (!(flags & 8) && (u32(local + 14) !== crc || u32(local + 18) !== size || u32(local + 22) !== originalSize)) fail('mismatched ZIP sizes or CRC');
        let dataEnd = start + size;
        if (dataEnd > directoryOffset) fail('invalid ZIP entry bounds');
        if (flags & 8) {
            const descriptor = u32(dataEnd) === 0x08074b50 ? dataEnd + 4 : dataEnd;
            if (u32(descriptor) !== crc || u32(descriptor + 4) !== size || u32(descriptor + 8) !== originalSize) fail('invalid ZIP data descriptor');
            dataEnd = descriptor + 12;
            if (dataEnd > directoryOffset) fail('invalid ZIP descriptor bounds');
        }
        const entry = { name, size, originalSize, compression, crc, start: local, end: dataEnd };
        entries.set(name, entry);
        records.push(entry);
        cursor = next;
    }
    if (cursor !== end) fail('invalid ZIP directory length');
    const ordered = records.slice().sort((a, b) => a.start - b.start);
    for (let i = 0; i < ordered.length; i++) {
        if (ordered[i].start !== (i ? ordered[i - 1].end : 0)) fail('overlapping or unlisted ZIP data');
    }
    if (ordered[ordered.length - 1].end !== directoryOffset) fail('unlisted ZIP data');
    let inspected = 0;
    w.fflate.unzipSync(bytes, { filter: (info) => {
        const entry = records[inspected++];
        if (!entry || info.name !== entry.name || info.size !== entry.size || info.originalSize !== entry.originalSize || info.compression !== entry.compression) fail('inconsistent ZIP metadata');
        return false;
    } });
    if (inspected !== count) fail('incomplete ZIP metadata');
    // CRC checking is local and lazy: nonspine assets are never inflated.
    const crcTable = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
        let value = i;
        for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ ((value & 1) ? 0xedb88320 : 0);
        crcTable[i] = value;
    }
    const read = (name: string): string => {
        const entry = entries.get(name);
        if (!entry || name.endsWith('/')) return fail(`missing resource: ${name}`);
        const extracted = w.fflate.unzipSync(bytes, { filter: (info) => info.name === name });
        const data: Uint8Array | undefined = extracted[name];
        if (!data || data.length !== entry.originalSize) return fail('invalid expanded ZIP size');
        let crc = 0xffffffff;
        for (const byte of data) crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 255];
        if (((crc ^ 0xffffffff) >>> 0) !== entry.crc) fail('ZIP CRC mismatch');
        return decode(data);
    };
    const xml = (text: string, htmlDoctype = false): Document => {
        let offset = 0, hasDoctype = false;
        while ((offset = text.indexOf('<', offset)) !== -1) {
            // Declaration-like strings inside comments, CDATA or processing instructions are inert text.
            const terminator = text.startsWith('<!--', offset) ? '-->' : text.startsWith('<![CDATA[', offset) ? ']]>' : text.startsWith('<?', offset) ? '?>' : '';
            if (terminator) {
                const close = text.indexOf(terminator, offset + 2);
                if (close === -1) fail('malformed XML');
                offset = close + terminator.length;
                continue;
            }
            if (/^<!\s*ENTITY\b/i.test(text.slice(offset, offset + 16))) fail('XML entities are forbidden');
            if (!/^<!\s*DOCTYPE\b/i.test(text.slice(offset, offset + 16))) { offset++; continue; }
            if (!htmlDoctype || hasDoctype) fail('XML doctype is forbidden');
            let end = offset + 2, quote = '';
            for (; end < text.length; end++) {
                const character = text[end];
                if (quote) { if (character === quote) quote = ''; }
                else if (character === '"' || character === "'") quote = character;
                else if (character === '[') fail('XML internal subsets are forbidden');
                else if (character === '>') break;
            }
            const declaration = /^<!DOCTYPE\s+html(?:\s+(SYSTEM|PUBLIC)\s+(?:"([^"]*)"|'([^']*)')(?:\s+(?:"([^"]*)"|'([^']*)'))?)?\s*>$/i.exec(text.slice(offset, end + 1));
            if (!declaration) fail('unsupported HTML doctype');
            const kind = declaration![1]?.toUpperCase(), first = declaration![2] ?? declaration![3], second = declaration![4] ?? declaration![5];
            if (kind) {
                const standards: Record<string, string> = {
                    '-//W3C//DTD XHTML 1.1//EN': 'xhtml11/DTD/xhtml11.dtd',
                    '-//W3C//DTD XHTML 1.0 Strict//EN': 'xhtml1/DTD/xhtml1-strict.dtd',
                    '-//W3C//DTD XHTML 1.0 Transitional//EN': 'xhtml1/DTD/xhtml1-transitional.dtd',
                    '-//W3C//DTD XHTML 1.0 Frameset//EN': 'xhtml1/DTD/xhtml1-frameset.dtd',
                };
                const system = kind === 'SYSTEM' ? first : second;
                const standardPath = system?.match(/^https?:\/\/www\.w3\.org\/TR\/(.+)$/)?.[1];
                const supported = kind === 'SYSTEM'
                    ? second === undefined && (first === 'about:legacy-compat' || Object.values(standards).includes(standardPath || ''))
                    : !!second && Object.hasOwn(standards, first!) && standards[first!] === standardPath;
                if (!supported) fail('unsupported external HTML doctype');
            }
            hasDoctype = true;
            offset = end + 1;
        }
        const document = new w.DOMParser().parseFromString(text, 'application/xml');
        if (!document.documentElement || document.getElementsByTagNameNS('*', 'parsererror').length) fail('malformed XML');
        return document;
    };
    const children = (element: Element, name: string): Element[] => Array.from(element.children).filter(child => child.localName === name && child.namespaceURI === element.namespaceURI);
    const one = (element: Element, name: string): Element => {
        const found = children(element, name);
        if (found.length !== 1) return fail(`missing or ambiguous ${name}`);
        return found[0];
    };
    const href = (base: string, value: string): string => {
        const path = value.split('#', 1)[0];
        if (!path || path.includes('?')) return fail('empty or queried resource reference');
        let decoded: string;
        try { decoded = decodeURIComponent(path); } catch { return fail('invalid resource URI encoding'); }
        if (/^[\/\\]|[\\\u0000-\u001f\u007f:?#]/.test(decoded)) return fail('nonlocal resource reference');
        const parts = base ? base.split('/').slice(0, -1) : [];
        for (const part of decoded.split('/')) {
            if (part === '..') {
                if (!parts.length) return fail('resource reference escapes archive');
                parts.pop();
            } else if (part && part !== '.') parts.push(part);
            else if (!part) return fail('noncanonical resource reference');
        }
        const result = parts.join('/');
        canonical(result);
        return result;
    };
    const container = xml(read('META-INF/container.xml')).documentElement;
    if (container.localName !== 'container') fail('invalid EPUB container');
    const rootfiles = children(one(container, 'rootfiles'), 'rootfile');
    const rootfile = rootfiles.find(item => item.getAttribute('media-type') === 'application/oebps-package+xml');
    if (!rootfile) return fail('missing EPUB package rootfile');
    const packagePath = href('', rootfile.getAttribute('full-path') || '');
    const packageRoot = xml(read(packagePath)).documentElement;
    if (packageRoot.localName !== 'package') fail('invalid EPUB package');
    const manifest = one(packageRoot, 'manifest'), spine = one(packageRoot, 'spine');
    const resources = new Map<string, string>();
    for (const item of children(manifest, 'item')) {
        const id = item.getAttribute('id'), target = item.getAttribute('href');
        if (!id || !target || !item.getAttribute('media-type') || resources.has(id)) fail('invalid manifest item');
        resources.set(id!, href(packagePath, target!));
    }
    const sections = children(spine, 'itemref');
    if (!sections.length) fail('empty EPUB spine');
    const paths = sections.map(section => {
        const path = resources.get(section.getAttribute('idref') || '');
        if (!path || !entries.has(path) || path.endsWith('/')) return fail('missing spine resource');
        return path;
    });
    const utf8Length = (text: string): number => {
        let length = 0;
        for (let i = 0; i < text.length; i++) {
            const code = text.charCodeAt(i);
            if (code < 0x80) length++;
            else if (code < 0x800) length += 2;
            else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length && text.charCodeAt(i + 1) >= 0xdc00 && text.charCodeAt(i + 1) <= 0xdfff) { length += 4; i++; }
            else length += 3;
        }
        return length;
    };
    const cache = new Map<string, { text: string; size: number }>();
    const output: string[] = [];
    let outputBytes = 0;
    for (const path of paths) {
        let chapter = cache.get(path);
        if (!chapter) {
            const root = xml(read(path), true).documentElement;
            const body = root.localName === 'html' ? children(root, 'body')[0] : undefined;
            // Source trims every body before joining; normalization can therefore be applied per chapter.
            const text = (body?.textContent || '').trim()
                .replace(/\r/g, '').replace(/\t/g, ' ').replace(/\u00a0/g, ' ')
                .replace(/\n{4,}/g, '\n\n\n\n')
                .split('\n').map(line => /^\s+$/.test(line) ? '' : line).join('\n')
                .replace(/ {2,}/g, ' ').trim();
            chapter = { text, size: utf8Length(text) };
            cache.set(path, chapter);
        }
        if (!chapter.text) continue;
        outputBytes += chapter.size + (output.length ? 1 : 0);
        if (outputBytes > limit) fail('text output exceeds 4 MiB');
        output.push(chapter.text);
    }
    return output.join('\n');
}
