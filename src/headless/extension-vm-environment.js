// Bundled as data and evaluated INSIDE QuickJS. No Node objects cross the VM boundary.
/* global navigator, location, document, __parseURL, __uuid, __send, __random, __timer, __clearTimer, __sync, __snapshot, getComputedStyle */
import { parseHTML, DOMParser, NodeFilter } from 'linkedom';
import * as DOM from 'linkedom';

const dom = parseHTML(globalThis.__frameHTML ?? '<!doctype html><html><head></head><body><main id="extensions_settings"><div id="extensions_settings2"></div></main><div id="send_form"></div></body></html>');
const w = dom.window;
globalThis.window = w;
globalThis.self = w;
globalThis.document = dom.document;
// DOM constructors must also be global identifiers for Vue's instanceof checks.
for (const [name, value] of Object.entries(DOM)) if (/^[A-Z]/.test(name)) {
    globalThis[name] = value;
    // Browser DOM nodes have Web IDL tags. Vue uses these tags to avoid wrapping
    // native DOM objects in reactive Proxies (which break EventTarget identity).
    if (value?.prototype && !Object.hasOwn(value.prototype, Symbol.toStringTag)) Object.defineProperty(value.prototype, Symbol.toStringTag, { configurable: true, value: name });
}
const DOMMutationObserver = w.MutationObserver;
globalThis.MutationObserver = class MutationObserver extends DOMMutationObserver {
    observe(target, options) {
        if (!(target instanceof DOM.Node)) throw new TypeError('MutationObserver target must be a Node.');
        return super.observe(target, options);
    }
};
globalThis.navigator = { userAgent: 'SillyTavern Server Extension VM', language: 'en-US', languages: ['en-US'] };
globalThis.location = { href: 'https://extension.invalid/', protocol: 'https:', hostname: 'extension.invalid' };
w.navigator = navigator;
w.location = location;
w.DOMParser = DOMParser;
w.NodeFilter = NodeFilter;
w.Storage = class Storage {};
w.StorageEvent = class StorageEvent extends w.Event {
    constructor(type, init = {}) {
        super(type, init);
        const nullableString = value => value == null ? null : String(value);
        for (const [key, value] of Object.entries({
            key: nullableString(init.key ?? null),
            oldValue: nullableString(init.oldValue ?? null),
            newValue: nullableString(init.newValue ?? null),
            url: String(init.url ?? ''),
            storageArea: init.storageArea ?? null,
        })) Object.defineProperty(this, key, { configurable: true, enumerable: true, writable: true, value });
    }
};
globalThis.StorageEvent = w.StorageEvent;
w.DOMException = class DOMException extends Error { constructor(message, name = 'Error') { super(message); this.name = name; } };
globalThis.DOMException = w.DOMException;
w.AbortSignal = class AbortSignal {
    constructor() { this._aborted = false; this._reason = undefined; this._listeners = []; this.onabort = null; }
    get aborted() { return this._aborted; }
    get reason() { return this._reason; }
    throwIfAborted() { if (this._aborted) throw this._reason; }
    addEventListener(type, listener, options = {}) {
        if (type !== 'abort' || typeof listener !== 'function') return;
        if (this._aborted) { listener.call(this, { type: 'abort', target: this }); return; }
        this._listeners.push({ listener, once: options?.once === true });
    }
    removeEventListener(type, listener) { if (type === 'abort') this._listeners = this._listeners.filter(item => item.listener !== listener); }
    dispatchEvent(event) {
        if (event.type !== 'abort') return true;
        for (const item of [...this._listeners]) { item.listener.call(this, event); if (item.once) this.removeEventListener('abort', item.listener); }
        return true;
    }
    abort(reason = new w.DOMException('This operation was aborted.', 'AbortError')) {
        if (this._aborted) return;
        this._aborted = true; this._reason = reason;
        const event = { type: 'abort', target: this };
        this.dispatchEvent(event);
        if (typeof this.onabort === 'function') this.onabort.call(this, event);
    }
    static abort(reason) { const controller = new w.AbortController(); controller.abort(reason); return controller.signal; }
    static timeout(milliseconds) {
        if (!Number.isFinite(milliseconds) || milliseconds < 0) throw new RangeError('AbortSignal timeout must be a non-negative number.');
        const controller = new w.AbortController(); setTimeout(() => controller.abort(new w.DOMException('The operation timed out.', 'TimeoutError')), Math.min(milliseconds, 2147483647)); return controller.signal;
    }
    static any(signals) {
        const controller = new w.AbortController();
        for (const signal of signals) {
            if (!(signal instanceof w.AbortSignal)) throw new TypeError('AbortSignal.any requires AbortSignal values.');
            if (signal.aborted) { controller.abort(signal.reason); break; }
            signal.addEventListener('abort', () => controller.abort(signal.reason), { once: true });
        }
        return controller.signal;
    }
};
w.AbortController = class AbortController {
    constructor() { this.signal = new w.AbortSignal(); }
    abort(reason) { this.signal.abort(reason); }
};
globalThis.AbortSignal = w.AbortSignal;
globalThis.AbortController = w.AbortController;
globalThis.TextEncoder = class TextEncoder {
    encode(value = '') { return Uint8Array.from(unescape(encodeURIComponent(String(value))), c => c.charCodeAt(0)); }
};
globalThis.TextDecoder = class TextDecoder {
    decode(value = []) { return decodeURIComponent(escape(Array.from(value, byte => String.fromCharCode(byte)).join(''))); }
};
globalThis.URL = class URL {
    constructor(value, base) { Object.assign(this, JSON.parse(__parseURL(String(value), base === undefined ? '' : String(base)))); }
    toString() { return this.href; }
    toJSON() { return this.href; }
};
w.URL = globalThis.URL;
// Blob data belongs to this VM, including script blobs created by Tavern Helper.
// Object URLs are identities only; the projection must never execute them.
const blobData = new WeakMap();
const objectURLs = new Map();
let objectURLBytes = 0;
globalThis.Blob = class Blob {
    constructor(parts = [], options = {}) {
        const chunks = Array.from(parts, part => {
            if (blobData.has(part)) return blobData.get(part);
            if (part instanceof ArrayBuffer) return new Uint8Array(part);
            if (ArrayBuffer.isView(part)) return new Uint8Array(part.buffer, part.byteOffset, part.byteLength);
            return new TextEncoder().encode(String(part));
        });
        const size = chunks.reduce((total, chunk) => total + chunk.byteLength, 0);
        if (size > 16 * 1024 * 1024) throw new RangeError('Extension Blob exceeds 16 MiB.');
        const bytes = new Uint8Array(size);
        let offset = 0;
        for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
        blobData.set(this, bytes);
        const type = String(options.type ?? '');
        Object.defineProperties(this, {
            size: { value: size, enumerable: true },
            type: { value: /[^\x20-\x7e]/.test(type) ? '' : type.toLowerCase(), enumerable: true },
        });
    }
    async text() { return new TextDecoder().decode(blobData.get(this)); }
    async arrayBuffer() { return blobData.get(this).slice().buffer; }
    slice(start = 0, end = this.size, type = '') {
        // TypedArray.slice applies the Blob relative index rules (including negatives).
        return new Blob([blobData.get(this).slice(start, end)], { type });
    }
    get [Symbol.toStringTag]() { return 'Blob'; }
};
w.Blob = globalThis.Blob;
URL.createObjectURL = blob => {
    if (!blobData.has(blob)) throw new TypeError('Object URL requires a Blob.');
    if (objectURLs.size >= 1024 || objectURLBytes + blob.size > 16 * 1024 * 1024) throw new RangeError('Extension object URL quota exceeded.');
    const url = `blob:https://extension.invalid/${__uuid()}`;
    objectURLs.set(url, blob); objectURLBytes += blob.size;
    __registerModule(url, new TextDecoder().decode(blobData.get(blob)));
    return url;
};
URL.revokeObjectURL = url => {
    const blob = objectURLs.get(String(url));
    if (blob) { objectURLs.delete(String(url)); objectURLBytes -= blob.size; }
    __revokeModule(String(url));
};
globalThis.__readObjectURL = url => {
    const blob = objectURLs.get(url);
    if (blob) return new TextDecoder().decode(blobData.get(blob));
    if (globalThis.__frameHTML !== undefined) return parent.__readObjectURL(url);
    throw new Error('Unknown or revoked extension object URL.');
};
const send = value => __send(JSON.stringify(value));
w.parent = { postMessage: value => send(value) };
globalThis.parent = w.parent;
globalThis.console = Object.fromEntries(['log', 'info', 'warn', 'error', 'debug'].map(name => [name, (...values) => {
    // Diagnostics are scoped to the selected extension; never sent to server logs.
    if (name === 'warn' || name === 'error') send({ type: 'diagnostic', message: values.map(value => value instanceof Error ? `${value.name}: ${value.message}\n${value.stack ?? ''}` : String(value)).join(' ').slice(0, 4096) });
}]));
w.crypto = { randomUUID: () => __uuid(), getRandomValues: array => { array.set(JSON.parse(__random(array.byteLength))); return array; } };
globalThis.crypto = w.crypto;
document.implementation = {
    createHTMLDocument: () => parseHTML('<!doctype html><html><head></head><body></body></html>').document,
};
Object.defineProperty(document, 'readyState', { get: () => 'complete' });

