import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeAll, expect, test } from '@jest/globals';
import { USER_DIRECTORY_TEMPLATE } from '../dist/src/constants.js';
import { serverDirectory } from '../dist/src/server-directory.js';
import { setConfigFilePath } from '../dist/src/util.js';
import { writeSettings, readSettings } from '../dist/src/headless/session.js';
import { readGlobalMacros } from '../dist/src/headless/macro-management.js';
import { getTavernHelperRuntime, stopAllTavernHelperRuntimes } from '../dist/src/headless/tavern-helper-runtime.js';

const roots = [];
beforeAll(() => setConfigFilePath(path.join(serverDirectory, 'default/config.yaml')));
afterEach(async () => {
    await stopAllTavernHelperRuntimes();
    for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});
const script = (id, content, extra = {}) => ({ type: 'script', id, name: id, enabled: true, content, ...extra });
async function fixture(content, peers = []) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'native-script-trees-')); roots.push(root);
    const directories = Object.fromEntries(Object.entries(USER_DIRECTORY_TEMPLATE).map(([key, value]) => [key, path.join(root, value)]));
    for (const directory of Object.values(directories)) fs.mkdirSync(directory, { recursive: true });
    writeSettings(directories, { main_api: 'openai', power_user: { quote_text_color: 'rgb(1, 2, 3)' },
        extension_settings: { tavern_helper: { script: { enabled: { global: true }, scripts: [script('controller', content), ...peers] } } },
    });
    const session = { handle: path.basename(root), directories, settings: readSettings(directories), userName: 'Reader', extensionSettings: {} };
    const runtime = getTavernHelperRuntime(session);
    const started = await runtime.setMode(session, 'native', runtime.getStatus(session).revision, {});
    const trees = () => readSettings(directories).extension_settings.tavern_helper.script.scripts;
    return { session, runtime, started, trees, data: () => trees().find(tree => tree.id === 'controller').data };
}

test('macro-like explicit unregister uses source identity across scripts while retirement only clears owned entries', async () => {
    const f = await fixture(`
        let registration;
        eventOn('register-a', () => { registration = registerMacroLike(/marker/gi, () => 'A'); });
        eventOn('release-a', () => registration.unregister());
        eventOn('probe-macro', () => insertOrAssignVariables({ output: substitudeMacros('MARKER marker') }, { type: 'script' }));
    `, [script('peer', `
        let registration;
        eventOn('register-b', () => { registration = TavernHelper._bind._registerMacroLike(/marker/g, () => 'B'); });
        eventOn('release-b', () => registration.unregister());
        eventOn('unregister-b', () => unregisterMacroLike(/marker/m));
    `)]);
    const probe = async expected => {
        await f.runtime.emit('probe-macro');
        expect(f.data().output).toBe(expected);
    };
    await f.runtime.emit('register-a');
    await f.runtime.emit('register-b');
    await probe('A A');
    await f.runtime.emit('unregister-b');
    await probe('MARKER marker');
    await f.runtime.emit('unregister-b');
    await probe('MARKER marker');

    await f.runtime.emit('register-a');
    await f.runtime.emit('register-b');
    await f.runtime.emit('release-b');
    await probe('MARKER marker');
    await f.runtime.emit('register-b');
    await probe('MARKER B');
    await f.runtime.emit('release-a');
    await probe('MARKER marker');

    await f.runtime.emit('register-b');
    await f.runtime.emit('register-a');
    const keyOf = id => f.runtime.getStatus(f.session).scripts.find(item => item.id === id).key;
    await f.runtime.restartScript(f.session, keyOf('controller'));
    await probe('MARKER B');
    await f.runtime.restartScript(f.session, keyOf('peer'));
    await probe('MARKER marker');
    expect(f.runtime.getStatus(f.session).diagnostics).toEqual([]);
});

