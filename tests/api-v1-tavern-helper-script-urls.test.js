import vm from 'node:vm';
import { afterEach, expect, jest, test } from '@jest/globals';
import { NativeScriptModules } from '../dist/src/headless/tavern-helper-modules.js';
import { NativeScriptUrls } from '../dist/src/headless/tavern-helper-script-urls.js';

const cleanups = [];
afterEach(() => { for (const dispose of cleanups.splice(0)) dispose(); jest.useRealTimers(); });

function owner(registry = new NativeScriptUrls()) {
    let active = true;
    const urls = registry.bind(() => { if (!active) throw Error('retired owner'); });
    const context = vm.createContext({ URL: urls.URL, URLSearchParams, Blob });
    const modules = new NativeScriptModules(context, 'tavern-helper:blob-test', () => {
        if (!active) throw Error('retired owner');
    }, url => registry.read(url));
    const stop = () => { active = false; modules.dispose(); urls.dispose(); };
    cleanups.push(stop);
    return { urls, modules, context, stop, async run(source) {
        const root = await modules.prepare(source);
        await root.evaluate({ timeout: 1000 });
        return root;
    } };
}
const javascript = source => new Blob([source], { type: 'text/javascript' });

function stalledBlob() {
    let started;
    let cancelled = false;
    const pending = new Promise(resolve => { started = resolve; });
    const blob = javascript('globalThis.executed = true;');
    blob.stream = () => new ReadableStream({
        pull() { started(); return new Promise(() => {}); },
        cancel() { cancelled = true; },
    });
    return { blob, pending, cancelled: () => cancelled };
}

test('creates real readable Blob URLs and runs one cached dynamic module after explicit revocation', async () => {
    const script = owner();
    const url = script.urls.URL.createObjectURL(javascript('globalThis.visits = (globalThis.visits ?? 0) + 1; export default { visits: globalThis.visits }; export const url = import.meta.url;'));
    const response = await fetch(url);
    expect(await response.text()).toContain('export default');
    const root = await script.run('export const load = url => import(url);');
    const first = await root.namespace.load(url);
    expect(first.default.visits).toBe(1);
    expect(first.url).toBe(url);
    script.urls.URL.revokeObjectURL(url);
    await expect(fetch(url)).rejects.toThrow();
    expect(await root.namespace.load(url)).toBe(first);
    expect(script.context.visits).toBe(1);
    await expect(root.namespace.load(url + '#uncached')).rejects.toThrow(/revoked|unknown/);
});

test('shares live resources within an account but isolates each importing module graph and retires the creator resource', async () => {
    const registry = new NativeScriptUrls();
    const creator = owner(registry);
    const peer = owner(registry);
    const foreign = owner();
    const url = creator.urls.URL.createObjectURL(javascript('export default {};'));
    const [a, b] = await Promise.all([creator.run(`import value from '${url}'; export { value };`), peer.run(`import value from '${url}'; export { value }; export const load = url => import(url);`)]);
    expect(a.namespace.value).not.toBe(b.namespace.value);
    await expect(foreign.modules.prepare(`import '${url}';`)).rejects.toThrow(/another runtime/);
    creator.stop();
    await expect(fetch(url)).rejects.toThrow();
    expect((await b.namespace.load(url)).default).toBe(b.namespace.value);
    await expect(b.namespace.load(url + '#new')).rejects.toThrow(/revoked|unknown/);
    expect(() => creator.urls.URL.createObjectURL(javascript('export {};'))).toThrow(/disposed/);
});

test('fragment modules retain separate identities and revocation by an account peer removes the resource', async () => {
    const registry = new NativeScriptUrls();
    const creator = owner(registry);
    const peer = owner(registry);
    const url = creator.urls.URL.createObjectURL(javascript('globalThis.visits = (globalThis.visits ?? 0) + 1; export const visit = globalThis.visits; export const url = import.meta.url;'));
    const root = await peer.run(`import * as a from '${url}#a'; import * as b from '${url}#b'; export { a, b };`);
    expect(root.namespace.a.visit).toBe(1);
    expect(root.namespace.b.visit).toBe(2);
    expect(root.namespace.a.url).toBe(url + '#a');
    peer.urls.URL.revokeObjectURL(url);
    await expect(fetch(url)).rejects.toThrow();
});

