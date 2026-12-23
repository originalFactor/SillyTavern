import fs from 'node:fs';
import ts from 'typescript';
import { parseHTML } from 'linkedom';
import jquery from 'jquery';
import { afterEach, expect, jest, test } from '@jest/globals';

function installer(file, name) {
    const source = fs.readFileSync(new URL(`../src/headless/extension-runtime/${file}.ts`, import.meta.url), 'utf8');
    const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2017 } });
    const exports = {};
    new Function('exports', outputText)(exports);
    return new Function(`return (${exports[name].toString()});`)();
}

const installMedia = installer('media', 'installExtensionMedia');
const installScript = installer('script', 'installExtensionScript');
const installCore = installer('core', 'installExtensionRuntime');
const unsupported = reason => { throw Error(reason); };
let dispose;

afterEach(() => {
    dispose?.();
    dispose = undefined;
});

function fixture(resolveUrl = async url => `https://media.invalid/${url}`) {
    const { window } = parseHTML('<html><head></head><body><div id="chat"></div></body></html>');
    const { document } = window;
    window.location = { href: 'https://display.invalid/' };
    document.implementation = { createHTMLDocument: () => parseHTML('<html><head></head><body></body></html>').document };
    const $ = jquery(window);
    const chat = document.getElementById('chat');
    chat.scrollTop = 17;

    const created = [];
    const createElement = document.createElement.bind(document);
    document.createElement = (name, options) => {
        const element = createElement(name, options);
        if (name === 'div') created.push(element);
        return element;
    };

    let now = 0;
    let lastTimer = 0;
    const timers = new Map();
    const console = { warn: jest.fn() };
    const diagnostic = jest.fn();
    window.HTMLElement.prototype.showModal = function () { this.open = true; this.setAttribute('open', ''); };
    window.HTMLElement.prototype.close = function () { this.open = false; this.removeAttribute('open'); };
    const { popup } = installCore(window, { unsupported, diagnostic, clean: value => value }, {}, 'en-US');
    const script = installScript(window, { utils: {}, unsupported, getMediaDisplaySetting: () => 'list' });
    script.addCopyToCodeBlocks = jest.fn();
    const host = { script, popup, resolveUrl: jest.fn(resolveUrl), diagnostic, unsupported, utils: {}, getChatElement: () => chat, isActive: () => true };
    const fetch = jest.fn();
    const runtime = installMedia({
        document, HTMLElement: window.HTMLElement, MutationObserver: window.MutationObserver, console,
        fetch, AbortController, Blob, URL,
        setTimeout(callback, delay) {
            timers.set(++lastTimer, { callback, at: now + delay });
            return lastTimer;
        },
        clearTimeout(timer) { timers.delete(timer); },
    }, host);

    dispose = runtime.dispose;
    return {
        ...runtime, $, chat, document, host, fetch,
        popup,
        row(connected = true) {
            const row = createElement('div');
            row.className = 'mes';
            row.innerHTML = '<div class="mes_text" style="color: red">Message</div><div class="mes_media_wrapper"></div><div class="mes_file_wrapper"></div>';
            if (connected) chat.append(row);
            return row;
        },
        media(type) {
            // Linkedom does not load media. Expose candidate elements so tests can
            // dispatch readiness events before the renderer commits them to the DOM.
            return created.flatMap(element => Array.from(element.children).filter(child => child.localName === type));
        },
        fire(target, event) { target.dispatchEvent(new window.Event(event)); },
        advance(ms) {
            now += ms;
            for (const [id, timer] of timers) {
                if (timer.at > now) continue;
                timers.delete(id);
                timer.callback();
            }
        },
    };
}

function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((accept, refuse) => { resolve = accept; reject = refuse; });
    return { promise, resolve, reject };
}

async function flush() {
    for (let step = 0; step < 4; step++) await Promise.resolve();
}

function mediaMessage(media, extra = {}) {
    return { extra: { media, ...extra } };
}

function preparePlayer(player, fire, { source, readyState = 0, currentTime = 0, paused = true }) {
    Object.assign(player, { currentSrc: source, readyState, currentTime, paused, ended: false, duration: 90, volume: 1, muted: false });
    player.play = jest.fn(async () => {
        player.paused = false;
        fire(player, 'play');
    });
    player.pause = jest.fn(() => {
        player.paused = true;
        fire(player, 'pause');
    });
    return player;
}

test('normalizes caller data synchronously and displays file metadata without resolving file URLs', () => {
    const { appendMediaToMessage, row: createRow, $, host } = fixture();
    const row = createRow();
    const file = { name: '<b>原文.txt</b>', size: 1024, url: '/user/files/document.txt' };
    const message = { extra: { file, files: [{ name: 'small.txt', size: 12 }, { name: 'unknown.txt' }, { name: 'invalid.txt', size: 'invalid' }] } };

    expect(appendMediaToMessage(message, $(row))).toBeUndefined();
    expect(message.extra.files[3]).toBe(file);
    expect(Object.keys(message.extra)).toEqual(['files']);
    const files = [...row.querySelectorAll('.mes_file_container')];
    expect(files.map(element => element.dataset.index)).toEqual(['0', '1', '2', '3']);
    expect(files.map(element => element.querySelector('.mes_file_size').textContent)).toEqual(['12 B', 'NaN KiB', 'NaN KiB', '1.0 KiB']);
    expect(files[3].querySelector('.mes_file_size').title).toBe('1024');
    expect(files[3].querySelector('.mes_file_name').textContent).toBe(file.name);
    expect(files[3].querySelector('.mes_file_name').title).toBe(file.name);
    expect(files[3].querySelector('b, a')).toBeNull();
    expect(row.hasAttribute('data-media-display')).toBe(false);
    for (const file of files) {
        const open = file.querySelector('.mes_file_open');
        expect(open.localName).toBe('button');
        expect(open.type).toBe('button');
        expect(open.getAttribute('aria-label')).toBe('View contents');
        expect(open.textContent).toBe('View contents');
        expect(open.hidden).toBe(false);
        expect(open.disabled).toBe(false);
        expect(file.querySelector('.mes_file_delete').hidden).toBe(true);
    }
    expect(host.resolveUrl).not.toHaveBeenCalled();
});

test.each([['image', '.mes_img'], ['video', '.mes_video'], ['audio', '.mes_audio']])('renders an accessible managed unlink button for %s media', async (type, selector) => {
    const f = fixture(), row = f.row();
    const message = mediaMessage([{ type, url: `/${type}.media` }]);
    f.host.liveChatEnabled = true;
    f.host.filesEnabled = true;
    f.host.isManagedBrowserActive = () => true;
    f.host.unlinkMessageMedia = jest.fn();
    f.host.fileAttachments = { deleteMediaFromServer: jest.fn(async () => true) };
    f.appendMediaToMessage(message, row, 'none', {
        unlinkMedia: async () => ({ remaining: 0 }),
    });
    await flush(); f.advance(200); await flush();

    const button = row.querySelector('.mes_media_delete');
    expect(button.localName).toBe('button');
    expect(button.type).toBe('button');
    expect(button.getAttribute('aria-label')).toBe('Delete media');
    expect(button.hidden).toBe(false);
    expect(button.disabled).toBe(false);
    expect(row.querySelector(selector)).not.toBeNull();
});

test('keeps media unlink controls hidden without explicit managed ownership', async () => {
    const f = fixture(), row = f.row();
    f.appendMediaToMessage(mediaMessage([{ type: 'image', url: '/image.png' }]), row, 'none', {
        unlinkMedia: jest.fn(),
    });
    await flush(); f.advance(200); await flush();
    const button = row.querySelector('.mes_media_delete');
    expect(button.localName).toBe('button');
    expect(button.hidden).toBe(true);
    expect(button.disabled).toBe(true);
});

test('downloads bounded locally owned media with its original MIME and separate approval', async () => {
    const dataUrl = 'data:image/png;base64,AAECAwQ=';
    const f = fixture(async () => dataUrl), row = f.row();
    f.host.downloadsEnabled = true;
    f.host.utils.getSanitizedFilename = jest.fn(async name => name);
    f.host.utils.download = jest.fn();
    f.appendMediaToMessage(mediaMessage([{ type: 'image', url: '/user/images/album/sample%20file.old' }]), row, 'none');
    const image = f.media('img').at(-1);
    Object.defineProperty(image, 'complete', { value: false, configurable: true });
    await flush(); f.advance(200); await flush();
    const button = row.querySelector('.mes_media_download');
    expect(button.hidden).toBe(false);
    expect(button.disabled).toBe(true);
    f.fire(image, 'load');
    expect(button.disabled).toBe(false);
    f.fire(button, 'click');
    await flush(); await flush();
    expect(f.host.utils.getSanitizedFilename).toHaveBeenCalledWith('sample file.old');
    expect(f.host.utils.download).toHaveBeenCalledTimes(1);
    const [bytes, filename, mimeType] = f.host.utils.download.mock.calls[0];
    expect(Buffer.from(bytes)).toEqual(Buffer.from([0, 1, 2, 3, 4]));
    expect(filename).toBe('sample file.png');
    expect(mimeType).toBe('image/png');
});

test.each([
    [false, '/user/images/album/image.png'],
    [false, 'https://remote.invalid/image.png'],
    [false, 'blob:null/owned-media'],
    [false, 'data:image/png;base64,AAECAwQ='],
    [true, 'file:///private/image.png'],
])('hides media download without independent approval or a supported URL (approved=%s url=%s)', async (approved, url) => {
    const f = fixture(async () => 'data:image/png;base64,AAECAwQ='), row = f.row();
    f.host.downloadsEnabled = approved;
    f.host.utils.getSanitizedFilename = jest.fn(async name => name);
    f.host.utils.download = jest.fn();
    f.appendMediaToMessage(mediaMessage([{ type: 'image', url }]), row, 'none');
    await flush(); f.advance(200); await flush();
    const button = row.querySelector('.mes_media_download');
    expect(button.hidden).toBe(true);
    expect(button.disabled).toBe(true);
    expect(f.host.utils.download).not.toHaveBeenCalled();
});
test('does not download an attachment after its row is replaced during filename approval', async () => {
    const dataUrl = 'data:image/png;base64,AAECAwQ=';
    const f = fixture(async () => dataUrl), row = f.row();
    let resolveFilename;
    f.host.downloadsEnabled = true;
    f.host.utils.getSanitizedFilename = jest.fn(() => new Promise(resolve => { resolveFilename = resolve; }));
    f.host.utils.download = jest.fn();
    f.appendMediaToMessage(mediaMessage([{ type: 'image', url: '/user/images/album/sample.png' }]), row, 'none');
    const image = f.media('img').at(-1);
    Object.defineProperty(image, 'complete', { value: false, configurable: true });
    await flush(); f.advance(200); await flush();
    const button = row.querySelector('.mes_media_download');
    f.fire(image, 'load');
    f.fire(button, 'click');
    await flush();
    expect(f.host.utils.getSanitizedFilename).toHaveBeenCalledWith('sample.png');

    f.appendMediaToMessage(mediaMessage([{ type: 'image', url: 'replacement.png' }]), row, 'none');
    await flush(); f.advance(200); await flush();
    resolveFilename('sample.png');
    await flush(); await flush();
    expect(f.host.utils.download).not.toHaveBeenCalled();
});

