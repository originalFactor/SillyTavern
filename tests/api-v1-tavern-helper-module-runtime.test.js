import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeAll, expect, test } from '@jest/globals';
import { USER_DIRECTORY_TEMPLATE } from '../dist/src/constants.js';
import { serverDirectory } from '../dist/src/server-directory.js';
import { setConfigFilePath } from '../dist/src/util.js';
import { readSettings, writeSettings } from '../dist/src/headless/session.js';
import { getTavernHelperRuntime, stopAllTavernHelperRuntimes } from '../dist/src/headless/tavern-helper-runtime.js';

const roots = [];
const servers = [];
beforeAll(() => setConfigFilePath(path.join(serverDirectory, 'default/config.yaml')));
afterEach(async () => {
    await stopAllTavernHelperRuntimes();
    for (const server of servers.splice(0)) {
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
    }
    for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});
const moduleUrl = source => `data:text/javascript,${encodeURIComponent(source)}`;
function fixture(content) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'native-helper-esm-')); roots.push(root);
    const directories = Object.fromEntries(Object.entries(USER_DIRECTORY_TEMPLATE).map(([key, value]) => [key, path.join(root, value)]));
    for (const directory of Object.values(directories)) fs.mkdirSync(directory, { recursive: true });
    writeSettings(directories, { main_api: 'openai', extension_settings: { tavern_helper: {
        script: { enabled: { global: true }, scripts: [{ type: 'script', id: 'module', name: 'module', enabled: true, content }] },
    } } });
    const session = { handle: path.basename(root), directories, settings: readSettings(directories), userName: 'Reader', extensionSettings: {} };
    const runtime = getTavernHelperRuntime(session);
    return { session, runtime,
        start: () => runtime.setMode(session, 'native', runtime.getStatus(session).revision, {}),
        data: () => readSettings(directories).extension_settings.tavern_helper.script.scripts[0].data,
    };
}

test('runs unmodified fenced modules with imported native helper subscriptions and isolated module bindings', async () => {
    const dependency = moduleUrl(`
        export let count = 0;
        export function install() {
            eventOn('module-click', () => {
                count++;
                insertOrAssignVariables({ count, scriptId: getScriptId(), moduleThis: this === undefined }, { type: 'script' });
            });
        }
        export default '模块 🧪';
    `);
    const f = fixture('```javascript\n' + `
        import label, { install, count } from ${JSON.stringify(dependency)};
        var privateBinding = 42;
        export const source = label;
        install();
        eventOn(tavern_events.APP_READY, () => insertOrAssignVariables({
            label, initialCount: count, topLevelThis: this === undefined,
            leaked: Object.hasOwn(globalThis, 'privateBinding'),
        }, { type: 'script' }));
    ` + '\n```');
    const started = await f.start();
    expect(started.scripts).toEqual([expect.objectContaining({ state: 'running' })]);
    expect(started.diagnostics).toEqual([]);
    expect(f.data()).toMatchObject({ label: '模块 🧪', initialCount: 0, topLevelThis: true, leaked: false });
    await f.runtime.emit('module-click');
    expect(f.data()).toMatchObject({ count: 1, scriptId: 'module', moduleThis: true });
    await f.runtime.emit('module-click');
    expect(f.data().count).toBe(2);
});

test('source YAML documents preserve anchors and edited values through saved-script round trips', async () => {
    const f = fixture(`
        eventOn('edit-document', () => {
            const document = YAML.parseDocument('base: &base\\n  name: 原名\\ncopy: *base\\nitems: [1, null, false]\\n');
            document.setIn(['base', 'name'], '改名 🧪');
            const text = String(document);
            insertOrAssignVariables({ text, parsed: document.toJS(), roundTrip: YAML.parse(text) }, { type: 'script' });
        });
    `);
    await f.start();
    await f.runtime.emit('edit-document');
    const expected = { base: { name: '改名 🧪' }, copy: { name: '改名 🧪' }, items: [1, null, false] };
    expect(f.data().parsed).toEqual(expected);
    expect(f.data().roundTrip).toEqual(expected);
    expect(f.data().text).toContain('&base');
    expect(f.data().text).toContain('*base');
});

