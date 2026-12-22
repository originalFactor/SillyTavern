// EXTENSION_BROWSER_TEST=1 CHROME_BIN=<chrome> pnpm exec jest ...
// Optional JS_SLASH_RUNNER_DIR points at an unmodified checkout with dist/.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import ts from 'typescript';
import WebSocket, { WebSocketServer } from 'ws';
import { afterAll, beforeAll, describe, expect, test } from '@jest/globals';
import { readExtensionUi } from '../dist/src/headless/extension-ui.js';
import { createExtensionVM } from '../dist/src/headless/extension-vm.js';

const browserDescribe = process.env.EXTENSION_BROWSER_TEST === '1' ? describe : describe.skip;
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const resourceValues = {
    'user.identity': { handle: 'default-user', accountsEnabled: false, admin: false },
    'personas.read': { selectedId: 'default.png', username: 'User', personas: [] },
    'reasoning.settings': { mainApi: 'openai', source: 'custom', showThoughts: false, textGenType: '' },
    'worldInfo.snapshot': { settings: { world_info: {} }, names: [], selected: [] },
    'script.cleanupSettings': {}, 'characters.snapshot': { characters: [] },
    'groups.snapshot': [],
    'enums.snapshot': { tags: [], tagMap: {}, connectionProfiles: [] },
    'chat.snapshot': { bound: false, chat: [], chatMetadata: {} }, 'provider.status': 'no_connection',
    'openai.settings': {},
    'regex.snapshot': { enabled: false, scripts: [], characterAllowed: [], presetAllowed: {}, presetScripts: [] },
    'presets.snapshot': { mainApi: 'openai', catalogs: ['chat-completion', 'context', 'instruct', 'sysprompt'].map(kind => ({ kind, activeName: 'Default', settings: {}, presets: [{ name: 'Default', preset: {} }] })) },
    'extensions.catalog': { names: [], types: {} },
};