const timers = new Map();
let timerId = 0;
globalThis.setTimeout = (fn, delay = 0, ...args) => {
    if (typeof fn !== 'function') throw new TypeError('Timer requires a function.');
    if (timers.size >= 1024) throw new Error('Extension timer limit exceeded.');
    const id = ++timerId;
    timers.set(id, () => { timers.delete(id); fn(...args); }); __timer(id, Math.max(0, Math.min(2147483647, Number(delay) || 0)));
    return id;
};
globalThis.clearTimeout = id => { timers.delete(id); __clearTimer(id); };
globalThis.setInterval = (fn, delay = 0, ...args) => {
    const id = ++timerId;
    if (timers.size >= 1024) throw new Error('Extension timer limit exceeded.');
    timers.set(id, () => { fn(...args); if (timers.has(id)) __timer(id, Math.max(16, Number(delay) || 0)); });
    __timer(id, Math.max(16, Number(delay) || 0)); return id;
};
globalThis.clearInterval = clearTimeout;
globalThis.__fireTimer = id => {
    const callback = timers.get(id);
    // Intervals reinsert their own timer; timeout closures are removed after use.
    if (callback) callback();
};
const NativePromise = globalThis.Promise;
globalThis.queueMicrotask = fn => NativePromise.resolve().then(fn);
globalThis.requestAnimationFrame = fn => setTimeout(() => fn(Date.now()), 16);
globalThis.cancelAnimationFrame = clearTimeout;
for (const name of ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'requestAnimationFrame', 'cancelAnimationFrame', 'queueMicrotask']) w[name] = globalThis[name];