test('source YAML parse failures remain catchable without silently overwriting stored variables', async () => {
    const f = fixture(`
        insertOrAssignVariables({ retained: 'original' }, { type: 'script' });
        eventOn('parse-document', () => {
            try {
                const parsed = YAML.parse('key: 1\\nkey: 2\\n');
                replaceVariables({ retained: parsed }, { type: 'script' });
            } catch (error) {
                insertOrAssignVariables({ code: error.code, message: error.message }, { type: 'script' });
            }
        });
    `);
    await f.start();
    await f.runtime.emit('parse-document');
    expect(f.data()).toMatchObject({ retained: 'original', code: 'DUPLICATE_KEY' });
    expect(f.data().message).toMatch(/unique/i);
});

test('source Showdown converters honor caller options and extensions rather than the native display policy', async () => {
    const f = fixture(`
        const converter = new showdown.Converter({ tables: true, extensions: [() => [{ type: 'lang', regex: 'TOKEN', replace: '替换' }]] });
        eventOn('render-document', () => insertOrAssignVariables({
            html: converter.makeHtml('| Name | Value |\\n| --- | --- |\\n| TOKEN | 42 |'),
            raw: converter.makeHtml('<em data-source="retained">raw</em>'),
        }, { type: 'script' }));
    `);
    const started = await f.start();
    expect(started.scripts).toEqual([expect.objectContaining({ state: 'running' })]);
    expect(started.diagnostics).toEqual([]);
    await f.runtime.emit('render-document');
    expect(f.data().html).toContain('<table>');
    expect(f.data().html).toContain('<td>替换</td>');
    expect(f.data().html).toContain('<td>42</td>');
    expect(f.data().raw).toContain('<em data-source="retained">raw</em>');
});

test('imported scripts encode Unicode, stream UTF-8 and preserve Base64 validation errors', async () => {
    const dependency = moduleUrl(`
        export function encode() {
            const encoder = new TextEncoder();
            const bytes = encoder.encode('模块 🧪');
            const binary = String.fromCharCode(...bytes);
            const limited = new Uint8Array(4);
            const progress = encoder.encodeInto('A🧪', limited);
            const decoder = new TextDecoder();
            const first = decoder.decode(new Uint8Array([0xf0, 0x9f]), { stream: true });
            const second = decoder.decode(new Uint8Array([0xa7, 0xaa]));
            const errors = {};
            for (const [name, operation] of Object.entries({
                unicodeBase64: () => btoa('🧪'),
                invalidBase64: () => atob('%%%'),
                invalidUtf8: () => new TextDecoder('utf-8', { fatal: true }).decode(new Uint8Array([0xff])),
            })) {
                try { operation(); } catch (error) { errors[name] = error.name; }
            }
            return {
                text: new TextDecoder().decode(Uint8Array.from(atob(btoa(binary)), value => value.charCodeAt(0))),
                base64: btoa(binary), empty: atob(''), whitespace: atob(' Y Q == \\n'),
                progress, limited: Array.from(limited), first, second,
                replacement: new TextDecoder().decode(new Uint8Array([0xff])), errors,
            };
        }
    `);
    const f = fixture(`
        import { encode } from ${JSON.stringify(dependency)};
        eventOn('encode-data', () => insertOrAssignVariables(encode(), { type: 'script' }));
    `);
    await f.start();
    await f.runtime.emit('encode-data');
    expect(f.data()).toEqual({
        text: '模块 🧪', base64: '5qih5Z2XIPCfp6o=', empty: '', whitespace: 'a',
        progress: { read: 1, written: 1 }, limited: [65, 0, 0, 0], first: '', second: '🧪', replacement: '\ufffd',
        errors: { unicodeBase64: 'InvalidCharacterError', invalidBase64: 'InvalidCharacterError', invalidUtf8: 'TypeError' },
    });
});

