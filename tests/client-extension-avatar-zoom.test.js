import fs from 'node:fs';
import ts from 'typescript';
import { parseHTML } from 'linkedom';
import jquery from 'jquery';
import { describe, expect, jest, test } from '@jest/globals';

const source = fs.readFileSync(new URL('../src/headless/extension-runtime/avatar-zoom.ts', import.meta.url), 'utf8');
const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2017 } });
const exports = {};
new Function('exports', outputText)(exports);
// Exercise the same closed-over-dependency-free representation used by the browser bootstrap.
const install = new Function(`return (${exports.installBrowserAvatarZoom.toString()});`)();
const inline = (file, bytes = 'YXBwcm92ZWQ=') => `data:image/png;base64,${bytes}#file=${encodeURIComponent(file)}`;

function fixture(options = {}) {
    const { window, document } = parseHTML('<html><head></head><body><div class="zoomed_avatar" id="unrelated"></div></body></html>');
    window.location = { href: 'https://display.invalid/' };
    document.implementation = { createHTMLDocument: () => parseHTML('<html><head></head><body></body></html>').document };
    window.jQuery = window.$ = jquery(window);
    window.innerWidth = 800; window.innerHeight = 600; window.scrollX = 0; window.scrollY = 0;
    const boxes = new WeakMap();
    window.HTMLElement.prototype.getBoundingClientRect = function () {
        const defaults = boxes.get(this) || { left: 25, top: 35, width: 160, height: 240 };
        const values = Object.fromEntries(['left', 'top', 'width', 'height'].map(key => [key, Number.isFinite(parseFloat(this.style[key])) ? parseFloat(this.style[key]) : defaults[key]]));
        return { ...values, right: values.left + values.width, bottom: values.top + values.height, x: values.left, y: values.top };
    };
    window.getComputedStyle = element => {
        const rect = element.getBoundingClientRect();
        return { top: `${rect.top}px`, left: `${rect.left}px`, width: `${rect.width}px`, height: `${rect.height}px`, right: element.style.right || 'auto', bottom: element.style.bottom || 'auto' };
    };
    const catalog = new Map([
        ['characters/Ada.png', inline('Ada.png')], ['characters/Bea.png', inline('Bea.png')],
        ['characters/Sp ace"].png', inline('Sp ace"].png')], ['User Avatars/Reader.png', inline('Reader.png', 'cGVyc29uYQ==')],
    ]);
    window.__extensionAvatarUrl = jest.fn(value => {
        if (/^(?:data:|blob:|https?:)/.test(value)) return value;
        const key = decodeURIComponent(value.replace(/^\//, ''));
        if (catalog.has(key)) return catalog.get(key);
        if (key === 'img/five.png') return 'data:image/png;base64,c3lzdGVt';
        throw Error('Pixels not approved');
    });
    window.__extensionThumbnailUrl = jest.fn((type, file) => {
        const key = `${type === 'persona' ? 'User Avatars' : 'characters'}/${file}`;
        if (!catalog.has(key)) throw Error('Pixels not approved');
        return catalog.get(key);
    });
    let active = true;
    const settings = { revision: 'revision-1', movingUI: false, movingUIState: {}, zoomed_avatar_magnification: false, ...options.settings };
    const host = {
        getSettings: () => settings,
        getCharacters: () => [{ avatar: 'Ada.png' }, { avatar: 'Bea.png' }, { avatar: 'Sp ace"].png' }],
        isPersona: file => file === 'Reader.png',
        getUserAvatar: jest.fn(file => `User Avatars/${file}`),
        isMobile: () => options.mobile === true,
        assertActive: () => { if (!active) throw Error('Owner retired'); },
        saveGeometry: jest.fn(options.saveGeometry || (async () => {})),
        diagnostic: jest.fn(),
        eventSource: { emit: jest.fn() },
    };
    const documentListeners = jest.spyOn(document, 'addEventListener');
    const removeDocumentListener = jest.spyOn(document, 'removeEventListener');
    const api = install(window, host);
    const event = (element, type, values = {}) => {
        const event = new window.Event(type, { bubbles: true, cancelable: true });
        Object.assign(event, values); element.dispatchEvent(event); return event;
    };
    const message = (url, attributes = { is_user: 'false' }) => {
        const row = document.createElement('div'); row.className = 'mes';
        for (const [key, value] of Object.entries(attributes)) row.setAttribute(key, value);
        row.innerHTML = '<div class="avatar"><img></div><div class="mes_text">Retained content</div>';
        row.querySelector('img').setAttribute('src', url); document.body.append(row);
        return { row, image: row.querySelector('img'), click() { event(row.querySelector('img'), 'click'); } };
    };
    return { window, document, host, settings, api, event, message, boxes, documentListeners, removeDocumentListener,
        zooms: () => [...document.querySelectorAll('[data-extension-avatar-zoom]')],
        retire() { active = false; },
    };
}
async function flush() { for (let i = 0; i < 6; i++) await Promise.resolve(); }

// Linkedom supplies explicit deterministic layout above. These tests exercise real
// delegated events, attached popup nodes, observers and the browser's resize style path.
describe('approved source avatar zoom', () => {
    test.each([
        ['character thumbnail', '/thumbnail?type=avatar&file=Ada.png', { is_user: 'false' }, inline('Ada.png')],
        ['native inline fragment', inline('Ada.png'), { is_user: 'false' }, inline('Ada.png')],
        ['stock character override', '/img/five.png', { is_user: 'false' }, 'data:image/png;base64,c3lzdGVt'],
        ['user Persona', '/thumbnail?type=persona&file=Reader.png', { is_user: 'true' }, inline('Reader.png', 'cGVyc29uYQ==')],
        ['unknown system', '/img/five.png', { is_user: 'false', is_system: 'true' }, 'data:image/png;base64,c3lzdGVt'],
        ['system character', '/thumbnail?type=avatar&file=Ada.png', { is_user: 'false', is_system: 'true' }, inline('Ada.png')],
        ['forced user URL', 'https://pixels.invalid/forced.png', { is_user: 'true', force_avatar: 'true' }, 'https://pixels.invalid/forced.png'],
        ['forced character inline', 'data:image/png;base64,Zm9yY2Vk#file=custom.png', { is_user: 'false', force_avatar: 'true' }, 'data:image/png;base64,Zm9yY2Vk#file=custom.png'],
    ])('selects source pixels for %s without native requests', (_name, url, attributes, expected) => {
        const f = fixture();
        try {
            const row = f.message(url, attributes); row.click();
            expect(f.host.diagnostic).not.toHaveBeenCalled();
            const zoom = f.zooms()[0], image = zoom.querySelector('img');
            expect(image.getAttribute('src')).toBe(expected);
            expect(image.getAttribute('data-izoomify-url')).toBe(expected);
            expect(image.getAttribute('data-izoomify-magnify')).toBe('1.8');
            expect(image.getAttribute('data-izoomify-duration')).toBe('300');
            expect(zoom.querySelector('.drag-grabber').id).toBe(`${zoom.id}header`);
            expect(zoom.querySelector('.dragClose').id).toBe('closeZoom');
            expect(f.event(image, 'dragstart').defaultPrevented).toBe(true);
            expect(row.row.querySelector('.mes_text').textContent).toBe('Retained content');
            expect(f.host.saveGeometry).not.toHaveBeenCalled();
        } finally { f.api.dispose(); }
    });

    test('compares source raw identities without interpolating spaces or quotes into selectors', () => {
        const f = fixture();
        try {
            // Identity deliberately follows source's last '=' and first .png replacement,
            // not URL normalization or the decoded filename used for character lookup.
            const file = 'Sp ace"].png', raw = `Sp ace"].png`;
            const row = f.message(`/thumbnail?type=avatar&file=${raw}`); row.click();
            expect(f.zooms()[0].getAttribute('forChar')).toBe('Sp ace"]');
            expect(f.zooms()[0].id).toBe('zoomFor_Sp ace"]');
            expect(f.zooms()[0].querySelector('img').getAttribute('src')).toBe(inline(file));
            row.click(); expect(f.zooms()).toEqual([]);
            const encoded = f.message(inline(file)); encoded.click();
            expect(f.zooms()[0].getAttribute('forChar')).toBe(encodeURIComponent(file).replace('.png', ''));
            encoded.click(); expect(f.zooms()).toEqual([]);
        } finally { f.api.dispose(); }
    });

    test('keeps last-equals and first-extension source identity semantics', () => {
        const f = fixture();
        try {
            f.message('data:image/png;base64,YQ==#file=first.png.png=tail.png', { is_user: 'true' }).click();
            expect(f.zooms()[0].getAttribute('forChar')).toBe('tail');
            f.api.clear();
            f.message('data:image/png;base64,YQ==#file=first.png.png', { is_user: 'true' }).click();
            expect(f.zooms()[0].getAttribute('forChar')).toBe('first.png');
        } finally { f.api.dispose(); }
    });

    test.each([false, true])('toggles the same avatar and replaces others only when movingUI=%s', movingUI => {
        const f = fixture({ settings: { movingUI } });
        try {
            const first = f.message(inline('Ada.png')), second = f.message(inline('Bea.png'));
            first.click(); const firstZoom = f.zooms()[0]; second.click();
            expect(firstZoom.isConnected).toBe(movingUI);
            expect(f.zooms().map(zoom => zoom.getAttribute('forChar'))).toEqual(movingUI ? ['Ada', 'Bea'] : ['Bea']);
            second.click(); expect(f.zooms().map(zoom => zoom.getAttribute('forChar'))).toEqual(movingUI ? ['Ada'] : []);
            const compatibility = f.document.createElement('div'); compatibility.className = 'zoomed_avatar'; compatibility.setAttribute('forchar', 'compat'); f.document.body.append(compatibility);
            f.api.clear();
            expect(compatibility.isConnected).toBe(false); expect(f.zooms()).toEqual([]);
            expect(f.document.getElementById('unrelated')).not.toBeNull();
        } finally { f.api.dispose(); }
    });

    test.each([[true, false, true], [false, false, false], [true, true, false]])('loads saved geometry only for desktop movingUI (%s/%s)', (movingUI, mobile, applies) => {
        const f = fixture({ mobile, settings: { movingUI, movingUIState: { zoomFor_Ada: { top: 70, left: '90px', right: 'auto', bottom: 'auto', width: 220, height: 330, margin: 'unset', color: 'red' } } } });
        try {
            f.message(inline('Ada.png')).click(); const zoom = f.zooms()[0];
            expect(zoom.style.top || '').toBe(applies ? '70px' : '');
            expect(zoom.style.width || '').toBe(applies ? '220px' : '');
            expect(zoom.style.color || '').toBe('');
            expect(zoom.getAttribute('data-moving-ui')).toBe(String(applies));
            expect(f.host.saveGeometry).not.toHaveBeenCalled();
        } finally { f.api.dispose(); }
    });

    test('drags only the grabber, clamps the viewport and persists a final source geometry once', async () => {
        const f = fixture({ settings: { movingUI: true } });
        try {
            f.message(inline('Ada.png')).click(); const zoom = f.zooms()[0];
            f.event(zoom.querySelector('img'), 'mousedown', { button: 0, clientX: 40, clientY: 40 });
            f.event(f.document, 'mousemove', { clientX: 700, clientY: 500 });
            expect(zoom.style.left || '').toBe('');
            f.event(zoom.querySelector('.drag-grabber'), 'mousedown', { button: 0, clientX: 40, clientY: 40 });
            f.event(f.document, 'mousemove', { clientX: -900, clientY: -900 });
            expect(zoom.style.left).toBe('0px'); expect(zoom.style.top).toBe('0px');
            f.event(f.document, 'mousemove', { clientX: 4000, clientY: 4000 });
            expect(zoom.style.left).toBe('639px'); expect(zoom.style.top).toBe('359px');
            expect(zoom.getAttribute('data-dragged')).toBe('true');
            f.event(f.document, 'mouseup'); await flush();
            expect(zoom.getAttribute('data-dragged')).toBe('false');
            expect(f.host.saveGeometry.mock.calls).toEqual([['zoomFor_Ada', { top: 359, left: 639, right: 'auto', bottom: 'auto', margin: 'unset' }]]);
            expect(f.host.eventSource.emit).not.toHaveBeenCalled();
            f.event(f.document, 'mousemove', { clientX: 0, clientY: 0 }); expect(zoom.style.left).toBe('639px');
        } finally { f.api.dispose(); }
    });

    test('observes actual CSS resizing, retains image aspect ratio and bounds, and emits resizeUI', async () => {
        const f = fixture({ settings: { movingUI: true } });
        try {
            f.message(inline('Ada.png')).click(); const zoom = f.zooms()[0];
            f.event(zoom, 'mousedown', { button: 0, clientX: 184, clientY: 274 });
            // Linkedom's CSSStyleDeclaration writes do not notify MutationObserver;
            // native browser CSS resize produces this style attribute mutation.
            zoom.setAttribute('style', 'width:700px;height:400px'); await flush();
            expect(parseFloat(zoom.style.width)).toBeCloseTo(376);
            expect(zoom.style.height).toBe('564px');
            expect(f.host.eventSource.emit).toHaveBeenCalledWith('resizeUI', 'zoomFor_Ada');
            f.event(f.document, 'mouseup'); await flush();
            expect(f.host.saveGeometry).toHaveBeenCalledTimes(1);
            expect(f.host.saveGeometry.mock.calls[0]).toEqual(['zoomFor_Ada', { top: 35, left: 25, right: 'auto', bottom: 'auto', margin: 'unset', width: 376, height: 564 }]);
            const count = f.host.eventSource.emit.mock.calls.length;
            zoom.setAttribute('style', 'width:200px'); await flush(); expect(f.host.eventSource.emit).toHaveBeenCalledTimes(count);
        } finally { f.api.dispose(); }
    });

    test.each([false, true])('does not start moving gestures when disabled or mobile (%s)', mobile => {
        const f = fixture({ mobile, settings: { movingUI: mobile } });
        try {
            f.message(inline('Ada.png')).click(); const zoom = f.zooms()[0];
            f.event(zoom.querySelector('.drag-grabber'), 'mousedown', { button: 0, clientX: 40, clientY: 40 });
            f.event(f.document, 'mousemove', { clientX: 99, clientY: 99 }); f.event(f.document, 'mouseup');
            expect(zoom.style.top || '').toBe(''); expect(f.host.saveGeometry).not.toHaveBeenCalled();
        } finally { f.api.dispose(); }
    });

    test('ports source magnification mouse/touch/reset/destroy lifecycle', () => {
        const f = fixture({ settings: { zoomed_avatar_magnification: true } });
        try {
            f.message(inline('Ada.png')).click(); const zoom = f.zooms()[0], container = zoom.querySelector('.zoomed_avatar_container'), image = zoom.querySelector('img');
            expect(container.classList.contains('izoomify-in')).toBe(true);
            expect(image.style.transitionDuration).toBe('300ms');
            f.event(container, 'mouseover', { pageX: 105, pageY: 155 });
            expect(image.style.transform).toBe('scale(1.8)'); expect(image.style.transformOrigin).toBe('80px 120px 0px');
            f.event(container, 'mousemove', { pageX: 125, pageY: 175 }); expect(image.style.transformOrigin).toBe('100px 140px 0px');
            f.event(container, 'mouseleave'); expect(image.style.transform).toBe('scale(1)'); expect(image.style.transformOrigin).toBe('center top 0px');
            expect(f.event(container, 'touchstart', { touches: [{ clientX: 65, clientY: 95 }] }).defaultPrevented).toBe(true);
            expect(image.style.transformOrigin).toBe('40px 60px 0px');
            f.event(container, 'touchmove', { touches: [{ clientX: 75, clientY: 105 }] }); expect(image.style.transformOrigin).toBe('50px 70px 0px');
            f.event(container, 'touchend', { touches: [] }); expect(image.style.transform).toBe('scale(1)');
            f.event(container, 'touchstart', { touches: [{ clientX: 65, clientY: 95 }] });
            f.event(container, 'touchcancel', { touches: [] }); expect(image.style.transform).toBe('scale(1)');
            f.window.$(container).trigger('izoomify.destroy');
            expect(container.classList.contains('izoomify-in')).toBe(false);
            f.event(container, 'mouseover', { pageX: 200, pageY: 200 }); expect(image.style.transform).toBe('scale(1)');
            expect(image.getAttribute('src')).toBe(inline('Ada.png')); expect(f.host.saveGeometry).not.toHaveBeenCalled();
        } finally { f.api.dispose(); }
    });

    test.each(['click', 'touchend', 'Enter', ' ', 'Escape'])('closes through %s and removes active document handlers', async method => {
        const f = fixture({ settings: { movingUI: true, zoomed_avatar_magnification: true } });
        try {
            f.message(inline('Ada.png')).click(); const zoom = f.zooms()[0];
            f.event(zoom.querySelector('.drag-grabber'), 'mousedown', { button: 0, clientX: 40, clientY: 40 });
            const close = zoom.querySelector('.dragClose');
            if (method === 'click' || method === 'touchend') f.event(close, method);
            else f.event(close, 'keydown', { key: method });
            expect(zoom.isConnected).toBe(false);
            f.event(f.document, 'mousemove', { clientX: 200, clientY: 200 }); f.event(f.document, 'mouseup'); await flush();
            expect(f.host.saveGeometry).not.toHaveBeenCalled();
            expect(f.removeDocumentListener.mock.calls.some(([type]) => type === 'mousemove')).toBe(true);
            const image = zoom.querySelector('img'); f.event(zoom.querySelector('.zoomed_avatar_container'), 'mouseover', { pageX: 100, pageY: 100 });
            expect(image.style.transform).toBe('scale(1)');
        } finally { f.api.dispose(); }
    });

    test('cleans gestures after source Persona externally removes a bound popup', async () => {
        const f = fixture({ settings: { movingUI: true } });
        try {
            f.message(inline('Ada.png')).click(); const zoom = f.zooms()[0];
            f.event(zoom.querySelector('.drag-grabber'), 'mousedown', { button: 0, clientX: 40, clientY: 40 });
            zoom.remove(); await flush();
            f.event(f.document, 'mouseup'); expect(f.host.saveGeometry).not.toHaveBeenCalled();
        } finally { f.api.dispose(); }
    });

    test('rejects unapproved pixels without issuing requests, saving or retrying', () => {
        const f = fixture();
        try {
            f.message('/thumbnail?type=avatar&file=Unapproved.png').click();
            expect(f.zooms()).toEqual([]); expect(f.host.diagnostic.mock.calls[0][0].message).toBe('Pixels not approved');
            expect(f.host.saveGeometry).not.toHaveBeenCalled();
        } finally { f.api.dispose(); }
    });

    test('rejects retained callbacks and clear after retirement, while disposal cannot remove successor UI', async () => {
        const f = fixture({ settings: { movingUI: true } });
        f.message(inline('Ada.png')).click(); const zoom = f.zooms()[0];
        f.event(zoom.querySelector('.drag-grabber'), 'mousedown', { button: 0, clientX: 40, clientY: 40 });
        const retainedMove = f.documentListeners.mock.calls.find(([type]) => type === 'mousemove')[1];
        const retainedClick = f.documentListeners.mock.calls.find(([type]) => type === 'click')[1];
        const before = zoom.getAttribute('style'); f.retire();
        retainedMove({ preventDefault() {}, clientX: 500, clientY: 500 });
        retainedClick({ target: f.document.querySelector('.avatar img') });
        expect(() => f.api.clear()).toThrow('Owner retired');
        expect(zoom.getAttribute('style')).toBe(before); expect(f.host.saveGeometry).not.toHaveBeenCalled();
        const successor = f.document.createElement('div'); successor.className = 'zoomed_avatar'; successor.setAttribute('forChar', 'Ada'); successor.id = zoom.id; f.document.body.append(successor);
        f.api.dispose(); f.api.dispose(); await flush();
        expect(successor.isConnected).toBe(true); expect(f.document.getElementById('unrelated')).not.toBeNull();
        expect(zoom.isConnected).toBe(false); expect(f.document.querySelector('style')).toBeNull();
        retainedMove({ preventDefault() {}, clientX: 600, clientY: 600 }); expect(f.host.saveGeometry).not.toHaveBeenCalled();
    });

    test('fences an in-flight geometry completion and reports write rejection without retries', async () => {
        let settle;
        const f = fixture({ settings: { movingUI: true }, saveGeometry: () => new Promise(resolve => { settle = resolve; }) });
        try {
            f.message(inline('Ada.png')).click(); const zoom = f.zooms()[0];
            f.event(zoom.querySelector('.drag-grabber'), 'mousedown', { button: 0, clientX: 40, clientY: 40 });
            f.event(f.document, 'mousemove', { clientX: 80, clientY: 90 }); f.event(f.document, 'mouseup');
            f.retire(); const before = zoom.getAttribute('style'); settle(); await flush();
            expect(f.host.diagnostic.mock.calls.some(([error]) => error.message === 'Owner retired')).toBe(true);
            expect(f.host.saveGeometry).toHaveBeenCalledTimes(1); expect(zoom.getAttribute('style')).toBe(before);
        } finally { f.api.dispose(); }
        const denied = fixture({ settings: { movingUI: true }, saveGeometry: async () => { throw Error('Geometry approval denied'); } });
        try {
            denied.message(inline('Ada.png')).click(); const zoom = denied.zooms()[0];
            denied.event(zoom.querySelector('.drag-grabber'), 'mousedown', { button: 0, clientX: 40, clientY: 40 }); denied.event(denied.document, 'mouseup'); await flush();
            expect(denied.host.saveGeometry).toHaveBeenCalledTimes(1);
            expect(denied.host.diagnostic.mock.calls.some(([error]) => error.message === 'Geometry approval denied')).toBe(true);
        } finally { denied.api.dispose(); }
    });
});