async function remoteDownload(fetch, url = 'https://remote.invalid/album/sample%20file.old?token=not-a-filename#image') {
    const f = fixture(async () => url), row = f.row();
    f.host.downloadsEnabled = true;
    f.host.utils.getSanitizedFilename = jest.fn(async name => name);
    f.host.utils.download = jest.fn();
    f.fetch.mockImplementation(fetch);
    f.appendMediaToMessage(mediaMessage([{ type: 'image', url }]), row, 'none');
    await flush(); f.advance(200); await flush();
    const button = row.querySelector('.mes_media_download'), image = row.querySelector('.mes_img');
    f.fire(image, 'load');
    expect(button.hidden).toBe(false); expect(button.disabled).toBe(false);
    return { ...f, row, button, image, url };
}

test('downloads exact remote media bytes without credentials, redirects, referrers or query filenames', async () => {
    const f = await remoteDownload(async () => new Response(Uint8Array.from([0, 255, 128, 3]), { headers: { 'Content-Type': 'IMAGE/PNG; charset=binary' } }));
    f.fire(f.button, 'click'); f.fire(f.button, 'click');
    for (let i = 0; i < 8; i++) await flush();
    expect(f.fetch).toHaveBeenCalledTimes(1);
    expect(f.fetch).toHaveBeenCalledWith(f.url, expect.objectContaining({ method: 'GET', credentials: 'omit', redirect: 'error', cache: 'force-cache', referrerPolicy: 'no-referrer', signal: expect.any(AbortSignal) }));
    expect(f.host.utils.getSanitizedFilename).toHaveBeenCalledWith('sample file.old');
    expect(f.host.utils.download).toHaveBeenCalledTimes(1);
    const [blob, filename, mime] = f.host.utils.download.mock.calls[0];
    expect(Buffer.from(await blob.arrayBuffer())).toEqual(Buffer.from([0, 255, 128, 3]));
    expect([filename, mime]).toEqual(['sample file.png', 'image/png']);
    expect(f.button.disabled).toBe(false); expect(f.host.diagnostic).not.toHaveBeenCalled();
});

test.each(['blob:null/owned-media', 'data:image/png;base64,AP+AAw==', 'data:image/png,%00%FF%80%03'])('downloads browser-owned media bytes from %s with a MIME-derived name', async url => {
    const f = await remoteDownload(async () => new Response(Uint8Array.from([0, 255, 128, 3]), { headers: { 'Content-Type': 'image/png' } }), url);
    f.fire(f.button, 'click'); f.fire(f.button, 'click');
    for (let i = 0; i < 8; i++) await flush();
    expect(f.fetch).toHaveBeenCalledTimes(1);
    expect(f.fetch.mock.calls[0][0]).toBe(url);
    const [blob, filename, mime] = f.host.utils.download.mock.calls[0];
    expect(Buffer.from(await blob.arrayBuffer())).toEqual(Buffer.from([0, 255, 128, 3]));
    expect([filename, mime]).toEqual(['media-1.png', 'image/png']);
    expect(f.host.utils.getSanitizedFilename).toHaveBeenCalledWith('media-1');
    expect(f.host.diagnostic).not.toHaveBeenCalled();
});

test('rejects a revoked browser-owned blob without falling back to native reads or replaying', async () => {
    const url = URL.createObjectURL(new Blob([Uint8Array.from([0, 255, 128, 3])], { type: 'image/png' }));
    const f = await remoteDownload(fetch, url);
    URL.revokeObjectURL(url);
    f.fire(f.button, 'click');
    for (let i = 0; i < 8; i++) await flush();
    expect(f.fetch).toHaveBeenCalledTimes(1);
    expect(f.host.utils.download).not.toHaveBeenCalled();
    expect(f.host.diagnostic.mock.calls[0][0].message).toMatch(/fetch failed/);
    expect(f.host.resolveUrl.mock.calls).toEqual([[url]]);
});

test('accepts the exact 8 MiB remote boundary without truncation', async () => {
    const bytes = new Uint8Array(8 * 1024 * 1024); bytes[0] = 128; bytes[bytes.length - 1] = 255;
    const f = await remoteDownload(async () => new Response(bytes, { headers: { 'Content-Type': 'image/png', 'Content-Length': String(bytes.length) } }));
    f.fire(f.button, 'click');
    for (let i = 0; i < 8; i++) await flush();
    expect(f.host.utils.download).toHaveBeenCalledTimes(1);
    const blob = f.host.utils.download.mock.calls[0][0];
    expect(blob.size).toBe(bytes.length); expect(Buffer.from(await blob.arrayBuffer())).toEqual(Buffer.from(bytes));
});

test.each(['deadline', 'dispose'])('fences a complete remote response during late filename preparation on %s', async boundary => {
    const filename = deferred(), f = await remoteDownload(async () => new Response('media', { headers: { 'Content-Type': 'image/png' } }));
    f.host.utils.getSanitizedFilename.mockImplementation(() => filename.promise);
    f.fire(f.button, 'click');
    for (let i = 0; i < 8; i++) await flush();
    expect(f.host.utils.getSanitizedFilename).toHaveBeenCalledTimes(1);
    if (boundary === 'deadline') f.advance(10_000); else f.dispose();
    filename.resolve('late.png');
    for (let i = 0; i < 8; i++) await flush();
    expect(f.host.utils.download).not.toHaveBeenCalled();
    if (boundary === 'deadline') expect(f.host.diagnostic.mock.calls[0][0].message).toMatch(/10-second/);
    else expect(f.host.diagnostic).not.toHaveBeenCalled();
});

test.each([
    ['HTTP error', () => new Response('no', { status: 403 }), /HTTP 403/],
    ['wrong MIME', () => new Response('<svg/>', { headers: { 'Content-Type': 'text/html' } }), /type/],
    ['empty body', () => new Response('', { headers: { 'Content-Type': 'image/png' } }), /empty/],
    ['oversized declared body', () => new Response('small', { headers: { 'Content-Type': 'image/png', 'Content-Length': String(8 * 1024 * 1024 + 1) } }), /8 MiB/],
    ['oversized streamed body', () => new Response(new Uint8Array(8 * 1024 * 1024 + 1), { headers: { 'Content-Type': 'image/png' } }), /8 MiB/],
    ['redirect or CORS rejection', () => { throw TypeError('Failed to fetch'); }, /Failed to fetch/],
].flatMap(entry => ['https://remote.invalid/image.png', 'blob:null/owned-media', 'data:image/png;base64,AA=='].map(url => [...entry, url])))('rejects media %s without delivering or automatically retrying', async (_name, response, error, url) => {
    const f = await remoteDownload(async () => response(), url);
    f.fire(f.button, 'click');
    for (let i = 0; i < 8; i++) await flush();
    expect(f.fetch).toHaveBeenCalledTimes(1); expect(f.host.utils.download).not.toHaveBeenCalled();
    expect(f.host.diagnostic).toHaveBeenCalledTimes(1);
    expect(f.host.diagnostic.mock.calls[0][0].message).toMatch(error);
    expect(f.button.disabled).toBe(false);
});

test.each(['deadline', 'redraw', 'remove', 'dispose'])('aborts an unfinished remote media body on %s and fences late delivery', async boundary => {
    let signal;
    const f = await remoteDownload(async (_url, options) => {
        signal = options.signal;
        return new Response(new ReadableStream({ start(controller) {
            controller.enqueue(Uint8Array.from([1]));
            signal.addEventListener('abort', () => controller.error(signal.reason), { once: true });
        } }), { headers: { 'Content-Type': 'image/png' } });
    });
    f.fire(f.button, 'click'); await flush(); await flush();
    expect(signal.aborted).toBe(false);
    if (boundary === 'deadline') f.advance(10_000);
    else if (boundary === 'redraw') { f.appendMediaToMessage(mediaMessage([{ url: 'new.png' }]), f.row); await flush(); f.advance(200); }
    else if (boundary === 'remove') f.row.remove();
    else f.dispose();
    for (let i = 0; i < 8; i++) await flush();
    expect(signal.aborted).toBe(true); expect(f.fetch).toHaveBeenCalledTimes(1);
    expect(f.host.utils.download).not.toHaveBeenCalled();
    if (boundary === 'deadline') expect(f.host.diagnostic.mock.calls[0][0].message).toMatch(/10-second/);
    else expect(f.host.diagnostic).not.toHaveBeenCalled();
});

test('aborts a pending remote fetch when the source realm is disposed', async () => {
    let signal;
    const f = await remoteDownload((_url, options) => new Promise((_resolve, reject) => {
        signal = options.signal;
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    }));
    f.fire(f.button, 'click'); f.dispose();
    for (let i = 0; i < 8; i++) await flush();
    expect(signal.aborted).toBe(true); expect(f.host.utils.download).not.toHaveBeenCalled();
    expect(f.host.diagnostic).not.toHaveBeenCalled();
});

test('refuses a changed remote media source before issuing a download request', async () => {
    const f = await remoteDownload(async () => new Response('media'));
    f.image.setAttribute('src', 'https://other.invalid/changed.png'); f.fire(f.button, 'click'); await flush();
    expect(f.fetch).not.toHaveBeenCalled(); expect(f.host.utils.download).not.toHaveBeenCalled();
    expect(f.host.diagnostic.mock.calls[0][0].message).toMatch(/URL changed/);
});