test('tree replacement and synchronous updaters expose normalized isolated results in the same callback', async () => {
    const f = await fixture(`
        eventOn('normalize', () => {
            const option = { type: 'global' };
            const result = updateScriptTreesWith(trees => [...trees, {
                type: 'folder', id: 123, name: null, unknown: true, scripts: [{
                    id: false, name: 17, content: null, info: false,
                    button: { buttons: [{ name: 42, visible: true, unknown: true }], unknown: true },
                    data: null, export_with: { data: 'invalid', button: false, unknown: true }, unknown: true,
                }],
            }], option);
            const observed = getScriptTrees(option);
            result[1].scripts[0].name = 'detached';
            const immediate = getScriptTrees(option);
            const returned = replaceScriptTrees(immediate, option);
            insertOrAssignVariables({ isArray: Array.isArray(result), returnedVoid: returned === undefined, observed, immediate }, { type: 'script' });
        });
    `);
    await f.runtime.emit('normalize');
    const child = { type: 'script', id: 'false', name: '17', enabled: false, content: 'null', info: 'false',
        button: { enabled: true, buttons: [{ name: '42', visible: true }] }, data: {}, export_with: { data: true, button: false } };
    const folder = { type: 'folder', id: '123', name: 'null', enabled: false, icon: 'fa-solid fa-folder', color: 'rgb(1, 2, 3)', scripts: [child] };
    expect(f.data()).toMatchObject({ isArray: true, returnedVoid: true, observed: [expect.anything(), folder], immediate: [expect.anything(), folder] });
    expect(f.trees()[1]).toEqual(folder);
    expect(f.runtime.getStatus(f.session).diagnostics).toEqual([]);
});

test('loading trees normalizes disabled scripts and folders once, retaining generated IDs across reads', async () => {
    const f = await fixture(`
        eventOn('read', () => {
            const first = getScriptTrees({ type: 'global' });
            const second = getScriptTrees({ type: 'global' });
            first[1].name = 'detached';
            insertOrAssignVariables({ second, sameIds: first[1].id === second[1].id && first[2].scripts[0].id === second[2].scripts[0].id }, { type: 'script' });
        });
    `, [{ type: 'script', vendor: true }, { type: 'folder', scripts: [{ type: 'script' }], vendor: true }]);
    await f.runtime.emit('read');
    const { second, sameIds } = f.data();
    expect(sameIds).toBe(true);
    expect(second[1]).toEqual({ type: 'script', enabled: false, name: '', id: expect.any(String), content: '', info: '', button: { enabled: true, buttons: [] }, data: {}, export_with: { data: true, button: true } });
    expect(second[2]).toEqual({ type: 'folder', enabled: false, name: '', id: expect.any(String), icon: 'fa-solid fa-folder', color: 'rgb(1, 2, 3)', scripts: [expect.objectContaining({ type: 'script', id: expect.any(String), enabled: false })] });
    expect(second[1].id).not.toBe(second[2].scripts[0].id);
});

test('asynchronous updaters resolve normalized clones and preserve rejection without partial writes', async () => {
    const f = await fixture(`
        eventOn('async-tree', async () => {
            const pending = updateScriptTreesWith(async trees => [...trees, { type: 'script', name: 7 }], { type: 'global' });
            const result = await pending;
            const normalized = result[1];
            result.pop();
            let rejected;
            try { await updateScriptTreesWith(async () => { throw Error('updater failed'); }, { type: 'global' }); }
            catch (error) { rejected = String(error); }
            insertOrAssignVariables({ normalized, retained: getScriptTrees({ type: 'global' }).length, rejected }, { type: 'script' });
        });
    `);
    await f.runtime.emit('async-tree');
    expect(f.data()).toMatchObject({ normalized: { name: '7', type: 'script', enabled: false, button: { enabled: true, buttons: [] } }, retained: 2, rejected: expect.stringContaining('updater failed') });
    expect(f.trees()[1].name).toBe('7');
    expect(f.runtime.getStatus(f.session).diagnostics).toEqual([]);
});

