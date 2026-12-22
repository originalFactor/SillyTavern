/* global Atomics */
import { parentPort, workerData } from 'node:worker_threads';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { getQuickJS } from 'quickjs-emscripten';

// The worker owns a WASM VM, not a Node vm context. Guest code never receives
// linkedom/Node functions or objects from the parent JavaScript realm.
const timers = new Map();
const control = new Int32Array(workerData.mailbox, 0, 2);
const bytes = new Uint8Array(workerData.mailbox, 8);
const realms = [];
const modules = new Map(), frameLibraries = new Map();
let nextIdentity = 0;
let context, runtime, deadline = 0, syncId = 0, browserCalls = 0, failed = false;
const send = message => parentPort.postMessage(message);
const fail = error => {
    if (failed) return;
    failed = true;
    for (const timer of timers.values()) clearTimeout(timer);
    timers.clear();
    send({ type: 'fatal', message: String(error?.message ?? error).slice(0, 4096) });
};
const evaluateIn = (context, source, filename, options) => {
    const result = context.evalCode(source, filename, options);
    if (result.error) { const error = context.dump(result.error); result.error.dispose(); throw new Error([error?.name, error?.message, error?.stack].filter(Boolean).join('\n') || String(error)); }
    // Dumping a promise attaches host promise observers. Never dump arbitrary
    // guest objects here; callers return JSON strings or ignore their value.
    const value = context.typeof(result.value) === 'string' ? context.getString(result.value) : undefined;
    result.value.dispose(); return value;
};
const evaluate = source => evaluateIn(context, source);
let previousSnapshot = '';
let acknowledgedBrowserSnapshotKey;
const snapshotReferences = workerData.snapshotReferences === true;
const snapshotContent = snapshot => JSON.stringify([
    snapshot.documentId, snapshot.bodyId, snapshot.html, snapshot.css, withoutVersions(snapshot.frames),
]);
const snapshotKey = snapshot => crypto.createHash('sha256').update(snapshotContent(snapshot)).digest('hex');
const environmentSource = fs.readFileSync(new URL('./extension-vm-environment.txt', import.meta.url), 'utf8');
const drain = () => {
    let jobs = 0;
    while (true) {
        for (const realm of realms) if (realm.active) evaluateIn(realm.context, '__syncFrames()');
        const pending = realms.find(realm => realm.active && !realm.started);
        if (pending) { pending.started = true; startFrame(pending); continue; }
        if (!runtime.hasPendingJob()) break;
        if (++jobs > 10000) throw new Error('Extension microtask limit exceeded.');
        const result = runtime.executePendingJobs(64);
        if (result.error) { const error = context.dump(result.error); result.error.dispose(); throw new Error(error?.message ?? String(error)); }
    }
    const snapshot = evaluate('JSON.stringify(__snapshot())');
    if (Buffer.byteLength(snapshot) > 2 * 1024 * 1024) throw new Error('Extension DOM exceeds 2 MiB.');
    const parsed = JSON.parse(snapshot);
    const content = snapshotContent(parsed);
    if (content !== previousSnapshot) {
        previousSnapshot = content;
        if (snapshotReferences) {
            const key = crypto.createHash('sha256').update(content).digest('hex');
            if (key === acknowledgedBrowserSnapshotKey) return;
            parsed.snapshotKey = key;
            acknowledgedBrowserSnapshotKey = undefined;
        }
        send(parsed);
    }
};
const turn = (fn, budget = 5000) => {
    if (failed) return;
    deadline = Date.now() + budget;
    browserCalls = 0;
    try { fn(); drain(); } catch (error) { fail(error); }
};

const withoutVersions = value => value === undefined ? null : JSON.parse(JSON.stringify(value, (key, item) => key === 'version' ? undefined : item));