test.each([
    ['Delete one', false, true],
    ['Delete one', false, false],
    ['Delete all', true, true],
])('uses the source media confirmation for %s with all=%s and file checkbox=%s', async (label, all, deleteFiles) => {
    const f = fixture(), row = f.row();
    const message = mediaMessage([
        { type: 'image', url: '/first.png' }, { type: 'video', url: '/selected.mp4' }, { type: 'audio', url: '/last.wav' },
    ], { media_display: 'list', media_index: 1, inline_image: false, title: 'Title', append_title: 'Suffix', opaque: { retained: true } });
    f.host.liveChatEnabled = true;
    f.host.filesEnabled = true;
    f.host.isManagedBrowserActive = () => true;
    f.host.unlinkMessageMedia = jest.fn();
    f.host.fileAttachments = { deleteMediaFromServer: jest.fn(async () => true) };
    const calls = [];
    const navigation = {
        unlinkMedia: jest.fn(async (index, deleteAll, removeFiles, isCurrent, onContinued) => {
            expect(isCurrent()).toBe(true);
            const candidate = { ...message, extra: { ...message.extra, media: message.extra.media.slice() } };
            candidate.extra.media.splice(index, 1);
            if (candidate.extra.media_index === index) {
                candidate.extra.media_index = Math.min(Math.max(index > 0 ? index - 1 : 0, 0), candidate.extra.media.length - 1);
            }
            if (deleteAll) {
                delete candidate.extra.media;
                delete candidate.extra.inline_image;
                delete candidate.extra.title;
                delete candidate.extra.append_title;
            }
            const remaining = deleteAll ? 0 : candidate.extra.media.length;
            calls.push([index, deleteAll, removeFiles, candidate]);
            const receipt = { remaining };
            await onContinued(candidate, receipt);
            return receipt;
        }),
    };
    f.appendMediaToMessage(message, row, 'keep', navigation);
    await flush(); f.advance(200); await flush();
    const button = row.querySelectorAll('.mes_media_delete')[1];
    f.fire(button, 'click'); await flush();
    const popup = f.popup.Popup.util.popups.at(-1);
    expect(popup.dlg.textContent).toContain('Delete media from message?');
    expect(popup.dlg.textContent).toContain('This action can\'t be undone.');
    const buttons = Array.from(popup.dlg.querySelectorAll('button'));
    expect(buttons.map(button => button.textContent)).toEqual(['Delete one', 'Delete all', 'Cancel']);
    expect(buttons.filter(button => button.textContent === 'Cancel')).toHaveLength(1);
    expect(buttons.find(button => button.textContent === 'Delete all')).toBeDefined();
    const checkbox = popup.dlg.querySelector('#delete_media_files_checkbox');
    expect(checkbox.checked).toBe(true);
    expect(popup.dlg.textContent).toContain('Also delete files from server');
    checkbox.checked = deleteFiles;
    f.fire(buttons.find(button => button.textContent === label), 'click'); await flush(); await flush(); f.advance(200); await flush();

    expect(navigation.unlinkMedia).toHaveBeenCalledTimes(1);
    expect(navigation.unlinkMedia.mock.calls[0].slice(0, 3)).toEqual([1, all, deleteFiles]);
    expect(calls).toHaveLength(1);
    expect(calls[0][3].extra.opaque).toBe(message.extra.opaque);
    if (all) {
        expect(calls[0][3].extra).not.toHaveProperty('media');
        expect(calls[0][3].extra).not.toHaveProperty('inline_image');
        expect(calls[0][3].extra).not.toHaveProperty('title');
        expect(calls[0][3].extra).not.toHaveProperty('append_title');
        expect(calls[0][3].extra.media_index).toBe(0);
    } else {
        expect(calls[0][3].extra.media.map(item => item.url)).toEqual(['/first.png', '/last.wav']);
        expect(calls[0][3].extra.media_index).toBe(0);
    }
    expect(row.querySelectorAll('.mes_media_container')).toHaveLength(all ? 0 : 2);
    expect(Array.from(row.querySelectorAll('.mes_media_container'), container => Number(container.dataset.index))).toEqual(all ? [] : [0, 1]);
    expect(f.host.diagnostic).not.toHaveBeenCalled();
    expect(f.chat.scrollTop).toBe(17);
});

test('cancels media deletion and closes its confirmation when the row is replaced', async () => {
    const f = fixture(), row = f.row();
    f.host.liveChatEnabled = true;
    f.host.filesEnabled = true;
    f.host.isManagedBrowserActive = () => true;
    f.host.unlinkMessageMedia = jest.fn();
    f.host.fileAttachments = { deleteMediaFromServer: jest.fn(async () => true) };
    const unlinkMedia = jest.fn();
    const message = mediaMessage([{ type: 'image', url: '/image.png' }]);
    f.appendMediaToMessage(message, row, 'none', { unlinkMedia });
    await flush(); f.advance(200); await flush();
    const button = row.querySelector('.mes_media_delete');
    f.fire(button, 'click'); await flush();
    const popup = f.popup.Popup.util.popups.at(-1);
    row.remove(); await flush();
    expect(popup.dlg.open).toBe(false);
    f.fire(Array.from(popup.dlg.querySelectorAll('button')).find(button => button.textContent === 'Delete one'), 'click'); await flush();
    expect(unlinkMedia).not.toHaveBeenCalled();
});

test('custom Cancel leaves source media and files untouched', async () => {
    const f = fixture(), row = f.row();
    f.host.liveChatEnabled = true;
    f.host.filesEnabled = true;
    f.host.isManagedBrowserActive = () => true;
    f.host.unlinkMessageMedia = jest.fn();
    f.host.fileAttachments = { deleteMediaFromServer: jest.fn(async () => true) };
    const unlinkMedia = jest.fn();
    f.appendMediaToMessage(mediaMessage([{ type: 'image', url: '/image.png' }]), row, 'none', { unlinkMedia });
    await flush(); f.advance(200); await flush();
    f.fire(row.querySelector('.mes_media_delete'), 'click'); await flush();
    const popup = f.popup.Popup.util.popups.at(-1);
    f.fire(Array.from(popup.dlg.querySelectorAll('button')).find(button => button.textContent === 'Cancel'), 'click'); await flush();
    expect(unlinkMedia).not.toHaveBeenCalled();
    expect(f.host.fileAttachments.deleteMediaFromServer).not.toHaveBeenCalled();
    expect(row.querySelector('.mes_media_container')).not.toBeNull();
});

test('caption control stays disabled without an admitted callback and renders the verified receipt', async () => {
    const f = fixture();
    f.host.liveChatEnabled = true;
    f.host.isManagedBrowserActive = () => true;
    const message = mediaMessage([{ type: 'image', url: '/image.png', title: 'Original title', vendor: { keep: true } }]);
    const row = f.row();
    row.setAttribute('mesid', '3');
    f.appendMediaToMessage(message, row, 'none', {});
    await flush(); f.advance(200); await flush();
    expect(row.querySelector('.mes_img_caption').hasAttribute('hidden')).toBe(true);
    expect(row.querySelector('.mes_img_caption').getAttribute('aria-disabled')).toBe('true');
    expect(f.host.diagnostic).not.toHaveBeenCalled();
});
test('caption control saves only an admitted verified caption and keeps the popup open until confirmed', async () => {
    const f = fixture();
    f.host.liveChatEnabled = true;
    f.host.isManagedBrowserActive = () => true;
    const caption = jest.fn(async (messageId, mediaIndex, value) => {
        expect([messageId, mediaIndex]).toEqual([3, 0]);
        return value;
    });
    f.host.setMediaCaption = caption;
    const message = mediaMessage([{ type: 'image', url: '/image.png', title: 'Original title', vendor: { keep: true } }]);
    const row = f.row();
    row.setAttribute('mesid', '3');
    f.appendMediaToMessage(message, row, 'none', { caption });
    await flush(); f.advance(200); await flush();
    const button = row.querySelector('.mes_img_caption');
    expect(button.hasAttribute('hidden')).toBe(false);
    expect(button.getAttribute('aria-disabled')).toBeNull();
    f.fire(button, 'click'); await flush();
    const popup = f.popup.Popup.util.popups.at(-1);
    expect(popup.mainInput.value).toBe('Original title');
    expect(popup).toBeDefined();
    popup.mainInput.value = 'New literal <b>{{macro}}</b> caption';
    f.fire(popup.dlg.querySelector('[data-result="1"]'), 'click'); await flush(); await flush();
    expect(f.host.diagnostic.mock.calls).toEqual([]);
    expect(caption).toHaveBeenCalledTimes(1);
    expect(f.host.setMediaCaption).toHaveBeenCalledWith(3, 0, 'New literal <b>{{macro}}</b> caption');
    expect(message.extra.media[0].title).toBe('New literal <b>{{macro}}</b> caption');
    expect(message.extra.media[0].vendor).toEqual({ keep: true });
    await flush(); f.advance(200); await flush();
    const redrawn = row.querySelector('.mes_img');
    expect(redrawn.title).toBe('New literal <b>{{macro}}</b> caption');
});
test('caption control ignores cancellation, unchanged drafts and unverified receipts', async () => {
    const f = fixture();
    f.host.liveChatEnabled = true;
    f.host.isManagedBrowserActive = () => true;
    const caption = jest.fn(async (messageId, mediaIndex, value) => value === 'Mismatch' ? 'Different' : value);
    f.host.setMediaCaption = jest.fn(caption);
    const message = mediaMessage([{ type: 'image', url: '/image.png', title: 'Original title' }]);
    const row = f.row();
    row.setAttribute('mesid', '2');
    f.appendMediaToMessage(message, row, 'none', { caption });
    await flush(); f.advance(200); await flush();
    const button = row.querySelector('.mes_img_caption');
    f.fire(button, 'click'); await flush();
    const cancelPopup = f.popup.Popup.util.popups.at(-1);
    cancelPopup.completeCancelled(); await flush();
    expect(caption).not.toHaveBeenCalled();
    f.fire(button, 'click'); await flush();
    const samePopup = f.popup.Popup.util.popups.at(-1);
    f.fire(samePopup.dlg.querySelector('[data-result="1"]'), 'click'); await flush();
    expect(caption).not.toHaveBeenCalled();
    f.fire(button, 'click'); await flush();
    const mismatchPopup = f.popup.Popup.util.popups.at(-1);
    mismatchPopup.mainInput.value = 'Mismatch';
    f.fire(mismatchPopup.dlg.querySelector('[data-result="1"]'), 'click'); await flush(); await flush();
    expect(caption).toHaveBeenCalledTimes(1);
    expect(f.host.diagnostic).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('verified caption receipt') }));
    expect(message.extra.media[0].title).toBe('Original title');
    expect(row.querySelector('.mes_img').title).toBe('Original title');
});
test('does not retry media unlink without a verified continuing receipt', async () => {
    const f = fixture(), row = f.row();
    f.host.liveChatEnabled = true;
    f.host.filesEnabled = true;
    f.host.isManagedBrowserActive = () => true;
    f.host.unlinkMessageMedia = jest.fn();
    f.host.fileAttachments = { deleteMediaFromServer: jest.fn(async () => true) };
    const unlinkMedia = jest.fn(async () => ({ remaining: 1 }));
    f.appendMediaToMessage(mediaMessage([{ type: 'image', url: '/first.png' }, { type: 'video', url: '/second.mp4' }]), row, 'none', { unlinkMedia });
    await flush(); f.advance(200); await flush();
    const button = row.querySelector('.mes_media_delete');
    f.fire(button, 'click'); await flush();
    const popup = f.popup.Popup.util.popups.at(-1);
    f.fire(Array.from(popup.dlg.querySelectorAll('button')).find(item => item.textContent === 'Delete one'), 'click'); await flush();
    expect(unlinkMedia).toHaveBeenCalledTimes(1);
    expect(button.disabled).toBe(true);
    expect(row.querySelectorAll('.mes_media_container')).toHaveLength(2);
    f.fire(button, 'click'); await flush();
    expect(unlinkMedia).toHaveBeenCalledTimes(1);
});