browserDescribe('server extension VM with a real browser projection', () => {
    let root, server, sockets, chrome, cdp, session, nextId = 0, bundle, host, settings = {};
    const responses = new Map(), messages = [], clientFrames = [];
    const send = (method, params = {}, targetSession = session) => new Promise((resolve, reject) => {
        const id = ++nextId; responses.set(id, { resolve, reject });
        cdp.send(JSON.stringify({ id, method, params, ...(targetSession ? { sessionId: targetSession } : {}) }));
    });
    const evaluate = async (expression, targetSession = session) => {
        const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, targetSession);
        if (result.exceptionDetails) throw Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
        return result.result?.value;
    };
    const wait = async predicate => {
        for (let count = 0; count < 150; count++) { if (await predicate()) return; await delay(100); }
        throw Error(`Browser checkpoint timed out: ${JSON.stringify({ messages: messages.filter(m => m.type !== 'dom').slice(-12), clientFrames: clientFrames.slice(-24) })}`);
    };
    beforeAll(async () => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-extension-browser-'));
        const source = fs.readFileSync(new URL('../client/lib/extension-projection.ts', import.meta.url), 'utf8');
        const exports = {};
        new Function('exports', ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText)(exports);
        const projection = exports.extensionProjectionDocument('browser-test', 'browser-test-nonce');
        server = http.createServer((request, response) => {
            response.setHeader('Content-Type', 'text/html');
            response.end(`<iframe sandbox="allow-scripts" style="width:900px;height:900px"></iframe><script>
                const frame = document.querySelector('iframe');
                const socket = new WebSocket('ws://' + location.host);
                socket.onmessage = e => frame.contentWindow.postMessage({...JSON.parse(e.data), channel:'browser-test'}, '*');
                window.addEventListener('message', e => {
                    if(e.source !== frame.contentWindow || e.data?.channel !== 'browser-test') return;
                    if(e.data.type === 'projection-ready') socket.send(JSON.stringify({type:'start'}));
                    else socket.send(JSON.stringify(e.data));
                });
                socket.onopen = () => { frame.srcdoc = ${JSON.stringify(projection).replaceAll('<', '\\u003c')}; };
            </script>`);
        });
        sockets = new WebSocketServer({ server });
        sockets.on('connection', socket => socket.on('message', raw => {
            const message = JSON.parse(raw);
            if (message.type === 'start') {
                host?.close();
                host = createExtensionVM({ bundle, settings, locale: 'en-US', readOnly: true, generationState: { isSendPress: false, isGroupGenerating: false }, promptInjectionEnabled: false, snapshotReferences: true,
                    onMessage: value => {
                        messages.push(value);
                        if (value.type === 'resource') {
                            if (!Object.hasOwn(resourceValues, value.operation)) throw Error(`Unconfigured fixture resource: ${value.operation}`);
                            host.send({ type: 'result', id: value.id, value: resourceValues[value.operation] });
                        } else if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(value));
                    },
                });
            } else if (message.type === 'browser-result') {
                clientFrames.push({ type: message.type, id: message.id, snapshotKey: message.snapshotKey, accepted: host.browserReply(message.id, message) });
            } else if (message.type === 'event' || message.type === 'resize') {
                clientFrames.push({ type: message.type, event: message.event, node: message.node });
                host.send(message);
            }
            else messages.push(message);
        }));
        await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
        const executable = process.env.CHROME_BIN || (process.platform === 'win32' ? 'C:/Program Files/Google/Chrome/Application/chrome.exe' : '/opt/google/chrome/chrome');
        chrome = spawn(executable, ['--headless=new', '--no-sandbox', '--disable-gpu', '--no-first-run', '--remote-debugging-port=0', `--user-data-dir=${path.join(root, 'chrome')}`, 'about:blank'], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
        const debuggerUrl = await new Promise((resolve, reject) => {
            let output = ''; const timer = setTimeout(() => reject(Error('Chrome startup timed out')), 15000);
            chrome.once('error', reject);
            chrome.stderr.on('data', chunk => { output += chunk; const match = output.match(/DevTools listening on (ws:\/\/[^\s]+)/); if (match) { clearTimeout(timer); resolve(match[1]); } });
        });
        cdp = new WebSocket(debuggerUrl); await new Promise(resolve => cdp.once('open', resolve));
        cdp.on('message', raw => { const value = JSON.parse(raw); const pending = responses.get(value.id); if (!pending) return; responses.delete(value.id); value.error ? pending.reject(Error(value.error.message)) : pending.resolve(value.result); });
        const target = await send('Target.createTarget', { url: 'about:blank' }, null);
        session = (await send('Target.attachToTarget', { targetId: target.targetId, flatten: true }, null)).sessionId;
    }, 30000);
    afterAll(async () => {
        host?.close();
        if (cdp?.readyState === WebSocket.OPEN) { try { await send('Browser.close', {}, null); } catch {} cdp.close(); }
        if (chrome && chrome.exitCode === null) { chrome.kill(); await new Promise(resolve => chrome.once('exit', resolve)); }
        for (const client of sockets?.clients ?? []) client.terminate();
        if (sockets) await new Promise(resolve => sockets.close(resolve));
        if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
        if (root) fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    });
    const navigate = async (value, nextSettings = {}) => {
        settings = nextSettings;
        host?.close(); messages.length = 0; clientFrames.length = 0; bundle = value;
        await send('Page.navigate', { url: `http://127.0.0.1:${server.address().port}/?run=${Date.now()}` });
    };
    test('preserves VM callbacks across real layout, resize notifications and a browser input event', async () => {
        const directory = path.join(root, 'probe'); fs.mkdirSync(directory);
        fs.writeFileSync(path.join(directory, 'manifest.json'), JSON.stringify({ js: 'index.js' }));
        fs.writeFileSync(path.join(directory, 'index.js'), `
            $('#extensions_settings').append('<button id="probe" style="width:123px">measure</button>');
            const button = document.getElementById('probe');
            button.addEventListener('click', () => { button.textContent = 'width:' + button.getBoundingClientRect().width; });
            const observer = new ResizeObserver(entries => { button.dataset.observed = String(entries[0].contentRect.width); observer.disconnect(); });
            observer.observe(button);
            $('#extensions_settings').append('<select id="probe-select"><option value="first">first</option><option value="second">second</option></select>');
            document.getElementById('probe-select').addEventListener('change', event => { event.target.dataset.selected = event.target.value; });
            const child = document.createElement('iframe');
            child.srcdoc = '<script>const button = document.createElement("button"); button.style.width="137px"; button.textContent="child"; button.onclick=()=>parent.document.getElementById("probe").setAttribute("data-child-width",String(button.getBoundingClientRect().width)); document.body.append(button);</script>';
            document.getElementById('extensions_settings').append(child);
        `);
        await navigate(await readExtensionUi({ directories: { extensions: root } }, 'local/probe'));
        await wait(() => {
            const disconnect = messages.find(message => message.type === 'browser' && message.method === 'disconnect-resize');
            return disconnect && clientFrames.some(frame => frame.type === 'browser-result' && frame.id === disconnect.id && frame.accepted);
        });
        const { targetInfos } = await send('Target.getTargets', {}, null);
        const iframe = targetInfos.find(target => target.type === 'iframe');
        if (iframe) {
            const frameSession = (await send('Target.attachToTarget', { targetId: iframe.targetId, flatten: true }, null)).sessionId;
            await evaluate(`document.getElementById('probe').click(); const select=document.getElementById('probe-select'); select.value='second'; select.dispatchEvent(new Event('change',{bubbles:true})); document.querySelector('[data-st-frame]').shadowRoot.querySelector('button').click()`, frameSession);
        } else {
            const { frameTree } = await send('Page.getFrameTree');
            const { executionContextId } = await send('Page.createIsolatedWorld', { frameId: frameTree.childFrames[0].frame.id, worldName: 'test' });
            await send('Runtime.evaluate', { expression: `document.getElementById('probe').click(); const select=document.getElementById('probe-select'); select.value='second'; select.dispatchEvent(new Event('change',{bubbles:true})); document.querySelector('[data-st-frame]').shadowRoot.querySelector('button').click()`, contextId: executionContextId });
        }
        await wait(() => messages.some(m => m.type === 'dom' && m.html.includes('width:123') && m.html.includes('data-child-width="137"') && m.html.includes('data-selected="second"')));
        expect(messages.filter(m => m.type === 'fatal' || m.type === 'diagnostic')).toEqual([]);
    }, 30000);
    (process.env.JS_SLASH_RUNNER_DIR ? test.each([false, true]) : test.skip.each([false, true]))('runs an enabled saved script through the unmodified Tavern Helper iframe loader (blob=%s)', async useBlob => {
        const directory = path.resolve(process.env.JS_SLASH_RUNNER_DIR);
        const source = `
            if (typeof process !== 'undefined' || typeof require !== 'undefined') throw Error('Node leaked');
            if (window === parent || document === parent.document || typeof Vue !== 'object') throw Error('Missing iframe globals');
            if (typeof getVariables !== 'function' || typeof $ !== 'function') throw Error('Missing Tavern Helper bindings');
            parent.document.getElementById('extensions_settings').setAttribute('data-saved-script', getIframeName());
        `;
        await navigate(await readExtensionUi({ directories: { extensions: path.dirname(directory) } }, `local/${path.basename(directory)}`), {
            render: { use_blob_url: useBlob },
            script: { enabled: { global: true }, scripts: [{ type: 'script', enabled: true, id: 'server-test', name: 'server-test', content: source }] },
        });
        await wait(() => messages.some(m => m.type === 'fatal' || m.type === 'diagnostic') || messages.some(m => m.type === 'dom' && m.html.includes('data-saved-script=')));
        expect(messages.filter(m => m.type === 'fatal' || m.type === 'diagnostic')).toEqual([]);
        expect(messages.some(m => m.type === 'dom' && m.html.includes('data-saved-script='))).toBe(true);
    }, 30000);
    (process.env.JS_SLASH_RUNNER_DIR ? test : test.skip)('loads the unmodified JS-Slash-Runner settings panel without runtime errors', async () => {
        const directory = path.resolve(process.env.JS_SLASH_RUNNER_DIR);
        await navigate(await readExtensionUi({ directories: { extensions: path.dirname(directory) } }, `local/${path.basename(directory)}`));
        await wait(() => messages.some(m => m.type === 'fatal' || m.type === 'diagnostic') || messages.some(m => m.type === 'dom' && m.html.includes('id="tavern_helper"') && m.html.includes('inline-drawer')));
        await delay(1000);
        expect(messages.filter(m => m.type === 'fatal' || m.type === 'diagnostic')).toEqual([]);
        expect(messages.some(m => m.type === 'dom' && m.html.includes('id="tavern_helper"') && m.html.includes('inline-drawer'))).toBe(true);
    }, 30000);
});