test.each([
    [{ type: 'script', enabled: 'yes' }],
    [{ type: 'script', button: { buttons: [{ name: 'missing visibility' }] } }],
    [{ type: 'folder', scripts: [{ type: 'folder' }] }],
    [{ name: 'missing discriminator' }],
].map(trees => [trees]))('invalid replacement throws synchronously before changing any tree: %j', async invalid => {
    const f = await fixture(`
        eventOn('invalid-tree', () => {
            const before = getScriptTrees({ type: 'global' });
            let error;
            try { replaceScriptTrees(${JSON.stringify(invalid)}, { type: 'global' }); }
            catch (cause) { error = String(cause); }
            insertOrAssignVariables({ caught: typeof error === 'string', unchanged: _.isEqual(before, getScriptTrees({ type: 'global' })) }, { type: 'script' });
        });
    `);
    await f.runtime.emit('invalid-tree');
    expect(f.data()).toEqual({ caught: true, unchanged: true });
    expect(f.runtime.getStatus(f.session).diagnostics).toEqual([]);
});

test('tree reconciliation starts changed code, removes disabled scripts and retains unaffected realm state', async () => {
    const counter = `let n = 0; eventOn('tick', () => insertOrAssignVariables({ n: ++n }, { type: 'script' }));`;
    const replacement = `insertOrAssignVariables({ replacementRan: true }, { type: 'script' }); ${counter}`;
    const f = await fixture(`
        ${counter}
        eventOn('change-tree', () => {
            updateScriptTreesWith(trees => trees.map(tree => tree.id === 'changed' ? { ...tree, content: ${JSON.stringify(replacement)} } : tree.id === 'removed' ? { ...tree, enabled: false } : tree), { type: 'global' });
        });
    `, [script('changed', counter), script('retained', counter), script('removed', counter)]);
    await f.runtime.emit('tick');
    await f.runtime.emit('change-tree');
    await f.runtime.emit('tick');
    const byId = Object.fromEntries(f.trees().map(tree => [tree.id, tree]));
    expect(byId.controller.data.n).toBe(2);
    expect(byId.retained.data.n).toBe(2);
    expect(byId.changed.data).toEqual({ n: 1, replacementRan: true });
    expect(byId.removed.data.n).toBe(1);
    expect(f.runtime.getStatus(f.session).scripts.map(item => item.id).sort()).toEqual(['changed', 'controller', 'retained']);
    expect(f.runtime.getStatus(f.session).diagnostics).toEqual([]);
});

test('duplicate enabled IDs fail before mutating script state or scheduling a replacement', async () => {
    const f = await fixture(`
        eventOn('duplicate-tree', () => {
            let message;
            try { updateScriptTreesWith(trees => [...trees, { type: 'script', id: 'controller', enabled: true }], { type: 'global' }); }
            catch (error) { message = String(error); }
            insertOrAssignVariables({ message, ids: getScriptTrees({ type: 'global' }).map(tree => tree.id) }, { type: 'script' });
        });
    `);
    await f.runtime.emit('duplicate-tree');
    expect(f.data()).toEqual({ message: expect.stringContaining('Duplicate enabled script ID'), ids: ['controller'] });
    expect(f.trees().map(tree => tree.id)).toEqual(['controller']);
});

test('thenable updaters normalize before resolving and immediately publish retained script buttons', async () => {
    const f = await fixture(`
        eventOn('thenable', async () => {
            const result = await updateScriptTreesWith(trees => ({ then(resolve) {
                trees[0].button.buttons = [{ name: 123, visible: true, vendor: true }];
                resolve(trees);
            } }), { type: 'global' });
            insertOrAssignVariables({ button: result[0].button.buttons[0], enabled: getAllEnabledScriptButtons().controller }, { type: 'script' });
        });
    `);
    await f.runtime.emit('thenable');
    expect(f.data()).toEqual({ button: { name: '123', visible: true }, enabled: [{ button_id: expect.any(String), button_name: '123' }] });
    expect(f.runtime.getStatus(f.session).scripts[0].buttons).toEqual([{ name: '123', visible: true }]);
});

