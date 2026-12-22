import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { readExtensionUi } from '../dist/src/headless/extension-ui.js';
import { createExtensionVM } from '../dist/src/headless/extension-vm.js';

let root, host;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-extension-vm-')); });
afterEach(() => { host?.close(); host = undefined; fs.rmSync(root, { recursive: true, force: true }); });
async function launch(source, options = {}) {
    const directory = path.join(root, 'probe'); fs.mkdirSync(directory);
    fs.writeFileSync(path.join(directory, 'manifest.json'), JSON.stringify({ js: 'index.js' }));
    fs.writeFileSync(path.join(directory, 'index.js'), source);
    fs.writeFileSync(path.join(directory, 'child.js'), 'export const value = "child module";');
    const bundle = await readExtensionUi({ directories: { extensions: root } }, 'local/probe');
    const messages = [], waiters = new Set();
    const wait = predicate => {
        const found = messages.find(predicate); if (found) return Promise.resolve(found);
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => { waiters.delete(listener); reject(Error(`Missing VM output. ${JSON.stringify(messages).slice(-2000)}`)); }, 15000);
            const listener = message => { if (predicate(message)) { clearTimeout(timer); waiters.delete(listener); resolve(message); } };
            waiters.add(listener);
        });
    };
    host = createExtensionVM({
        bundle, settings: {}, readOnly: false, locale: 'en-US', generationState: { isSendPress: false, isGroupGenerating: false }, promptInjectionEnabled: false,
        ...options,
        onMessage: message => { messages.push(message); for (const listener of waiters) listener(message); options.onMessage?.(message); },
    });
    return { wait, messages };
}

