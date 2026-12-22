import { afterEach, describe, expect, jest, test } from '@jest/globals';
import { JSDOM } from 'jsdom';
import { extractSourcePdf } from '../dist/src/headless/source-pdf.js';
import { createSourcePdfFixture } from './helpers/source-pdf-fixture.js';

const limit = 4 * 1024 * 1024;
const windows = [];
let realPdfjs;

function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
    return { promise, resolve, reject };
}

function deniedPasswordPdf() {
    const original = Buffer.from(createSourcePdfFixture().base64, 'base64').toString('ascii');
    const [, size, root, previousXref] = original.match(/trailer\n<< \/Size (\d+) \/Root (\d+ \d+ R) >>\nstartxref\n(\d+)/);
    const encryptId = Number(size);
    const verifier = '00'.repeat(32);
    const id = '00'.repeat(16);
    // Keep readable stream bait, but require authentication before any page can be read.
    const dictionary = `${encryptId} 0 obj\n<< /Filter /Standard /V 1 /R 2 /Length 40 /O <${verifier}> /U <${verifier}> /P -4 >>\nendobj\n`;
    const xref = Buffer.byteLength(original + dictionary, 'ascii');
    return new Blob([original, dictionary,
        `xref\n${encryptId} 1\n${String(Buffer.byteLength(original, 'ascii')).padStart(10, '0')} 00000 n \n`,
        `trailer\n<< /Size ${encryptId + 1} /Root ${root} /Prev ${previousXref} /Encrypt ${encryptId} 0 R /ID [<${id}> <${id}>] >>\nstartxref\n${xref}\n%%EOF\n`,
    ], { type: 'application/pdf' });
}

function harness(module) {
    const dom = new JSDOM('', { runScripts: 'dangerously', url: 'https://pdf-test.invalid/' });
    const w = dom.window;
    windows.push(w);
    const timers = new Map();
    let timerId = 0;
    w.setTimeout = jest.fn((callback, delay) => {
        timers.set(++timerId, { callback, delay });
        return timerId;
    });
    w.clearTimeout = jest.fn(id => timers.delete(id));
    w.fetch = jest.fn(() => { throw Error('Unexpected network access'); });
    w.__loadSourcePdf = jest.fn(async () => module ?? await (realPdfjs ??= import('pdfjs-dist/legacy/build/pdf.mjs')));
    const serialized = w.eval(`(${extractSourcePdf.toString()})`);
    return {
        window: w,
        timers,
        extract: blob => serialized(w, blob),
        extractFixture: options => serialized(w, new Blob([Buffer.from(createSourcePdfFixture(options).base64, 'base64')], { type: 'application/pdf' })),
        deadline() {
            const timer = [...timers.values()].find(entry => entry.delay === 10_000);
            if (!timer) throw Error('Missing PDF conversion deadline');
            timer.callback();
        },
    };
}

function fakePdf({ pages = [[[{ str: 'First' }]]], numPages = pages.length } = {}) {
    const started = deferred();
    const readers = pages.map(chunks => {
        let index = 0;
        return {
            read: jest.fn(async () => index < chunks.length ? { done: false, value: { items: chunks[index++] } } : { done: true }),
            cancel: jest.fn(async () => {}),
            releaseLock: jest.fn(),
        };
    });
    const pageObjects = readers.map(reader => ({
        streamTextContent: jest.fn(() => ({ getReader: () => reader })),
        cleanup: jest.fn(),
    }));
    const pdf = { numPages, getPage: jest.fn(async number => pageObjects[number - 1]) };
    const task = { promise: Promise.resolve(pdf), destroy: jest.fn(async () => {}) };
    const getDocument = jest.fn(() => { started.resolve(); return task; });
    const h = harness({ getDocument });
    return { ...h, pdf, task, getDocument, readers, pageObjects, started: started.promise, extract: blob => h.extract(blob ?? new Blob(['%PDF-1.7\n'])) };
}

function pendingReader(h) {
    const entered = deferred();
    const pending = deferred();
    h.readers[0].read.mockImplementationOnce(() => { entered.resolve(); return pending.promise; });
    return { entered: entered.promise, ...pending };
}

afterEach(() => { for (const window of windows.splice(0)) window.close(); });