function installBridges(realm) {
    const context = realm.context;
    const expose = (name, callback) => {
        const handle = context.newFunction(name, (...args) => {
            try { return callback(...args); } catch (error) { return { error: context.newError(String(error?.message ?? error)) }; }
        });
        context.setProp(context.global, name, handle); handle.dispose();
    };
    expose('__identity', () => context.newNumber(++nextIdentity));
    expose('__send', handle => {
        if (!realm.active) return;
        const text = context.getString(handle);
        if (Buffer.byteLength(text) > 2 * 1024 * 1024) throw new Error('Extension message exceeds 2 MiB.');
        send(JSON.parse(text));
    });
    expose('__uuid', () => context.newString(crypto.randomUUID()));
    expose('atob', handle => context.newString(atob(context.getString(handle))));
    expose('btoa', handle => context.newString(btoa(context.getString(handle))));
    expose('__intl', handle => {
        const { name, locales, options, method, args } = JSON.parse(context.getString(handle));
        if (!['NumberFormat', 'DateTimeFormat', 'Collator', 'PluralRules', 'RelativeTimeFormat', 'ListFormat'].includes(name)
            || !['format', 'formatToParts', 'resolvedOptions', 'compare', 'select', 'selectRange'].includes(method)) throw new Error('Unsupported Intl operation.');
        const formatter = new Intl[name](locales, options);
        return context.newString(JSON.stringify(formatter[method](...args)));
    });
    expose('__random', handle => {
        const size = context.getNumber(handle);
        if (!Number.isSafeInteger(size) || size < 0 || size > 65536) throw new Error('Invalid random buffer size.');
        return context.newString(JSON.stringify([...crypto.randomBytes(size)]));
    });
    expose('__parseURL', (value, base) => {
        const url = new URL(context.getString(value), context.getString(base) || undefined);
        return context.newString(JSON.stringify(Object.fromEntries(['href', 'origin', 'protocol', 'hostname', 'host', 'port', 'pathname', 'search', 'hash', 'username', 'password'].map(key => [key, url[key]]))));
    });
    expose('__timer', (idHandle, msHandle) => {
        if (!realm.active) return;
        const id = context.getNumber(idHandle), ms = context.getNumber(msHandle);
        const key = `${realm.id}:${id}`;
        if (timers.size >= 1024) throw new Error('Extension timer limit exceeded.');
        timers.set(key, setTimeout(() => { timers.delete(key); if (realm.active) turn(() => evaluateIn(context, `__fireTimer(${id})`)); }, ms));
    });
    expose('__clearTimer', handle => { const key = `${realm.id}:${context.getNumber(handle)}`; clearTimeout(timers.get(key)); timers.delete(key); });
    expose('__sync', handle => {
        if (++browserCalls > 1024) throw new Error('Extension browser operation limit exceeded.');
        if (!realm.active) throw new Error('The iframe was destroyed.');
        const request = JSON.parse(context.getString(handle));
        if (realm.id) request.snapshot = JSON.parse(evaluate('JSON.stringify(__snapshot())'));
        let requestedSnapshotKey;
        if (snapshotReferences) {
            if (!request.snapshot || typeof request.snapshot !== 'object') throw new Error('Browser operation is missing its DOM snapshot.');
            requestedSnapshotKey = snapshotKey(request.snapshot);
            request.snapshotKey = requestedSnapshotKey;
            if (requestedSnapshotKey === acknowledgedBrowserSnapshotKey) {
                delete request.snapshot;
                request.snapshotRef = requestedSnapshotKey;
            } else {
                delete request.snapshotRef;
            }
        }
        if (Buffer.byteLength(JSON.stringify(request)) > 2 * 1024 * 1024) throw new Error('Browser operation exceeds 2 MiB.');
        Atomics.store(control, 0, 0);
        send({ type: 'browser', id: ++syncId, ...request });
        // Only this dedicated worker blocks. The parent can process WebSocket
        // responses and write the mailbox while the guest's JS stack is intact.
        const remainingBudget = Math.max(0, deadline - Date.now());
        const outcome = Atomics.wait(control, 0, 0, 10000);
        // Waiting is not guest execution. Preserve the remaining turn budget;
        // repeated browser calls must not grant fresh CPU time indefinitely.
        deadline = Date.now() + remainingBudget;
        if (outcome === 'timed-out') throw new Error('Browser operation timed out; it was not replayed.');
        const length = Atomics.load(control, 1);
        if (length < 1 || length > bytes.length) throw new Error('Invalid browser reply.');
        const result = JSON.parse(new TextDecoder().decode(bytes.subarray(0, length)));
        if (snapshotReferences && result.snapshotKey !== requestedSnapshotKey) throw new Error('Browser reply did not acknowledge the requested DOM snapshot.');
        if (!result.ok) throw new Error(String(result.error ?? 'Browser operation failed.'));
        if (snapshotReferences) acknowledgedBrowserSnapshotKey = requestedSnapshotKey;
        return context.newString(JSON.stringify(result.value ?? null));
    });
    expose('__registerModule', (name, source) => { modules.set(context.getString(name), context.getString(source)); });
    expose('__revokeModule', name => { modules.delete(context.getString(name)); });
    expose('__registerFrameLibrary', (url, source) => { frameLibraries.set(context.getString(url), context.getString(source)); });
    expose('__createFrame', (node, htmlHandle) => {
        if (!realm.active) throw new Error('The iframe was destroyed.');
        if (realms.length >= 65) throw new Error('Extension iframe context limit exceeded (64 per session).');
        let depth = 0;
        for (let parent = realm; parent.parent; parent = parent.parent) depth++;
        if (depth >= 16) throw new Error('Extension iframe nesting limit exceeded (16).');
        const child = { id: realms.length, context: runtime.newContext(), active: true, started: false, parent: realm, node: node.dup() };
        realms.push(child);
        installBridges(child);
        const html = context.getString(htmlHandle);
        const frameHTML = /<html[\s>]/i.test(html) ? html : `<html><head></head><body>${html}</body></html>`;
        evaluateIn(child.context, `globalThis.__frameHTML = ${JSON.stringify(frameHTML)};`);
        initializeEnvironment(child.context);
        const parentWindow = context.getProp(context.global, 'window');
        child.context.setProp(child.context.global, 'parent', parentWindow);
        child.context.setProp(child.context.global, 'top', realm.top ?? parentWindow);
        child.top = (realm.top ?? parentWindow).dup();
        child.context.setProp(child.context.global, 'frameElement', node);
        const name = context.getProp(node, 'name');
        child.context.setProp(child.context.global, 'name', name); name.dispose();
        parentWindow.dispose();
        child.window = child.context.getProp(child.context.global, 'window');
        return child.window.dup();
    });
    expose('__destroyFrame', windowHandle => {
        const idHandle = context.getProp(windowHandle, '__realmId');
        const child = realms[context.getNumber(idHandle)]; idHandle.dispose();
        if (child && child !== realms[0]) destroyFrame(child);
    });
    evaluateIn(context, `globalThis.__realmId = ${realm.id};`);
}