describe('server extension WASM VM', () => {
    test.each(['srcdoc', 'blob'])('runs %s iframe scripts in separate guests with parent APIs and pagehide cleanup', async sourceType => {
        const childSource = `
            if (typeof process !== 'undefined' || typeof require !== 'undefined') throw Error('Node leaked');
            if (window === parent || document === parent.document || frameElement.id !== 'child') throw Error('Lost frame identity');
            window.childOnly = 41;
            const root = parent.document.getElementById('extensions_settings');
            root.setAttribute('data-child', String(parent.addOne(childOnly)));
            window.addEventListener('pagehide', () => root.setAttribute('data-unloaded', 'yes'));
            const button = document.createElement('button'); button.textContent = 'child button';
            button.addEventListener('click', () => root.setAttribute('data-clicked', 'yes'));
            document.body.append(button);
        `;
        const { wait, messages } = await launch(`
            window.addOne = value => value + 1;
            const frame = document.createElement('iframe'); frame.id = 'child'; frame.name = 'hidden-script';
            ${sourceType === 'srcdoc' ? `frame.srcdoc = ${JSON.stringify('<script type="module">' + childSource + '</script>')};` : `frame.src = URL.createObjectURL(new Blob([${JSON.stringify('<script type="module">' + childSource + '</script>')}], {type:'text/html'}));`}
            document.getElementById('extensions_settings').append(frame);
            const remove = document.createElement('button'); remove.id='remove'; remove.textContent='remove';
            remove.onclick = () => {
                if (window.childOnly !== undefined || frame.contentWindow.childOnly !== 41) throw Error('Shared globals');
                frame.remove();
            };
            document.getElementById('extensions_settings').append(remove);
        `);
        const dom = await wait(message => message.type === 'fatal' || message.type === 'diagnostic' || message.type === 'dom' && message.html.includes('data-child="42"'));
        expect(dom.type === 'dom' ? null : dom).toBeNull();
        expect(dom.frames).toHaveLength(1);
        expect(dom.html).not.toMatch(/srcdoc=|blob:https:/);
        expect(dom.frames[0].snapshot.html).not.toContain("<script");
        const childNode = dom.frames[0].snapshot.html.match(/data-st-node="(\d+)"/)[1];
        host.send({type:'event', node:childNode, event:'click'});
        await wait(message => message.type === 'dom' && message.html.includes('data-clicked="yes"'));
        const removeNode = dom.html.match(/<button[^>]*data-st-node="(\d+)"[^>]*id="remove"|<button[^>]*id="remove"[^>]*data-st-node="(\d+)"/);
        host.send({type:'event',node:removeNode[1] ?? removeNode[2],event:'click'});
        await wait(message => message.type === 'dom' && message.html.includes('data-unloaded="yes"'));
        expect(messages.filter(message => ['fatal','diagnostic'].includes(message.type))).toEqual([]);
    });

    test('packages Tavern Helper vendor globals and keeps script Blob URLs inside the VM', async () => {
        const { wait } = await launch(`
            const bytes = new Uint8Array([65, 66, 67]);
            const blob = new Blob(['你好', bytes.subarray(1), new Blob(['!'])], { type: 'TEXT/JAVASCRIPT' });
            bytes.fill(0);
            const url = URL.createObjectURL(blob);
            const text = await blob.text();
            const tail = await blob.slice(-3).text();
            URL.revokeObjectURL(url);
            document.getElementById('extensions_settings').textContent = JSON.stringify({
                text, tail, size: blob.size, type: blob.type, url: url.startsWith('blob:https://extension.invalid/'),
                popper: typeof Popper.createPopper, showdown: new showdown.Converter().makeHtml('**test**'),
            });
        `);
        const dom = await wait(message => message.type === 'dom' && message.html.includes('你好'));
        expect(dom.html).toContain('你好BC!');
        expect(dom.html).toContain('"size":9');
        expect(dom.html).toContain('"popper":"function"');
        await wait(message => message.type === 'ready');
    });

    test('delivers browser resize measurements to the VM observer with the original target identity', async () => {
        const { wait } = await launch(`
            const target = document.createElement('div'); target.id = 'probe';
            document.getElementById('extensions_settings').append(target);
            const observer = new ResizeObserver((entries, self) => {
                if (entries[0].target !== target || self !== observer) throw Error('Lost observer identity');
                target.textContent = 'resize:' + entries[0].contentRect.width;
                self.disconnect();
            });
            observer.observe(target);
        `);
        const request = await wait(message => message.type === 'browser' && message.method === 'observe-resize');
        host.browserReply(request.id, { ok: true, value: null });
        host.send({ type: 'resize', observer: request.args.observer, entries: [{ node: request.node, contentRect: { x: 0, y: 0, width: 456, height: 20, top: 0, left: 0, right: 456, bottom: 20 } }] });
        const disconnect = await wait(message => message.type === 'browser' && message.method === 'disconnect-resize');
        host.browserReply(disconnect.id, { ok: true, value: null });
        await wait(message => message.type === 'dom' && message.html.includes('resize:456'));
    });

    test('rejects an invalid mutation target without poisoning later DOM edits', async () => {
        const { wait } = await launch(`
            const observer = new MutationObserver(() => {});
            let rejected = false;
            try { observer.observe(undefined, { childList: true, subtree: true }); } catch (error) { rejected = error instanceof TypeError; }
            if (!rejected) throw Error('Invalid observer target was accepted');
            const node = document.createElement('div');
            node.addEventListener('click', () => { node.textContent = 'click'; });
            document.getElementById('extensions_settings').append(node);
            node.textContent = Object.prototype.toString.call(node);
        `);
        await wait(message => message.type === 'dom' && message.html.includes('[object HTMLElement]'));
        await wait(message => message.type === 'ready');
    });

    test('reports undeclared settings writes instead of acknowledging discarded edits', async () => {
        const { wait, messages } = await launch(`
            window.extension_settings.otherNamespace = { enabled: true };
            window.saveSettingsDebounced();
        `);
        const diagnostic = await wait(message => message.type === 'diagnostic');
        expect(diagnostic.message).toContain('outside the declared settings namespace');
        expect(messages.some(message => message.type === 'save' || message.type === 'dirty' && message.dirty === false)).toBe(false);
    });

    test('runs real jQuery/ESM, imports local modules, preserves handlers and isolates browser storage', async () => {
        const { wait } = await launch(`
            const { value } = await import('./child.js');
            $('#extensions_settings').append('<button id="probe">' + value + '</button>');
            $('#probe').on('click', () => { localStorage.count = String(Number(localStorage.count || 0) + 1); $('#probe').text(localStorage.count); });
        `);
        await wait(message => message.type === 'ready');
        const dom = await wait(message => message.type === 'dom' && message.html.includes('child module'));
        const id = dom.html.match(/data-st-node="(\d+)" id="probe"/)[1];
        host.send({ type: 'event', event: 'click', node: id });
        await wait(message => message.type === 'dom' && message.html.includes('>1</button>'));
        host.send({ type: 'event', event: 'click', node: id });
        await wait(message => message.type === 'dom' && message.html.includes('>2</button>'));
    });

    test('provides AbortController and AbortSignal in the global and window realms', async () => {
        const { wait } = await launch(`
            const controller = new AbortController();
            let events = 0;
            controller.signal.addEventListener('abort', () => events++, { once: true });
            controller.signal.onabort = () => events++;
            controller.abort('first');
            controller.abort('second');
            const staticSignal = AbortSignal.abort('static');
            document.getElementById('extensions_settings').textContent = JSON.stringify({
                sameController: AbortController === window.AbortController,
                sameSignal: AbortSignal === window.AbortSignal,
                instance: controller.signal instanceof AbortSignal,
                aborted: controller.signal.aborted,
                reason: controller.signal.reason,
                events,
                staticAborted: staticSignal.aborted,
                staticReason: staticSignal.reason,
            });
        `);
        const dom = await wait(message => message.type === 'dom' && message.html.includes('"sameController":true'));
        expect(dom.html).toContain('"sameSignal":true');
        expect(dom.html).toContain('"instance":true');
        expect(dom.html).toContain('"aborted":true');
        expect(dom.html).toContain('"reason":"first"');
        expect(dom.html).toContain('"events":2');
        expect(dom.html).toContain('"staticAborted":true');
        expect(dom.html).toContain('"staticReason":"static"');
        await wait(message => message.type === 'ready');
    });
    test('provides StorageEvent in the global and window realms', async () => {
        const { wait } = await launch(`
            const area = localStorage;
            const event = new StorageEvent('storage', {
                key: 'setting', oldValue: 'before', newValue: 'after',
                url: 'https://extension.invalid/settings', storageArea: area,
            });
            document.getElementById('extensions_settings').textContent = JSON.stringify({
                sameConstructor: StorageEvent === window.StorageEvent,
                instance: event instanceof StorageEvent,
                type: event.type, key: event.key, oldValue: event.oldValue,
                newValue: event.newValue, url: event.url, sameStorage: event.storageArea === area,
            });
        `);
        const dom = await wait(message => message.type === 'dom' && message.html.includes('"sameConstructor":true'));
        expect(dom.html).toContain('"instance":true');
        expect(dom.html).toContain('"key":"setting"');
        expect(dom.html).toContain('"oldValue":"before"');
        expect(dom.html).toContain('"newValue":"after"');
        expect(dom.html).toContain('"url":"https://extension.invalid/settings"');
        expect(dom.html).toContain('"sameStorage":true');
        await wait(message => message.type === 'ready');
    });

    test('blocks only its worker for an asynchronous browser response, then continues the same stack', async () => {
        const { wait } = await launch(`
            $('#extensions_settings').append('<button id="probe">initial</button>');
            $('#probe').on('click', () => {
                const box = document.getElementById('probe').getBoundingClientRect();
                $('#probe').text('width:' + box.width);
            });
        `);
        await wait(message => message.type === 'ready');
        const dom = await wait(message => message.type === 'dom' && message.html.includes('initial'));
        const id = dom.html.match(/data-st-node="(\d+)" id="probe"/)[1];
        host.send({ type: 'event', event: 'click', node: id });
        const browser = await wait(message => message.type === 'browser');
        expect(browser).toMatchObject({ method: 'rect', node: id });
        // Main-thread tasks continue while the guest is blocked.
        await new Promise(resolve => setImmediate(resolve));
        expect(host.browserReply(browser.id + 1, { ok: true, value: {} })).toBe(false);
        expect(host.browserReply(browser.id, { ok: true, value: { width: 123, height: 30, x: 0, y: 0, top: 0, left: 0, right: 123, bottom: 30 } })).toBe(true);
        expect(host.browserReply(browser.id, { ok: true, value: {} })).toBe(false);
        await wait(message => message.type === 'dom' && message.html.includes('width:123'));
    });

    test('references only an acknowledged browser snapshot and sends a full snapshot after DOM changes', async () => {
        const { wait, messages } = await launch(`
            const button = document.createElement('button');
            button.id = 'probe'; button.textContent = 'initial';
            document.getElementById('extensions_settings').append(button);
            const first = button.getBoundingClientRect().width;
            button.textContent = 'changed';
            const second = button.getBoundingClientRect().width;
            const third = button.getBoundingClientRect().width;
            button.dataset.widths = [first, second, third].join(',');
        `, { snapshotReferences: true });

        const first = await wait(message => message.type === 'browser');
        expect(first.snapshotKey).toMatch(/^[a-f0-9]{64}$/);
        expect(first.snapshot).toBeDefined();
        expect(first.snapshotRef).toBeUndefined();
        expect(host.browserReply(first.id, { ok: true, value: { width: 123 }, snapshotKey: first.snapshotKey })).toBe(true);

        const second = await wait(message => message.type === 'browser' && message.id > first.id);
        expect(second.snapshotKey).not.toBe(first.snapshotKey);
        expect(second.snapshot).toBeDefined();
        expect(second.snapshotRef).toBeUndefined();
        expect(host.browserReply(second.id, { ok: true, value: { width: 123 }, snapshotKey: second.snapshotKey })).toBe(true);

        const third = await wait(message => message.type === 'browser' && message.id > second.id);
        expect(third.snapshotKey).toBe(second.snapshotKey);
        expect(third.snapshot).toBeUndefined();
        expect(third.snapshotRef).toBe(second.snapshotKey);
        expect(host.browserReply(third.id, { ok: true, value: { width: 123 }, snapshotKey: third.snapshotKey })).toBe(true);
        await wait(message => message.type === 'dom' && message.html.includes('data-widths="123,123,123"'));
        expect(messages.filter(message => message.type === 'fatal')).toEqual([]);
    });

    test('guest globals and constructor chains never expose Node or host filesystem', async () => {
        const { wait } = await launch(`
            const result = [typeof process, typeof require, typeof Buffer, window.constructor.constructor('return typeof process')()];
            document.getElementById('extensions_settings').textContent = result.join(',');
        `);
        const dom = await wait(message => message.type === 'dom');
        expect(dom.html).toContain('undefined,undefined,undefined,undefined');
        await wait(message => message.type === 'ready');
    });

    test('terminates an infinite guest loop without blocking the server event loop', async () => {
        const { wait } = await launch(`$('#extensions_settings').append('<button id="probe">loop</button>'); $('#probe').on('click', () => { while (true) {} });`);
        await wait(message => message.type === 'ready');
        const dom = await wait(message => message.type === 'dom');
        host.send({ type: 'event', event: 'click', node: dom.html.match(/data-st-node="(\d+)" id="probe"/)[1] });
        await new Promise(resolve => setImmediate(resolve));
        const fatal = await wait(message => message.type === 'fatal');
        expect(fatal.message).toBeTruthy();
    }, 15000);
});