test('confirms one exact attachment index, emits after persistence, and rerenders with KEEP semantics', async () => {
    const f = fixture(), row = f.row();
    const opaque = { vendor: 'preserved' };
    const message = mediaMessage([], { files: [{ name: 'first.txt', url: '/user/files/first.txt' }, { name: 'second.txt', url: '/user/files/second.txt' }], opaque });
    const calls = [], eventOrder = [];
    let active = true;
    f.host.liveChatEnabled = true;
    f.host.isManagedBrowserActive = () => active;
    f.host.removeMessageFile = jest.fn(async (messageId, fileIndex, onContinued) => {
        calls.push({ messageId, fileIndex });
        const result = { remaining: message.extra.files.length - 1, deleted: true, url: message.extra.files[fileIndex].url };
        await onContinued?.(result);
        return result;
    });
    f.host.emitFileAttachmentDeleted = jest.fn(async url => {
        eventOrder.push('event');
        expect(url).toBe('/user/files/second.txt');
        expect(row.querySelectorAll('.mes_file_container')).toHaveLength(2);
        return true;
    });
    const navigation = {
        removeFile: async (candidate, fileIndex, isCurrent, onContinued) => f.host.removeMessageFile(7, fileIndex, async result => {
            expect(isCurrent()).toBe(true);
            candidate.extra.files.splice(fileIndex, 1);
            expect(candidate.extra.opaque).toBe(opaque);
            eventOrder.push('persisted');
            await f.host.emitFileAttachmentDeleted(result.url);
            await onContinued(result);
        }),
    };
    f.appendMediaToMessage(message, f.$(row), 'keep', navigation);
    const buttons = [...row.querySelectorAll('.mes_file_delete')];
    expect(buttons.map(button => [button.hidden, button.disabled])).toEqual([[false, false], [false, false]]);

    f.fire(buttons[1], 'click');
    await flush();
    const popup = f.popup.Popup.util.popups.at(-1);
    expect(popup.type).toBe(f.popup.POPUP_TYPE.CONFIRM);
    expect(popup.dlg.textContent).toContain('Are you sure you want to delete this file?');
    expect(buttons.every(button => button.disabled)).toBe(true);
    expect(calls).toEqual([]);
    f.fire(popup.dlg.querySelector('[data-result="1"]'), 'click');
    await flush();

    expect(calls).toEqual([{ messageId: 7, fileIndex: 1 }]);
    expect(f.host.removeMessageFile).toHaveBeenCalledTimes(1);
    expect(eventOrder).toEqual(['persisted', 'event']);
    expect(f.host.emitFileAttachmentDeleted).toHaveBeenCalledTimes(1);
    expect(message.extra.files.map(file => file.name)).toEqual(['first.txt', 'second.txt']);
    expect(row.querySelectorAll('.mes_file_container')).toHaveLength(1);
    expect(row.querySelector('.mes_file_name').textContent).toBe('first.txt');
    expect(row.querySelector('.mes_file_container').dataset.index).toBe('0');
    expect(f.chat.scrollTop).toBe(17);
});

test('cancels file confirmation without dispatching and retires without changing stale rows', async () => {
    const f = fixture(), row = f.row();
    const message = mediaMessage([], { files: [{ name: 'one.txt' }, { name: 'two.txt' }] });
    let active = true;
    f.host.liveChatEnabled = true;
    f.host.isManagedBrowserActive = () => active;
    f.host.removeMessageFile = jest.fn(async () => {
        active = false;
        return { remaining: 1, deleted: true, url: '/user/files/two.txt' };
    });
    f.host.emitFileAttachmentDeleted = jest.fn();
    const navigation = { removeFile: async (_candidate, fileIndex) => f.host.removeMessageFile(3, fileIndex) };
    f.appendMediaToMessage(message, f.$(row), 'keep', navigation);

    const button = row.querySelector('.mes_file_delete');
    f.fire(button, 'click');
    await flush();
    const popup = f.popup.Popup.util.popups.at(-1);
    f.fire(popup.dlg.querySelector('[data-result="0"]'), 'click');
    await flush();
    expect(f.host.removeMessageFile).not.toHaveBeenCalled();
    expect(button.disabled).toBe(false);
    expect(row.querySelectorAll('.mes_file_container')).toHaveLength(2);

    f.fire(button, 'click');
    await flush();
    const secondPopup = f.popup.Popup.util.popups.at(-1);
    f.fire(secondPopup.dlg.querySelector('[data-result="1"]'), 'click');
    await flush();
    expect(f.host.removeMessageFile).toHaveBeenCalledTimes(1);
    expect(f.host.emitFileAttachmentDeleted).not.toHaveBeenCalled();
    expect(row.querySelectorAll('.mes_file_container')).toHaveLength(2);
    expect(button.disabled).toBe(true);
    f.fire(button, 'click');
    expect(f.host.removeMessageFile).toHaveBeenCalledTimes(1);
});

test('opens inline file text literally with the source popup options and code-copy binding', async () => {
    const f = fixture(), row = f.row();
    const text = '<img src=x onerror="bad()">\0 原文 😀\r\n<script>bad()</script>';
    const file = { name: 'literal.txt', url: '/user/files/literal.txt', text };
    f.host.readFile = jest.fn();
    f.appendMediaToMessage(mediaMessage([], { files: [file] }), row);
    f.fire(row.querySelector('.mes_file_open'), 'click');
    await flush();

    const dialog = f.document.querySelector('dialog');
    const content = dialog.querySelector('.file_modal.textarea_compact.fontsize90p');
    expect(dialog.open).toBe(true);
    expect(content.querySelector('pre > code.txt').textContent).toBe(text);
    expect(content.querySelector('img, script')).toBeNull();
    expect(f.popup.Popup.util.popups[0].type).toBe(f.popup.POPUP_TYPE.TEXT);
    expect(f.popup.Popup.util.popups[0].options).toEqual({ wide: true, large: true });
    expect(f.host.script.addCopyToCodeBlocks).toHaveBeenCalledTimes(1);
    expect(f.host.script.addCopyToCodeBlocks).toHaveBeenCalledWith(content);
    expect(f.host.readFile).not.toHaveBeenCalled();
    expect(f.host.resolveUrl).not.toHaveBeenCalled();
    expect(file.text).toBe(text);
});

test.each(['', undefined])('reads file contents when inline text is %p without interpreting the result', async inlineText => {
    const f = fixture(), row = f.row();
    const text = '<b>not markup</b>\0 雪 😀\n&literal;';
    const file = { name: 'remote.txt', url: '/user/files/remote.txt', text: inlineText };
    f.host.readFile = jest.fn(async () => text);
    f.appendMediaToMessage(mediaMessage([], { files: [file] }), row);
    expect(f.host.readFile).not.toHaveBeenCalled();
    f.fire(row.querySelector('.mes_file_open'), 'click');
    await flush();

    expect(f.host.readFile.mock.calls).toEqual([[file.url]]);
    expect(f.document.querySelector('.file_modal pre > code.txt').textContent).toBe(text);
    expect(f.document.querySelector('.file_modal b')).toBeNull();
    expect(f.host.resolveUrl).not.toHaveBeenCalled();
    expect(file.text).toBe(inlineText);
});

test('displays an empty read result without substituting content or retrying it', async () => {
    const f = fixture(), row = f.row();
    f.host.readFile = jest.fn(async () => '');
    f.appendMediaToMessage(mediaMessage([], { files: [{ text: '', url: '/user/files/empty.txt' }] }), row);
    f.fire(row.querySelector('.mes_file_open'), 'click');
    await flush();
    expect(f.document.querySelector('.file_modal code').textContent).toBe('');
    expect(f.host.readFile).toHaveBeenCalledTimes(1);
    expect(f.host.diagnostic).not.toHaveBeenCalled();
});

test('views inline files without requiring a host file reader', async () => {
    const f = fixture(), row = f.row();
    f.appendMediaToMessage(mediaMessage([], { files: [{ text: 'Inline only' }] }), row);
    f.fire(row.querySelector('.mes_file_open'), 'click');
    await flush();
    expect(f.document.querySelector('.file_modal code').textContent).toBe('Inline only');
    expect(f.host.diagnostic).not.toHaveBeenCalled();
});