describe('serialized source PDF extraction', () => {
    test('parses a real xref PDF in page order without injected module closures', async () => {
        const h = harness();
        const fixture = createSourcePdfFixture();
        await expect(h.extractFixture()).resolves.toBe(fixture.expected);
        expect(h.window.fetch).not.toHaveBeenCalled();
        expect(h.timers.size).toBe(0);
    });

    test('normalizes real Helvetica text and omits empty pages rather than returning separators', async () => {
        const h = harness();
        await expect(h.extractFixture({ pages: ['   First   PDF   page   ', '', '   Second   PDF page  '] })).resolves.toBe('First PDF page\nSecond PDF page');
        await expect(h.extractFixture({ pages: ['', ''] })).resolves.toBe('');
    });

    test('rejects invalid PDF bytes rather than returning their readable text', async () => {
        const h = harness();
        await expect(h.extract(new Blob(['Readable decoy text, but not a PDF.']))).rejects.toThrow();
        expect(h.window.fetch).not.toHaveBeenCalled();
    });

    test('rejects PDF password authentication rather than extracting plaintext-looking stream bytes', async () => {
        const h = harness();
        await expect(h.extract(deniedPasswordPdf())).rejects.toThrow(/password/i);
        expect(h.window.fetch).not.toHaveBeenCalled();
    });

    test('joins streamed items across chunks and applies source whitespace processing', async () => {
        const h = fakePdf({ pages: [
            [[{ str: ' \tFirst\r\u00a0 ' }, { type: 'beginMarkedContent' }], [{ str: 'word\n \t\n\n\n\n\nSecond\n    indented  line  ' }]],
            [],
            [[{ str: 'Last' }]],
        ] });
        await expect(h.extract()).resolves.toBe('First word\nSecond\nindented line\nLast');
        expect(h.pdf.getPage.mock.calls).toEqual([[1], [2], [3]]);
        expect(h.task.destroy).toHaveBeenCalled();
    });

    test('finishes reading each page before requesting the next page', async () => {
        const h = fakePdf({ pages: [[[{ str: 'First' }]], [[{ str: 'Second' }]]] });
        const read = pendingReader(h);
        const result = h.extract();
        await read.entered;
        expect(h.pdf.getPage.mock.calls).toEqual([[1]]);
        read.resolve({ done: false, value: { items: [] } });
        await expect(result).resolves.toBe('First\nSecond');
    });

    test('rejects an oversized input before reading it or loading the parser', async () => {
        const h = fakePdf();
        const blob = new Blob([new Uint8Array(limit + 1)]);
        const read = jest.spyOn(blob, 'arrayBuffer');
        await expect(h.extract(blob)).rejects.toThrow(/input exceeds/i);
        expect(read).not.toHaveBeenCalled();
        expect(h.window.__loadSourcePdf).not.toHaveBeenCalled();
        expect(h.getDocument).not.toHaveBeenCalled();
    });

    test('accepts the inclusive input limit', async () => {
        const h = fakePdf();
        await expect(h.extract(new Blob([new Uint8Array(limit)]))).resolves.toBe('First');
    });

    test('rejects 2049 pages before requesting page content and destroys the parser', async () => {
        const h = fakePdf({ numPages: 2049 });
        await expect(h.extract()).rejects.toThrow(/2048 pages/i);
        expect(h.pdf.getPage).not.toHaveBeenCalled();
        expect(h.task.destroy).toHaveBeenCalled();
    });

    test('accepts 2048 empty pages', async () => {
        const h = fakePdf({ pages: Array.from({ length: 2048 }, () => []) });
        await expect(h.extract()).resolves.toBe('');
    });

    test('accepts exactly 4 MiB of UTF-8 output', async () => {
        const text = 'é'.repeat(limit / 2);
        const h = fakePdf({ pages: [[[{ str: text }]]] });
        await expect(h.extract()).resolves.toBe(text);
    });

    test.each([
        ['ASCII', 'x', 1],
        ['two-byte text', 'é', 2],
        ['three-byte text', '漢', 3],
        ['surrogate pairs', '😀', 4],
        ['unpaired surrogates', '\ud800', 3],
    ])('rejects output over 4 MiB for %s and cancels its stream', async (_name, character, bytes) => {
        const h = fakePdf({ pages: [[[{ str: character.repeat(Math.floor(limit / bytes) + 1) }]]] });
        await expect(h.extract()).rejects.toThrow(/output exceeds/i);
        expect(h.readers[0].cancel).toHaveBeenCalled();
        expect(h.task.destroy).toHaveBeenCalled();
    });

    test.each(['item', 'page'])('includes %s separators in the cumulative UTF-8 output limit', async separator => {
        const text = 'x'.repeat(limit / 2);
        const pages = separator === 'item' ? [[[{ str: text }], [{ str: text }]]] : [[[{ str: text }]], [[{ str: text }]]];
        const h = fakePdf({ pages });
        await expect(h.extract()).rejects.toThrow(/output exceeds/i);
        expect(h.task.destroy).toHaveBeenCalled();
    });

    test('propagates a parser loading failure without falling back to raw input text', async () => {
        const h = fakePdf();
        const loading = deferred();
        h.task.promise = loading.promise;
        const result = expect(h.extract(new Blob(['Readable encrypted stream decoy']))).rejects.toThrow('Password required');
        await h.started;
        const error = Error('Password required');
        error.name = 'PasswordException';
        loading.reject(error);
        await result;
        expect(h.task.destroy).toHaveBeenCalled();
        expect(h.pdf.getPage).not.toHaveBeenCalled();
    });

    test('propagates stream failure, cancelling the reader and destroying the parser', async () => {
        const h = fakePdf();
        h.readers[0].read.mockRejectedValueOnce(Error('Damaged PDF text stream'));
        await expect(h.extract()).rejects.toThrow('Damaged PDF text stream');
        expect(h.readers[0].cancel).toHaveBeenCalled();
        expect(h.task.destroy).toHaveBeenCalled();
    });

    test('destroys the parser if requesting a page fails', async () => {
        const h = fakePdf();
        h.pdf.getPage.mockRejectedValueOnce(Error('Damaged page tree'));
        await expect(h.extract()).rejects.toThrow('Damaged page tree');
        expect(h.task.destroy).toHaveBeenCalled();
    });

    test.each(['deadline', 'pagehide', 'freeze'])('%s rejects a blocked reader promptly and cancels parser work', async reason => {
        const h = fakePdf();
        const read = pendingReader(h);
        const result = expect(h.extract()).rejects.toThrow(reason === 'deadline' ? /deadline/i : /retired/i);
        await read.entered;
        if (reason === 'deadline') h.deadline();
        else h.window.dispatchEvent(new h.window.Event(reason));
        await result;
        expect(h.readers[0].cancel).toHaveBeenCalled();
        expect(h.task.destroy).toHaveBeenCalled();
        expect(h.timers.size).toBe(0);
    });

    test.each(['deadline', 'pagehide', 'freeze'])('%s also destroys a parser whose loading promise never settles', async reason => {
        const h = fakePdf();
        h.task.promise = new Promise(() => {});
        const result = expect(h.extract()).rejects.toThrow(reason === 'deadline' ? /deadline/i : /retired/i);
        await h.started;
        if (reason === 'deadline') h.deadline();
        else h.window.dispatchEvent(new h.window.Event(reason));
        await result;
        expect(h.task.destroy).toHaveBeenCalled();
    });

    test.each(['pagehide', 'freeze'])('%s while reading input never starts a parser after the read completes', async event => {
        const h = fakePdf();
        const bytes = deferred();
        const started = deferred();
        const blob = new Blob(['%PDF-1.7\n']);
        jest.spyOn(blob, 'arrayBuffer').mockImplementation(() => { started.resolve(); return bytes.promise; });
        const result = expect(h.extract(blob)).rejects.toThrow(/retired/i);
        await started.promise;
        h.window.dispatchEvent(new h.window.Event(event));
        await result;
        bytes.resolve(new ArrayBuffer(1));
        await bytes.promise;
        expect(h.window.__loadSourcePdf).not.toHaveBeenCalled();
        expect(h.getDocument).not.toHaveBeenCalled();
    });

    test('retirement during module loading never starts a late parser', async () => {
        const h = fakePdf();
        const module = deferred();
        const started = deferred();
        h.window.__loadSourcePdf.mockImplementation(() => { started.resolve(); return module.promise; });
        const result = expect(h.extract()).rejects.toThrow(/retired/i);
        await started.promise;
        h.window.dispatchEvent(new h.window.Event('pagehide'));
        await result;
        module.resolve({ getDocument: h.getDocument });
        await module.promise;
        expect(h.getDocument).not.toHaveBeenCalled();
    });

    test('one retired realm does not cancel a different realm conversion', async () => {
        const retired = fakePdf();
        const active = fakePdf();
        const retiredRead = pendingReader(retired);
        const activeRead = pendingReader(active);
        const rejected = expect(retired.extract()).rejects.toThrow(/retired/i);
        const completed = active.extract();
        await Promise.all([retiredRead.entered, activeRead.entered]);
        retired.window.dispatchEvent(new retired.window.Event('freeze'));
        await rejected;
        expect(active.task.destroy).not.toHaveBeenCalled();
        expect(active.readers[0].cancel).not.toHaveBeenCalled();
        activeRead.resolve({ done: true });
        await expect(completed).resolves.toBe('');
    });

    test('removes lifecycle hooks after completion so later retirement does not repeat destruction', async () => {
        const h = fakePdf();
        await expect(h.extract()).resolves.toBe('First');
        const destroyed = h.task.destroy.mock.calls.length;
        h.window.dispatchEvent(new h.window.Event('pagehide'));
        h.window.dispatchEvent(new h.window.Event('freeze'));
        expect(h.task.destroy).toHaveBeenCalledTimes(destroyed);
        expect(h.timers.size).toBe(0);
    });
});
