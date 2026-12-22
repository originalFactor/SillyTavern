import { afterEach, describe, expect, jest, test } from '@jest/globals';
import { JSDOM, ResourceLoader } from 'jsdom';
import { zipSync, strToU8, unzipSync } from 'fflate';
import { extractSourceEpub } from '../dist/src/headless/source-epub.js';

const limit = 4 * 1024 * 1024;
const windows = [];
const container = (path = 'OPS/package.opf') => `<?xml version="1.0"?><container xmlns="urn:oasis:names:tc:opendocument:xmlns:container" version="1.0"><rootfiles><rootfile full-path="${path}" media-type="application/oebps-package+xml"/></rootfiles></container>`;
const chapter = text => `<html xmlns="http://www.w3.org/1999/xhtml"><head><title>Not body text</title></head><body>${text}</body></html>`;
function packageXml(items, spine, version = '3.0') {
    return `<package xmlns="http://www.idpf.org/2007/opf" version="${version}"><manifest>${items.map(([id, href]) => `<item id="${id}" href="${href}" media-type="application/xhtml+xml"/>`).join('')}</manifest><spine>${spine.map(id => `<itemref idref="${id}" linear="no"/>`).join('')}</spine></package>`;
}
function zip(entries, options = {}) {
    return zipSync(Object.fromEntries(entries.map(([name, text]) => [name, [typeof text === 'string' ? strToU8(text) : text, { mtime: new Date('2020-01-01T00:00:00Z') }]])), options);
}
function book({ items = [['a', 'a.xhtml']], spine = ['a'], files = [['OPS/a.xhtml', chapter('Chapter')]], opf, containerXml } = {}) {
    return zip([['META-INF/container.xml', containerXml ?? container()], ['OPS/package.opf', opf ?? packageXml(items, spine)], ...files]);
}
function harness() {
    const network = [];
    class NoNetwork extends ResourceLoader {
        fetch(url) { network.push(url); return null; }
    }
    const dom = new JSDOM('', { runScripts: 'dangerously', resources: new NoNetwork(), url: 'https://epub-test.invalid/' });
    windows.push(dom.window);
    dom.window.TextDecoder = TextDecoder;
    dom.window.fetch = jest.fn(() => { throw new Error('Unexpected network access'); });
    const passes = [];
    dom.window.fflate = {
        unzipSync(data, options) {
            const inflated = [];
            passes.push(inflated);
            return unzipSync(data, { filter(info) {
                const selected = options.filter(info);
                if (selected) inflated.push(info.name);
                return selected;
            } });
        },
    };
    const serialized = dom.window.eval(`(${extractSourceEpub.toString()})`);
    return { window: dom.window, network, passes, extract: data => serialized(dom.window, new Blob([data])) };
}
// Locate real central/local records so corruption tests exercise the consumer's byte boundary.
function records(bytes) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const end = bytes.length - 22;
    const result = [];
    let offset = view.getUint32(end + 16, true);
    for (let i = 0; i < view.getUint16(end + 10, true); i++) {
        const nameLength = view.getUint16(offset + 28, true);
        result.push({ name: new TextDecoder().decode(bytes.subarray(offset + 46, offset + 46 + nameLength)), central: offset, local: view.getUint32(offset + 42, true) });
        offset += 46 + nameLength + view.getUint16(offset + 30, true) + view.getUint16(offset + 32, true);
    }
    return result;
}
function corrupt(bytes, name, edit) {
    const changed = bytes.slice();
    edit(changed, new DataView(changed.buffer), records(changed).find(record => record.name === name));
    return changed;
}
afterEach(() => { for (const window of windows.splice(0)) window.close(); });