test.each(['reject', 'throw', 'missing'])('reports a %s file read failure without inventing content and permits retry', async failure => {
    const f = fixture(), row = f.row(), error = Error('File unavailable');
    if (failure !== 'missing') f.host.readFile = jest.fn(() => {
        if (failure === 'throw') throw error;
        return Promise.reject(error);
    });
    f.appendMediaToMessage(mediaMessage([], { files: [{ url: '/user/files/unavailable.txt' }] }), row);
    const button = row.querySelector('.mes_file_open');
    f.fire(button, 'click');
    await flush();

    expect(f.document.querySelector('dialog')).toBeNull();
    expect(f.host.script.addCopyToCodeBlocks).not.toHaveBeenCalled();
    expect(f.host.diagnostic).toHaveBeenCalledTimes(1);
    if (failure === 'missing') expect(f.host.diagnostic.mock.calls[0][0].message).toMatch(/file reader is not available/);
    else expect(f.host.diagnostic).toHaveBeenCalledWith(error);
    f.host.readFile = jest.fn(async () => 'Recovered');
    f.fire(button, 'click');
    await flush();
    expect(f.document.querySelector('.file_modal code').textContent).toBe('Recovered');
    expect(f.host.readFile).toHaveBeenCalledTimes(1);
});

test('coalesces rapid activation while reading without disabling subsequent views', async () => {
    const pending = deferred(), f = fixture(), row = f.row();
    f.host.readFile = jest.fn(() => pending.promise);
    f.appendMediaToMessage(mediaMessage([], { files: [{ url: '/user/files/slow.txt' }] }), row);
    const button = row.querySelector('.mes_file_open');
    f.fire(button, 'click'); f.fire(button, 'click');
    expect(f.host.readFile).toHaveBeenCalledTimes(1);
    expect(button.disabled).toBe(false);
    pending.resolve('Read once');
    await flush();
    expect(f.document.querySelectorAll('dialog')).toHaveLength(1);
    expect(f.host.script.addCopyToCodeBlocks).toHaveBeenCalledTimes(1);
    await f.popup.Popup.util.popups[0].completeCancelled();
    f.fire(button, 'click');
    await flush();
    expect(f.host.readFile).toHaveBeenCalledTimes(2);
    expect(f.document.querySelectorAll('dialog')).toHaveLength(1);
});

test.each(['redraw', 'clear', 'remove', 'wrapper', 'dispose', 'realm'])('fences a pending file-only read after %s', async boundary => {
    const pending = deferred(), f = fixture(), row = f.row();
    row.querySelector('.mes_media_wrapper').remove();
    f.host.readFile = jest.fn(() => pending.promise);
    f.appendMediaToMessage(mediaMessage([], { files: [{ url: '/user/files/late.txt' }] }), row);
    const button = row.querySelector('.mes_file_open');
    f.fire(button, 'click');
    expect(f.host.readFile).toHaveBeenCalledTimes(1);
    if (boundary === 'redraw') f.appendMediaToMessage(mediaMessage([], { files: [{ text: 'Replacement' }] }), row);
    else if (boundary === 'clear') f.appendMediaToMessage({}, row);
    else if (boundary === 'remove') row.remove();
    else if (boundary === 'wrapper') row.querySelector('.mes_file_wrapper').remove();
    else if (boundary === 'dispose') f.dispose();
    else f.host.isActive = () => false;
    pending.resolve('Obsolete');
    await flush();
    f.fire(button, 'click');

    expect(f.document.querySelector('dialog')).toBeNull();
    expect(f.host.script.addCopyToCodeBlocks).not.toHaveBeenCalled();
    expect(f.host.readFile).toHaveBeenCalledTimes(1);
    if (boundary === 'redraw') {
        f.fire(row.querySelector('.mes_file_open'), 'click');
        await flush();
        expect(f.document.querySelector('.file_modal code').textContent).toBe('Replacement');
    }
});

test.each(['redraw', 'clear', 'remove', 'wrapper', 'dispose'])('closes a loaded file-only popup on %s and unbinds the old button', async boundary => {
    const f = fixture(), row = f.row();
    row.querySelector('.mes_media_wrapper').remove();
    f.host.readFile = jest.fn(async () => 'Loaded file');
    f.appendMediaToMessage(mediaMessage([], { files: [{ url: '/user/files/loaded.txt' }] }), row);
    const button = row.querySelector('.mes_file_open');
    f.fire(button, 'click');
    await flush();
    expect(f.document.querySelector('dialog').open).toBe(true);
    if (boundary === 'redraw') f.appendMediaToMessage(mediaMessage([], { files: [{ text: 'Next' }] }), row);
    else if (boundary === 'clear') f.appendMediaToMessage({}, row);
    else if (boundary === 'remove') row.remove();
    else if (boundary === 'wrapper') row.querySelector('.mes_file_wrapper').remove();
    else f.dispose();
    await flush();
    f.fire(button, 'click');
    await flush();

    expect(f.document.querySelector('dialog')).toBeNull();
    expect(f.host.readFile).toHaveBeenCalledTimes(1);
    expect(f.host.diagnostic).not.toHaveBeenCalled();
});

test('tracks a detached file-only row through attachment and removal', async () => {
    const f = fixture(), row = f.row(false);
    f.appendMediaToMessage(mediaMessage([], { files: [{ text: 'Detached contents' }] }), row);
    f.fire(row.querySelector('.mes_file_open'), 'click');
    await flush();
    expect(f.document.querySelector('.file_modal code').textContent).toBe('Detached contents');
    f.chat.append(row);
    await flush();
    row.remove();
    await flush();
    expect(f.document.querySelector('dialog')).toBeNull();
});

test('closes file contents immediately on redraw without stopping media before its replacement is ready', async () => {
    const f = fixture(), row = f.row();
    f.appendMediaToMessage(mediaMessage([{ type: 'audio', url: 'sound.wav' }], { files: [{ text: 'Old file' }] }), row);
    const audio = preparePlayer(f.media('audio')[0], f.fire, { source: 'https://media.invalid/sound.wav', readyState: 2, paused: false });
    audio.load = jest.fn();
    await flush();
    f.fire(row.querySelector('.mes_file_open'), 'click');
    await flush();
    expect(f.document.querySelector('dialog').open).toBe(true);

    f.appendMediaToMessage(mediaMessage([{ url: 'replacement.png' }], { files: [{ text: 'New file' }] }), row);
    await flush();
    expect(f.document.querySelector('dialog')).toBeNull();
    expect(row.querySelector('audio')).toBe(audio);
    expect(audio.hasAttribute('src')).toBe(true);
    expect(audio.pause).not.toHaveBeenCalled();
    f.fire(row.querySelector('.mes_file_open'), 'click');
    await flush();
    expect(f.document.querySelector('.file_modal code').textContent).toBe('New file');
    f.fire(f.media('img')[0], 'load');
    await flush();
    expect(audio.pause).toHaveBeenCalledTimes(1);
    expect(audio.hasAttribute('src')).toBe(false);
    expect(row.querySelector('img')).not.toBeNull();
    expect(f.document.querySelector('.file_modal code').textContent).toBe('New file');
});

test.each(['pending', 'open'])('retires a %s file viewer when its mixed-media container is removed without stopping playback', async state => {
    const f = fixture(), row = f.row(), result = deferred();
    f.host.readFile = jest.fn(() => result.promise);
    f.appendMediaToMessage(mediaMessage([{ type: 'audio', url: 'sound.wav' }], { files: [{ url: '/user/files/notes.txt' }] }), row);
    const audio = preparePlayer(f.media('audio')[0], f.fire, { source: 'https://media.invalid/sound.wav', readyState: 2, paused: false });
    audio.load = jest.fn();
    await flush();
    const button = row.querySelector('.mes_file_open');
    f.fire(button, 'click');
    if (state === 'open') {
        result.resolve('Contents');
        await flush();
        expect(f.document.querySelector('dialog').open).toBe(true);
    }
    row.querySelector('.mes_file_container').remove();
    await flush();
    result.resolve('Contents');
    await flush();
    expect(f.document.querySelector('dialog')).toBeNull();
    f.fire(button, 'click');
    expect(f.host.readFile).toHaveBeenCalledTimes(1);
    expect(row.querySelector('audio')).toBe(audio);
    expect(audio.hasAttribute('src')).toBe(true);
    expect(audio.pause).not.toHaveBeenCalled();
});

test('publishes the selected gallery item, then replaces it with a list and clears inline text state', async () => {
    const { appendMediaToMessage, advance, fire, host, media, row: createRow } = fixture();
    const row = createRow();
    const text = row.querySelector('.mes_text');
    const message = mediaMessage([{ url: 'one.png' }, { type: 'custom', url: 'two.png', title: 'Two' }], {
        media_display: 'gallery', media_index: 1, inline_image: false, title: 'Fallback',
    });
    appendMediaToMessage(message, row, 'none');
    expect(row.getAttribute('data-media-display')).toBe('gallery');
    expect(text.classList.contains('inline_media')).toBe(true);
    expect(text.style.color).toBe('red');
    await flush();
    expect(host.resolveUrl.mock.calls).toEqual([['two.png']]);
    fire(media('img')[0], 'load');
    await flush();

    const selected = row.querySelector('.mes_img_container');
    expect(selected.dataset.index).toBe('1');
    expect(selected.classList.contains('img_swipes')).toBe(true);
    expect(selected.querySelector('.mes_img_swipe_counter').textContent).toBe('2/2');
    expect(selected.querySelector('img').title).toBe('Two');
    expect(selected.querySelector('img').getAttribute('src')).toBe('https://media.invalid/two.png');
    expect(selected.querySelector('img').hasAttribute('alt')).toBe(false);

    message.extra.media_display = 'list';
    message.extra.inline_image = true;
    appendMediaToMessage(message, row, 'none');
    expect(message.extra.media[0].type).toBe('image');
    expect(message.extra.media[1].type).toBe('custom');
    await flush();
    advance(200);
    expect(row.getAttribute('data-media-display')).toBe('list');
    expect([...row.querySelectorAll('.mes_img_container')].map(element => element.dataset.index)).toEqual(['0', '1']);
    expect([...row.querySelectorAll('img')].map(image => image.title)).toEqual(['Fallback', 'Two']);
    expect(row.querySelector('.mes_img_swipe_counter')).toBeNull();
    expect(text.classList.contains('inline_media')).toBe(false);
    expect(text.style.color).toBe('red');

    appendMediaToMessage({}, row);
    expect(row.hasAttribute('data-media-display')).toBe(false);
    expect(row.querySelector('.mes_media_wrapper').children).toHaveLength(0);
});