test('imported scripts clone cyclic shared data and transfer binary buffers without changing originals', async () => {
    const dependency = moduleUrl(`
        export function cloneData() {
            const shared = { count: 1 };
            const original = { shared, alias: shared, map: new Map([['key', shared]]), set: new Set([shared]), bytes: new Uint8Array([1, 2, 3]) };
            original.self = original;
            const copy = structuredClone(original);
            copy.shared.count = 7;
            copy.bytes[0] = 9;
            const transferable = new Uint8Array([4, 5, 6]);
            const moved = structuredClone(transferable, { transfer: [transferable.buffer] });
            let errorName;
            let domError = false;
            try { structuredClone({ callback() {} }); } catch (error) {
                errorName = error.name;
                domError = error instanceof DOMException;
            }
            return {
                originalCount: original.shared.count, copyCount: copy.shared.count,
                self: copy.self === copy, alias: copy.shared === copy.alias,
                map: copy.map.get('key') === copy.shared, set: copy.set.has(copy.shared),
                originalBytes: Array.from(original.bytes), copyBytes: Array.from(copy.bytes),
                detached: transferable.byteLength, moved: Array.from(moved), errorName, domError,
            };
        }
    `);
    const f = fixture(`
        import { cloneData } from ${JSON.stringify(dependency)};
        eventOn('clone-data', () => insertOrAssignVariables(cloneData(), { type: 'script' }));
    `);
    await f.start();
    await f.runtime.emit('clone-data');
    expect(f.data()).toEqual({
        originalCount: 1, copyCount: 7, self: true, alias: true, map: true, set: true,
        originalBytes: [1, 2, 3], copyBytes: [9, 2, 3], detached: 0, moved: [4, 5, 6],
        errorName: 'DataCloneError', domError: true,
    });
});

test('imported scripts use Web Crypto known vectors and retain random-value validation', async () => {
    const dependency = moduleUrl(`
        const hex = value => Array.from(new Uint8Array(value), byte => byte.toString(16).padStart(2, '0')).join('');
        export async function processData() {
            const hash = hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode('abc')));
            const key = await crypto.subtle.importKey('raw', new Uint8Array(16), 'AES-GCM', false, ['encrypt', 'decrypt']);
            const options = { name: 'AES-GCM', iv: new Uint8Array(12) };
            const encrypted = await crypto.subtle.encrypt(options, key, new Uint8Array());
            const decrypted = await crypto.subtle.decrypt(options, key, encrypted);
            const errors = {};
            for (const [name, array] of Object.entries({ tooLarge: new Uint8Array(65537), wrongType: new Float32Array(1) })) {
                try { crypto.getRandomValues(array); } catch (error) { errors[name] = error.name; }
            }
            const random = new Uint8Array(16);
            return { hash, encrypted: hex(encrypted), decrypted: Array.from(new Uint8Array(decrypted)),
                sameBuffer: crypto.getRandomValues(random) === random, uuid: crypto.randomUUID(), errors };
        }
    `);
    const f = fixture(`
        import { processData } from ${JSON.stringify(dependency)};
        eventOn('crypto-data', async () => insertOrAssignVariables(await processData(), { type: 'script' }));
    `);
    await f.start();
    await f.runtime.emit('crypto-data');
    expect(f.data()).toEqual({
        hash: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
        encrypted: '58e2fccefa7e3061367f1d57a4e7455a', decrypted: [], sameBuffer: true,
        uuid: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/),
        errors: { tooLarge: 'QuotaExceededError', wrongType: 'TypeMismatchError' },
    });
});

test('saved scripts import Blob modules through URL objects and retire their resources and callbacks on restart', async () => {
    const dependency = `
        let count = 0;
        eventOn('blob-count', () => insertOrAssignVariables({ count: ++count, total: (getVariables({ type: 'script' }).total ?? 0) + 1 }, { type: 'script' }));
        export default import.meta.url;
    `;
    const f = fixture(`
        const url = URL.createObjectURL(new Blob([${JSON.stringify(dependency)}], { type: 'application/javascript' }));
        eventOn('load-blob', async () => {
            const module = await import(new URL(url));
            const query = new URLSearchParams([['name', '模块 🧪'], ['name', 'second']]);
            const location = new URL('https://example.invalid/module.js');
            location.search = query.toString();
            insertOrAssignVariables({ url: module.default, names: location.searchParams.getAll('name') }, { type: 'script' });
        });
    `);
    const started = await f.start();
    expect(started.scripts[0].state).toBe('running');
    await f.runtime.emit('load-blob');
    const firstUrl = f.data().url;
    expect(f.data().names).toEqual(['模块 🧪', 'second']);
    expect(await (await fetch(firstUrl)).text()).toContain('blob-count');
    await f.runtime.emit('load-blob');
    await f.runtime.emit('blob-count');
    expect(f.data()).toMatchObject({ count: 1, total: 1 });
    const restarted = await f.runtime.restartScript(f.session, started.scripts[0].key);
    expect(restarted.scripts[0].instanceId).not.toBe(started.scripts[0].instanceId);
    await expect(fetch(firstUrl)).rejects.toThrow();
    await f.runtime.emit('load-blob');
    const nextUrl = f.data().url;
    expect(nextUrl).not.toBe(firstUrl);
    await f.runtime.emit('blob-count');
    expect(f.data()).toMatchObject({ count: 1, total: 2 });
    await f.runtime.stop();
    await expect(fetch(nextUrl)).rejects.toThrow();
});