test('several synchronous tree edits reconcile only the final enabled scripts', async () => {
    const f = await fixture(`
        eventOn('batch', () => {
            updateScriptTreesWith(trees => [...trees, { type: 'script', id: 'transient', enabled: true, content: "insertOrAssignVariables({ transientRan: true }, { type: 'global' });" }], { type: 'global' });
            const final = getScriptTrees({ type: 'global' }).filter(tree => tree.id !== 'transient');
            final.push({ type: 'script', id: 'final', enabled: true, content: "insertOrAssignVariables({ finalRan: true }, { type: 'global' });" });
            replaceScriptTrees(final, { type: 'global' });
        });
    `);
    await f.runtime.emit('batch');
    expect(readGlobalMacros(f.session).variables).toEqual({ finalRan: true });
    expect(f.trees().map(tree => tree.id)).toEqual(['controller', 'final']);
    expect(f.runtime.getStatus(f.session).diagnostics).toEqual([]);
});

test('persistence conflicts remain visible and fence further tree writes without overwriting external edits', async () => {
    const f = await fixture(`
        eventOn('conflicting-tree', changeDisk => {
            updateScriptTreesWith(trees => [...trees, { type: 'script', id: 'staged' }], { type: 'global' });
            changeDisk();
        });
        eventOn('retry-tree', report => {
            try { replaceScriptTrees([], { type: 'global' }); report('unexpected success'); }
            catch (error) { report(String(error)); }
        });
    `);
    await f.runtime.emit('conflicting-tree', [() => {
        const settings = readSettings(f.session.directories);
        settings.extension_settings.tavern_helper.external = 'newer';
        writeSettings(f.session.directories, settings);
    }]);
    expect(f.trees().map(tree => tree.id)).toEqual(['controller']);
    expect(readSettings(f.session.directories).extension_settings.tavern_helper.external).toBe('newer');
    expect(f.runtime.getStatus(f.session).diagnostics).toContainEqual(expect.objectContaining({ message: expect.stringContaining('changed externally') }));
    let failure;
    await f.runtime.emit('retry-tree', [message => { failure = message; }]);
    expect(failure).toContain('changed externally');
    expect(f.trees().map(tree => tree.id)).toEqual(['controller']);
});

test('new and disabled script buttons reflect the current tree before any realm lifecycle flush', async () => {
    const f = await fixture(`
        eventOn('immediate-catalog', report => {
            replaceScriptTrees([
                { type: 'script', id: 'controller', name: 'Updated name', info: 'Updated info', enabled: true, content: "insertOrAssignVariables({ started: true }, { type: 'script' });", button: { buttons: [{ name: 'Before', visible: true }] } },
                { type: 'script', id: 'new', enabled: true, button: { buttons: [{ name: 'New', visible: true }] } },
                { type: 'script', id: 'removed', enabled: false, button: { buttons: [{ name: 'Old', visible: true }] } },
            ], { type: 'global' });
            const before = { name: getScriptName(), info: getScriptInfo(), buttons: getScriptButtons(), catalog: getAllEnabledScriptButtons() };
            replaceScriptInfo('Later info');
            replaceScriptButtons([{ name: 'Later', visible: true }]);
            report({ before, after: { info: getScriptInfo(), buttons: getScriptButtons() } });
        });
    `, [script('removed', '', { button: { enabled: true, buttons: [{ name: 'Old', visible: true }] } })]);
    let observed;
    await f.runtime.emit('immediate-catalog', [value => { observed = value; }]);
    expect(observed).toEqual({ before: {
        name: 'Updated name', info: 'Updated info', buttons: [{ name: 'Before', visible: true }],
        catalog: { controller: [{ button_id: expect.any(String), button_name: 'Before' }], new: [{ button_id: expect.any(String), button_name: 'New' }] },
    }, after: { info: 'Later info', buttons: [{ name: 'Later', visible: true }] } });
    expect(f.trees()[0]).toMatchObject({ info: 'Later info', button: { buttons: [{ name: 'Later', visible: true }] }, data: { started: true } });
    expect(f.runtime.getStatus(f.session).diagnostics).toEqual([]);
});