test.each([['left', 0, 2], ['right', 2, 0], ['right', 0, 1]])('navigates %s from %i to %i after the mutable source event without changing the input', async (direction, index, expected) => {
    const f = fixture(), row = f.row();
    const message = mediaMessage([{ type: 'image', url: 'one.png' }, { type: 'image', url: 'two.png' }, { type: 'image', url: 'three.png' }], { media_display: 'gallery', media_index: index, opaque: { retained: true } });
    const before = JSON.stringify(message), calls = [];
    const navigation = {
        async emit(candidate, element, actualDirection) { calls.push('event'); expect(element).toBe(row); expect(actualDirection).toBe(direction); expect(candidate.extra.media_index).toBe(index); candidate.extra.opaque.hook = '原文'; },
        async save(candidate, element, actualDirection) { calls.push('save'); expect(element).toBe(row); expect(actualDirection).toBe(direction); expect(candidate.extra.media_index).toBe(expected); expect(candidate.extra.opaque).toEqual({ retained: true, hook: '原文' }); return String(expected); },
    };
    f.appendMediaToMessage(message, row, 'none', navigation); await flush(); f.advance(200);
    const button = row.querySelector(`.mes_img_swipe_${direction}`);
    expect(button.localName).toBe('button'); expect(button.hidden).toBe(false);
    f.fire(button, 'click'); await flush(); await flush(); f.advance(200);
    expect(calls).toEqual(['event', 'save']); expect(JSON.stringify(message)).toBe(before);
    expect(row.querySelector('.mes_media_container').dataset.index).toBe(String(expected));
    expect(row.querySelector('.mes_img_swipe_counter').textContent).toBe(`${expected + 1}/3`);
});

test.each([false, true])('emits the source event for one media item and honors callback appends (%s)', async append => {
    const f = fixture(), row = f.row(), save = jest.fn(async message => String(message.extra.media_index));
    const message = mediaMessage([{ url: 'one.png' }], { media_display: 'gallery', media_index: 0 });
    const emit = jest.fn(async candidate => { if (append) candidate.extra.media.push({ url: 'two.png' }); });
    f.appendMediaToMessage(message, row, 'none', { emit, save }); await flush(); f.advance(200);
    f.fire(row.querySelector('.mes_img_swipe_right'), 'click'); await flush(); await flush(); f.advance(200);
    expect(emit).toHaveBeenCalledTimes(1); expect(save).toHaveBeenCalledTimes(append ? 1 : 0);
    expect(row.querySelector('.mes_img_swipe_counter').textContent).toBe(append ? '2/2' : '1/1');
    expect(message.extra.media).toHaveLength(1);
});

test('coalesces rapid navigation while a source callback is pending and blocks all replays after an uncertain save', async () => {
    const f = fixture(), row = f.row(), pending = deferred(), emit = jest.fn(() => pending.promise);
    const save = jest.fn(async () => { throw Error('Lost receipt; inspect saved state'); });
    f.appendMediaToMessage(mediaMessage([{ url: 'one.png' }, { url: 'two.png' }], { media_display: 'gallery', media_index: 0 }), row, 'none', { emit, save });
    await flush(); f.advance(200);
    const right = row.querySelector('.mes_img_swipe_right'), left = row.querySelector('.mes_img_swipe_left');
    f.fire(right, 'click'); f.fire(left, 'click'); expect(emit).toHaveBeenCalledTimes(1); expect(right.disabled).toBe(true);
    pending.resolve(); await flush(); await flush();
    f.fire(left, 'click'); f.fire(right, 'click');
    expect(save).toHaveBeenCalledTimes(1); expect(emit).toHaveBeenCalledTimes(1);
    expect(left.disabled).toBe(true); expect(row.querySelector('.mes_img_swipe_counter').textContent).toBe('1/2');
    expect(f.host.diagnostic.mock.calls[0][0].message).toMatch(/Lost receipt/);
});

test.each(['redraw', 'clear', 'remove', 'wrapper', 'dispose', 'realm'])('fences source navigation after %s during an awaited source event', async boundary => {
    const f = fixture(), row = f.row(), pending = deferred(), save = jest.fn();
    f.appendMediaToMessage(mediaMessage([{ url: 'one.png' }, { url: 'two.png' }], { media_display: 'gallery', media_index: 0 }), row, 'none', { emit: () => pending.promise, save });
    await flush(); f.advance(200); const button = row.querySelector('.mes_img_swipe_right');
    f.fire(button, 'click');
    if (boundary === 'redraw') f.appendMediaToMessage(mediaMessage([{ url: 'next.png' }]), row);
    else if (boundary === 'clear') f.appendMediaToMessage({}, row);
    else if (boundary === 'remove') row.remove();
    else if (boundary === 'wrapper') row.querySelector('.mes_media_wrapper').remove();
    else if (boundary === 'dispose') f.dispose();
    else f.host.isActive = () => false;
    pending.resolve(); await flush(); await flush(); f.fire(button, 'click');
    expect(save).not.toHaveBeenCalled(); expect(f.host.diagnostic).not.toHaveBeenCalled();
});

test('uses the captured pre-event index and media array rather than listener-selected replacements', async () => {
    const f = fixture(), row = f.row(), save = jest.fn(async candidate => String(candidate.extra.media_index));
    const message = mediaMessage([{ url: 'one.png' }, { url: 'two.png' }], { media_display: 'gallery', media_index: 0 });
    f.appendMediaToMessage(message, row, 'none', { async emit(candidate) {
        candidate.extra.media_index = 2;
        candidate.extra.media = [{ url: 'a.png' }, { url: 'b.png' }, { url: 'c.png' }];
    }, save });
    await flush(); f.advance(200); f.fire(row.querySelector('.mes_img_swipe_left'), 'click'); await flush(); await flush(); f.advance(200);
    expect(save.mock.calls[0][0].extra.media_index).toBe(1); expect(row.querySelector('.mes_img_swipe_counter').textContent).toBe('2/3');
});

test('never replays a navigation whose saved receipt does not match the selected index', async () => {
    const f = fixture(), row = f.row(), save = jest.fn(async () => '0');
    f.appendMediaToMessage(mediaMessage([{ url: 'one.png' }, { url: 'two.png' }], { media_display: 'gallery', media_index: 0 }), row, 'none', { async emit() {}, save });
    await flush(); f.advance(200); const button = row.querySelector('.mes_img_swipe_right');
    f.fire(button, 'click'); await flush(); await flush(); f.fire(button, 'click');
    expect(save).toHaveBeenCalledTimes(1); expect(button.disabled).toBe(true); expect(f.host.diagnostic.mock.calls[0][0].message).toMatch(/verified index receipt/);
    expect(row.querySelector('.mes_img_swipe_counter').textContent).toBe('1/2');
});

test.each(['redraw', 'remove', 'dispose'])('does not publish a late successful navigation receipt after %s', async boundary => {
    const f = fixture(), row = f.row(), pending = deferred(), save = jest.fn(() => pending.promise);
    f.appendMediaToMessage(mediaMessage([{ url: 'one.png' }, { url: 'two.png' }], { media_display: 'gallery', media_index: 0 }), row, 'none', { async emit() {}, save });
    await flush(); f.advance(200); const old = row.querySelector('.mes_img_swipe_right');
    f.fire(old, 'click'); await flush(); expect(save).toHaveBeenCalledTimes(1);
    if (boundary === 'redraw') f.appendMediaToMessage(mediaMessage([{ url: 'replacement.png' }]), row);
    else if (boundary === 'remove') row.remove();
    else f.dispose();
    pending.resolve('1'); await flush(); await flush(); f.advance(200); f.fire(old, 'click');
    expect(save).toHaveBeenCalledTimes(1); expect(f.host.diagnostic).not.toHaveBeenCalled();
    if (boundary === 'redraw') { expect(row.querySelector('.mes_img_swipe_counter')).toBeNull(); expect(row.querySelector('img').getAttribute('src')).toBe('https://media.invalid/replacement.png'); }
});

test('keeps the selected media and skips persistence when the local navigation hook rejects', async () => {
    const f = fixture(), row = f.row(), save = jest.fn(), error = Error('Source hook stopped');
    f.appendMediaToMessage(mediaMessage([{ url: 'one.png' }, { url: 'two.png' }], { media_display: 'gallery', media_index: 0 }), row, 'none', { async emit() { throw error; }, save });
    await flush(); f.advance(200); f.fire(row.querySelector('.mes_img_swipe_right'), 'click'); await flush(); await flush();
    expect(save).not.toHaveBeenCalled(); expect(f.host.diagnostic).toHaveBeenCalledWith(error);
    expect(row.querySelector('.mes_img_swipe_counter').textContent).toBe('1/2'); expect(row.querySelector('.mes_img_swipe_right').disabled).toBe(false);
});

test('keeps gallery navigation unavailable without the admitted mutation adapter', async () => {
    const f = fixture(), row = f.row();
    f.appendMediaToMessage(mediaMessage([{ url: 'one.png' }, { url: 'two.png' }], { media_display: 'gallery' }), row);
    await flush(); f.advance(200);
    for (const button of row.querySelectorAll('.mes_img_swipes button')) { expect(button.hidden).toBe(true); expect(button.disabled).toBe(true); }
});