function initializeEnvironment(context) {
    evaluateIn(context, `globalThis.Intl = Object.fromEntries(['NumberFormat','DateTimeFormat','Collator','PluralRules','RelativeTimeFormat','ListFormat'].map(name => [name, class {
        constructor(locales, options) { for (const method of ['format','formatToParts','resolvedOptions','compare','select','selectRange']) this[method] = (...args) => JSON.parse(__intl(JSON.stringify({name,locales,options,method,args}))); }
    }]));`);
    evaluateIn(context, environmentSource);
}

function destroyFrame(realm) {
    if (!realm.active) return;
    for (const child of realms) if (child.parent === realm) destroyFrame(child);
    evaluateIn(realm.context, `window.dispatchEvent(new Event('pagehide')); __disposeFrame();`);
    realm.active = false;
    for (const [key, timer] of timers) if (key.startsWith(`${realm.id}:`)) { clearTimeout(timer); timers.delete(key); }
    // Keep the realm alive until worker termination: parent callbacks may still
    // hold guest references. The cumulative context and WASM memory limits bound it.
}

function startFrame(realm) {
    const scripts = JSON.parse(evaluateIn(realm.context, '__frameScripts()'));
    const deferred = [];
    for (let index = 0; index < scripts.length; index++) {
        const script = scripts[index];
        let source = script.text;
        if (script.src) {
            source = modules.get(script.src) ?? frameLibraries.get(script.src);
            if (typeof source !== 'string') throw new Error(`Unpackaged iframe script: ${script.src}`);
        }
        const url = `https://extension.invalid/__frames/${realm.id}/${index}.js`;
        if (script.type === 'module') { modules.set(url, source); deferred.push(url); }
        else evaluateIn(realm.context, source, script.src ?? url);
    }
    evaluateIn(realm.context, `Promise.all(${JSON.stringify(deferred)}.map(url => import(url))).then(() => {
        document.dispatchEvent(new Event('DOMContentLoaded'));
        window.dispatchEvent(new Event('load'));
        frameElement.dispatchEvent(new parent.Event('load'));
    }).catch(error => console.error(error));`);
}

async function start() {
    const engine = await getQuickJS();
    runtime = engine.newRuntime();
    runtime.setMemoryLimit(128 * 1024 * 1024);
    runtime.setMaxStackSize(1024 * 1024);
    runtime.setInterruptHandler(() => failed || Date.now() > deadline);
    context = runtime.newContext();
    const main = { id: 0, context, active: true, started: true };
    realms.push(main);
    deadline = Date.now() + 15000;
    installBridges(main);
    runtime.setModuleLoader(name => {
        const value = modules.get(name);
        if (typeof value !== 'string') return { error: new Error(`Unpackaged extension module: ${name}`) };
        return value;
    }, (base, requested) => new URL(requested, base.startsWith('https:') ? base : 'https://extension.invalid/').href);
    turn(() => {
        initializeEnvironment(context);
        evaluate(workerData.bootstrap);
    }, 15000);
    parentPort.on('message', message => {
        turn(() => { for (const realm of realms) if (realm.active && (!realm.id || ['event', 'resize'].includes(message.type))) evaluateIn(realm.context, `__receive(${JSON.stringify(message)})`); });
        send({ type: 'processed' });
    });
}

start().catch(fail);
