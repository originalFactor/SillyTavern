import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { createExtensionWebSocket } from '../dist/src/headless/extension-websocket.js';
import { readExtensionSettings, saveExtensionSettings } from '../dist/src/headless/extension-ui.js';

let server, sockets, root, port, oldPlugins;
let snapshotMessage = 'Initial', snapshotReads = 0;
const token = 'b'.repeat(64);
const clients = new Set();
beforeEach(async () => {
    oldPlugins = process.env.SILLYTAVERN_API_V1_HEADLESSPLUGINS;
    process.env.SILLYTAVERN_API_V1_HEADLESSPLUGINS = 'true';
    snapshotMessage = 'Initial'; snapshotReads = 0;
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-extension-ws-'));
    const extensions = path.join(root, 'extensions');
    const directory = path.join(extensions, 'probe'); fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(path.join(directory, 'manifest.json'), JSON.stringify({ js: 'index.js' }));
    fs.writeFileSync(path.join(directory, 'index.js'), `
        $('#extensions_settings').append('<button id="probe">Save</button>');
        $('#probe').on('click', async () => {
            const box = document.getElementById('probe').getBoundingClientRect();
            window.extension_settings.probe.width = box.width;
            await window.saveSettingsDebounced();
        });
    `);
    fs.writeFileSync(path.join(root, 'settings.json'), JSON.stringify({ extension_settings: { probe: { width: 0 } } }));
    const session = { directories: { root, extensions } };
    server = http.createServer(async (request, response) => {
        const chunks = []; for await (const chunk of request) chunks.push(chunk);
        expect(request.headers.authorization).toBe(`Bearer ${token}`);
        const url = new URL(request.url, 'http://127.0.0.1');
        const pathname = url.pathname.replace(/^\/api\/v1/, '');
        const json = (value, status = 200) => { response.writeHead(status, { 'Content-Type': 'application/json' }); response.end(JSON.stringify(value)); };
        try {
            if (request.method === 'GET' && pathname === '/settings') return json({ typed: { main_api: 'openai', power_user: {} } });
            if (request.method === 'GET' && pathname === '/provider-status') return json({ state: 'unchecked', onlineStatus: 'no_connection', checkedAt: null });
            if (request.method === 'GET' && pathname === '/characters') return json([{ id: 'char-1', avatar: 'char-1.png', name: 'Ada', revision: 'rev-1' }]);
            if (request.method === 'GET' && pathname === '/characters/char-1') return json({
                id: 'char-1', avatar: 'char-1.png', name: 'Ada', revision: 'rev-1',
                raw: { spec: 'chara_card_v3', spec_version: '3.0', data: { name: 'Ada', first_mes: 'Hello', extensions: {} } },
                data: { name: 'Ada', description: '', first_mes: 'Hello', extensions: {} },
            });
            if (request.method === 'GET' && pathname === '/chats/chat-1/snapshot') {
                snapshotReads++;
                return json({ characterId: 'char-1', chatId: 'chat-1', revision: 'a'.repeat(64), headerPresent: true, chatMetadata: {}, messages: [{ name: 'Ada', mes: snapshotMessage }] });
            }
            const result = saveExtensionSettings(session, 'local/probe', JSON.parse(Buffer.concat(chunks)), request.headers['if-match']);
            response.writeHead(200, { 'Content-Type': 'application/json' }); response.end(JSON.stringify(result));
        } catch (error) {
            response.writeHead(error.status ?? 500, { 'Content-Type': 'application/json' }); response.end(JSON.stringify({ error: { message: error.message } }));
        }
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); port = server.address().port;
    sockets = createExtensionWebSocket(token, port, session.directories);
    server.on('upgrade', (request, socket, head) => sockets.handleUpgrade(request, socket, head, client => sockets.emit('connection', client, request)));
});
afterEach(async () => {
    for (const client of clients) client.terminate(); clients.clear();
    for (const client of sockets.clients) client.terminate();
    await new Promise(resolve => sockets.close(resolve));
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
    if (oldPlugins === undefined) delete process.env.SILLYTAVERN_API_V1_HEADLESSPLUGINS; else process.env.SILLYTAVERN_API_V1_HEADLESSPLUGINS = oldPlugins;
    fs.rmSync(root, { recursive: true, force: true });
});
function connect(capability = token, snapshotReferences = false, selection) {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/api/v1/extensions/runtime/ws`, { origin: 'http://127.0.0.1:3000' }); clients.add(socket);
    const messages = [], waiters = new Set(); let seq = 0;
    socket.on('open', () => socket.send(JSON.stringify({ type: 'open', token: capability, extensionId: 'local/probe', locale: 'en-US', ...(selection ? { selection } : {}), ...(snapshotReferences ? { snapshotReferences: true } : {}) })));
    socket.on('message', data => { const value = JSON.parse(data); messages.push(value); for (const listener of waiters) listener(value); });
    const wait = predicate => messages.some(predicate) ? Promise.resolve(messages.find(predicate)) : new Promise((resolve, reject) => {
        const timer = setTimeout(() => { waiters.delete(listener); reject(Error(`Missing WS output: ${JSON.stringify(messages.map(value => ({ type: value.type, operation: value.operation, message: value.message, error: value.error }))).slice(-2000)}`)); }, 15000);
        const listener = value => { if (predicate(value)) { clearTimeout(timer); waiters.delete(listener); resolve(value); } }; waiters.add(listener);
    });
    return { socket, wait, messages, send: value => socket.send(JSON.stringify({ ...value, seq: ++seq })) };
}

describe('authenticated server extension WebSocket', () => {
    test('rejects invalid first-frame capability before executing extension code', async () => {
        const { socket, messages } = connect('c'.repeat(64));
        const code = await new Promise(resolve => socket.once('close', resolve));
        expect(code).toBe(1008); expect(messages).toEqual([]);
    });
    test('rejects an oversized frame before extension dispatch', async () => {
        const client = connect();
        await client.wait(value => value.type === 'ready');
        const closed = new Promise(resolve => client.socket.once('close', (code, reason) => resolve({ code, reason: reason.toString() })));
        client.socket.send(Buffer.alloc(2 * 1024 * 1024 + 1));
        await expect(closed).resolves.toMatchObject({ code: 1009 });
    });
    test('projects DOM, routes input and asynchronous browser replies, and saves on the managed revision path', async () => {
        const client = connect();
        await client.wait(value => value.type === 'ready');
        const dom = await client.wait(value => value.type === 'dom');
        const node = dom.html.match(/data-st-node="(\d+)" id="probe"/)[1];
        client.send({ type: 'event', node, event: 'click' });
        const browser = await client.wait(value => value.type === 'browser');
        expect(browser.method).toBe('rect');
        client.send({ type: 'browser-result', id: browser.id, ok: true, value: { width: 314, height: 20 } });
        await client.wait(value => value.type === 'dirty' && value.dirty === false);
        const settings = readExtensionSettings({ directories: { root, extensions: path.join(root, 'extensions') } }, 'local/probe');
        expect(settings.settings.width).toBe(314);
        expect(JSON.stringify(client.messages)).not.toContain(token);
        const closed = new Promise(resolve => client.socket.once('close', resolve));
        client.socket.send(JSON.stringify({ type: 'event', node, event: 'click', seq: 1 }));
        expect(await closed).toBe(1008);
    });
    test('routes snapshot references only for clients that opt in', async () => {
        fs.writeFileSync(path.join(root, 'extensions', 'probe', 'index.js'), `
            $('#extensions_settings').append('<button id="probe">Measure</button>');
            const button = document.getElementById('probe');
            button.addEventListener('click', () => {
                const first = button.getBoundingClientRect().width;
                const second = button.getBoundingClientRect().width;
                button.dataset.widths = [first, second].join(',');
            });
        `);
        const client = connect(token, true);
        await client.wait(value => value.type === 'ready');
        const dom = await client.wait(value => value.type === 'dom');
        const node = dom.html.match(/data-st-node="(\d+)" id="probe"/)[1];
        client.send({ type: 'event', node, event: 'click' });

        const first = await client.wait(value => value.type === 'browser');
        expect(first.snapshot).toBeDefined();
        expect(first.snapshotKey).toMatch(/^[a-f0-9]{64}$/);
        client.send({ type: 'browser-result', id: first.id, ok: true, value: { width: 314 }, snapshotKey: first.snapshotKey });

        const second = await client.wait(value => value.type === 'browser' && value.id > first.id);
        expect(second.snapshot).toBeUndefined();
        expect(second.snapshotRef).toBe(first.snapshotKey);
        client.send({ type: 'browser-result', id: second.id, ok: true, value: { width: 314 }, snapshotKey: second.snapshotKey });
        await client.wait(value => value.type === 'dom' && value.html.includes('data-widths="314,314"'));
    });
    test('routes Author Note initialization to the connected client once per runtime', async () => {
        fs.writeFileSync(path.join(root, 'extensions', 'probe', 'index.js'), `
            import { initAuthorsNote } from 'https://extension.invalid/scripts/authors-note.js';
            initAuthorsNote();
            initAuthorsNote();
        `);
        const client = connect(token, false, { kind: 'character', id: 'char-1', chatId: 'chat-1' });
        await client.wait(value => value.type === 'ready');
        const request = await client.wait(value => value.type === 'client-request');
        expect(request.operation).toBe('initAuthorsNote');
        expect(request.payload).toEqual({});
        expect(request.version).toBe(1);
        expect(request.ownerId).toMatch(/^[0-9a-f-]{36}$/);
        expect(request.executionId).toMatch(/^[0-9a-f-]{36}$/);
        expect(request.surfaceEpoch).toMatch(/^[0-9a-f-]{36}$/);
        expect(request.grantRevision).toMatch(/^[0-9a-f]{64}$/);
        expect(request.selection).toEqual({ characterId: 'char-1', chatId: 'chat-1' });
        await new Promise(resolve => setTimeout(resolve, 50));
        expect(client.messages.filter(value => value.type === 'client-request' && value.operation === 'initAuthorsNote')).toHaveLength(1);
        client.send({ type: 'operation-receipt', version: 1, operation: request.operation, operationId: request.operationId, sequence: request.sequence, ownerId: request.ownerId, executionId: request.executionId, surfaceEpoch: request.surfaceEpoch, status: 'applied', observation: {} });
        await new Promise(resolve => setTimeout(resolve, 50));
        expect(client.messages.some(value => value.type === 'fatal')).toBe(false);
        const duplicate = new Promise(resolve => client.socket.once('close', resolve));
        client.send({ type: 'operation-receipt', version: 1, operation: request.operation, operationId: request.operationId, sequence: request.sequence, ownerId: request.ownerId, executionId: request.executionId, surfaceEpoch: request.surfaceEpoch, status: 'applied', observation: {} });
        expect(await duplicate).toBe(1008);

        const replacement = connect(token, false, { kind: 'character', id: 'char-1', chatId: 'chat-1' });
        await replacement.wait(value => value.type === 'ready');
        const replacementRequest = await replacement.wait(value => value.type === 'client-request');
        expect(replacementRequest.operation).toBe('initAuthorsNote');
        expect(replacement.messages.filter(value => value.type === 'client-request' && value.operation === 'initAuthorsNote')).toHaveLength(1);
        replacement.send({ type: 'operation-receipt', version: 1, operation: replacementRequest.operation, operationId: replacementRequest.operationId, sequence: replacementRequest.sequence, ownerId: replacementRequest.ownerId, executionId: replacementRequest.executionId, surfaceEpoch: replacementRequest.surfaceEpoch, status: 'applied', observation: {} });
    });
    test('routes reloadCurrentChat to the connected client and refreshes the server chat snapshot', async () => {
        fs.writeFileSync(path.join(root, 'extensions', 'probe', 'index.js'), `
            import { eventSource, event_types } from 'https://extension.invalid/scripts/events.js';
            $('#extensions_settings').append('<button id="reload">Reload</button>');
            const button = document.getElementById('reload');
            const script = window.__extensionHost.modules['/script.js'];
            eventSource.on(event_types.CHAT_CHANGED, () => { button.dataset.message = script.getChatSnapshot().chat[0]?.mes ?? ''; });
            $('#reload').on('click', async () => {
                try {
                    await script.initialize();
                    await script.reloadCurrentChat();
                } catch (error) { button.dataset.error = error.message; }
            });
        `);
        const client = connect(token, false, { kind: 'character', id: 'char-1', chatId: 'chat-1' });
        await client.wait(value => value.type === 'ready');
        const dom = await client.wait(value => value.type === 'dom');
        expect(snapshotReads).toBe(0);
        client.send({ type: 'event', node: dom.html.match(/data-st-node="(\d+)" id="reload"/)[1], event: 'click' });
        const request = await client.wait(value => value.type === 'client-request' && value.operation === 'reloadCurrentChat');
        expect(request.payload).toEqual({});
        expect(request.selection).toEqual({ characterId: 'char-1', chatId: 'chat-1' });
        expect(snapshotReads).toBe(1);
        snapshotMessage = 'Reloaded';
        client.send({ type: 'operation-receipt', version: 1, operation: request.operation, operationId: request.operationId, sequence: request.sequence, ownerId: request.ownerId, executionId: request.executionId, surfaceEpoch: request.surfaceEpoch, status: 'applied', observation: {} });
        const updated = await client.wait(value => value.type === 'dom' && value.html.includes('data-message="Reloaded"'));
        expect(updated.html).not.toContain('data-error');
        expect(snapshotReads).toBe(2);
        expect(client.messages.some(value => value.type === 'fatal')).toBe(false);
    });
    test('retains a conflicting settings document and stops the stale writer', async () => {
        const client = connect(); await client.wait(value => value.type === 'ready');
        const dom = await client.wait(value => value.type === 'dom');
        fs.writeFileSync(path.join(root, 'settings.json'), JSON.stringify({ extension_settings: { probe: { width: 999 } } }));
        client.send({ type: 'event', node: dom.html.match(/data-st-node="(\d+)" id="probe"/)[1], event: 'click' });
        const browser = await client.wait(value => value.type === 'browser');
        client.send({ type: 'browser-result', id: browser.id, ok: true, value: { width: 314 } });
        await client.wait(value => value.type === 'fatal');
        expect(JSON.parse(fs.readFileSync(path.join(root, 'settings.json'))).extension_settings.probe.width).toBe(999);
    });
});