test.each([['list', 'gallery', 1], ['gallery', 'list', 2]])('persists %s to %s without changing the selected index or emitting navigation', async (initial, target, count) => {
    const f = fixture(), row = f.row(), emit = jest.fn(), save = jest.fn();
    const message = mediaMessage([{ type: 'image', url: 'one.png' }, { type: 'image', url: 'two.png' }], { media_display: initial, media_index: 1, opaque: { retained: true } });
    const before = JSON.stringify(message), display = jest.fn(async (element, value) => { expect(element).toBe(row); return value; });
    f.appendMediaToMessage(message, row, 'none', { emit, save, display }); await flush(); f.advance(200);
    const selector = initial === 'list' ? '.mes_media_list' : '.mes_media_gallery', old = row.querySelector(selector);
    expect(old.hidden).toBe(false); expect(old.getAttribute('aria-label')).toBe(initial === 'list' ? 'Show gallery' : 'Show list');
    f.chat.scrollTop = 41; f.fire(old, 'click'); f.fire(old, 'click'); await flush(); await flush(); f.advance(200);
    expect(display).toHaveBeenCalledTimes(1); expect(display).toHaveBeenCalledWith(row, target);
    expect(emit).not.toHaveBeenCalled(); expect(save).not.toHaveBeenCalled(); expect(JSON.stringify(message)).toBe(before);
    expect(row.getAttribute('data-media-display')).toBe(target); expect(row.querySelectorAll('.mes_img_container')).toHaveLength(count);
    expect(f.chat.scrollTop).toBe(41); expect(row.querySelector('.mes_media_wrapper').hasAttribute('aria-busy')).toBe(false);
    if (target === 'gallery') { expect(row.querySelector('.mes_media_container').dataset.index).toBe('1'); expect(row.querySelector('.mes_img_swipe_counter').textContent).toBe('2/2'); }
    else expect(row.querySelector('.mes_img_swipe_counter')).toBeNull();
    f.fire(old, 'click'); expect(display).toHaveBeenCalledTimes(1);
});

test.each(['display', 'navigation'])('coalesces all display and gallery controls while %s awaits a receipt', async operation => {
    const f = fixture(), row = f.row(), pending = deferred(), emit = jest.fn(async () => {}), save = jest.fn(() => pending.promise), display = jest.fn(() => pending.promise);
    f.appendMediaToMessage(mediaMessage([{ url: 'one.png' }, { url: 'two.png' }], { media_display: 'gallery', media_index: 0 }), row, 'none', { emit, save, display });
    await flush(); f.advance(200);
    const toggle = row.querySelector('.mes_media_gallery'), right = row.querySelector('.mes_img_swipe_right');
    f.fire(operation === 'display' ? toggle : right, 'click'); await flush();
    f.fire(toggle, 'click'); f.fire(right, 'click');
    expect(toggle.disabled).toBe(true); expect(right.disabled).toBe(true);
    expect(display).toHaveBeenCalledTimes(operation === 'display' ? 1 : 0); expect(save).toHaveBeenCalledTimes(operation === 'navigation' ? 1 : 0);
    pending.resolve(operation === 'display' ? 'list' : '1'); await flush(); await flush(); f.advance(200);
    expect(f.host.diagnostic).not.toHaveBeenCalled(); expect(row.getAttribute('data-media-display')).toBe(operation === 'display' ? 'list' : 'gallery');
});

test('coalesces different list item controls into one durable display mutation', async () => {
    const f = fixture(), row = f.row(), pending = deferred(), display = jest.fn(() => pending.promise);
    f.appendMediaToMessage(mediaMessage([{ url: 'one.png' }, { url: 'two.png' }], { media_display: 'list' }), row, 'none', { async emit() {}, async save() {}, display });
    await flush(); f.advance(200); const buttons = [...row.querySelectorAll('.mes_media_list')];
    f.fire(buttons[0], 'click'); f.fire(buttons[1], 'click'); expect(display).toHaveBeenCalledTimes(1); expect(buttons.every(button => button.disabled)).toBe(true);
    pending.resolve('gallery'); await flush(); await flush(); f.advance(200); expect(row.querySelectorAll('.mes_media_container')).toHaveLength(1);
});

test.each(['lost', 'mismatch'])('never replays %s display receipts and blocks gallery navigation too', async kind => {
    const f = fixture(), row = f.row(), emit = jest.fn(), display = jest.fn(async () => { if (kind === 'lost') throw Error('Lost display receipt'); return 'gallery'; });
    f.appendMediaToMessage(mediaMessage([{ url: 'one.png' }, { url: 'two.png' }], { media_display: 'gallery' }), row, 'none', { emit, async save() {}, display });
    await flush(); f.advance(200); const button = row.querySelector('.mes_media_gallery'), arrow = row.querySelector('.mes_img_swipe_right');
    f.fire(button, 'click'); await flush(); await flush(); f.fire(button, 'click'); f.fire(arrow, 'click');
    expect(display).toHaveBeenCalledTimes(1); expect(emit).not.toHaveBeenCalled(); expect(button.disabled).toBe(true); expect(arrow.disabled).toBe(true);
    expect(row.getAttribute('data-media-display')).toBe('gallery'); expect(f.host.diagnostic.mock.calls[0][0].message).toMatch(kind === 'lost' ? /Lost display/ : /verified display receipt/);
});

test.each(['redraw', 'clear', 'remove', 'wrapper', 'dispose', 'realm'])('fences display receipts and retained buttons after %s', async boundary => {
    const f = fixture(), row = f.row(), pending = deferred(), display = jest.fn(() => pending.promise);
    f.appendMediaToMessage(mediaMessage([{ url: 'one.png' }, { url: 'two.png' }], { media_display: 'list' }), row, 'none', { async emit() {}, async save() {}, display });
    await flush(); f.advance(200); const button = row.querySelector('.mes_media_list'); f.fire(button, 'click');
    if (boundary === 'redraw') f.appendMediaToMessage(mediaMessage([{ url: 'next.png' }], { media_display: 'list' }), row);
    else if (boundary === 'clear') f.appendMediaToMessage({}, row);
    else if (boundary === 'remove') row.remove();
    else if (boundary === 'wrapper') row.querySelector('.mes_media_wrapper').remove();
    else if (boundary === 'dispose') f.dispose();
    else f.host.isActive = () => false;
    pending.resolve('gallery'); await flush(); await flush(); f.advance(200); f.fire(button, 'click');
    expect(display).toHaveBeenCalledTimes(1); expect(f.host.diagnostic).not.toHaveBeenCalled(); expect(row.getAttribute('data-media-display')).not.toBe('gallery');
    if (boundary === 'redraw') expect(row.querySelector('img').getAttribute('src')).toBe('https://media.invalid/next.png');
});

test.each(['image', 'video'])('ignores gallery arrows while a source %s carries fa-fade and resumes after animation', async type => {
    const f = fixture(), row = f.row(), emit = jest.fn(async () => {}), save = jest.fn(async candidate => String(candidate.extra.media_index));
    f.appendMediaToMessage(mediaMessage([{ type, url: 'one' }, { type, url: 'two' }], { media_display: 'gallery', media_index: 0 }), row, 'none', { emit, save });
    await flush(); f.advance(200); const media = row.querySelector('.mes_img, .mes_video'), button = row.querySelector('.mes_img_swipe_right');
    media.classList.add('fa-fade'); f.fire(button, 'click'); await flush(); await flush();
    expect(emit).not.toHaveBeenCalled(); expect(save).not.toHaveBeenCalled(); expect(button.disabled).toBe(false);
    media.classList.remove('fa-fade'); f.fire(button, 'click'); await flush(); await flush(); f.advance(200);
    expect(emit).toHaveBeenCalledTimes(1); expect(save).toHaveBeenCalledTimes(1); expect(row.querySelector('.mes_img_swipe_counter').textContent).toBe('2/2');
});

test('keeps display controls hidden without an admitted display adapter', async () => {
    const f = fixture(), row = f.row();
    f.appendMediaToMessage(mediaMessage([{ url: 'one.png' }, { url: 'two.png' }], { media_display: 'list' }), row);
    await flush(); f.advance(200);
    const controls = [...row.querySelectorAll('.mes_media_list')]; expect(controls).toHaveLength(2);
    expect(controls.every(button => button.hidden && button.disabled)).toBe(true);
});

test('publishes at 200 ms, then applies URL and image events without republishing', async () => {
    const pending = deferred();
    const { appendMediaToMessage, advance, chat, fire, row: createRow } = fixture(() => pending.promise);
    const row = createRow();
    appendMediaToMessage(mediaMessage([{ url: 'slow.png' }]), row);

    advance(199);
    expect(row.querySelector('img')).toBeNull();
    advance(1);
    const image = row.querySelector('img');
    expect(image.hasAttribute('src')).toBe(false);
    chat.scrollTop = 31;
    await flush();
    pending.resolve('https://media.invalid/resolved.png');
    await flush();
    expect(image.getAttribute('src')).toBe('https://media.invalid/resolved.png');
    fire(image, 'error');
    expect(image.classList.contains('error')).toBe(true);
    expect(image.getAttribute('alt')).toBe('');
    fire(image, 'load');
    await flush();
    expect(row.querySelector('img')).toBe(image);
    expect(image.classList.contains('error')).toBe(false);
    expect(image.hasAttribute('alt')).toBe(false);
    expect(chat.scrollTop).toBe(31);
});

test('marks a rejected resolver visibly and finishes before the deadline', async () => {
    const error = Error('Image unavailable');
    const { appendMediaToMessage, host, row: createRow } = fixture(async () => { throw error; });
    const row = createRow();
    appendMediaToMessage(mediaMessage([{ url: 'missing.png' }]), row);
    await flush();

    const image = row.querySelector('img.error');
    expect(image.getAttribute('alt')).toBe('');
    expect(image.hasAttribute('src')).toBe(false);
    expect(host.diagnostic).toHaveBeenCalledWith(error);
});

test.each([['none', 31], ['keep', 17], ['adjust', 57]])('applies %s scrolling when media is committed', (behavior, expected) => {
    const { appendMediaToMessage, advance, chat, row: createRow } = fixture();
    const row = createRow();
    Object.defineProperty(chat, 'scrollHeight', {
        get: () => row.querySelector('img') ? 140 : 100,
    });
    appendMediaToMessage(mediaMessage([{ url: 'image.png' }]), row, behavior);
    chat.scrollTop = 31;
    advance(200);
    expect(chat.scrollTop).toBe(expected);

    appendMediaToMessage({}, row, behavior);
    expect(chat.scrollTop).toBe(expected);
});