test('reloads a private module graph and removes the retired imported callbacks', async () => {
    const dependency = moduleUrl(`
        export let count = 0;
        eventOn('module-count', () => insertOrAssignVariables({ count: ++count }, { type: 'script' }));
    `);
    const f = fixture(`import ${JSON.stringify(dependency)};`);
    const started = await f.start();
    await f.runtime.emit('module-count');
    await f.runtime.emit('module-count');
    expect(f.data().count).toBe(2);
    const restarted = await f.runtime.restartScript(f.session, started.scripts[0].key);
    expect(restarted.scripts[0].instanceId).not.toBe(started.scripts[0].instanceId);
    const result = await f.runtime.emit('module-count');
    expect(result.listeners).toBe(1);
    expect(f.data().count).toBe(1);
    expect(restarted.diagnostics).toEqual([]);
});

test('keeps top-level await alive without blocking lifecycle readiness and stops its effects', async () => {
    const f = fixture(`
        const resumed = new Promise(resolve => eventOnce('resume-module', resolve));
        insertOrAssignVariables({ waiting: true }, { type: 'script' });
        await resumed;
        insertOrAssignVariables({ resumed: true }, { type: 'script' });
    `);
    const started = await f.start();
    expect(started.scripts[0].state).toBe('running');
    expect(f.data()).toMatchObject({ waiting: true });
    await f.runtime.emit('resume-module');
    expect(f.data()).toMatchObject({ waiting: true, resumed: true });
    await f.runtime.restartScript(f.session, started.scripts[0].key);
    await f.runtime.stop();
    await expect(f.runtime.emit('resume-module')).rejects.toThrow(/stopped/);
    expect(f.data()).toMatchObject({ waiting: true, resumed: true });
});

test('stop interrupts a pending static import without holding the lifecycle lock or publishing its code', async () => {
    let received;
    const requestReceived = new Promise(resolve => { received = resolve; });
    const server = http.createServer((_request, response) => { received(response); });
    servers.push(server);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${server.address().port}/delayed.js`;
    const f = fixture(`import ${JSON.stringify(url)}; insertOrAssignVariables({ rootRan: true }, { type: 'script' });`);
    const pending = f.start();
    const response = await requestReceived;
    const executionId = f.runtime.getStatus(f.session).executionId;
    expect(executionId).toEqual(expect.any(String));
    await f.runtime.stop(executionId);
    response.end(`insertOrAssignVariables({ dependencyRan: true }, { type: 'script' });`);
    const stopped = await pending;
    expect(stopped.active).toBe(false);
    expect(stopped.scripts).toEqual([]);
    expect(f.data() ?? {}).toEqual({});
    expect(stopped.diagnostics).toEqual([]);
});

test.each([
    ['static missing export', `import { missing } from ${JSON.stringify(moduleUrl('export const present = true'))};`, /missing export/],
    ['module strictness', 'accidentalGlobal = true;', /accidentalGlobal is not defined/],
    ['top-level return', 'return true;', /Invalid JavaScript module syntax/],
    ['awaited failure', `await Promise.reject(Error('module rejected'));`, /module rejected/],
])('reports %s as a failed native owner without executing later callbacks', async (_name, content, error) => {
    const f = fixture(`${content}\neventOn('should-not-run', () => insertOrAssignVariables({ ran: true }, { type: 'script' }));`);
    const status = await f.start();
    expect(status.scripts[0]).toMatchObject({ state: 'failed', error: expect.stringMatching(error) });
    expect(status.diagnostics).toEqual([expect.objectContaining({ message: expect.stringMatching(error) })]);
    await f.runtime.emit('should-not-run');
    expect(f.data() ?? {}).toEqual({});
});