test('a self-removed script immediately reads empty metadata and its bound metadata setters become no-ops', async () => {
    const f = await fixture(`
        eventOn('remove-self', report => {
            replaceScriptTrees([{ type: 'script', id: 'remaining', enabled: true }], { type: 'global' });
            replaceScriptInfo('Must not reappear');
            replaceScriptButtons([{ name: 'Must not reappear', visible: true }]);
            report({ name: getScriptName(), info: getScriptInfo(), buttons: getScriptButtons(), catalog: getAllEnabledScriptButtons() });
        });
    `);
    let observed;
    await f.runtime.emit('remove-self', [value => { observed = value; }]);
    expect(observed).toEqual({ name: '', info: '', buttons: [], catalog: {} });
    expect(f.trees()).toEqual([expect.objectContaining({ id: 'remaining', info: '', button: { enabled: true, buttons: [] } })]);
    expect(f.runtime.getStatus(f.session).scripts.map(item => item.id)).toEqual(['remaining']);
    expect(f.runtime.getStatus(f.session).diagnostics).toEqual([]);
});

test('direct context events keep raw arguments, duplicate positions and script isolation independently of Helper subscriptions', async () => {
    const f = await fixture(`
        const ctx = SillyTavern.getContext(), bus = ctx.eventSource, event = ctx.event_types.MESSAGE_SENT;
        const calls = [];
        function shared(id) { calls.push([this === bus ? 'raw' : 'wrapped', id]); }
        eventOn(event, shared);
        const result = bus.on(event, shared);
        bus.on(event, shared);
        bus.makeFirst(event, shared);
        bus.once(event, id => calls.push(['once', id]));
        bus.removeListener(event, shared);
        eventOn('probe-direct', async report => {
            await bus.emit(event, '07x');
            eventClearEvent(event);
            bus.emitAndWait(event, 'literal');
            bus.removeListener(event, shared);
            await bus.emit(event, 'removed');
            report([ctx.event_types === ctx.eventTypes, SillyTavern.event_types === tavern_events, result === undefined, calls]);
        });
    `, [script('peer', `
        const calls = [];
        SillyTavern.eventSource.on(tavern_events.MESSAGE_SENT, id => calls.push(id));
        eventOn('probe-peer', report => report(calls));
    `)]);
    let observed;
    await f.runtime.emit('probe-direct', [value => { observed = value; }]);
    expect(observed).toEqual([true, true, true, [['wrapped', 7], ['raw', '07x'], ['once', '07x'], ['raw', 'literal']]]);
    await f.runtime.emit('probe-peer', [value => { observed = value; }]);
    expect(observed).toEqual(['07x', 'literal', 'removed']);
    expect(f.runtime.getStatus(f.session).diagnostics).toEqual([]);
});

