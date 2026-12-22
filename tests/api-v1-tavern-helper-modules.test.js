import http from 'node:http';
import vm from 'node:vm';
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { NativeScriptModules } from '../dist/src/headless/tavern-helper-modules.js';

let server;
let base;
let routes;
let requests;
let owners;

beforeEach(async () => {
    routes = new Map();
    requests = [];
    owners = [];
    server = http.createServer((request, response) => {
        requests.push({ path: request.url, headers: request.headers });
        const handler = routes.get(request.url);
        if (typeof handler === 'function') return handler(request, response);
        response.writeHead(handler === undefined ? 404 : 200, { 'Content-Type': 'text/javascript' });
        response.end(handler ?? 'missing');
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${server.address().port}`;
});

afterEach(async () => {
    jest.restoreAllMocks();
    for (const owner of owners) owner.dispose();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
});

function owner(globals = {}, identifier = 'tavern-helper:test') {
    let active = true;
    const context = vm.createContext(globals);
    const modules = new NativeScriptModules(context, identifier, () => {
        if (!active) throw new Error('inactive owner');
    });
    owners.push(modules);
    return {
        context,
        modules,
        stop() { active = false; modules.dispose(); },
        async run(source) {
            const root = await modules.prepare(source);
            await root.evaluate({ timeout: 1000 });
            return root;
        },
    };
}

function data(source) {
    return `data:text/javascript,${encodeURIComponent(source).replace(/'/g, '%27')}`;
}

describe('native per-script ESM graphs', () => {
    test('links named/default/namespace exports, reexports, cycles and live bindings without running during prepare', async () => {
        routes.set('/counter.js', `
            import { readCounter } from './cycle.js';
            export let count = 1;
            export const bump = () => ++count;
            export default () => readCounter();
        `);
        routes.set('/cycle.js', `import { count } from './counter.js'; export function readCounter() { return count; }`);
        routes.set('/barrel.js', `export { default, count, bump } from './counter.js'; export * from './cycle.js';`);
        const script = owner({ getVariables: () => ({ answer: 42 }) });
        const root = await script.modules.prepare(`
            import read, { count, bump, readCounter } from '${base}/barrel.js';
            import * as counter from '${base}/counter.js';
            bump();
            globalThis.result = [count, counter.count, read(), readCounter(), getVariables().answer];
            export { count, bump };
        `);
        expect(script.context.result).toBeUndefined();
        await root.evaluate({ timeout: 1000 });
        expect(Array.from(script.context.result)).toEqual([2, 2, 2, 2, 42]);
        root.namespace.bump();
        expect(root.namespace.count).toBe(3);
        expect(requests.filter(request => request.path === '/counter.js')).toHaveLength(1);
    });

    test('shares TLA evaluation and namespaces between static and concurrent dynamic imports in the same context', async () => {
        routes.set('/module.js', `
            globalThis.effects = (globalThis.effects ?? 0) + 1;
            await release;
            export const answer = getVariables().answer;
            export const scope = globalThis;
        `);
        let release;
        const ready = new Promise(resolve => { release = resolve; });
        const script = owner({ release: ready, getVariables: () => ({ answer: 17 }) });
        const root = await script.modules.prepare(`
            export const pending = Promise.all([import('${base}/module.js'), import('${base}/module.js')]);
            export const again = () => import('${base}/module.js');
        `);
        await root.evaluate({ timeout: 1000 });
        release();
        const [first, second] = await root.namespace.pending;
        expect(first).toBe(second);
        expect(await root.namespace.again()).toBe(first);
        expect(first.answer).toBe(17);
        expect(first.scope).toBe(vm.runInContext('globalThis', script.context));
        expect(script.context.effects).toBe(1);
        expect(requests.filter(request => request.path === '/module.js')).toHaveLength(1);

        const staticScript = owner({ release: Promise.resolve(), getVariables: () => ({ answer: 23 }) });
        const staticRoot = await staticScript.run(`
            import * as initial from '${base}/module.js';
            export const same = initial === await import('${base}/module.js');
        `);
        expect(staticRoot.namespace.same).toBe(true);
        expect(staticScript.context.effects).toBe(1);
    });

    test('uses final redirected URLs for import.meta and relative imports and deduplicates redirect aliases', async () => {
        routes.set('/redirect', (_request, response) => { response.writeHead(302, { Location: '/package/main.js' }); response.end(); });
        routes.set('/package/main.js', `
            import { childUrl } from './child.js';
            globalThis.executions = (globalThis.executions ?? 0) + 1;
            export const url = import.meta.url;
            export { childUrl };
        `);
        routes.set('/package/child.js', 'export const childUrl = import.meta.url;');
        const root = await owner().run(`
            import * as redirected from '${base}/redirect';
            import * as direct from '${base}/package/main.js';
            export const same = redirected === direct;
            export const urls = [redirected.url, direct.childUrl];
        `);
        expect(root.namespace.same).toBe(true);
        expect(Array.from(root.namespace.urls)).toEqual([`${base}/package/main.js`, `${base}/package/child.js`]);
    });

    test('resolves query-only, fragment-only and root-relative references from fetched parents', async () => {
        routes.set('/references.js', `
            export const variants = async () => Promise.all([import('?variant'), import('#fragment'), import('/absolute.js')]);
            export const url = import.meta.url;
        `);
        routes.set('/references.js?variant', 'export const url = import.meta.url;');
        routes.set('/absolute.js', 'export const url = import.meta.url;');
        const root = await owner().run(`import { variants } from '${base}/references.js'; export { variants };`);
        const modules = await root.namespace.variants();
        expect(modules.map(module => module.url)).toEqual([
            `${base}/references.js?variant`, `${base}/references.js#fragment`, `${base}/absolute.js`,
        ]);
    });

    test('keeps owners private and remote code sees only its supplied helper globals', async () => {
        routes.set('/private.js', `
            globalThis.visits = (globalThis.visits ?? 0) + 1;
            export const value = getVariables().owner;
            export const capabilities = [typeof process, typeof require, typeof fetch, typeof window];
        `);
        const first = owner({ getVariables: () => ({ owner: 'first' }) });
        const second = owner({ getVariables: () => ({ owner: 'second' }) });
        const source = `import * as remote from '${base}/private.js'; export { remote };`;
        const [a, b] = await Promise.all([first.run(source), second.run(source)]);
        expect(a.namespace.remote).not.toBe(b.namespace.remote);
        expect(a.namespace.remote.value).toBe('first');
        expect(b.namespace.remote.value).toBe('second');
        expect(Array.from(a.namespace.remote.capabilities)).toEqual(['undefined', 'undefined', 'undefined', 'undefined']);
        expect(first.context.visits).toBe(1);
        expect(second.context.visits).toBe(1);
        expect(requests).toHaveLength(2);
        for (const { headers } of requests) {
            expect(headers.authorization).toBeUndefined();
            expect(headers.cookie).toBeUndefined();
            expect(headers.referer).toBeUndefined();
        }
    });

    test('supports JavaScript data URLs and whole-document Markdown fences without rewriting module semantics', async () => {
        const nested = data('export const increment = value => value + 1;');
        const url = data(`import { increment } from '${nested}'; export default increment(40); export const url = import.meta.url;`);
        const root = await owner().run(` \n\x60\x60\x60javascript\nimport answer, { url } from '${url}'; export { answer, url };\n\x60\x60\x60\n `);
        expect(root.namespace.answer).toBe(41);
        expect(root.namespace.url).toBe(url);
        await expect(owner().modules.prepare('export const x = 1;\n```\nexport const y = 2;\n```\nreturn;')).rejects.toThrow(/syntax/i);
    });

    test.each([
        ['node:fs', /unsupported.*scheme/i],
        ['file:///private/module.js', /unsupported.*scheme/i],
        ['javascript:globalThis.executed=true', /unsupported.*scheme/i],
        ['react', /unsupported bare.*no host package fallback/i],
        ['/scripts/extensions/module.js', /no browser host base/i],
        ['./relative.js', /no browser host base/i],
        ['data:text/plain,export%20default%201', /JavaScript MIME/i],
        ['data:application/json,%7B%7D', /JavaScript MIME/i],
        ['http://user:secret@localhost/module.js', /credentials/i],
        ['http://[bad', /invalid.*URL/i],
    ])('rejects unsupported import %s explicitly', async (specifier, diagnostic) => {
        await expect(owner().modules.prepare(`import '${specifier}';`)).rejects.toThrow(diagnostic);
        expect(requests).toHaveLength(0);
    });

    test('rejects module syntax and missing named exports instead of weakening ESM semantics or exposing source', async () => {
        const secret = 'private_source_marker';
        routes.set('/bad.js', `const ${secret} = ;`);
        routes.set('/exports.js', 'export const existing = 1;');
        await expect(owner().modules.prepare(`import '${base}/bad.js';`)).rejects.toThrow(/invalid JavaScript module syntax/i);
        try {
            await owner().modules.prepare(`import '${base}/bad.js';`);
        } catch (error) {
            expect(error.stack).not.toContain(secret);
        }
        await expect(owner().modules.prepare(`import { missing } from '${base}/exports.js';`)).rejects.toThrow(/missing export/i);
        await expect(owner().modules.prepare('return 1;')).rejects.toThrow(/syntax/i);
        const root = await owner().modules.prepare('unboundAssignment = 1;');
        await expect(root.evaluate({ timeout: 1000 })).rejects.toThrow(/unboundAssignment/);
    });

    test('fails HTTP, dropped bodies, invalid UTF-8 and runtime evaluation visibly without retries', async () => {
        routes.set('/status.js', (_request, response) => { response.writeHead(503); response.end('secret-response-body'); });
        routes.set('/broken.js', (_request, response) => { response.writeHead(200, { 'Content-Type': 'text/javascript' }); response.write('export const '); response.destroy(); });
        routes.set('/utf8.js', Buffer.from([0xc3, 0x28]));
        await expect(owner().modules.prepare(`import '${base}/status.js';`)).rejects.toThrow(/HTTP 503/);
        await expect(owner().modules.prepare(`import '${base}/broken.js';`)).rejects.toThrow(/unable to load/i);
        await expect(owner().modules.prepare(`import '${base}/utf8.js';`)).rejects.toThrow(/UTF-8/i);
        routes.set('/throw.js', 'throw new Error("remote evaluation failed");');
        await expect(owner().run(`import '${base}/throw.js';`)).rejects.toThrow('remote evaluation failed');
        expect(requests.filter(request => request.path === '/status.js')).toHaveLength(1);
        expect(requests.filter(request => request.path === '/broken.js')).toHaveLength(1);
    });

    test('enforces browser JavaScript MIME types and rejects JSON/CSS import attributes', async () => {
        routes.set('/html.js', (_request, response) => { response.writeHead(200, { 'Content-Type': 'text/html' }); response.end('globalThis.executed = true;'); });
        routes.set('/plain.js', (_request, response) => { response.writeHead(200, { 'Content-Type': 'text/plain' }); response.end('export default 1;'); });
        routes.set('/typed.js', (_request, response) => { response.writeHead(200, { 'Content-Type': 'Application/JavaScript; charset=utf-8' }); response.end('export default 7;'); });
        for (const path of ['/html.js', '/plain.js']) {
            await expect(owner().modules.prepare(`import '${base}${path}';`)).rejects.toThrow(/JavaScript MIME/i);
        }
        const root = await owner().run(`import answer from '${base}/typed.js'; export { answer };`);
        expect(root.namespace.answer).toBe(7);
        await expect(owner().modules.prepare(`import answer from '${base}/typed.js' with { type: 'json' };`)).rejects.toThrow(/unsupported.*attributes/i);
        await expect(owner().run(`await import('${base}/typed.js', { with: { type: 'json' } });`)).rejects.toThrow(/unsupported.*attributes/i);
    });

    test('bounds redirects and validates every redirect target', async () => {
        routes.set('/loop', (_request, response) => { response.writeHead(302, { Location: '/loop' }); response.end(); });
        routes.set('/credential', (_request, response) => { response.writeHead(302, { Location: 'http://user:secret@localhost/x.js' }); response.end(); });
        routes.set('/file', (_request, response) => { response.writeHead(302, { Location: 'file:///tmp/x.js' }); response.end(); });
        routes.set('/no-location', (_request, response) => { response.writeHead(302); response.end(); });
        await expect(owner().modules.prepare(`import '${base}/loop';`)).rejects.toThrow(/5 redirects/i);
        expect(requests.filter(request => request.path === '/loop')).toHaveLength(6);
        await expect(owner().modules.prepare(`import '${base}/credential';`)).rejects.toThrow(/credentials/i);
        await expect(owner().modules.prepare(`import '${base}/file';`)).rejects.toThrow(/scheme/i);
        await expect(owner().modules.prepare(`import '${base}/no-location';`)).rejects.toThrow(/Location/i);
    });

    test('enforces per-module, graph byte and module-count budgets', async () => {
        routes.set('/large.js', `/*${'x'.repeat(2 * 1024 * 1024)}*/`);
        await expect(owner().modules.prepare(`import '${base}/large.js';`)).rejects.toThrow(/2 MiB/i);
        await expect(owner().modules.prepare(`/*${'x'.repeat(2 * 1024 * 1024)}*/`)).rejects.toThrow(/2 MiB/i);
        const body = `/*${'x'.repeat(2 * 1024 * 1024 - 4)}*/`;
        for (let index = 0; index < 9; index++) routes.set(`/bytes-${index}.js`, body);
        await expect(owner().modules.prepare(Array.from({ length: 9 }, (_, index) => `import '${base}/bytes-${index}.js';`).join('\n'))).rejects.toThrow(/16 MiB/i);
        for (let index = 0; index < 128; index++) routes.set(`/count-${index}.js`, 'export default 1;');
        await expect(owner().modules.prepare(Array.from({ length: 128 }, (_, index) => `import '${base}/count-${index}.js';`).join('\n'))).rejects.toThrow(/128 modules/i);
    });

    test('applies a deadline while streaming the body, not only until response headers', async () => {
        const schedule = globalThis.setTimeout;
        jest.spyOn(globalThis, 'setTimeout').mockImplementation((callback, delay, ...args) => schedule(callback, delay === 10_000 ? 30 : delay, ...args));
        routes.set('/stream.js', (_request, response) => { response.writeHead(200, { 'Content-Type': 'text/javascript' }); response.write('export const value = '); });
        await expect(owner().modules.prepare(`import '${base}/stream.js';`)).rejects.toThrow(/10 second deadline/i);
    });

    test('keeps one deadline across redirects and streamed final bodies', async () => {
        const schedule = globalThis.setTimeout;
        jest.spyOn(globalThis, 'setTimeout').mockImplementation((callback, delay, ...args) => schedule(callback, delay === 10_000 ? 90 : delay, ...args));
        routes.set('/slow-redirect', (_request, response) => {
            schedule(() => { response.writeHead(302, { Location: '/slow-final.js' }); response.end(); }, 60);
        });
        routes.set('/slow-final.js', (_request, response) => {
            response.writeHead(200, { 'Content-Type': 'text/javascript' });
            response.write('export default ');
            schedule(() => response.end('1;'), 60);
        });
        await expect(owner().modules.prepare(`import '${base}/slow-redirect';`)).rejects.toThrow(/10 second deadline/i);
    });

    test('disposal aborts a delayed dynamic import and prevents its later source from evaluating', async () => {
        let arrive;
        let finish;
        const arrived = new Promise(resolve => { arrive = resolve; });
        routes.set('/delayed.js', (_request, response) => {
            response.writeHead(200, { 'Content-Type': 'text/javascript' });
            response.write('globalThis.evaluated = ');
            finish = () => response.end('true; export const answer = 42;');
            arrive();
        });
        const script = owner();
        const root = await script.run(`export const start = () => import('${base}/delayed.js');`);
        const pending = root.namespace.start();
        const rejected = expect(pending).rejects.toThrow(/disposed|inactive/);
        await arrived;
        script.stop();
        finish();
        await rejected;
        expect(script.context.evaluated).toBeUndefined();
        await expect(root.namespace.start()).rejects.toThrow(/disposed|inactive/);
        expect(requests.filter(request => request.path === '/delayed.js')).toHaveLength(1);
    });
});