describe('serialized source EPUB extraction', () => {
    test.each(['2.0', '3.0'])('uses EPUB %s spine order, relative decoded URIs and repeated sections, not ZIP order', async version => {
        const data = zip([
            ['text/second.xhtml', chapter('Second')],
            ['unused.xhtml', 'not even XML'],
            ['text/first part.xhtml', chapter('First')],
            ['text/empty.xhtml', chapter(' \n\t ')],
            ['text/head.xhtml', '<html xmlns="http://www.w3.org/1999/xhtml"><head><title>Skip</title></head></html>'],
            ['OPS/package.opf', packageXml([['second', '../text/second.xhtml#section'], ['first', '../text/first%20part.xhtml#anchor'], ['empty', '../text/empty.xhtml'], ['head', '../text/head.xhtml']], ['first', 'empty', 'second', 'head', 'first'], version)],
            ['META-INF/container.xml', container()],
        ]);
        const h = harness();
        await expect(h.extract(data)).resolves.toBe('First\nSecond\nFirst');
        expect(h.passes).toEqual([[], ['META-INF/container.xml'], ['OPS/package.opf'], ['text/first part.xhtml'], ['text/empty.xhtml'], ['text/second.xhtml'], ['text/head.xhtml']]);
    });

    test('matches source postProcessText(false), including newline-before-blank-line ordering', async () => {
        const h = harness();
        const text = ' \tFirst&#13;&#9;&#160;  word\n \t\n\n\n\n\nSecond\n    indented  line  ';
        await expect(h.extract(book({ files: [['OPS/a.xhtml', chapter(text)]] }))).resolves.toBe('First word\n\n\n\n\nSecond\n indented line');
    });

    test('retains inert script/style text without executing or fetching chapter resources', async () => {
        const h = harness();
        const text = '<script src="https://network.invalid/script.js"><![CDATA[window.chapterRan = true;]]></script><style>p { color: red; }</style><img src="https://network.invalid/pixel.png"/><iframe src="https://network.invalid/frame"/><p>Visible &amp; literal</p>';
        await expect(h.extract(book({ files: [['OPS/a.xhtml', chapter(text)]] }))).resolves.toBe('window.chapterRan = true;p { color: red; }Visible & literal');
        expect(h.window.chapterRan).toBeUndefined();
        expect(h.window.fetch).not.toHaveBeenCalled();
        expect(h.network).toEqual([]);
    });

    test.each([
        '<!DOCTYPE html>',
        '<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.1//EN" "http://www.w3.org/TR/xhtml11/DTD/xhtml11.dtd">',
        '<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Strict//EN" "http://www.w3.org/TR/xhtml1/DTD/xhtml1-strict.dtd">',
        '<!DOCTYPE html SYSTEM "http://www.w3.org/TR/xhtml11/DTD/xhtml11.dtd">',
        '<!DOCTYPE html SYSTEM "about:legacy-compat">',
    ])('accepts inert standard HTML/XHTML doctype %s without fetching its DTD', async declaration => {
        const h = harness();
        await expect(h.extract(book({ files: [['OPS/a.xhtml', declaration + chapter('Standard chapter')]] }))).resolves.toBe('Standard chapter');
        expect(h.network).toEqual([]);
        expect(h.window.fetch).not.toHaveBeenCalled();
    });

    test('preserves declaration-looking strings inside inert CDATA and comments', async () => {
        const h = harness();
        const text = '<!-- <!ENTITY ignored> --><script><![CDATA[const text = "<!DOCTYPE html> <!ENTITY literal>";]]></script>';
        await expect(h.extract(book({ files: [['OPS/a.xhtml', chapter(text)]] }))).resolves.toBe('const text = "<!DOCTYPE html> <!ENTITY literal>";');
    });

    test('supports stored ZIP entries as well as deflated entries', async () => {
        const h = harness();
        const data = zip([['META-INF/container.xml', container()], ['OPS/package.opf', packageXml([['a', 'a.xhtml']], ['a'])], ['OPS/a.xhtml', chapter('Stored chapter')]], { level: 0 });
        await expect(h.extract(data)).resolves.toBe('Stored chapter');
    });

    test('rejects malformed compressed chapter bytes', async () => {
        const h = harness();
        const data = corrupt(book(), 'OPS/a.xhtml', (bytes, view, record) => {
            const start = record.local + 30 + view.getUint16(record.local + 26, true) + view.getUint16(record.local + 28, true);
            bytes[start] = 7; // Final DEFLATE block with forbidden block type 3.
        });
        await expect(h.extract(data)).rejects.toThrow();
    });

    test.each([
        ['missing container', () => zip([['OPS/package.opf', packageXml([['a', 'a.xhtml']], ['a'])]])],
        ['missing rootfile', () => book({ containerXml: '<container><rootfiles/></container>' })],
        ['missing package', () => book({ containerXml: container('missing.opf') })],
        ['malformed container', () => book({ containerXml: '<container>' })],
        ['malformed package', () => book({ opf: '<package>' })],
        ['missing manifest', () => book({ opf: '<package><spine><itemref idref="a"/></spine></package>' })],
        ['missing spine', () => book({ opf: '<package><manifest/></package>' })],
        ['empty spine', () => book({ spine: [] })],
        ['missing idref', () => book({ spine: ['missing'] })],
        ['missing spine file', () => book({ files: [] })],
        ['duplicate manifest ID', () => book({ items: [['a', 'a.xhtml'], ['a', 'b.xhtml']] })],
        ['missing manifest href', () => book({ opf: '<package><manifest><item id="a"/></manifest><spine><itemref idref="a"/></spine></package>' })],
        ['malformed chapter', () => book({ files: [['OPS/a.xhtml', '<html><body>unclosed']] })],
        ['container doctype', () => book({ containerXml: '<!DOCTYPE container SYSTEM "https://network.invalid/epub.dtd">' + container().replace('<?xml version="1.0"?>', '') })],
        ['chapter entity declaration', () => book({ files: [['OPS/a.xhtml', '<!DOCTYPE html [<!ENTITY secret SYSTEM "file:///secret">]>' + chapter('&secret;')]] })],
        ['empty chapter internal subset', () => book({ files: [['OPS/a.xhtml', '<!DOCTYPE html []>' + chapter('Text')]] })],
        ['nonstandard external chapter DTD', () => book({ files: [['OPS/a.xhtml', '<!DOCTYPE html SYSTEM "https://network.invalid/custom.dtd">' + chapter('Text')]] })],
        ['undefined XML entity', () => book({ files: [['OPS/a.xhtml', chapter('&missing;')]] })],
        ['non UTF-8 chapter', () => book({ files: [['OPS/a.xhtml', new Uint8Array([0xc0, 0xaf])]] })],
        ['truncated ZIP', () => book().subarray(0, 50)],
    ])('rejects %s', async (_name, create) => {
        const h = harness();
        await expect(h.extract(create())).rejects.toThrow();
        expect(h.network).toEqual([]);
    });

    test.each(['../outside.xhtml', '/absolute.xhtml', 'OPS/../outside.xhtml', 'OPS/./a.xhtml', 'OPS//a.xhtml', 'OPS\\a.xhtml', 'C:/a.xhtml'])('rejects noncanonical archive path %s before inflation', async path => {
        const h = harness();
        await expect(h.extract(book({ files: [['OPS/a.xhtml', chapter('Good')], [path, 'ignored']] }))).rejects.toThrow(/archive path/);
        expect(h.passes.flat()).toEqual([]);
    });

    test('rejects duplicate archive names rather than allowing last-entry wins', async () => {
        const data = corrupt(book({ files: [['OPS/a.xhtml', chapter('First')], ['OPS/b.xhtml', chapter('Second')]] }), 'OPS/b.xhtml', (bytes, _view, record) => {
            const name = strToU8('OPS/a.xhtml');
            bytes.set(name, record.central + 46);
            bytes.set(name, record.local + 30);
        });
        const h = harness();
        await expect(h.extract(data)).rejects.toThrow(/duplicate archive path/);
        expect(h.passes.flat()).toEqual([]);
    });

    test.each(['https://network.invalid/a.xhtml', '//network.invalid/a.xhtml', '/a.xhtml', 'file:///a.xhtml', '../../escape.xhtml', '%2e%2e/%2e%2e/escape.xhtml', '%2Fabsolute.xhtml', '..%5Ca.xhtml', 'a.xhtml?download=1', 'a.xhtml%3Fdownload=1', 'bad%ZZ.xhtml'])('rejects nonlocal or ambiguous manifest URI %s', async href => {
        const h = harness();
        await expect(h.extract(book({ items: [['a', href]] }))).rejects.toThrow();
        expect(h.network).toEqual([]);
    });

    test.each(['https://network.invalid/package.opf', '../escape.opf', '/package.opf', 'OPS/package.opf?query'])('rejects nonlocal container rootfile %s', async path => {
        const h = harness();
        await expect(h.extract(book({ containerXml: container(path) }))).rejects.toThrow();
        expect(h.network).toEqual([]);
    });

    test.each([
        ['encryption', (view, record) => { view.setUint16(record.central + 8, 1, true); view.setUint16(record.local + 6, 1, true); }],
        ['unknown compression', (view, record) => { view.setUint16(record.central + 10, 99, true); view.setUint16(record.local + 8, 99, true); }],
        ['local path mismatch', (view, record) => { view.setUint8(record.local + 30, 88); }],
        ['local size mismatch', (view, record) => { view.setUint32(record.local + 22, 123, true); }],
        ['overlapping local entries', (view, record) => { view.setUint32(record.central + 42, 0, true); }],
    ])('rejects ZIP %s before inflating even the container', async (_name, mutate) => {
        const h = harness();
        const data = corrupt(book(), 'OPS/a.xhtml', (_bytes, view, record) => mutate(view, record));
        await expect(h.extract(data)).rejects.toThrow();
        expect(h.passes.flat()).toEqual([]);
    });

    test('checks actual inflated CRC instead of trusting fflate or matching header CRCs', async () => {
        const h = harness();
        const data = corrupt(book(), 'OPS/a.xhtml', (_bytes, view, record) => {
            view.setUint32(record.central + 16, 0, true);
            view.setUint32(record.local + 14, 0, true);
        });
        await expect(h.extract(data)).rejects.toThrow(/CRC mismatch/);
    });

    test('rejects over-limit input without reading it', async () => {
        const h = harness();
        const blob = new Blob([new Uint8Array(limit + 1)]);
        const read = jest.spyOn(blob, 'arrayBuffer');
        const serialized = h.window.eval(`(${extractSourceEpub.toString()})`);
        await expect(serialized(h.window, blob)).rejects.toThrow(/input exceeds/);
        expect(read).not.toHaveBeenCalled();
        expect(h.passes).toEqual([]);
    });

    test('rejects more than 2048 archive entries before inflation', async () => {
        const h = harness();
        const data = zip(Array.from({ length: 2049 }, (_value, i) => [`entry-${i}`, '']));
        await expect(h.extract(data)).rejects.toThrow(/2048 entries/);
        expect(h.passes.flat()).toEqual([]);
    });

    test('rejects a small compressed bomb with an entry expansion over 4 MiB', async () => {
        const h = harness();
        const data = book({ files: [['OPS/a.xhtml', new Uint8Array(limit + 1)]] });
        await expect(h.extract(data)).rejects.toThrow(/entry expansion/);
        expect(h.passes.flat()).toEqual([]);
    });

    test('rejects total claimed expansion over 32 MiB before any inflate', async () => {
        const h = harness();
        const data = book({ files: [['OPS/a.xhtml', chapter('Good')], ...Array.from({ length: 9 }, (_value, i) => [`asset-${i}`, 'x'])] });
        const view = new DataView(data.buffer);
        for (const record of records(data).filter(record => record.name.startsWith('asset-'))) {
            view.setUint32(record.central + 24, limit, true);
            view.setUint32(record.local + 22, limit, true);
        }
        await expect(h.extract(data)).rejects.toThrow(/archive expansion/);
        expect(h.passes.flat()).toEqual([]);
    });

    test('bounds repeated spine output by UTF-8 bytes, not characters or unique chapter size', async () => {
        const h = harness();
        const data = book({ spine: ['a', 'a'], files: [['OPS/a.xhtml', chapter('é'.repeat(1024 * 1024))]] });
        await expect(h.extract(data)).rejects.toThrow(/text output exceeds/);
    });

    test('normalizes large whitespace before applying the output bound', async () => {
        const h = harness();
        const data = book({ spine: ['a', 'a', 'a'], files: [['OPS/a.xhtml', chapter(`A${' '.repeat(2 * 1024 * 1024)}B`)]] });
        await expect(h.extract(data)).resolves.toBe('A B\nA B\nA B');
    });
});
