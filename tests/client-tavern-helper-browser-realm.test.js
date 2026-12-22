import fs from 'node:fs';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';

const source = fs.readFileSync(new URL('../client/lib/tavern-helper-browser-realm.ts', import.meta.url), 'utf8');
const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } });
const implementation = {};
new Function('exports', outputText)(implementation);
const { createBrowserExecutionRealm } = implementation;
let realms;

function fixture(options = {}) {
    const listeners = new Map();
    const ownerWindow = {
        crypto: { getRandomValues(bytes) { bytes.fill(1); return bytes; } },
        addEventListener(type, listener) {
            const callbacks = listeners.get(type) ?? new Set();
            callbacks.add(listener);
            listeners.set(type, callbacks);
        },
        removeEventListener(type, listener) { listeners.get(type)?.delete(listener); },
        emit(type, event = {}) { for (const listener of listeners.get(type) ?? []) listener(event); },
    };
    const childWindow = { postMessage: jest.fn() };
    const attributes = new Map();
    const iframe = {
        className: '',
        referrerPolicy: '',
        src: '',
        contentWindow: childWindow,
        setAttribute: jest.fn((name, value) => attributes.set(name, value)),
        remove: jest.fn(),
    };
    const ownerDocument = { defaultView: ownerWindow, createElement: jest.fn(() => iframe) };
    const container = { ownerDocument, appendChild: jest.fn() };
    const onMessage = jest.fn();
    const document = '<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="script-src \'nonce-0123456789abcdef0123456789abcdef\' blob:"></head><body><script nonce="0123456789abcdef0123456789abcdef"></script><p>🍵</p></body></html>';
    const onFailure = jest.fn();
    const realm = createBrowserExecutionRealm({
        container,
        document,
        channel: 'owner-channel',
        onMessage,
        onFailure,
        leaseExpiresAt: Date.now() + 10_000,
        ...options,
    });
    realms.push(realm);
    return { realm, ownerWindow, childWindow, iframe, attributes, container, onMessage, onFailure };
}

beforeEach(() => { jest.useFakeTimers({ now: 1000 }); realms = []; });
afterEach(() => { for (const realm of realms) realm.dispose(); jest.useRealTimers(); });