test.each(['', 'text/plain', 'application/json'])('rejects non-JavaScript Blob MIME type %s before evaluating code', async type => {
    const script = owner();
    const url = script.urls.URL.createObjectURL(new Blob(['globalThis.executed = true;'], { type }));
    await expect(script.modules.prepare(`import '${url}';`)).rejects.toThrow(/JavaScript MIME/);
    expect(script.context.executed).toBeUndefined();
});

test('rejects revoked and host-created URLs without reading outside the account registry', async () => {
    const script = owner();
    const revoked = script.urls.URL.createObjectURL(javascript('export default 1;'));
    script.urls.URL.revokeObjectURL(revoked);
    await expect(script.modules.prepare(`import '${revoked}';`)).rejects.toThrow(/revoked|unknown/);
    const external = URL.createObjectURL(javascript('export default 2;'));
    cleanups.push(() => URL.revokeObjectURL(external));
    await expect(owner().modules.prepare(`import '${external}';`)).rejects.toThrow(/another runtime/);
    // A guessed foreign URL must not grant permission to revoke its host resource.
    script.urls.URL.revokeObjectURL(external);
    expect(await (await fetch(external)).text()).toBe('export default 2;');
});

test('enforces live count and byte bounds and releases both reservations on revocation', async () => {
    const script = owner();
    const urls = Array.from({ length: 128 }, () => script.urls.URL.createObjectURL(javascript('export {};')));
    expect(() => script.urls.URL.createObjectURL(javascript('export {};'))).toThrow(/128 live/);
    script.urls.URL.revokeObjectURL(urls[0]);
    expect(await (await fetch(script.urls.URL.createObjectURL(javascript('export default 1;')))).text()).toBe('export default 1;');
    script.stop();
    const bytes = owner();
    const blob = new Blob([' '.repeat(8 * 1024 * 1024)], { type: 'text/javascript' });
    const first = bytes.urls.URL.createObjectURL(blob);
    bytes.urls.URL.createObjectURL(blob);
    expect(() => bytes.urls.URL.createObjectURL(javascript('x'))).toThrow(/16 MiB/);
    bytes.urls.URL.revokeObjectURL(first);
    const restored = bytes.urls.URL.createObjectURL(blob);
    await expect(bytes.modules.prepare(`import '${restored}';`)).rejects.toThrow(/2 MiB/);
});

test('retirement between Blob body reads prevents evaluation and later imports', async () => {
    const script = owner();
    const url = script.urls.URL.createObjectURL(javascript('globalThis.executed = true;'));
    const preparing = script.modules.prepare(`import '${url}';`);
    script.stop();
    await expect(preparing).rejects.toThrow(/disposed|retired/);
    expect(script.context.executed).toBeUndefined();
    await expect(fetch(url)).rejects.toThrow();
});

test('stopping an owner cancels a genuinely stalled Blob stream without executing it', async () => {
    const script = owner();
    const input = stalledBlob();
    const url = script.urls.URL.createObjectURL(input.blob);
    const preparing = script.modules.prepare(`import '${url}';`);
    await input.pending;
    script.stop();
    await expect(preparing).rejects.toThrow(/disposed|retired/);
    expect(input.cancelled()).toBe(true);
    expect(script.context.executed).toBeUndefined();
});

test('the whole-load deadline also cancels a stalled Blob body and retains its failed import without replay', async () => {
    jest.useFakeTimers();
    const script = owner();
    const input = stalledBlob();
    const url = script.urls.URL.createObjectURL(input.blob);
    const root = await script.run('export const load = url => import(url);');
    const observed = root.namespace.load(url).then(() => null, error => error);
    await input.pending;
    await jest.advanceTimersByTimeAsync(10_000);
    expect((await observed).message).toMatch(/10 second deadline/);
    expect(input.cancelled()).toBe(true);
    expect(script.context.executed).toBeUndefined();
    await expect(root.namespace.load(url)).rejects.toThrow(/10 second deadline/);
});

test('invalid UTF-8 Blob module bytes fail rather than running replacement-decoded text', async () => {
    const script = owner();
    const blob = new Blob([new Uint8Array([0xff])], { type: 'text/javascript' });
    const url = script.urls.URL.createObjectURL(blob);
    await expect(script.modules.prepare(`import '${url}';`)).rejects.toThrow(/valid UTF-8/);
});