test('publishes ready audio and video early and supports play, pause, seek and mute', async () => {
    const { appendMediaToMessage, fire, media, row: createRow } = fixture();
    const row = createRow();
    appendMediaToMessage(mediaMessage([{ type: 'audio', url: 'my%20audio.wav' }, { type: 'video', url: 'clip.webm', title: 'Clip' }]), row);

    const audio = preparePlayer(media('audio')[0], fire, { source: 'https://media.invalid/my%20audio.wav' });
    const video = preparePlayer(media('video')[0], fire, { source: 'https://media.invalid/clip.webm', readyState: 2 });
    await flush();
    expect(row.querySelector('audio, video')).toBeNull();
    audio.readyState = 2;
    fire(audio, 'loadedmetadata');
    fire(audio, 'loadeddata');
    await flush();
    expect(row.querySelector('video[controls]')).toBe(video);
    expect(video.title).toBe('Clip');
    expect(row.querySelector('.audio-player-title').textContent).toBe('my audio.wav');
    expect(row.querySelector('.audio-player-total-time').textContent).toBe('1:30');

    const play = row.querySelector('.audio-player-play-pause');
    const mute = row.querySelector('.audio-player-volume');
    const seek = row.querySelector('input[type="range"]');
    fire(play, 'click');
    expect(audio.paused).toBe(false);
    expect(play.getAttribute('aria-label')).toBe('Pause');
    seek.value = '45';
    fire(seek, 'input');
    expect(audio.currentTime).toBe(45);
    expect(row.querySelector('.audio-player-current-time').textContent).toBe('0:45');
    expect(row.querySelector('.audio-player-progress-bar').style.width).toBe('50%');
    fire(mute, 'click');
    expect(audio.muted).toBe(true);
    expect(mute.getAttribute('aria-label')).toBe('Unmute');
    fire(play, 'click');
    expect(audio.paused).toBe(true);
    expect(play.getAttribute('aria-label')).toBe('Play');
});

test.each([['audio', false], ['video', true]])('restores %s source playback time and paused state across replacement', async (type, paused) => {
    const { appendMediaToMessage, advance, fire, media, row: createRow } = fixture();
    const row = createRow();
    const message = mediaMessage([{ type, url: 'same' }]);
    const source = 'https://media.invalid/same';
    appendMediaToMessage(message, row);
    const first = preparePlayer(media(type)[0], fire, { source, readyState: 2, paused });
    await flush();

    appendMediaToMessage(message, row);
    const second = preparePlayer(media(type)[1], fire, { source });
    first.currentTime = 12;
    await flush();
    advance(200);
    expect(row.querySelector(type)).toBe(second);
    expect(first.hasAttribute('src')).toBe(false);
    expect(first.pause).toHaveBeenCalledTimes(paused ? 0 : 1);
    expect(second.currentTime).toBe(0);
    second.readyState = 1;
    fire(second, 'loadedmetadata');
    expect(second.currentTime).toBe(12);
    expect(second.paused).toBe(paused);
    expect(second.play).toHaveBeenCalledTimes(paused ? 0 : 1);
});

test('ignores a superseded URL result and cancels work superseded before resolution starts', async () => {
    const stale = deferred();
    const { appendMediaToMessage, fire, host, media, row: createRow } = fixture(url =>
        url === 'stale.png' ? stale.promise : Promise.resolve('https://media.invalid/current.png'));
    const row = createRow();
    appendMediaToMessage(mediaMessage([{ url: 'stale.png' }]), row);
    await flush();
    appendMediaToMessage(mediaMessage([{ url: 'skipped.png' }]), row);
    appendMediaToMessage(mediaMessage([{ url: 'current.png' }]), row);
    await flush();

    expect(host.resolveUrl.mock.calls).toEqual([['stale.png'], ['current.png']]);
    const [outdated, skipped, current] = media('img');
    fire(current, 'load');
    stale.reject(Error('Superseded'));
    await flush();
    expect(outdated.hasAttribute('src')).toBe(false);
    expect(skipped.hasAttribute('src')).toBe(false);
    expect(row.querySelector('img')).toBe(current);
    expect(host.diagnostic).not.toHaveBeenCalled();
});

test('renders rows that start detached and fences pending work after the rows are removed', async () => {
    const pending = deferred();
    const { appendMediaToMessage, advance, chat, fire, media, row: createRow } = fixture(url =>
        url === 'late.wav' ? pending.promise : Promise.resolve('https://media.invalid/detached.png'));
    const row = createRow(false);
    appendMediaToMessage(mediaMessage([{ url: 'detached.png' }]), row);
    await flush();
    const image = media('img')[0];
    fire(image, 'load');
    await flush();
    expect(row.querySelector('img')).toBe(image);

    chat.append(row);
    await flush();
    appendMediaToMessage(mediaMessage([{ type: 'audio', url: 'late.wav' }]), row);
    await flush();
    row.remove();
    pending.resolve('https://media.invalid/late.wav');
    await flush();
    advance(200);
    expect(row.querySelector('audio')).toBeNull();
    expect(media('audio')[0].hasAttribute('src')).toBe(false);
    expect(image.hasAttribute('src')).toBe(false);
});

test('disposal stops committed playback and prevents delayed publication', async () => {
    const pending = deferred();
    const { appendMediaToMessage, advance, dispose, fire, host, media, row: createRow } = fixture(url =>
        url === 'pending.png' ? pending.promise : Promise.resolve('https://media.invalid/active.wav'));
    const active = createRow();
    const next = createRow();
    appendMediaToMessage(mediaMessage([{ type: 'audio', url: 'active.wav' }]), active);
    const audio = preparePlayer(media('audio')[0], fire, { source: 'https://media.invalid/active.wav', readyState: 2, paused: false });
    await flush();
    const play = active.querySelector('.audio-player-play-pause');
    appendMediaToMessage(mediaMessage([{ url: 'pending.png' }]), next);
    await flush();

    dispose();
    pending.resolve('https://media.invalid/pending.png');
    await flush();
    advance(200);
    fire(play, 'click');
    expect(next.querySelector('img')).toBeNull();
    expect(audio.pause).toHaveBeenCalledTimes(1);
    expect(audio.play).not.toHaveBeenCalled();
    expect(audio.hasAttribute('src')).toBe(false);
    expect(host.diagnostic).not.toHaveBeenCalled();
});

test('opens loaded images with literal titles, toggles zoom and closes on the actual dialog backdrop', async () => {
    const f = fixture(), row = f.row(), title = '<img src=x onerror="bad()"> 原文';
    const message = mediaMessage([{ type: 'image', url: 'photo.png', title }]);
    f.appendMediaToMessage(message, row); await flush(); f.advance(200);
    const image = row.querySelector('.mes_img');
    f.fire(image, 'load'); f.fire(image, 'click');
    const dialog = f.document.querySelector('dialog'), expanded = dialog.querySelector('.img_enlarged');
    expect(dialog.open).toBe(true); expect(dialog.classList.contains('transparent_dialogue_popup')).toBe(true);
    expect(expanded.getAttribute('src')).toBe(image.getAttribute('src'));
    expect(dialog.querySelector('.img_enlarged_title').textContent).toBe(title);
    expect(dialog.querySelectorAll('img')).toHaveLength(1);
    expect(f.host.script.addCopyToCodeBlocks).toHaveBeenCalledWith(dialog.querySelector('.img_enlarged_container'));
    f.fire(expanded, 'click'); expect(expanded.classList.contains('zoomed')).toBe(true); expect(dialog.open).toBe(true);
    f.fire(expanded, 'click'); expect(expanded.classList.contains('zoomed')).toBe(false);
    f.fire(dialog.querySelector('code'), 'click'); expect(dialog.open).toBe(true);
    f.fire(dialog, 'click'); await flush();
    expect(f.document.querySelector('dialog')).toBeNull(); expect(expanded.hasAttribute('src')).toBe(false);
    expect(f.host.resolveUrl).toHaveBeenCalledTimes(1); expect(message.extra.media[0].title).toBe(title);
});

test.each(['redraw', 'remove', 'dispose'])('stops enlarged video playback and releases its source on %s', async boundary => {
    const f = fixture(), row = f.row();
    f.appendMediaToMessage(mediaMessage([{ type: 'video', url: 'clip.webm' }]), row); await flush(); f.advance(200);
    f.fire(row.querySelector('.mes_video'), 'loadeddata');
    f.fire(row.querySelector('.mes_media_enlarge'), 'click');
    const video = f.document.querySelector('dialog video');
    expect(video.controls).toBe(true); expect(video.autoplay).toBe(true);
    preparePlayer(video, f.fire, { source: video.getAttribute('src'), paused: false }); video.load = jest.fn();
    f.fire(video, 'click'); expect(video.classList.contains('zoomed')).toBe(false);
    if (boundary === 'redraw') {
        f.appendMediaToMessage(mediaMessage([{ type: 'image', url: 'new.png' }]), row); await flush(); f.advance(200);
    } else if (boundary === 'remove') { row.remove(); await flush(); }
    else f.dispose();
    await flush();
    expect(video.pause).toHaveBeenCalledTimes(1); expect(video.load).toHaveBeenCalledTimes(1);
    expect(video.hasAttribute('src')).toBe(false); expect(f.document.querySelector('dialog')).toBeNull();
});

test('rejects failed and stale image enlargement and never exposes enlargement for audio', async () => {
    const f = fixture(), row = f.row();
    f.appendMediaToMessage(mediaMessage([{ type: 'image', url: 'bad.png' }, { type: 'audio', url: 'sound.wav' }]), row);
    await flush(); f.advance(200);
    const image = row.querySelector('.mes_img'); f.fire(image, 'error'); f.fire(image, 'click');
    expect(f.document.querySelector('dialog')).toBeNull();
    expect(row.querySelector('.mes_media_enlarge').disabled).toBe(true);
    expect(row.querySelector('.mes_audio_container .mes_media_enlarge')).toBeNull();
    f.dispose(); f.fire(image, 'click'); expect(f.document.querySelector('dialog')).toBeNull();
});

test('releases enlargement on Escape without discarding the visible attachment', async () => {
    const f = fixture(), row = f.row();
    f.appendMediaToMessage(mediaMessage([{ type: 'image', url: 'photo.png' }]), row); await flush(); f.advance(200);
    const image = row.querySelector('.mes_img'); f.fire(image, 'load');
    f.fire(row.querySelector('.mes_media_enlarge'), 'click');
    const dialog = f.document.querySelector('dialog'), expanded = dialog.querySelector('img');
    expect(expanded.classList.contains('zoomed')).toBe(true);
    f.fire(dialog, 'cancel'); await flush();
    expect(f.document.querySelector('dialog')).toBeNull(); expect(expanded.hasAttribute('src')).toBe(false);
    expect(image.hasAttribute('src')).toBe(true);
});