test('equal button writes leave externally edited script settings alone and legacy registration returns void', async () => {
    const f = await fixture(`
        replaceScriptButtons([{ name: 'Run', visible: true }]);
        const registration = eventOnButton('Run', report => report(registration === undefined));
        eventOn('repeat', async report => {
            replaceScriptButtons([{ visible: true, name: 'Run' }]);
            await updateScriptButtonsWith(async current => current);
            const buttons = appendInexistentScriptButtons([{ name: 'Run', visible: false }]);
            report({ event: getButtonEvent('Run'), buttons });
        });
    `);
    const settings = readSettings(f.session.directories);
    settings.extension_settings.tavern_helper.script.scripts[0].info = 'Edited externally';
    writeSettings(f.session.directories, settings);
    let observed;
    await f.runtime.emit('repeat', [value => { observed = value; }]);
    expect(observed.buttons).toEqual([{ name: 'Run', visible: true }]);
    let registered;
    await f.runtime.emit(observed.event, [value => { registered = value; }]);
    expect(registered).toBe(true);
    expect(f.runtime.getStatus(f.session).diagnostics).toEqual([]);
    expect(f.trees()[0].info).toBe('Edited externally');
});

test('button updaters accept callable thenables and retain synchronous append return semantics', async () => {
    const f = await fixture(`
        eventOn('button-thenable', async () => {
            function result() {}
            result.then = resolve => resolve([{ name: 'Async', visible: true }]);
            const asynchronous = await updateScriptButtonsWith(() => result);
            const appended = appendInexistentScriptButtons([{ name: 'Async', visible: false }, { name: 'Sync', visible: true }]);
            insertOrAssignVariables({ asynchronous, appended, synchronous: Array.isArray(appended) }, { type: 'script' });
        });
    `);
    await f.runtime.emit('button-thenable');
    expect(f.data()).toEqual({ asynchronous: [{ name: 'Async', visible: true }], appended: [{ name: 'Async', visible: true }, { name: 'Sync', visible: true }], synchronous: true });
    expect(f.trees()[0].button.buttons).toEqual([{ name: 'Async', visible: true }, { name: 'Sync', visible: true }]);
});

test('button catalogs retain prototype-named script IDs as ordinary own entries', async () => {
    const f = await fixture(`eventOn('catalog', report => report(getAllEnabledScriptButtons()));`, [script('__proto__', '', { button: { enabled: true, buttons: [{ name: 'Run', visible: true }] } })]);
    let catalog;
    await f.runtime.emit('catalog', [value => { catalog = value; }]);
    expect(Object.getPrototypeOf(catalog)).toBe(Object.prototype);
    expect(Object.hasOwn(catalog, '__proto__')).toBe(true);
    expect(catalog.__proto__).toEqual([{ button_id: expect.any(String), button_name: 'Run' }]);
});

test('same-callback variable writes address changed code and newly enabled definitions before their realms start', async () => {
    const f = await fixture(`
        eventOn('live-variables', report => {
            replaceScriptTrees([
                { type: 'script', id: 'controller', enabled: true, content: "insertOrAssignVariables({ started: true }, { type: 'script' });", data: { retained: true } },
                { type: 'script', id: 'future', enabled: true, content: "insertOrAssignVariables({ seen: getVariables({ type: 'script' }).written }, { type: 'script' });", data: { keep: true } },
            ], { type: 'global' });
            insertOrAssignVariables({ immediate: true }, { type: 'script' });
            TavernHelper.insertOrAssignVariables({ written: 3 }, { type: 'script', script_id: 'future' });
            report({ current: getVariables({ type: 'script' }), future: TavernHelper.getVariables({ type: 'script', script_id: 'future' }) });
        });
    `);
    let observed;
    await f.runtime.emit('live-variables', [value => { observed = value; }]);
    expect(observed).toEqual({ current: { retained: true, immediate: true }, future: { keep: true, written: 3 } });
    expect(f.trees().map(tree => tree.data)).toEqual([{ retained: true, immediate: true, started: true }, { keep: true, written: 3, seen: 3 }]);
    expect(f.runtime.getStatus(f.session).diagnostics).toEqual([]);
});