// Stable identity stays in the VM. Client events can address only published nodes.
const nodes = new Map();
const ids = new WeakMap();
let version = 0;
const identify = node => {
    let id = ids.get(node);
    if (!id) { id = String(__identity()); ids.set(node, id); }
    nodes.set(id, node); if (node.getAttribute('data-st-node') !== id) node.setAttribute('data-st-node', id); return id;
};
globalThis.__snapshot = () => {
    nodes.clear();
    // Walking elements directly avoids compiling a universal CSS selector on
    // every layout round-trip and snapshot of a large Vue settings tree.
    const pending = [document.documentElement];
    while (pending.length) {
        const node = pending.pop();
        identify(node);
        for (let child = node.lastElementChild; child; child = child.previousElementSibling) pending.push(child);
    }
    // jQuery and layout libraries temporarily attach measurement elements to
    // documentElement, outside body. They must be present during a sync query.
    const auxiliary = [...document.documentElement.children].filter(node => node !== document.head && node !== document.body);
    const inertHTML = (node, outer = false) => {
        if (!node.matches('script,iframe') && !node.querySelector('script,iframe')) return outer ? node.outerHTML : node.innerHTML;
        const copy = node.cloneNode(true);
        if (copy.matches('script')) return '';
        for (const script of copy.querySelectorAll('script')) script.remove();
        for (const frame of [...copy.querySelectorAll('iframe'), ...(copy.matches('iframe') ? [copy] : [])]) { frame.removeAttribute('src'); frame.removeAttribute('srcdoc'); }
        return outer ? copy.outerHTML : copy.innerHTML;
    };
    return { type: 'dom', version: ++version, documentId: ids.get(document.documentElement), bodyId: ids.get(document.body), html: inertHTML(document.body) + auxiliary.map(node => inertHTML(node, true)).join(''), css: [...document.head.querySelectorAll('style')].map(node => node.textContent).join('\n'), frames: [...frames].filter(([node, record]) => node.isConnected && record.window).map(([node, record]) => ({ node: identify(node), snapshot: record.window.__snapshot() })) };
};
const browser = (method, node, args = {}) => {
    const snapshot = __snapshot();
    return JSON.parse(__sync(JSON.stringify({ method, node: node ? identify(node) : null, args, documentId: snapshot.documentId, snapshot })));
};
const resizeObservers = new Map();
globalThis.ResizeObserver = class ResizeObserver {
    constructor(callback) {
        if (typeof callback !== 'function') throw new TypeError('ResizeObserver requires a callback.');
        this.id = __identity();
        this.callback = callback;
        this.targets = new Map();
    }
    observe(target, options = {}) {
        if (!(target instanceof w.Element)) throw new TypeError('ResizeObserver target must be an Element.');
        if (!resizeObservers.has(this.id) && resizeObservers.size >= 128) throw new RangeError('Extension resize observer limit exceeded.');
        if (!this.targets.has(identify(target)) && this.targets.size >= 1024) throw new RangeError('Extension resize target limit exceeded.');
        browser('observe-resize', target, { observer: this.id, box: options.box ?? 'content-box' });
        this.targets.set(identify(target), target);
        resizeObservers.set(this.id, this);
    }
    unobserve(target) {
        if (!this.targets.has(ids.get(target))) return;
        browser('unobserve-resize', target, { observer: this.id });
        this.targets.delete(ids.get(target));
        if (!this.targets.size) resizeObservers.delete(this.id);
    }
    disconnect() {
        if (!resizeObservers.has(this.id)) return;
        browser('disconnect-resize', null, { observer: this.id });
        this.targets.clear(); resizeObservers.delete(this.id);
    }
};
w.ResizeObserver = globalThis.ResizeObserver;
globalThis.__disposeFrame = () => {
    for (const observer of resizeObservers.values()) observer.disconnect();
};
const layout = node => browser('rect', node);
w.Element.prototype.getBoundingClientRect = function () { return layout(this); };
w.Element.prototype.getClientRects = function () { const rect = layout(this); return rect.width || rect.height ? [rect] : []; };
for (const [name, field] of Object.entries({ offsetWidth: 'width', offsetHeight: 'height', clientWidth: 'width', clientHeight: 'height', offsetTop: 'top', offsetLeft: 'left' })) {
    Object.defineProperty(w.HTMLElement.prototype, name, { configurable: true, get() { return layout(this)[field]; } });
}
globalThis.getComputedStyle = node => {
    const values = browser('computed-style', node);
    return new Proxy({ getPropertyValue: key => values[key] ?? '' }, { get: (target, key) => key in target ? target[key] : values[key] ?? '' });
};
w.getComputedStyle = getComputedStyle;
for (const name of ['focus', 'blur', 'scrollIntoView']) w.HTMLElement.prototype[name] = function () { browser(name, this); };
w.HTMLElement.prototype.showModal = function () { this.setAttribute('open', ''); };
w.HTMLElement.prototype.close = function () { this.removeAttribute('open'); this.dispatchEvent(new w.Event('close')); };
for (const name of ['alert', 'confirm', 'prompt']) globalThis[name] = w[name] = (...args) => browser(name, null, { values: args.map(String) });
globalThis.__receive = data => {
    if (data.type === 'resize') {
        const observer = resizeObservers.get(data.observer);
        if (!observer || !Array.isArray(data.entries) || data.entries.length > 1024) return;
        const entries = data.entries.flatMap(entry => {
            const target = observer.targets.get(entry.node);
            const rect = entry.contentRect;
            if (!target?.isConnected || !rect || ['x', 'y', 'width', 'height', 'top', 'right', 'bottom', 'left'].some(key => typeof rect[key] !== 'number' || !Number.isFinite(rect[key]))) return [];
            return [{ target, contentRect: { ...rect }, ...Object.fromEntries(['borderBoxSize', 'contentBoxSize', 'devicePixelContentBoxSize'].map(key => [key, Array.isArray(entry[key]) ? entry[key].slice(0, 1).map(size => ({ inlineSize: Number(size.inlineSize) || 0, blockSize: Number(size.blockSize) || 0 })) : []])) }];
        });
        if (entries.length) observer.callback(entries, observer);
        return;
    }
    if (data.type === 'event') {
        const node = nodes.get(data.node);
        if (!node?.isConnected || !['click', 'input', 'change', 'keydown', 'keyup', 'focus', 'blur', 'submit', 'pointerdown', 'pointerup'].includes(data.event)) return;
        if (typeof data.value === 'string' && data.value.length <= 1048576 && 'value' in node) {
            if (node.localName === 'select') {
                const options = [...node.querySelectorAll('option')];
                const selectedIndex = Number.isInteger(data.selectedIndex) ? data.selectedIndex : options.findIndex(option => option.value === data.value);
                options.forEach((option, index) => {
                    if (index === selectedIndex) option.setAttribute('selected', '');
                    else option.removeAttribute('selected');
                });
            } else {
                node.value = data.value;
            }
        }
        if (typeof data.checked === 'boolean') node.checked = data.checked;
        if (Number.isInteger(data.selectedIndex) && node.localName !== 'select') node.selectedIndex = data.selectedIndex;
        const event = new w.Event(data.event, { bubbles: true, cancelable: true });
        for (const key of ['key', 'code', 'button', 'buttons', 'clientX', 'clientY', 'ctrlKey', 'altKey', 'shiftKey', 'metaKey']) {
            if (['string', 'number', 'boolean'].includes(typeof data[key])) Object.defineProperty(event, key, { value: data[key] });
        }
        node.dispatchEvent(event);
        return;
    }
    const event = new w.Event('message');
    Object.defineProperties(event, { source: { value: w.parent }, data: { value: data } });
    w.dispatchEvent(event);
};
w.__extensionModuleSources = Object.create(null);
w.__extensionImport = url => import(url);
// Each virtual iframe gets its own QuickJS global and DOM. References shared
// with its parent stay entirely inside the same WASM runtime.
const frames = new Map();
const ensureFrame = node => {
    if (!node.isConnected) return null;
    const source = node.hasAttribute('srcdoc') ? node.getAttribute('srcdoc') : node.getAttribute('src') || 'about:blank';
    let record = frames.get(node);
    if (record?.source === source) return record.window;
    if (record?.window) __destroyFrame(record.window);
    record = { source, window: null }; frames.set(node, record);
    const html = node.hasAttribute('srcdoc') ? source : source === 'about:blank' ? '<html><head></head><body></body></html>' : __readObjectURL(source);
    record.window = __createFrame(node, html);
    return record.window;
};
Object.defineProperties(w.HTMLIFrameElement.prototype, {
    contentWindow: { configurable: true, get() { return ensureFrame(this); } },
    contentDocument: { configurable: true, get() { return ensureFrame(this)?.document ?? null; } },
    srcdoc: { configurable: true, get() { return this.getAttribute('srcdoc') ?? ''; }, set(value) { this.setAttribute('srcdoc', String(value)); } },
});
globalThis.__syncFrames = () => {
    for (const [node, record] of frames) if (!node.isConnected) {
        if (record.window) __destroyFrame(record.window);
        frames.delete(node);
    }
    for (const node of document.querySelectorAll('iframe')) ensureFrame(node);
};
globalThis.__frameScripts = () => JSON.stringify([...document.querySelectorAll('script')].map(node => ({
    type: node.getAttribute('type') ?? '', src: node.getAttribute('src'), text: node.textContent,
})).filter(script => ['', 'module', 'text/javascript', 'application/javascript'].includes(script.type)));
// No browser or Node networking. Privileged operations go through named host adapters.
globalThis.fetch = () => Promise.reject(new Error('Use the extension host resource APIs for server access.'));
globalThis.XMLHttpRequest = class XMLHttpRequest { constructor() { throw new Error('Raw extension networking is unavailable.'); } };
globalThis.WebSocket = class WebSocket { constructor() { throw new Error('Raw extension sockets are unavailable.'); } };