describe('real browser extension realm lifecycle', () => {
    test('creates one opaque data document with the narrow sandbox and binds messages to its window and channel', () => {
        const f = fixture();
        expect(f.iframe.className).toBe('extension-ui-frame');
        expect(f.attributes.get('sandbox')).toBe('allow-scripts allow-same-origin');
        expect(f.iframe.referrerPolicy).toBe('no-referrer');
        expect(f.iframe.src.startsWith('data:text/html;charset=utf-8;base64,')).toBe(true);
        const outerHtml = Buffer.from(f.iframe.src.split(',')[1], 'base64').toString('utf8');
        expect(outerHtml).toContain("connect-src 'none'");
        expect(outerHtml).toContain('img-src data: blob:');
        expect(outerHtml).toContain('font-src data: blob:');
        expect(outerHtml).toContain("media-src 'none'");
        expect(outerHtml).toContain("worker-src 'none'");
        expect(outerHtml).toContain("form-action 'none'");
        expect(outerHtml).toContain('frame-src data: blob:');
        expect(f.container.appendChild).toHaveBeenCalledTimes(1);

        expect(f.realm.send({ type: 'provider-status', channel: 'forged-channel', value: 1 })).toBe(true);
        expect(f.childWindow.postMessage).toHaveBeenCalledWith({ type: 'provider-status', channel: 'owner-channel', value: 1 }, '*');
        f.ownerWindow.emit('message', { source: {}, data: { channel: 'owner-channel', type: 'diagnostic' } });
        f.ownerWindow.emit('message', { source: f.childWindow, data: { channel: 'other-channel', type: 'ready' } });
        f.ownerWindow.emit('message', { source: f.childWindow, data: { channel: 'owner-channel', type: 'ready' } });
        f.ownerWindow.emit('message', { source: f.childWindow, data: { channel: 'owner-channel', type: 'ready' } });
        f.ownerWindow.emit('message', { source: f.childWindow, data: { channel: 'owner-channel', type: 'diagnostic' } });
        expect(f.onMessage.mock.calls.map(([message]) => message.type)).toEqual(['ready', 'diagnostic']);
        expect(f.onFailure).not.toHaveBeenCalled();

        f.realm.dispose();
        f.realm.dispose();
        f.ownerWindow.emit('message', { source: f.childWindow, data: { channel: 'owner-channel', type: 'ready' } });
        expect(f.iframe.remove).toHaveBeenCalledTimes(1);
        expect(f.realm.isDisposed).toBe(true);
        expect(f.realm.send({ type: 'save' })).toBe(false);
        expect(f.onMessage).toHaveBeenCalledTimes(2);
    });

    test.each(['', ' blob: data:'])('preserves explicitly approved network resources while containing frame navigation (%s)', schemes => {
        const document = `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="script-src 'nonce-0123456789abcdef0123456789abcdef' blob: http: https:; connect-src http: https: ws: wss:${schemes};"></head><body></body></html>`;
        const f = fixture({ document });
        const shell = Buffer.from(f.iframe.src.split(',')[1], 'base64').toString('utf8');
        expect(shell).toContain('connect-src http: https: ws: wss: blob: data:');
        expect(shell).toContain('blob: http: https:');
        expect(shell).toContain('frame-src data: blob:;');
        expect(shell).toContain("form-action 'none'");
        expect(f.attributes.get('sandbox')).toBe('allow-scripts allow-same-origin');
    });
    test('only an explicit device download grant relaxes the download sandbox', () => {
        expect(fixture({ downloadsEnabled: true }).attributes.get('sandbox')).toBe('allow-scripts allow-same-origin allow-downloads');
        expect(fixture({ downloadsEnabled: false }).attributes.get('sandbox')).toBe('allow-scripts allow-same-origin');
        const document = '<!doctype html><meta http-equiv="Content-Security-Policy" content="script-src \'nonce-0123456789abcdef0123456789abcdef\' blob:"><script>window.downloadsEnabled=true</script>';
        expect(fixture({ document }).attributes.get('sandbox')).toBe('allow-scripts allow-same-origin');
    });

    test('binds network-approved relative resources to the captured server origin without exposing an API capability or changing opaque navigation', () => {
        const document = '<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="script-src \'nonce-0123456789abcdef0123456789abcdef\' blob: http: https:; connect-src http: https: ws: wss:; base-uri \'none\'"></head><body></body></html>';
        const f = fixture({ document, resourceBaseUrl: 'http://127.0.0.1:8910/ignored/path' });
        const shell = Buffer.from(f.iframe.src.split(',')[1], 'base64').toString('utf8');
        expect(shell).toContain('base-uri http://127.0.0.1:8910');
        expect(shell).toContain('frame-src data: blob:');
        f.ownerWindow.emit('message', { source: f.childWindow, data: { channel: 'owner-channel', type: 'bootstrap-ready' } });
        const source = f.childWindow.postMessage.mock.calls[0][0].document;
        expect(source).toContain('<base href="http://127.0.0.1:8910/">');
        expect(source).not.toContain('/ignored/path');
        expect(source).not.toContain("base-uri 'none'");
        expect(f.iframe.src.startsWith('data:')).toBe(true);
    });

    test('a resource base never opens network or base URLs without approved networking', () => {
        const f = fixture({ resourceBaseUrl: 'https://media.example.test' });
        const shell = Buffer.from(f.iframe.src.split(',')[1], 'base64').toString('utf8');
        expect(shell).toContain("base-uri 'none'"); expect(shell).toContain("media-src 'none'");
        f.ownerWindow.emit('message', { source: f.childWindow, data: { channel: 'owner-channel', type: 'bootstrap-ready' } });
        expect(f.childWindow.postMessage.mock.calls[0][0].document).not.toContain('<base');
    });

    test.each(['javascript:alert(1)', 'data:text/html,test', 'file:///private', 'http://reader:secret@127.0.0.1', 'https://media.test/?cap=private', 'https://media.test/#private', 'https://media.test/\\\\evil', 'https://media.test/\n'])('rejects unsafe captured resource bases before creating a realm: %j', resourceBaseUrl => {
        expect(() => fixture({ resourceBaseUrl })).toThrow();
    });

    test('transfers a large approved document only once after a window-bound bootstrap handshake', () => {
        const document = '<!doctype html><meta http-equiv="Content-Security-Policy" content="script-src \'nonce-0123456789abcdef0123456789abcdef\' blob:"><p>🍵' + 'x'.repeat(3 * 1024 * 1024) + '</p>';
        const f = fixture({ document });
        expect(f.iframe.src.length).toBeLessThan(64 * 1024);
        const ready = { channel: 'owner-channel', type: 'bootstrap-ready' };
        f.ownerWindow.emit('message', { source: {}, data: ready });
        f.ownerWindow.emit('message', { source: f.childWindow, data: { ...ready, channel: 'other-channel' } });
        expect(f.childWindow.postMessage).not.toHaveBeenCalled();
        f.ownerWindow.emit('message', { source: f.childWindow, data: ready });
        f.ownerWindow.emit('message', { source: f.childWindow, data: ready });
        expect(f.childWindow.postMessage).toHaveBeenCalledTimes(1);
        expect(f.childWindow.postMessage).toHaveBeenCalledWith({ channel: 'owner-channel', type: 'bootstrap-document', document }, '*');
        expect(f.onMessage).not.toHaveBeenCalled();
        f.realm.dispose();
        f.ownerWindow.emit('message', { source: f.childWindow, data: ready });
        expect(f.childWindow.postMessage).toHaveBeenCalledTimes(1);
    });

    test('runs the shell relay with exact source, channel, and message-type binding', () => {
        const f = fixture();
        const shellHtml = Buffer.from(f.iframe.src.split(',')[1], 'base64').toString('utf8');
        const shellScript = shellHtml.match(/<script nonce="[a-f0-9]+">([\s\S]*?)<\/script>/)[1];
        const listeners = new Map();
        const embedding = { postMessage: jest.fn() };
        const innerWindow = { postMessage: jest.fn() };
        const inner = { setAttribute: jest.fn(), contentWindow: innerWindow };
        const shellWindow = { parent: embedding, addEventListener: (type, listener) => listeners.set(type, listener) };
        const shellDocument = { createElement: jest.fn(() => inner), body: { append: jest.fn() } };
        new Function('window', 'document', shellScript)(shellWindow, shellDocument);
        const receive = listeners.get('message');
        const inbound = { channel: 'owner-channel', type: 'result', id: 'one', value: 3 };
        receive({ source: {}, data: inbound });
        receive({ source: embedding, data: { ...inbound, channel: 'other-channel' } });
        receive({ source: embedding, data: { ...inbound, type: 'fetch' } });
        expect(innerWindow.postMessage).not.toHaveBeenCalled();
        receive({ source: embedding, data: inbound });
        expect(innerWindow.postMessage).toHaveBeenCalledWith(inbound, '*');
        const outbound = { channel: 'owner-channel', type: 'resource', id: 'one', action: 'settings' };
        receive({ source: {}, data: outbound });
        receive({ source: innerWindow, data: { ...outbound, channel: 'other-channel' } });
        receive({ source: innerWindow, data: { ...outbound, type: 'fetch' } });
        expect(embedding.postMessage).not.toHaveBeenCalled();
        receive({ source: innerWindow, data: outbound });
        expect(embedding.postMessage).toHaveBeenCalledWith(outbound, '*');
        const bootstrap = { channel: 'owner-channel', type: 'bootstrap-document', document: '<p>approved</p>' };
        receive({ source: innerWindow, data: bootstrap });
        expect(innerWindow.postMessage).toHaveBeenCalledTimes(1);
        receive({ source: embedding, data: bootstrap });
        receive({ source: embedding, data: bootstrap });
        expect(innerWindow.postMessage).toHaveBeenCalledTimes(2);
        expect(innerWindow.postMessage).toHaveBeenLastCalledWith(bootstrap, '*');
        expect(shellDocument.body.append).toHaveBeenCalledWith(inner);
    });

    test('serializes hostile channel text as data rather than additional shell markup', () => {
        const channel = '</script><img id="breakout"><script>globalThis.breakout = true';
        const f = fixture({ channel });
        const shellHtml = Buffer.from(f.iframe.src.split(',')[1], 'base64').toString('utf8');
        const scripts = [...shellHtml.matchAll(/<script nonce="[a-f0-9]+">([\s\S]*?)<\/script>/g)];
        expect(scripts).toHaveLength(1);
        const listeners = new Map();
        const innerWindow = { postMessage: jest.fn() };
        const embedding = {};
        const inner = { setAttribute: jest.fn(), contentWindow: innerWindow };
        const shellWindow = { parent: embedding, addEventListener: (type, listener) => listeners.set(type, listener) };
        const shellDocument = { createElement: jest.fn(() => inner), body: { append: jest.fn() } };
        new Function('window', 'document', scripts[0][1])(shellWindow, shellDocument);
        const message = { channel, type: 'result' };
        listeners.get('message')({ source: embedding, data: message });
        expect(innerWindow.postMessage).toHaveBeenCalledWith(message, '*');
        expect(shellHtml).not.toContain('<img id="breakout">');
    });

    test('renews only a live lease and terminally disposes at the renewed expiry', async () => {
        const f = fixture({ leaseExpiresAt: 1100 });
        expect(f.realm.renewLease(1200)).toBe(true);
        await jest.advanceTimersByTimeAsync(199);
        expect(f.realm.isDisposed).toBe(false);
        await jest.advanceTimersByTimeAsync(1);
        expect(f.realm.isDisposed).toBe(true);
        expect(f.iframe.remove).toHaveBeenCalledTimes(1);
        expect(f.onFailure).toHaveBeenCalledTimes(1);
        expect(f.onFailure.mock.calls[0][0].message).toContain('lease expired');
        expect(f.realm.renewLease(5000)).toBe(false);
        expect(f.container.appendChild).toHaveBeenCalledTimes(1);
    });

    test('cannot renew after wall-clock lease expiry when the timeout has not run yet', () => {
        const f = fixture({ leaseExpiresAt: 1100 });
        jest.setSystemTime(1100);
        expect(f.realm.renewLease(5000)).toBe(false);
        expect(f.realm.isDisposed).toBe(true);
        expect(f.onFailure).toHaveBeenCalledTimes(1);
        expect(f.container.appendChild).toHaveBeenCalledTimes(1);
    });

    test('expires synchronously on owner page lifecycle termination', () => {
        const f = fixture();
        f.ownerWindow.emit('freeze');
        expect(f.realm.isDisposed).toBe(true);
        expect(f.iframe.remove).toHaveBeenCalledTimes(1);
        expect(f.onFailure).toHaveBeenCalledTimes(1);
        f.ownerWindow.emit('pagehide');
        expect(f.onFailure).toHaveBeenCalledTimes(1);
    });

    test('does not create another iframe for an expired owner lease', () => {
        const f = fixture();
        expect(() => createBrowserExecutionRealm({ container: f.container, document: '<html></html>', channel: 'new-channel', onMessage: jest.fn(), onFailure: jest.fn(), leaseExpiresAt: 999 })).toThrow('already expired');
        expect(f.container.ownerDocument.createElement).toHaveBeenCalledTimes(1);
    });
});