test('removed current and explicit script-variable destinations read empty objects and ignore writes before teardown', async () => {
    const f = await fixture(`
        eventOn('remove-variable-target', report => {
            replaceScriptTrees([{ type: 'script', id: 'remaining', enabled: true }], { type: 'global' });
            replaceVariables({ mustNotReappear: true }, { type: 'script' });
            TavernHelper.replaceVariables({ mustNotReappear: true }, { type: 'script', script_id: 'controller' });
            report({ current: getVariables({ type: 'script' }), explicit: TavernHelper.getVariables({ type: 'script', script_id: 'controller' }) });
        });
    `);
    let observed;
    await f.runtime.emit('remove-variable-target', [value => { observed = value; }]);
    expect(observed).toEqual({ current: {}, explicit: {} });
    expect(f.trees()).toEqual([expect.objectContaining({ id: 'remaining', data: {} })]);
    expect(f.runtime.getStatus(f.session).diagnostics).toEqual([]);
});

test.each([false, true])('pending script-variable updaters reject a replaced definition even when its data is identical; explicit=%s', async explicit => {
    const f = await fixture(`
        eventOn('replace-pending-target', async report => {
            const pending = ${explicit ? 'TavernHelper.' : ''}updateVariablesWith(async data => { await Promise.resolve(); return { ...data, late: true }; }, { type: 'script', script_id: 'controller' });
            replaceScriptTrees(getScriptTrees({ type: 'global' }), { type: 'global' });
            try { await pending; report('unexpected success'); }
            catch (error) { report(String(error)); }
        });
    `);
    let failure;
    await f.runtime.emit('replace-pending-target', [value => { failure = value; }]);
    expect(failure).toContain('Script target changed');
    expect(f.data()).toEqual({});
    expect(f.runtime.getStatus(f.session).diagnostics).toEqual([]);
});

test('both bound and explicitly targeted variable updaters accept callable thenables', async () => {
    const f = await fixture(`
        eventOn('variable-thenables', async () => {
            function bound() {}
            bound.then = resolve => resolve({ bound: true });
            await updateVariablesWith(() => bound, { type: 'script' });
            await TavernHelper.updateVariablesWith(before => {
                function explicit() {}
                explicit.then = resolve => resolve({ ...before, explicit: true });
                return explicit;
            }, { type: 'script', script_id: 'controller' });
        });
    `);
    await f.runtime.emit('variable-thenables');
    expect(f.data()).toEqual({ bound: true, explicit: true });
    expect(f.runtime.getStatus(f.session).diagnostics).toEqual([]);
});

test.each([
    ['function data', `[{ type: 'script', data: { value: () => true } }]`],
    ['symbol data', `[{ type: 'script', data: { value: Symbol('not-cloneable') } }]`],
    ['cyclic data', `(() => { const value = {}; value.self = value; return [{ type: 'script', data: { value } }]; })()`],
    ['excessive nesting', `[{ type: 'script', data: { value: Array.from({ length: 70 }).reduce(value => ({ value }), {}) } }]`],
    ['oversized data', `[{ type: 'script', data: { value: 'x'.repeat(7 * 1024 * 1024) } }]`],
    ['excessive tree count', `Array.from({ length: 10001 }, (_, index) => ({ type: 'script', id: String(index) }))`],
])('invalid native %s rejects before publishing and does not poison later valid saves', async (_name, expression) => {
    const f = await fixture(`
        eventOn('invalid-native-tree', report => {
            const before = getScriptTrees({ type: 'global' });
            let caught = false;
            try { replaceScriptTrees(${expression}, { type: 'global' }); }
            catch { caught = true; }
            const unchanged = _.isEqual(before, getScriptTrees({ type: 'global' }));
            insertOrAssignVariables({ recovered: true }, { type: 'script' });
            report({ caught, unchanged });
        });
    `);
    let observed;
    await f.runtime.emit('invalid-native-tree', [value => { observed = value; }]);
    expect(observed).toEqual({ caught: true, unchanged: true });
    expect(f.trees()).toEqual([expect.objectContaining({ id: 'controller', data: { recovered: true } })]);
    expect(f.runtime.getStatus(f.session).diagnostics).toEqual([]);
});
