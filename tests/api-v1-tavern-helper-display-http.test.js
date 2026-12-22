import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { runInNewContext } from 'node:vm';
import express from 'express';
import { afterEach, beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { router } from '../dist/src/endpoints/api-v1.js';
import { DEFAULT_USER, USER_DIRECTORY_TEMPLATE } from '../dist/src/constants.js';
import { readSettings, writeSettings } from '../dist/src/headless/session.js';
import { saveCharacter } from '../dist/src/headless/character-management.js';
import { write as writePng } from '../dist/src/character-card-parser.js';
import { saveGroup } from '../dist/src/headless/group-management.js';
import { ackNativeDisplaySurface, clearNativeDisplaySurfaces, dispatchNativeDisplayCommand, registerNativeDisplaySurface } from '../dist/src/headless/tavern-helper-display-transport.js';
import { createNativeDisplayApi } from '../dist/src/headless/tavern-helper-display.js';
import { NativeHelperFunctionTools } from '../dist/src/headless/tavern-helper-native-tools.js';
import { stopAllTavernHelperRuntimes } from '../dist/src/headless/tavern-helper-runtime.js';
import { serverDirectory } from '../dist/src/server-directory.js';
import { setConfigFilePath } from '../dist/src/util.js';
import { createGeneration, clearGenerations, complete } from '../dist/src/headless/generation-store.js';

let root, directories, server, base;
const selection = { kind: 'character', id: 'display-card', chatId: 'Display' };
const surfaceRoute = '/tavern-helper/display/surface';
const chatFile = (target = selection) => target.kind === 'group' ? path.join(directories.groupChats, `${target.chatId}.jsonl`) : path.join(directories.chats, target.id, `${target.chatId}.jsonl`);

async function request(resource, method = 'GET', body, account = 'display-http') {
    const response = await fetch(base + resource, {
        method,
        headers: { 'Content-Type': 'application/json', 'X-Test-Account': account },
        body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, body: await response.json(), headers: response.headers };
}
async function renderedView(target = selection) {
    const response = target.kind === 'group'
        ? await request(`/groups/${target.id}/chats/${target.chatId}/render`, 'POST', {})
        : await request(`/chats/${target.chatId}/render`, 'POST', { characterId: target.id });
    expect(response.status).toBe(200);
    return {
        epoch: randomUUID(), revision: response.body.revision, headerPresent: response.body.headerPresent,
        nodes: response.body.messages.filter(row => typeof row.mes === 'string').map(row => ({
            nodeId: randomUUID(), index: row.index, messageId: row.index - (response.body.headerPresent ? 1 : 0),
        })),
    };
}
async function connect(target = selection) {
    const view = await renderedView(target);
    const response = await request(surfaceRoute, 'POST', { selection: target, view });
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    return { surfaceId: response.body.surfaceId, view };
}
const poll = surface => request(surfaceRoute + '/poll', 'POST', surface);
async function nextCommand(surface) {
    const deadline = Date.now() + 1500;
    do {
        const response = await poll(surface);
        expect(response.status).toBe(200);
        if (response.body.commands.length) {
            const command = response.body.commands[0];
            if (command.echo?.awaitDismissal || command.action === 'showPopup' || command.action === 'showDialog' || command.action === 'showButtons' || command.action === 'showIconPicker' || command.action === 'showInput' || command.action === 'showTagImport' || command.action === 'sendInput' || command.action === 'readClipboard') expect(response.body.dialogCommandId).toBe(command.id);
            else expect(response.body).not.toHaveProperty('dialogCommandId');
            return command;
        }
        await new Promise(resolve => setTimeout(resolve, 10));
    } while (Date.now() < deadline);
    throw new Error('No display command was admitted.');
}
const commandBody = (surface, action, extra = {}) => ({
    requestId: randomUUID(), selection, surfaceId: surface.surfaceId, epoch: surface.view.epoch, action, ...extra,
});
const ack = (surface, command, result, view = surface.view) => request(surfaceRoute + '/ack', 'POST', {
    surfaceId: surface.surfaceId, commandId: command.id, ok: true, view, result,
});
const inputOptions = () => ({ defaultValue: '', rows: 4, wide: false, large: false, okButton: 'Ok', placeholder: '', tooltip: '', submitOnEnter: true });
const tagImportPreview = () => ({ revision: 'a'.repeat(64), characterName: '<b>Character</b>', mode: 'ask', candidates: [{ kind: 'existing', name: 'Same' }, { kind: 'new', name: '<img src=x>' }, { kind: 'folder', name: 'Folder' }, { kind: 'existing', name: 'Same' }] });
async function startNative(target = selection) {
    const mode = await request('/tavern-helper/runtime');
    expect((await request('/tavern-helper/runtime/mode', 'PUT', {
        mode: 'native', expectedRevision: mode.body.revision, ...(target.kind === 'group' ? { groupId: target.id } : { characterId: target.id }), chatId: target.chatId,
    })).status).toBe(200);
    return (await request('/tavern-helper/runtime')).body.scripts[0].key;
}

function groupConversation(header = true) {
    const target = { ...selection, kind: 'group' };
    const session = { handle: 'display-http', directories };
    for (const id of [target.id, 'alias']) saveGroup(session, { groupId: id, group: { name: id, members: [], chats: [target.chatId], chat_id: target.chatId } });
    const rows = fs.readFileSync(chatFile(), 'utf8').split('\n');
    fs.writeFileSync(chatFile(target), (header ? rows : rows.slice(1)).join('\n'));
    return target;
}

beforeAll(() => setConfigFilePath(path.join(serverDirectory, 'default/config.yaml')));
beforeEach(async () => {
    process.env.SILLYTAVERN_API_V1_ENABLED = 'true';
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-display-http-'));
    directories = Object.fromEntries(Object.entries(USER_DIRECTORY_TEMPLATE).map(([key, value]) => [key, path.join(root, value)]));
    for (const directory of Object.values(directories)) fs.mkdirSync(directory, { recursive: true });
    writeSettings(directories, {
        main_api: 'openai', oai_settings: { chat_completion_source: 'openai', openai_model: 'test-model' }, vendor: { keep: true },
        extension_settings: { tavern_helper: { script: { enabled: { global: true }, scripts: [{
            type: 'script', id: 'display-proof', name: 'Display proof', enabled: true,
            content: `eventOn('display-read', async () => {
                const surface = nativeDisplay.getSurface();
                if (!surface.connected) throw Error('Display is not connected');
                const nodes = await TavernHelper.nativeDisplay.query(surface.handle, 0);
                const text = await nativeDisplay.readText(nodes[0].handle);
                console.info('Display confirmed: ' + text);
            });
            eventOn('display-copy', async text => {
                await builtin.copyText(text);
                console.info('Clipboard confirmed: ' + text);
            });
            eventOn('display-controls', enabled => {
                if (enabled) SillyTavern.activateSendButtons();
                else SillyTavern.getContext().deactivateSendButtons();
            });
            eventOn('display-swipe-controls', async action => {
                const swipe = SillyTavern.getContext().swipe;
                if (action === 'hide') SillyTavern.swipe.hide({ hideCounters: true });
                if (action === 'show') swipe.show();
                if (action === 'refresh') console.info('Refresh: ' + swipe.refresh(true, false));
                console.info(action + ': ' + swipe.isAllowed());
                if (action === 'hide') await swipe.right();
            });
            eventOn('display-context-message', () => {
                const ctx = SillyTavern.getContext();
                const first = ctx.chat[0];
                first.extra = { display_text: 'projected' };
                if (ctx.addOneMessage !== builtin.addOneMessage || SillyTavern.addOneMessage !== ctx.addOneMessage) throw Error('Inconsistent context aliases');
                ctx.addOneMessage(first, { scroll: false });
                ctx.updateMessageBlock(0, { mes: 'ignore' }, { rerenderMessage: false });
                first.extra.display_text = '';
                SillyTavern.updateMessageBlock(0, first);
                if ('swipes' in first || 'swipe_id' in first) throw Error('Redraw changed the chat draft');
                ctx.updateMessageBlock(0, Object.freeze({ mes: 'fallback', extra: { display_text: null } }));
            });
            eventOn('display-message', () => {
                const row = { name: 'Reader', mes: '**local**', extra: { hidden: 'not transmitted' } };
                builtin.addOneMessage(row, { showSwipes: false });
                row.mes = 'later';
                builtin.addOneMessage(row, { insertAfter: 0, insertBefore: 3, scroll: false });
            });
            eventOn('display-editor', () => {
                builtin.reloadEditorDebounced('First', true);
                builtin.reloadEditorDebounced('Second');
                SillyTavern.reloadWorldInfoEditor('Forest', true);
            });
            eventOn('display-prompt', mode => {
                if (mode === 'burst') {
                    builtin.renderPromptManagerDebounced();
                    builtin.promptManager.renderDebounced(false);
                } else if (mode === 'order') builtin.promptManager.render(false);
                else builtin.renderPromptManager();
            });
            eventOn('display-reload', async () => {
                console.info('Reload confirmed: ' + await builtin.reloadChatWithoutEvents());
            });
            const replyContext = SillyTavern.getContext();
            replyContext.registerSlashCommand('loader-log', (_args, value) => { console.info('callback:' + value); return ''; });
            eventOn('display-loader', async command => {
                const loader = replyContext.loader;
                if (command === 'empty') {
                    const empty = loader.Handle.EMPTY;
                    await empty.stop(); await empty.hide();
                    console.info('empty:' + [empty.id === undefined, empty.isActive, await loader.hide(empty), loader.isBlocking()].join(':'));
                    return;
                }
                if (command === 'inspect') {
                    console.info('active:' + loader.active().map(item => item.slug).join(',') + ':' + loader.isBlocking());
                } else if (command === 'legacy') replyContext.showLoader();
                else if (command === 'clear') await replyContext.hideLoader();
                else if (command === 'hide') console.info('hidden:' + await loader.hide(loader.get(loader.active()[0].id)));
                else console.info('result:' + await triggerSlash(command));
            });
            let pauseReply = false;
            replyContext.eventSource.on(replyContext.eventTypes.MESSAGE_RECEIVED, async (id, type) => {
                console.info('Received reply: ' + id + ':' + type + ':' + replyContext.chat[id].mes);
                if (pauseReply) await new Promise(resolve => eventOnce('display-reply-continue', resolve));
            });
            replyContext.registerSlashCommand('display-row', async (_, mode) => {
                if (mode === 'refresh') await TavernHelper.refreshOneMessage(0);
                else if (mode === 'legacy') await setChatMessage('Changed', 0);
                else if (mode === 'insert') await createChatMessages([{ role: 'user', message: 'New' }]);
                else await setChatMessages([{ message_id: 0, message: 'Changed' }], { refresh: 'all' });
                console.info('Row confirmed');
                return '';
            });
            replyContext.registerSlashCommand('display-save', async () => {
                await replyContext.saveReply({ getMessage: 'From slash' });
                console.info('Slash save confirmed');
                return '';
            });
            eventOn('display-reply', async mode => {
                pauseReply = mode === 'pause';
                await replyContext.saveReply({ getMessage: 'Saved reply', fromStreaming: mode === 'stream' });
                console.info('Reply confirmed');
            });
            eventOn('display-system', () => {
                const result = SillyTavern.sendSystemMessage('generic', 'Saved note');
                console.info('Note: ' + typeof result + ':' + replyContext.chat.at(-1).mes);
            });
            let renderMode;
            eventOn('display-reload-render', async mode => {
                renderMode = mode;
                await builtin.reloadAndRenderChatWithoutEvents();
                console.info('Rendered reload confirmed');
            });
            eventOn(tavern_events.USER_MESSAGE_RENDERED, async id => {
                console.info('Rendered user: ' + typeof id + ':' + JSON.stringify(id));
                if (renderMode === 'error') throw Error('Rendered listener failed');
                if (renderMode === 'pause') await new Promise(resolve => eventOnce('display-render-continue', resolve));
            });
            eventOn(tavern_events.USER_MESSAGE_RENDERED, id => console.info('Rendered trailing user: ' + typeof id + ':' + JSON.stringify(id)));
            eventOn(tavern_events.CHARACTER_MESSAGE_RENDERED, id => console.info('Rendered character: ' + typeof id + ':' + JSON.stringify(id)));
            eventOn('display-input', async text => {
                const result = await triggerSlashWithResult('/setinput ' + JSON.stringify(text));
                const current = await nativeDisplay.readInput(nativeDisplay.getSurface().handle);
                console.info('Composer confirmed: ' + JSON.stringify({ result, current }));
            });
            eventOn('display-quick-reply', async command => {
                console.info('QuickReply confirmed: ' + JSON.stringify(await triggerSlashWithResult(command)));
            });`,
        }] } } },
    });
    const app = express();
    app.use(express.json({ limit: '8mb' }));
    app.use((req, _res, next) => {
        req.user = { profile: { ...DEFAULT_USER, handle: req.get('X-Test-Account') || 'display-http' }, directories };
        next();
    });
    app.use('/api/v1', router);
    server = await new Promise(resolve => { const value = app.listen(0, '127.0.0.1', () => resolve(value)); });
    base = `http://127.0.0.1:${server.address().port}/api/v1`;
    const card = { spec: 'chara_card_v2', spec_version: '2.0', data: { name: 'Display Character', description: '', extensions: {} } };
    expect((await request('/characters', 'POST', { characterId: selection.id, card })).status).toBe(201);
    fs.mkdirSync(path.dirname(chatFile()), { recursive: true });
    fs.writeFileSync(chatFile(), [{ chat_metadata: { vendor: { keep: true } } }, {
        name: 'Display Character', is_user: false, is_system: false, mes: 'Stored reply', extra: { vendor: true },
    }].map(JSON.stringify).join('\n'));
});
afterEach(async () => {
    clearNativeDisplaySurfaces();
    await stopAllTavernHelperRuntimes();
    clearGenerations();
    if (server) await new Promise(resolve => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
    delete process.env.SILLYTAVERN_API_V1_ENABLED;
});

describe('native display HTTP and runtime integration', () => {
    test('grants explicit scoped display access without starting scripts and observes duplicate outcomes without redelivery', async () => {
        expect((await request('/capabilities')).body.resources.tavernHelperDisplayTransport).toBe(true);
        expect((await request(surfaceRoute)).body).toEqual({ connected: false });
        const surface = await connect();
        const original = fs.readFileSync(chatFile(), 'utf8');
        const settings = fs.readFileSync(path.join(root, 'settings.json'), 'utf8');
        const status = await request(surfaceRoute);
        expect(status.headers.get('cache-control')).toBe('no-store');
        expect(status.body).toMatchObject({ connected: true, selection, handle: { surfaceId: surface.surfaceId, epoch: surface.view.epoch } });
        const body = commandBody(surface, 'query', { messageId: 0 });
        let completed = false;
        const pending = request('/tavern-helper/display/commands', 'POST', body).then(value => { completed = true; return value; });
        const command = await nextCommand(surface);
        expect(command).toMatchObject({ action: 'query', messageId: 0, epoch: surface.view.epoch, revision: surface.view.revision });
        expect(completed).toBe(false);
        expect((await poll(surface)).body.commands).toEqual([]);
        expect((await ack(surface, command, { nodes: surface.view.nodes })).status).toBe(200);
        const confirmed = await pending;
        expect(confirmed.status).toBe(200);
        expect(confirmed.body).toMatchObject({ surfaceId: surface.surfaceId, commandId: command.id, view: surface.view, result: { nodes: surface.view.nodes } });
        expect((await request('/tavern-helper/display/commands', 'POST', body)).body).toEqual(confirmed.body);
        expect((await ack(surface, command, { nodes: surface.view.nodes })).status).toBe(200);
        expect((await poll(surface)).body.commands).toEqual([]);
        expect(fs.readFileSync(chatFile(), 'utf8')).toBe(original);
        expect(fs.readFileSync(path.join(root, 'settings.json'), 'utf8')).toBe(settings);
        expect((await request('/tavern-helper/runtime')).body).toMatchObject({ mode: 'legacy', active: false });
        expect((await request(surfaceRoute, 'DELETE', { surfaceId: surface.surfaceId })).body).toEqual({ closed: true });
        expect((await poll(surface)).status).toBe(409);
    });

    const runLoader = command => request('/tavern-helper/runtime/events', 'POST', { event: 'display-loader', args: [command] });
    const mountLoader = async (surface, input) => {
        const pending = runLoader(input);
        const command = await nextCommand(surface);
        expect(command).toMatchObject({ action: 'showToast', format: 'text', persistent: true, loader: expect.any(Object) });
        expect((await ack(surface, command, { shown: true })).status).toBe(200);
        expect((await pending).status).toBe(200);
        return command;
    };
    test('/echo retains the lexical scope after return and consumes a click once before nested display work', async () => {
        const key = await startNative(), surface = await connect();
        const pending = runLoader('/let toastState before | /echo timeout=0 onClick={: /loader-log {{var::toastState}} | /echo Nested :} Activate | /var key=toastState after');
        const toast = await nextCommand(surface);
        expect(toast.echo).toMatchObject({ clickable: true, awaitDismissal: false });
        expect(JSON.stringify(toast)).not.toContain('loader-log');
        const click = { ...surface, echoDismissal: { commandId: toast.id, clicked: true } };
        expect((await poll(click)).body.retiredCommandIds).toBeUndefined();
        expect(await displayLogs(key)).toEqual([]);
        expect((await ack(surface, toast, { shown: true })).status).toBe(200);
        expect((await pending).status).toBe(200);
        expect((await poll({ ...surface, echoDismissal: { commandId: toast.id, clicked: 'true' } })).status).toBe(400);
        const response = await poll(click);
        expect(response.body.retiredCommandIds).toContain(toast.id);
        const nested = response.body.commands[0] ?? await nextCommand(surface);
        expect(nested.text).toBe('Nested');
        expect((await ack(surface, nested, { shown: true })).status).toBe(200);
        expect((await poll(click)).body.commands).toEqual([]);
        expect(await displayLogs(key)).toEqual(['result:after', 'callback:after']);
    });
    test.each([true, false])('/echo awaited action accepts exactly one clicked=%s receipt', async clicked => {
        const key = await startNative(), surface = await connect();
        const pending = runLoader('/echo awaitDismissal=true onClick={: /loader-log clicked :} Choose');
        const toast = await nextCommand(surface);
        expect((await ack(surface, toast, { closed: true })).status).toBe(400);
        const result = { closed: true, clicked };
        expect((await ack(surface, toast, result)).status).toBe(200);
        await pending;
        expect((await ack(surface, toast, result)).status).toBe(200);
        expect((await ack(surface, toast, { ...result, clicked: !clicked })).status).toBe(409);
        expect((await displayLogs(key)).sort()).toEqual(clicked ? ['callback:clicked', 'result:Choose'] : ['result:Choose']);
    });
    test.each(['dismiss', 'epoch', 'dispose', 'expire'])('/echo cannot activate after %s', async loss => {
        const key = await startNative(), surface = await connect();
        const pending = runLoader('/echo onClick={: /loader-log forbidden :} Close');
        const toast = await nextCommand(surface);
        expect((await ack(surface, toast, { shown: true })).status).toBe(200);
        await pending;
        if (loss === 'dispose') await stopAllTavernHelperRuntimes();
        if (loss === 'epoch') surface.view.epoch = randomUUID();
        if (loss === 'dismiss') await poll({ ...surface, echoDismissal: { commandId: toast.id, clicked: false } });
        const now = Date.now(), clock = jest.spyOn(Date, 'now');
        try {
            if (loss === 'expire') {
                for (let elapsed = 9000; elapsed < 300000; elapsed += 9000) {
                    clock.mockReturnValue(now + elapsed);
                    expect((await poll(surface)).body.retiredCommandIds).toBeUndefined();
                }
                clock.mockReturnValue(now + 300001);
            }
            expect((await poll({ ...surface, echoDismissal: { commandId: toast.id, clicked: true } })).body.retiredCommandIds).toContain(toast.id);
        } finally { clock.mockRestore(); }
        if (loss !== 'dispose') expect(await displayLogs(key)).toEqual(['result:Close']);
    });
    test('/echo warns for a non-closure without executing the value', async () => {
        const key = await startNative(), surface = await connect();
        const pending = runLoader('/echo onClick=wrong Notice');
        const warning = await nextCommand(surface);
        expect(warning).toMatchObject({ severity: 'warning', text: 'Invalid onClick provided for /echo command. This is not a closure' });
        await ack(surface, warning, { shown: true });
        const toast = await nextCommand(surface);
        expect(toast.echo).not.toHaveProperty('clickable');
        await ack(surface, toast, { shown: true });
        await pending;
        expect(await displayLogs(key)).toEqual(['result:Notice']);
    });
    test('action loaders share Slash handles and stop once only after mount without triggering hide', async () => {
        const key = await startNative(), surface = await connect();
        const pending = runLoader('/loader-show title=Title message="First task" stopTooltip=Cancel slug=job onStop={: /loader-log stopped :} onHide={: /loader-log hidden :}');
        const first = await nextCommand(surface);
        expect(first).toMatchObject({ text: 'First task', title: 'Title', loader: { mode: 'stoppable', blocking: true, stopTooltip: 'Cancel' } });
        const stop = { ...surface, stopLoaderId: first.id };
        expect((await poll(stop)).body.retiredCommandIds).toBeUndefined();
        expect(await displayLogs(key)).toEqual([]);
        expect((await ack(surface, first, { shown: true })).status).toBe(200);
        expect((await pending).status).toBe(200);
        const id = (await displayLogs(key))[0].split(':')[1];
        expect(id).toMatch(/^loader_\d+$/);
        const other = await mountLoader(surface, '/loader-show blocking=false toast=static onHide={: /loader-log other :}');
        expect(other.loader).toMatchObject({ mode: 'static', blocking: false });
        await poll({ ...surface, stopLoaderId: other.id });
        await runLoader('inspect');
        expect(await displayLogs(key)).toContain('active:job,slash-show:true');
        await poll(stop);
        expect((await poll(stop)).body.retiredCommandIds).toEqual([first.id]);
        await runLoader('/loader-stop handle=' + id);
        await runLoader('hide');
        expect((await displayLogs(key)).slice(-4)).toEqual(['callback:stopped', 'result:false', 'callback:other', 'hidden:true']);
        expect((await poll(surface)).body.retiredCommandIds).toContain(other.id);
        const forged = commandBody(surface, 'showToast', { text: 'fake', title: '', format: 'text', persistent: true, loader: first.loader });
        expect((await request('/tavern-helper/display/commands', 'POST', forged)).status).toBe(400);
    });
    test('the empty action loader is inert without a display connection', async () => {
        const key = await startNative();
        await runLoader('empty');
        expect(await displayLogs(key)).toContain('empty:true:false:false:false');
    });
    test('action loader wrapping returns the pipe, and legacy hide cannot clear another script handle', async () => {
        const key = await startNative(), surface = await connect();
        const wrapped = await mountLoader(surface, '/loader-wrap toast=none {: /pass wrapped :}');
        expect(wrapped.loader.mode).toBe('none');
        expect(await displayLogs(key)).toContain('result:wrapped');
        expect((await poll(surface)).body.retiredCommandIds).toContain(wrapped.id);
        const loader = await mountLoader(surface, '/loader-show slug=original onHide={: /loader-log hide :}');
        const legacy = await mountLoader(surface, 'legacy');
        await runLoader('clear');
        const retired = (await poll(surface)).body.retiredCommandIds;
        expect(retired).toContain(legacy.id); expect(retired).not.toContain(loader.id);
        await runLoader('/loader-hide');
        expect((await displayLogs(key)).slice(-2)).toEqual(['callback:hide', 'result:true']);
        const disposed = await mountLoader(surface, '/loader-show');
        await stopAllTavernHelperRuntimes();
        expect((await poll({ ...surface, stopLoaderId: disposed.id })).body.retiredCommandIds).toContain(disposed.id);
    });
    test('action loaders ignore clicks on changed views and release blocking state without callbacks', async () => {
        const key = await startNative(), surface = await connect();
        const loader = await mountLoader(surface, '/loader-show onStop={: /loader-log stale :} onHide={: /loader-log hidden :}');
        expect((await poll({ ...surface, view: { ...surface.view, epoch: randomUUID() }, stopLoaderId: loader.id })).body.retiredCommandIds).toContain(loader.id);
        await runLoader('inspect');
        expect((await displayLogs(key)).slice(1)).toEqual(['active::false']);
    });

    test('context send controls release only their own lock and retire on script disposal', async () => {
        await startNative();
        const surface = await connect();
        const change = async enabled => {
            expect((await request('/tavern-helper/runtime/events', 'POST', { event: 'display-controls', args: [enabled] })).status).toBe(200);
            const command = await nextCommand(surface);
            expect(command).toMatchObject({ action: 'setSendButtonsEnabled', enabled });
            expect(command).not.toHaveProperty('generationId');
            expect((await ack(surface, command, { written: true })).status).toBe(200);
            return command;
        };
        const first = await change(false);
        expect((await poll(surface)).body.retiredCommandIds).toBeUndefined();
        expect((await change(true)).controlId).toBe(first.controlId);
        expect((await poll(surface)).body.retiredCommandIds).toContain(first.id);
        const last = await change(false);
        await stopAllTavernHelperRuntimes();
        expect((await poll(surface)).body.retiredCommandIds).toContain(last.id);
    });

    test('swipe visibility gates direct navigation immediately and refresh keeps the caller lock separate from sending', async () => {
        const rows = fs.readFileSync(chatFile(), 'utf8').split('\n').map(row => JSON.parse(row));
        Object.assign(rows[1], { swipe_id: 0, swipes: ['Stored reply', 'Other reply'] });
        const raw = rows.map(JSON.stringify).join('\n');
        fs.writeFileSync(chatFile(), raw);
        const key = await startNative(), surface = await connect();
        const emit = async (action, event = 'display-swipe-controls') => {
            expect((await request('/tavern-helper/runtime/events', 'POST', { event, args: [action] })).status).toBe(200);
        };
        const receive = async (action, enabled) => {
            const command = await nextCommand(surface);
            expect(command).toMatchObject({ action, enabled });
            expect(command).not.toHaveProperty('generationId');
            expect((await ack(surface, command, { written: true })).status).toBe(200);
            return command;
        };
        const swipe = 'setSwipeButtonsEnabled';
        await emit(false, 'display-controls');
        const send = await receive('setSendButtonsEnabled', false);
        await emit('hide'); await emit('refresh');
        const hide = await receive(swipe, false), replacement = await receive(swipe, false);
        expect(hide.hideCounters).toBe(true);
        expect(replacement).toMatchObject({ hideCounters: true, controlId: hide.controlId });
        expect((await poll(surface)).body.retiredCommandIds).toEqual([hide.id]);
        await emit('show'); await receive(swipe, true);
        expect((await poll(surface)).body.retiredCommandIds).toEqual([hide.id, replacement.id]);
        expect(await displayLogs(key)).toEqual(['hide: false', 'Refresh: undefined', 'refresh: false', 'show: true']);
        await emit('hide');
        const last = await receive(swipe, false);
        await stopAllTavernHelperRuntimes();
        expect((await poll(surface)).body.retiredCommandIds).toEqual(expect.arrayContaining([last.id, send.id]));
        expect(fs.readFileSync(chatFile(), 'utf8')).toBe(raw);
    });

    test('swipe control owners survive cancelled release and reject mixed control payloads', async () => {
        const key = await startNative(), surface = await connect(), session = { handle: 'display-http', directories };
        const body = commandBody(surface, 'setSwipeButtonsEnabled', { enabled: false, controlId: randomUUID() });
        for (const patch of [{ controlId: 'bad' }, { enabled: 'false' }, { hideCounters: 1 }, { enabled: true, hideCounters: false }, { generationId: randomUUID() }, { action: 'setSendButtonsEnabled', hideCounters: true }, { action: 'query' }, { messageId: 0 }]) {
            expect((await request('/tavern-helper/display/commands', 'POST', { ...body, ...patch })).status).toBe(400);
        }
        const pending = dispatchNativeDisplayCommand(session, body), command = await nextCommand(surface);
        const abort = new AbortController();
        const release = dispatchNativeDisplayCommand(session, { ...body, enabled: true, requestId: randomUUID() }, undefined, abort.signal);
        const rejected = expect(release).rejects.toMatchObject({ code: 'conflict' });
        abort.abort(); await rejected;
        await ack(surface, command, { written: true });
        expect(await dispatchNativeDisplayCommand(session, body)).toEqual(await pending);
        await request('/tavern-helper/runtime/events', 'POST', { event: 'display-swipe-controls', args: ['show'] });
        const show = await nextCommand(surface);
        await ack(surface, show, { written: true });
        expect((await poll(surface)).body.retiredCommandIds).toBeUndefined();
        await poll({ ...surface, view: { ...surface.view, epoch: randomUUID() } });
        await request('/tavern-helper/runtime/events', 'POST', { event: 'display-swipe-controls', args: ['check'] });
        expect(await displayLogs(key)).toEqual(['show: false', 'check: true']);
    });

    test('a queued release cancelled before delivery cannot retire the active send control', async () => {
        const surface = await connect(), session = { handle: 'display-http', directories };
        const controlId = randomUUID(), abort = new AbortController();
        const submit = (enabled, signal) => dispatchNativeDisplayCommand(session, commandBody(surface, 'setSendButtonsEnabled', { enabled, controlId }), undefined, signal);
        const pending = submit(false), command = await nextCommand(surface);
        const release = submit(true, abort.signal);
        const rejected = expect(release).rejects.toMatchObject({ code: 'conflict' });
        await ack(surface, command, { written: true }); await pending;
        abort.abort(); await rejected;
        expect((await poll(surface)).body.retiredCommandIds ?? []).not.toContain(command.id);
    });

    test('send control owners release independently and disposed owners retire acknowledged locks without replay', async () => {
        const surface = await connect(), session = { handle: 'display-http', directories };
        let active = true;
        const owner = () => { if (!active) throw Error('Disposed'); };
        const first = commandBody(surface, 'setSendButtonsEnabled', { controlId: randomUUID(), enabled: false });
        const pending = dispatchNativeDisplayCommand(session, first, owner);
        const command = await nextCommand(surface);
        expect((await ack(surface, command, { written: true })).status).toBe(200);
        const receipt = await pending;
        expect(await dispatchNativeDisplayCommand(session, first, owner)).toEqual(receipt);
        expect((await poll(surface)).body.commands).toEqual([]);
        const second = commandBody(surface, 'setSendButtonsEnabled', { controlId: randomUUID(), enabled: false });
        const other = dispatchNativeDisplayCommand(session, second);
        const otherCommand = await nextCommand(surface); await ack(surface, otherCommand, { written: true }); await other;
        active = false;
        const retired = (await poll(surface)).body.retiredCommandIds;
        expect(retired).toContain(command.id); expect(retired).not.toContain(otherCommand.id);
        const release = dispatchNativeDisplayCommand(session, { ...second, requestId: randomUUID(), enabled: true });
        const releaseCommand = await nextCommand(surface); await ack(surface, releaseCommand, { written: true }); await release;
        expect((await poll(surface)).body.retiredCommandIds).toContain(otherCommand.id);
        for (const patch of [{ enabled: 'false' }, { controlId: 'invalid' }, { enabled: true, generationId: randomUUID() }, { text: '' }]) {
            expect((await request('/tavern-helper/display/commands', 'POST', { ...first, requestId: randomUUID(), ...patch })).status).toBe(400);
        }
        expect((await request('/tavern-helper/display/commands', 'POST', { ...first, requestId: randomUUID(), generationId: randomUUID() })).status).toBe(404);
        const otherGeneration = createGeneration({ handle: session.handle, directories, clientRequestId: randomUUID(), characterId: selection.id, chatId: 'Other', type: 'quiet' }).record;
        expect((await request('/tavern-helper/display/commands', 'POST', { ...first, requestId: randomUUID(), generationId: otherGeneration.requestId })).status).toBe(409);
    });
    test.each(['character', 'group-headered', 'group-headerless'])('binds %s display to a real native script and awaits each client receipt before logging read text', async kind => {
        const target = kind === 'character' ? selection : groupConversation(kind === 'group-headered');
        const mode = await request('/tavern-helper/runtime');
        expect((await request('/tavern-helper/runtime/mode', 'PUT', {
            mode: 'native', expectedRevision: mode.body.revision, ...(target.kind === 'group' ? { groupId: target.id } : { characterId: target.id }), chatId: target.chatId,
        })).status).toBe(200);
        const surface = await connect(target);
        const original = fs.readFileSync(chatFile(target), 'utf8');
        const pending = request('/tavern-helper/runtime/events', 'POST', { event: 'display-read' });
        const query = await nextCommand(surface);
        expect(query).toMatchObject({ action: 'query', messageId: 0 });
        expect((await ack(surface, query, { nodes: surface.view.nodes })).status).toBe(200);
        const read = await nextCommand(surface);
        expect(read).toMatchObject({ action: 'readText', nodeId: surface.view.nodes[0].nodeId });
        expect((await ack(surface, read, { text: 'Actually displayed text' })).status).toBe(200);
        expect((await pending).status).toBe(200);
        const runtime = await request('/tavern-helper/runtime');
        const logs = await request(`/tavern-helper/runtime/scripts/${encodeURIComponent(runtime.body.scripts[0].key)}/logs`);
        expect(logs.body.logs.some(log => log.message.includes('Display confirmed: Actually displayed text'))).toBe(true);
        expect(fs.readFileSync(chatFile(target), 'utf8')).toBe(original);
    });

    const displayLogs = async key => (await request(`/tavern-helper/runtime/scripts/${encodeURIComponent(key)}/logs`)).body.logs.map(log => log.message);

    test.each(['normal', 'stream', 'unmounted'])('native saveReply gates %s render events on a matching mounted row', async mode => {
        const key = await startNative(), surface = await connect();
        const pending = request('/tavern-helper/runtime/events', 'POST', { event: 'display-reply', args: [mode] });
        const command = await nextCommand(surface);
        expect(command.action).toBe('refresh');
        const received = mode === 'stream' ? [] : ['Received reply: 1:normal:Saved reply'];
        expect(await displayLogs(key)).toEqual(received);
        const view = await renderedView();
        if (mode === 'unmounted') view.nodes = view.nodes.filter(node => node.messageId !== 1);
        expect((await ack(surface, command, { refreshed: true }, view)).status).toBe(200);
        expect((await pending).status).toBe(200);
        expect(await displayLogs(key)).toEqual([...received, ...(mode === 'normal' ? ['Rendered character: number:1'] : []), 'Reply confirmed']);
    });

    test('native saveReply does not refresh a replacement display connected during a listener', async () => {
        const key = await startNative(), surface = await connect();
        const pending = request('/tavern-helper/runtime/events', 'POST', { event: 'display-reply', args: ['pause'] });
        let replacement;
        try {
            const deadline = Date.now() + 1500;
            while (!(await displayLogs(key)).includes('Received reply: 1:normal:Saved reply') && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
            expect((await request(surfaceRoute, 'DELETE', { surfaceId: surface.surfaceId })).status).toBe(200);
            replacement = await connect();
        } finally {
            await request('/tavern-helper/runtime/events', 'POST', { event: 'display-reply-continue' });
            await pending;
        }
        expect((await displayLogs(key)).some(value => value.includes('reply was saved but its display changed'))).toBe(true);
        expect((await poll(replacement)).body.commands).toEqual([]);
        expect(JSON.parse(fs.readFileSync(chatFile(), 'utf8').split('\n').at(-1)).mes).toBe('Saved reply');
    });

    test.each([
        ['refresh', ['Stored reply']], ['legacy', ['Changed']], ['insert', ['Stored reply', 'New']], ['all', ['Changed']],
    ])('native row %s cancellation retires only the pending receipt and preserves committed bytes', async (mode, expected) => {
        const key = await startNative(), surface = await connect();
        const slash = `/tavern-helper/runtime/scripts/${encodeURIComponent(key)}/slash`;
        const { instanceId } = (await request(slash)).body;
        const input = { instanceId, commandId: randomUUID(), command: '/display-row ' + mode };
        expect((await request(slash, 'POST', input)).body.admitted).toBe(true);
        const command = await nextCommand(surface);
        expect(command.action).toBe('refresh');
        const saved = fs.readFileSync(chatFile(), 'utf8');
        expect(saved.trimEnd().split('\n').map(JSON.parse).slice(1).map(row => row.mes)).toEqual(expected);
        expect((await request(`${slash}/${input.commandId}/cancel`, 'POST', { instanceId })).status).toBe(200);
        const view = await renderedView();
        expect((await ack(surface, command, { refreshed: true }, view)).status).toBe(409);
        expect((await request(slash, 'POST', input)).body.admitted).toBe(false);
        expect((await displayLogs(key)).filter(value => /Rendered |Row confirmed/.test(value))).toEqual([]);
        expect(fs.readFileSync(chatFile(), 'utf8')).toBe(saved);
        // The script's shared surface must still service a separate call.
        expect((await poll({ ...surface, view })).status).toBe(200);
        const next = request('/tavern-helper/runtime/events', 'POST', { event: 'display-reload' });
        const reload = await nextCommand({ ...surface, view });
        expect((await ack(surface, reload, { refreshed: true }, await renderedView())).status).toBe(200);
        expect((await next).status).toBe(200);
        expect(await displayLogs(key)).toContain('Reload confirmed: true');
    });

    test('native saveReply cancellation revokes the display receipt without replaying the saved reply', async () => {
        const key = await startNative(), surface = await connect();
        const slash = `/tavern-helper/runtime/scripts/${encodeURIComponent(key)}/slash`;
        const { instanceId } = (await request(slash)).body;
        const input = { instanceId, commandId: randomUUID(), command: '/display-save' };
        expect((await request(slash, 'POST', input)).body.admitted).toBe(true);
        const command = await nextCommand(surface);
        expect(command.action).toBe('refresh');
        expect((await request(`${slash}/${input.commandId}/cancel`, 'POST', { instanceId })).status).toBe(200);
        expect((await ack(surface, command, { refreshed: true }, await renderedView())).status).toBe(409);
        expect((await request(slash, 'POST', input)).body.admitted).toBe(false);
        expect((await displayLogs(key)).filter(value => /Rendered character|Slash save confirmed/.test(value))).toEqual([]);
        expect(fs.readFileSync(chatFile(), 'utf8').split('\n').map(JSON.parse).slice(1).map(row => row.mes)).toEqual(['Stored reply', 'From slash']);
    });

    test('native system messages publish synchronously and refresh without send or render events', async () => {
        const key = await startNative(), surface = await connect();
        expect((await request('/tavern-helper/runtime/events', 'POST', { event: 'display-system' })).status).toBe(200);
        const command = await nextCommand(surface);
        expect(command.action).toBe('refresh');
        expect(await displayLogs(key)).toEqual(['Note: undefined:Saved note']);
        const view = await renderedView();
        expect(view.nodes.map(row => row.messageId)).toEqual([0, 1]);
        expect((await ack(surface, command, { refreshed: true }, view)).status).toBe(200);
        expect((await poll({ ...surface, view })).body.commands).toEqual([]);
        expect(await displayLogs(key)).toEqual(['Note: undefined:Saved note']);
    });

    test('allows an exact committed refresh of changed transcript bytes while rejecting old node handles', async () => {
        const surface = await connect();
        fs.appendFileSync(chatFile(), '\n' + JSON.stringify({ name: 'Display Character', is_user: true, is_system: false, mes: 'New row' }));
        expect((await request('/tavern-helper/display/commands', 'POST', commandBody(surface, 'readText', { nodeId: surface.view.nodes[0].nodeId }))).status).toBe(409);
        const pending = request('/tavern-helper/display/commands', 'POST', commandBody(surface, 'refresh'));
        const refresh = await nextCommand(surface);
        expect(refresh.action).toBe('refresh');
        const committedView = await renderedView();
        expect((await ack(surface, refresh, { refreshed: true }, committedView)).status).toBe(200);
        const response = await pending;
        expect(response.status).toBe(200);
        expect(response.body).toMatchObject({ view: committedView, result: { refreshed: true } });
        expect((await request('/tavern-helper/display/commands', 'POST', commandBody(surface, 'readText', { nodeId: surface.view.nodes[0].nodeId }))).status).toBe(409);
        expect((await request(surfaceRoute)).body.view).toEqual(committedView);
    });

    test('context updateMessageBlock preserves draft identity, empty overrides and untouched swipe state', async () => {
        fs.appendFileSync(chatFile(), '\n' + JSON.stringify({ name: 'Reader', is_user: true, mes: 'Last' }));
        await startNative();
        const surface = await connect(), stored = fs.readFileSync(chatFile());
        expect((await request('/tavern-helper/runtime/events', 'POST', { event: 'display-context-message', args: [] })).status).toBe(200);
        for (const [mes, swipe] of [['projected', false], ['', true], ['fallback', true]]) {
            const command = await nextCommand(surface);
            expect(command).toMatchObject({ action: 'addOneMessage', message: { forceId: 0, mes, swipe, scroll: false } });
            expect((await ack(surface, command, { matched: true })).status).toBe(200);
            const controls = await nextCommand(surface);
            expect(controls).toMatchObject({ action: 'setSwipeButtonsEnabled', enabled: true });
            expect((await ack(surface, controls, { written: true })).status).toBe(200);
        }
        expect((await poll(surface)).body.commands).toEqual([]);
        expect(fs.readFileSync(chatFile())).toEqual(stored);
    });

    test('builtin addOneMessage resolves source IDs before delivery without writing or reusing a mutable row', async () => {
        await startNative();
        const surface = await connect(), stored = fs.readFileSync(chatFile());
        expect((await request('/tavern-helper/runtime/events', 'POST', { event: 'display-message', args: [] })).status).toBe(200);
        const first = await nextCommand(surface);
        expect(first).toMatchObject({ action: 'addOneMessage', message: { forceId: 0, mes: '**local**', scroll: true } });
        expect(first.html).toContain('<strong>local</strong>');
        expect(JSON.stringify(first)).not.toContain('not transmitted');
        expect((await ack(surface, first, { matched: true })).status).toBe(200);
        const second = await nextCommand(surface);
        expect(second.message).toMatchObject({ forceId: 2, insertAfter: 0, insertBefore: 3, mes: 'later', scroll: false });
        expect((await ack(surface, second, { matched: false })).status).toBe(200);
        const refresh = await nextCommand(surface);
        expect(refresh).toMatchObject({ action: 'setSwipeButtonsEnabled', enabled: true });
        expect((await ack(surface, refresh, { written: true })).status).toBe(200);
        expect(fs.readFileSync(chatFile())).toEqual(stored);
    });

    test('builtin world editor reload preserves the immediate request and coalesces only the trailing request', async () => {
        await startNative();
        const surface = await connect();
        expect((await request('/tavern-helper/runtime/events', 'POST', { event: 'display-editor', args: [] })).status).toBe(200);
        const now = await nextCommand(surface);
        expect(now).toMatchObject({ action: 'reloadWorldInfoEditor', editor: { file: 'Forest', loadIfNotSelected: true } });
        expect((await ack(surface, now, { matched: true })).status).toBe(200);
        expect((await poll(surface)).body.commands).toEqual([]);
        const later = await nextCommand(surface);
        expect(later.editor).toEqual({ file: 'Second', loadIfNotSelected: false });
        expect((await ack(surface, later, { matched: false })).status).toBe(200);
        expect((await poll(surface)).body.commands).toEqual([]);
    });

    test('builtin prompt renders wait for live generation, coalesce only deferred calls and never replay on failure', async () => {
        const key = await startNative(), surface = await connect();
        const run = mode => request('/tavern-helper/runtime/events', 'POST', { event: 'display-prompt', args: [mode] });
        const record = createGeneration({ handle: 'display-http', directories, clientRequestId: randomUUID(), characterId: selection.id, chatId: selection.chatId, type: 'normal' }).record;
        expect((await run('preview')).status).toBe(200);
        expect((await poll(surface)).body.commands).toEqual([]);
        complete(record, {});
        const preview = await nextCommand(surface);
        expect(preview.action).toBe('previewPromptManager');
        expect((await ack(surface, preview, { applied: true })).status).toBe(200);
        expect((await run('burst')).status).toBe(200);
        expect((await poll(surface)).body.commands).toEqual([]);
        const order = await nextCommand(surface);
        expect(order.action).toBe('renderPromptManager');
        expect((await request(surfaceRoute, 'DELETE', { surfaceId: surface.surfaceId })).status).toBe(200);
        const replacement = await connect();
        expect((await ack(surface, order, { applied: true })).status).toBe(409);
        const logs = (await request(`/tavern-helper/runtime/scripts/${encodeURIComponent(key)}/logs`)).body.logs;
        expect(logs.some(log => log.level === 'error')).toBe(true);
        expect((await poll(replacement)).body.commands).toEqual([]);
    });

    test.each(['owner', 'surface'])('builtin prompt debounce cannot follow a replacement %s', async change => {
        await startNative();
        let surface = await connect();
        const run = mode => request('/tavern-helper/runtime/events', 'POST', { event: 'display-prompt', args: [mode] });
        expect((await run('burst')).status).toBe(200);
        if (change === 'owner') {
            expect((await request('/tavern-helper/runtime/stop', 'POST')).status).toBe(200);
        } else {
            expect((await request(surfaceRoute, 'DELETE', { surfaceId: surface.surfaceId })).status).toBe(200);
            surface = await connect();
            expect((await run('order')).status).toBe(200);
            const immediate = await nextCommand(surface);
            expect(immediate.action).toBe('renderPromptManager');
            expect((await ack(surface, immediate, { applied: true })).status).toBe(200);
        }
        await new Promise(resolve => setTimeout(resolve, 1100));
        expect((await poll(surface)).body.commands).toEqual([]);
    });

    test('binds builtin reload to the selected client and only confirms its acknowledged committed view', async () => {
        const key = await startNative();
        const surface = await connect();
        fs.appendFileSync(chatFile(), '\n' + JSON.stringify({ name: 'Display Character', is_user: false, mes: 'Reloaded row' }));
        const original = fs.readFileSync(chatFile(), 'utf8');
        const pending = request('/tavern-helper/runtime/events', 'POST', { event: 'display-reload' });
        const command = await nextCommand(surface);
        expect(command.action).toBe('refresh');
        const logs = () => request(`/tavern-helper/runtime/scripts/${encodeURIComponent(key)}/logs`);
        expect((await logs()).body.logs.some(log => log.message.includes('Reload confirmed:'))).toBe(false);
        const view = await renderedView();
        expect((await ack(surface, command, { refreshed: true }, view)).status).toBe(200);
        expect((await pending).status).toBe(200);
        expect((await logs()).body.logs.some(log => log.message.includes('Reload confirmed: true'))).toBe(true);
        expect((await request(surfaceRoute)).body.view).toEqual(view);
        expect(fs.readFileSync(chatFile(), 'utf8')).toBe(original);
        const idle = await poll({ ...surface, view });
        expect(idle.status).toBe(200); expect(idle.body.commands).toEqual([]);
    });

    test('rejects builtin reload without its selected display connection and never dispatches to another chat', async () => {
        const key = await startNative();
        for (const otherSurface of [false, true]) {
            const surface = otherSurface ? await connect(groupConversation()) : undefined;
            expect((await request('/tavern-helper/runtime/events', 'POST', { event: 'display-reload' })).status).toBe(200);
            const logs = await request(`/tavern-helper/runtime/scripts/${encodeURIComponent(key)}/logs`);
            expect(logs.body.logs.filter(log => log.message.includes('reloadChatWithoutEvents requires a connected native display surface'))).toHaveLength(otherSurface ? 2 : 1);
            expect(logs.body.logs.some(log => log.message.includes('Reload confirmed:'))).toBe(false);
            if (surface) expect((await poll(surface)).body.commands).toEqual([]);
        }
    });

    test.each(['visible', 'empty', 'error'])('renders only the confirmed %s native nodes in view order with source-normalized IDs and role-attribute truthiness', async mode => {
        const key = await startNative();
        const surface = await connect();
        for (const row of [
            { name: 'User', is_user: true, mes: 'User row' },
            { name: 'System', is_user: false, is_system: true, mes: 'System row' },
            { name: 'Display Character', is_user: false, mes: 'Offscreen row' },
        ]) fs.appendFileSync(chatFile(), '\n' + JSON.stringify(row));
        const original = fs.readFileSync(chatFile(), 'utf8');
        const logs = async () => (await request(`/tavern-helper/runtime/scripts/${encodeURIComponent(key)}/logs`)).body.logs.map(log => log.message);
        const pending = request('/tavern-helper/runtime/events', 'POST', { event: 'display-reload-render', args: [mode] });
        const command = await nextCommand(surface);
        expect(command.action).toBe('refresh');
        expect((await logs()).some(log => log.startsWith('Rendered '))).toBe(false);
        const view = await renderedView();
        view.nodes = mode === 'empty' ? [] : [view.nodes[2], view.nodes[0], view.nodes[1]];
        expect((await ack(surface, command, { refreshed: true }, view)).status).toBe(200);
        expect((await pending).status).toBe(200);
        const messages = await logs();
        const expected = mode === 'empty' ? [] : mode === 'error' ? ['Rendered user: number:2'] : [
            'Rendered user: number:2', 'Rendered trailing user: number:2',
            'Rendered user: number:0', 'Rendered trailing user: number:0',
            'Rendered user: number:1', 'Rendered trailing user: number:1',
        ];
        expect(messages.filter(log => /^Rendered (user|trailing user|character):/.test(log))).toEqual(expected);
        expect(messages.includes('Rendered reload confirmed')).toBe(mode !== 'error');
        if (mode === 'error') expect(messages.some(log => log.includes('Rendered listener failed'))).toBe(true);
        expect(fs.readFileSync(chatFile(), 'utf8')).toBe(original);
        expect((await ack(surface, command, { refreshed: true }, view)).status).toBe(200);
        expect(await logs()).toEqual(messages);
        expect((await poll({ ...surface, view })).body.commands).toEqual([]);
    });

    test.each(['disconnect', 'replace', 'epoch'])('stops rendered events between awaited listeners after view %s without replay', async change => {
        const key = await startNative();
        const surface = await connect();
        fs.appendFileSync(chatFile(), '\n' + JSON.stringify({ name: 'User', is_user: true, mes: 'Second row' }));
        const original = fs.readFileSync(chatFile(), 'utf8');
        const logs = async () => (await request(`/tavern-helper/runtime/scripts/${encodeURIComponent(key)}/logs`)).body.logs.map(log => log.message);
        const pending = request('/tavern-helper/runtime/events', 'POST', { event: 'display-reload-render', args: ['pause'] });
        const command = await nextCommand(surface);
        const view = await renderedView();
        expect((await ack(surface, command, { refreshed: true }, view)).status).toBe(200);
        try {
            const deadline = Date.now() + 1500;
            while (!(await logs()).includes('Rendered user: number:0') && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
            expect((await logs()).includes('Rendered user: number:0')).toBe(true);
            if (change === 'disconnect') expect((await request(surfaceRoute, 'DELETE', { surfaceId: surface.surfaceId })).status).toBe(200);
            else if (change === 'replace') {
                expect((await request(surfaceRoute, 'DELETE', { surfaceId: surface.surfaceId })).status).toBe(200);
                await connect();
            } else expect((await poll({ ...surface, view: await renderedView() })).status).toBe(200);
        } finally {
            expect((await request('/tavern-helper/runtime/events', 'POST', { event: 'display-render-continue' })).status).toBe(200);
            expect((await pending).status).toBe(200);
        }
        const messages = await logs();
        expect(messages.filter(log => /^Rendered (user|trailing user|character):/.test(log))).toEqual(['Rendered user: number:0']);
        expect(messages).not.toContain('Rendered reload confirmed');
        expect(messages.some(log => log.includes('rendered-reload view changed'))).toBe(true);
        expect(fs.readFileSync(chatFile(), 'utf8')).toBe(original);
    });

    test('isolates account handles and rejects selector arguments without releasing the authorized surface', async () => {
        const surface = await connect();
        expect((await request(surfaceRoute, 'GET', undefined, 'other-display-http')).body).toEqual({ connected: false });
        expect((await request(surfaceRoute, 'DELETE', { surfaceId: surface.surfaceId }, 'other-display-http')).status).toBe(409);
        expect((await request('/tavern-helper/display/commands', 'POST', commandBody(surface, 'query'), 'other-display-http')).status).toBe(409);
        expect((await request('/tavern-helper/display/commands', 'POST', commandBody(surface, 'query', { selector: 'body' }))).status).toBe(400);
        expect((await request(surfaceRoute)).body).toMatchObject({ connected: true, handle: { surfaceId: surface.surfaceId } });
    });
});

describe('native display request lineage', () => {
    test('observes the original refresh outcome after epoch rotation without dispatching it again', async () => {
        const surface = await connect();
        const body = commandBody(surface, 'refresh');
        const pending = request('/tavern-helper/display/commands', 'POST', body);
        const command = await nextCommand(surface);
        const committedView = await renderedView();
        expect((await ack(surface, command, { refreshed: true }, committedView)).status).toBe(200);
        const first = await pending;
        expect(first.status).toBe(200);
        const repeated = await request('/tavern-helper/display/commands', 'POST', body);
        expect(repeated.status).toBe(200);
        expect(repeated.body).toEqual(first.body);
        expect((await poll({ surfaceId: surface.surfaceId, view: committedView })).body.commands).toEqual([]);
        expect((await request('/tavern-helper/display/commands', 'POST', { ...body, action: 'query' })).status).toBe(409);
    });

    test('carries literal display text once without persisting it to the transcript or settings', async () => {
        const surface = await connect();
        const transcript = fs.readFileSync(chatFile(), 'utf8');
        const settings = fs.readFileSync(path.join(root, 'settings.json'), 'utf8');
        const text = '<script>globalThis.untrusted = true</script>\nLiteral & text — 表示 🧪';
        const body = commandBody(surface, 'writeText', { nodeId: surface.view.nodes[0].nodeId, text });
        const pending = request('/tavern-helper/display/commands', 'POST', body);
        const command = await nextCommand(surface);
        expect(command).toMatchObject({ action: 'writeText', text, nodeId: surface.view.nodes[0].nodeId });
        expect((await ack(surface, command, { written: true })).status).toBe(200);
        const confirmed = await pending;
        expect(confirmed.status).toBe(200);
        expect(confirmed.body.result).toEqual({ written: true });
        expect((await request('/tavern-helper/display/commands', 'POST', body)).body).toEqual(confirmed.body);
        expect((await poll(surface)).body.commands).toEqual([]);
        expect(fs.readFileSync(chatFile(), 'utf8')).toBe(transcript);
        expect(fs.readFileSync(path.join(root, 'settings.json'), 'utf8')).toBe(settings);
    });
});

describe('native display uncertainty and data-only admission', () => {
    test('reports a failed refresh with its old epoch as unknown instead of requiring a fictitious commit', async () => {
        const surface = await connect();
        const body = commandBody(surface, 'refresh');
        const pending = request('/tavern-helper/display/commands', 'POST', body);
        const command = await nextCommand(surface);
        const receipt = { surfaceId: surface.surfaceId, commandId: command.id, ok: false, view: surface.view, error: 'Refresh failed before commit.' };
        expect((await request(surfaceRoute + '/ack', 'POST', receipt)).body).toEqual({ acknowledged: true });
        const failure = await pending;
        expect(failure.status).toBe(409);
        expect(failure.body.error).toMatchObject({ code: 'unknown', retryable: false });
        expect((await request('/tavern-helper/display/commands', 'POST', body)).body.error.code).toBe('unknown');
        expect((await request(surfaceRoute + '/ack', 'POST', receipt)).status).toBe(200);
        expect((await poll(surface)).body.commands).toEqual([]);
    });

    test.each(['writeText', 'copyText', 'writeInput'])('does not replay a delivered %s after the surface closes without a receipt', async action => {
        const surface = await connect();
        const body = commandBody(surface, action, { ...(action === 'writeText' ? { nodeId: surface.view.nodes[0].nodeId } : {}), text: 'Possibly written' });
        const pending = request('/tavern-helper/display/commands', 'POST', body);
        await nextCommand(surface);
        expect((await request(surfaceRoute, 'DELETE', { surfaceId: surface.surfaceId })).status).toBe(200);
        expect(await pending).toMatchObject({ status: 409, body: { error: { code: 'unknown', retryable: false } } });
        const replacement = await connect();
        expect((await poll(replacement)).body.commands).toEqual([]);
        expect((await request('/tavern-helper/display/commands', 'POST', body)).status).toBe(409);
    });

    test.each(['query', 'copyText', 'showInput'])('accepts cross-realm %s data while refusing changed same-epoch publications', async action => {
        const surface = await connect();
        const input = runInNewContext(`(${JSON.stringify(commandBody(surface, action, action === 'query' ? { messageId: 0 } : action === 'showInput' ? { text: 'Cross-realm 原文', input: inputOptions() } : { text: 'Cross-realm 原文' }))})`);
        const pending = dispatchNativeDisplayCommand({ handle: 'display-http', directories }, input);
        const command = await nextCommand(surface);
        const result = action === 'query' ? { nodes: surface.view.nodes } : action === 'showInput' ? { closed: true, value: '' } : { copied: true };
        expect((await ack(surface, command, result)).status).toBe(200);
        expect((await pending).result).toEqual(result);
        expect((await poll({ ...surface, view: { ...surface.view, nodes: [] } })).status).toBe(409);
        expect((await request(surfaceRoute)).body.view).toEqual(surface.view);
    });

    test('rejects accessors and array proxies without executing their hooks', async () => {
        const view = await renderedView();
        const session = { handle: 'display-http', directories };
        let calls = 0;
        const accessor = { ...view };
        Object.defineProperty(accessor, 'nodes', { get() { calls++; return view.nodes; } });
        const proxy = { ...view, nodes: new Proxy(view.nodes, { ownKeys() { calls++; return Reflect.ownKeys(view.nodes); } }) };
        const node = { ...view.nodes[0], toJSON() { calls++; return view.nodes[0]; } };
        for (const invalid of [accessor, proxy, { ...view, nodes: [node] }]) {
            await expect(registerNativeDisplaySurface(session, { selection, view: invalid })).rejects.toMatchObject({ status: 400, code: 'validation' });
        }
        expect(calls).toBe(0);
        expect((await request(surfaceRoute)).body).toEqual({ connected: false });
    });

    test('does not publish a late registration after service cleanup', async () => {
        const view = await renderedView();
        const pending = registerNativeDisplaySurface({ handle: 'display-http', directories }, { selection, view });
        const outcome = expect(pending).rejects.toMatchObject({ status: 409, code: 'conflict' });
        clearNativeDisplaySurfaces();
        await outcome;
        expect((await request(surfaceRoute)).body).toEqual({ connected: false });
    });

    test('revokes an admitted script operation when its owner is disposed', async () => {
        const surface = await connect();
        const host = {
            session: () => ({ handle: 'display-http', directories }),
            selection: () => ({ characterId: selection.id, chatId: selection.chatId }),
            assertActive() {},
        };
        const helper = createNativeDisplayApi(host);
        const pending = helper.api.nativeDisplay.query({ surfaceId: surface.surfaceId, epoch: surface.view.epoch });
        const outcome = expect(pending).rejects.toMatchObject({ status: 409, code: 'unknown', retryable: false });
        await nextCommand(surface);
        helper.dispose();
        await outcome;
        expect((await poll(surface)).body.commands).toEqual([]);
        expect(() => helper.api.nativeDisplay.getSurface()).toThrow('disposed');
    });

    test('keeps native group handles separate from a same-ID character and another group sharing the transcript', async () => {
        const target = groupConversation(false), surface = await connect(target);
        let selected = { groupId: target.id, chatId: target.chatId };
        const helper = createNativeDisplayApi({ session: () => ({ handle: 'display-http', directories }), selection: () => selected, assertActive() {} });
        try {
            expect(helper.api.nativeDisplay.getSurface()).toMatchObject({ connected: true, selection: target });
            for (const next of [{ groupId: 'alias', chatId: target.chatId }, { characterId: target.id, chatId: target.chatId }]) {
                selected = next;
                expect(helper.api.nativeDisplay.getSurface()).toEqual({ connected: false });
                await expect(helper.api.nativeDisplay.query({ surfaceId: surface.surfaceId, epoch: surface.view.epoch })).rejects.toMatchObject({ status: 409 });
                expect((await poll(surface)).body.commands).toEqual([]);
            }
            selected = { groupId: target.id, chatId: target.chatId };
            const pending = helper.api.nativeDisplay.query({ surfaceId: surface.surfaceId, epoch: surface.view.epoch });
            const outcome = expect(pending).rejects.toMatchObject({ status: 409 });
            const query = await nextCommand(surface);
            selected = { groupId: 'alias', chatId: target.chatId };
            expect((await ack(surface, query, { nodes: surface.view.nodes })).status).toBe(409);
            await outcome;
        } finally { helper.dispose(); }
    });
});

describe('bounded native popup outputs', () => {
    test.each([
        { format: 'text', text: '' },
        { format: 'text', text: '<script>literal</script> {{user}} 原文 🧪' },
        { format: 'text', text: '🧪'.repeat(32_768) },
        { format: 'markdown', text: '**Native** _popup_', html: '<p><strong>Native</strong> <em>popup</em></p>' },
        { format: 'markdown', text: '', html: '' },
    ])('$format popup waits for dismissal and observes duplicate requests without redisplay', async ({ format, text, html }) => {
        const surface = await connect(), transcript = fs.readFileSync(chatFile()), settings = fs.readFileSync(path.join(root, 'settings.json'));
        const input = commandBody(surface, 'showPopup', { text, format });
        let completed = false;
        const pending = request('/tavern-helper/display/commands', 'POST', input).then(value => { completed = true; return value; });
        const command = await nextCommand(surface);
        expect(command).toMatchObject({ action: 'showPopup', text, format, epoch: surface.view.epoch, revision: surface.view.revision });
        if (format === 'text') expect(command).not.toHaveProperty('html');
        else expect(command.html).toBe(html);
        expect(completed).toBe(false);
        const duplicate = request('/tavern-helper/display/commands', 'POST', input);
        expect((await poll(surface)).body).toMatchObject({ commands: [], dialogCommandId: command.id });
        expect(completed).toBe(false);
        expect((await ack(surface, command, { closed: true })).status).toBe(200);
        const confirmed = await pending;
        expect(confirmed).toMatchObject({ status: 200, body: { commandId: command.id, result: { closed: true } } });
        expect((await duplicate).body).toEqual(confirmed.body);
        expect((await request('/tavern-helper/display/commands', 'POST', input)).body).toEqual(confirmed.body);
        expect((await ack(surface, command, { closed: true })).status).toBe(200);
        const heartbeat = await poll(surface);
        expect(heartbeat.body.commands).toEqual([]);
        expect(heartbeat.body).not.toHaveProperty('dialogCommandId');
        expect(fs.readFileSync(chatFile())).toEqual(transcript);
        expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(settings);
    });

    test.each(['showPopup', 'showToast'])('disconnecting a delivered %s yields an unknown outcome without redisplay on reconnect', async action => {
        const surface = await connect(), input = commandBody(surface, action, { text: 'Possibly shown', format: 'markdown' });
        const pending = request('/tavern-helper/display/commands', 'POST', input);
        const command = await nextCommand(surface);
        expect((await request(surfaceRoute, 'DELETE', { surfaceId: surface.surfaceId })).status).toBe(200);
        expect(await pending).toMatchObject({ status: 409, body: { error: { code: 'unknown', retryable: false } } });
        expect((await ack(surface, command, action === 'showPopup' ? { closed: true } : { shown: true })).status).toBe(409);
        const replacement = await connect(), heartbeat = await poll(replacement);
        expect(heartbeat.body.commands).toEqual([]);
        expect(heartbeat.body).not.toHaveProperty('dialogCommandId');
        expect((await request('/tavern-helper/display/commands', 'POST', input)).status).toBe(409);
    });

    test('dialog-only heartbeats cannot consume the next queued command after dismissal', async () => {
        const surface = await connect();
        const popup = request('/tavern-helper/display/commands', 'POST', commandBody(surface, 'showPopup', { text: 'Close me', format: 'text' }));
        const command = await nextCommand(surface), heartbeat = { ...surface, dialogCommandId: command.id };
        expect((await poll(heartbeat)).body).toMatchObject({ commands: [], dialogCommandId: command.id });
        const mismatch = await poll({ ...surface, dialogCommandId: randomUUID() });
        expect(mismatch.body.commands).toEqual([]);
        expect(mismatch.body).not.toHaveProperty('dialogCommandId');
        const refresh = dispatchNativeDisplayCommand({ handle: 'display-http', directories }, commandBody(surface, 'refresh'));
        expect((await ack(surface, command, { closed: true })).status).toBe(200);
        expect((await popup).status).toBe(200);
        const stale = await poll(heartbeat);
        expect(stale.body.commands).toEqual([]);
        expect(stale.body).not.toHaveProperty('dialogCommandId');
        const next = await nextCommand(surface);
        expect(next.action).toBe('refresh');
        const committedView = await renderedView();
        expect((await ack(surface, next, { refreshed: true }, committedView)).status).toBe(200);
        expect((await refresh).result).toEqual({ refreshed: true });
        for (const dialogCommandId of [null, '', 'not-a-uuid', 1]) expect((await poll({ surfaceId: surface.surfaceId, view: committedView, dialogCommandId })).status).toBe(400);
    });

    test('rejects invalid popup fields, injected HTML, and non-dismissal or oversized receipts', async () => {
        const surface = await connect(), valid = { text: 'Popup', format: 'text' };
        for (const extra of [
            {}, { text: 'Popup' }, { format: 'text' }, { ...valid, text: null }, { ...valid, text: 'x'.repeat(65_537) },
            ...[null, '', 'html', 1, {}, []].map(format => ({ ...valid, format })),
            { ...valid, html: '<b>injected</b>' }, { ...valid, html: '' }, { ...valid, nodeId: surface.view.nodes[0].nodeId },
            { ...valid, messageId: 0 }, { ...valid, focus: false },
        ]) expect((await request('/tavern-helper/display/commands', 'POST', commandBody(surface, 'showPopup', extra))).status).toBe(400);
        for (const [action, extra] of [
            ['query', {}], ['readText', { nodeId: surface.view.nodes[0].nodeId }], ['writeText', { nodeId: surface.view.nodes[0].nodeId, text: '' }],
            ['copyText', { text: '' }], ['readInput', {}], ['writeInput', { text: '' }], ['refresh', {}],
        ]) expect((await request('/tavern-helper/display/commands', 'POST', commandBody(surface, action, { ...extra, format: 'text' }))).status).toBe(400);
        const pending = request('/tavern-helper/display/commands', 'POST', commandBody(surface, 'showPopup', valid));
        const command = await nextCommand(surface);
        for (const result of [{}, { closed: false }, { closed: 'true' }, { written: true }, { closed: true, text: 'x' }, { closed: true, html: 'x'.repeat(262_145) }]) {
            expect((await ack(surface, command, result)).status).toBe(400);
        }
        expect((await poll(surface)).body.dialogCommandId).toBe(command.id);
        expect((await ack(surface, command, { closed: true })).status).toBe(200);
        expect((await pending).status).toBe(200);
        expect((await ack(surface, command, { closed: true, extra: true })).status).toBe(400);
        expect((await request(surfaceRoute + '/ack', 'POST', { surfaceId: surface.surfaceId, commandId: command.id, ok: false, view: surface.view, error: 'Conflicting failure' })).status).toBe(409);
    });

    test.each(['showPopup', 'showToast'])('%s sanitizes markdown to inert formatting while retaining original text and format identity', async action => {
        const surface = await connect();
        const text = '# Popup\n\n**safe** <a href="javascript:alert(1)" onclick="alert(2)">link</a> <span class="secret" style="color:red" data-x="x">kept</span>\n\n<script>alert(3)</script><img src="https://invalid.test/pixel" onerror="alert(4)"><iframe srcdoc="x"></iframe><svg onload="alert(5)"><text>svg</text></svg><video src="x"></video><input autofocus><style>body{display:none}</style>';
        const input = commandBody(surface, action, { text, format: 'markdown' });
        const pending = request('/tavern-helper/display/commands', 'POST', input);
        const command = await nextCommand(surface);
        expect(command.text).toBe(text);
        expect(command.html).toContain('<h1>Popup</h1>');
        expect(command.html).toContain('<strong>safe</strong>');
        expect(command.html).toContain('<a>link</a>');
        expect(command.html).toContain('<span>kept</span>');
        expect(command.html).not.toMatch(/<\/?(?:script|style|img|iframe|svg|video|input|audio|object|embed|form|math|template)\b/iu);
        expect(command.html).not.toMatch(/<[a-z][^>]*\s[^>]*>/iu);
        expect(command.html.length).toBeLessThanOrEqual(262_144);
        expect((await request('/tavern-helper/display/commands', 'POST', { ...input, text: text.replace('class="secret"', 'class="changed"') })).status).toBe(409);
        expect((await request('/tavern-helper/display/commands', 'POST', { ...input, format: 'text' })).status).toBe(409);
        expect((await ack(surface, command, action === 'showPopup' ? { closed: true } : { shown: true })).status).toBe(200);
        expect((await pending).status).toBe(200);
        expect((await poll(surface)).body.commands).toEqual([]);
    });

    test.each(['showPopup', 'showToast'])('%s rejects expanded markdown exceeding the HTML bound before delivery', async action => {
        const surface = await connect(), input = commandBody(surface, action, { text: '&'.repeat(65_536), format: 'markdown' });
        expect(await request('/tavern-helper/display/commands', 'POST', input)).toMatchObject({ status: 400, body: { error: { code: 'validation' } } });
        expect((await request('/tavern-helper/display/commands', 'POST', input)).status).toBe(400);
        const heartbeat = await poll(surface);
        expect(heartbeat.body.commands).toEqual([]);
        expect(heartbeat.body).not.toHaveProperty('dialogCommandId');
    });

    test.each(['showPopup', 'showToast'].flatMap(action => [false, true].map(delivered => ({ action, delivered }))))('owner guards and aborts revoke $action without replay (delivered=$delivered)', async ({ action, delivered }) => {
        const surface = await connect(), session = { handle: 'display-http', directories };
        for (const cancellation of ['guard', 'abort']) {
            const input = commandBody(surface, action, { text: 'Await receipt', format: 'text' }), abort = new AbortController();
            let active = true;
            const pending = dispatchNativeDisplayCommand(session, input, () => { if (!active) throw Error('Owner stopped'); }, abort.signal);
            const outcome = expect(pending).rejects.toMatchObject({ status: 409, code: delivered ? 'unknown' : 'conflict', ...(delivered ? { retryable: false } : {}) });
            let dialogCommandId;
            if (delivered) {
                const command = await nextCommand(surface);
                if (action === 'showPopup') {
                    dialogCommandId = command.id;
                    expect((await poll({ ...surface, dialogCommandId })).body.dialogCommandId).toBe(command.id);
                } else expect((await poll(surface)).body).not.toHaveProperty('dialogCommandId');
            }
            if (cancellation === 'guard') active = false;
            else abort.abort();
            const heartbeat = await poll({ ...surface, ...(dialogCommandId ? { dialogCommandId } : {}) });
            expect(heartbeat.body.commands).toEqual([]);
            expect(heartbeat.body).not.toHaveProperty('dialogCommandId');
            await outcome;
            expect((await request('/tavern-helper/display/commands', 'POST', input)).body.error).toMatchObject({ code: delivered ? 'unknown' : 'conflict' });
            expect((await poll(surface)).body.commands).toEqual([]);
        }
    });

    test.each(['showPopup', 'showToast'])('native display API defaults to literal text and disposal cancels a delivered %s', async action => {
        const surface = await connect();
        const helper = createNativeDisplayApi({ session: () => ({ handle: 'display-http', directories }), selection: () => ({ characterId: selection.id, chatId: selection.chatId }), assertActive() {} });
        try {
            const pending = helper.api.nativeDisplay[action]({ surfaceId: surface.surfaceId, epoch: surface.view.epoch }, '<b>literal</b>');
            const outcome = expect(pending).rejects.toMatchObject({ status: 409, code: 'unknown', retryable: false });
            const command = await nextCommand(surface);
            expect(command).toMatchObject({ action, text: '<b>literal</b>', format: 'text' });
            expect(command).not.toHaveProperty('html');
            helper.dispose();
            await outcome;
            const heartbeat = await poll(surface);
            expect(heartbeat.body.commands).toEqual([]);
            expect(heartbeat.body).not.toHaveProperty('dialogCommandId');
            expect((await ack(surface, command, action === 'showPopup' ? { closed: true } : { shown: true })).status).toBe(409);
        } finally { helper.dispose(); }
    });

    test.each(['showPopup', 'showToast'])('failed delivered %s remains unknown and cannot be replayed', async action => {
        const surface = await connect(), input = commandBody(surface, action, { text: 'Uncertain notification', format: 'text' });
        const pending = request('/tavern-helper/display/commands', 'POST', input), command = await nextCommand(surface);
        const receipt = { surfaceId: surface.surfaceId, commandId: command.id, ok: false, view: surface.view, error: 'Dialog interrupted.' };
        expect((await request(surfaceRoute + '/ack', 'POST', receipt)).status).toBe(200);
        expect(await pending).toMatchObject({ status: 409, body: { error: { code: 'unknown', retryable: false } } });
        expect((await request('/tavern-helper/display/commands', 'POST', input)).body.error).toMatchObject({ code: 'unknown', retryable: false });
        expect((await request(surfaceRoute + '/ack', 'POST', receipt)).status).toBe(200);
        const heartbeat = await poll(surface);
        expect(heartbeat.body.commands).toEqual([]);
        expect(heartbeat.body).not.toHaveProperty('dialogCommandId');
    });
});

describe('bounded native buttons outputs', () => {
    const options = (multiple = false) => ({ multiple, labels: [{ text: 'Same', icon: 'fa-check fa-solid', tooltip: '' }, { text: 'Same' }, { text: 'Last', icon: '' }] });

    test.each([
        { multiple: false, selection: [0] }, { multiple: false, selection: [1] },
        { multiple: false, selection: null }, { multiple: true, selection: null },
        { multiple: true, selection: [] }, { multiple: true, selection: [2, 0, 1] },
    ])('preserves exact buttons selection $selection (multiple=$multiple) and idempotent receipts', async ({ multiple, selection: chosen }) => {
        const surface = await connect(), buttons = options(multiple);
        const text = '**not markdown** <b onclick="bad()">raw</b><script>bad()</script><img src="x">';
        const input = commandBody(surface, 'showButtons', { text, buttons });
        const pending = request('/tavern-helper/display/commands', 'POST', input);
        const command = await nextCommand(surface);
        expect(command).toMatchObject({ action: 'showButtons', text, buttons, html: '**not markdown** <b>raw</b>' });
        expect(command).not.toHaveProperty('format');
        expect(command).not.toHaveProperty('headerHtml');
        const duplicate = request('/tavern-helper/display/commands', 'POST', input);
        expect((await poll({ ...surface, dialogCommandId: command.id })).body).toMatchObject({ commands: [], dialogCommandId: command.id });
        const result = { closed: true, selection: chosen };
        expect((await ack(surface, command, result)).status).toBe(200);
        const completed = await pending;
        expect(completed).toMatchObject({ status: 200, body: { result } });
        expect((await duplicate).body).toEqual(completed.body);
        expect((await request('/tavern-helper/display/commands', 'POST', input)).body).toEqual(completed.body);
        expect((await ack(surface, command, result)).status).toBe(200);
        expect((await ack(surface, command, { closed: true, selection: chosen === null ? [0] : null })).status).toBe(409);
        expect((await poll({ ...surface, dialogCommandId: command.id })).body).toMatchObject({ commands: [] });
    });

    test('rejects malformed options, every input cap and all server-only or mismatched fields', async () => {
        const surface = await connect(), valid = { text: '', buttons: options() };
        const invalidOptions = [null, [], {}, { labels: [{ text: 'x' }] }, { multiple: false }, { multiple: 0, labels: [{ text: 'x' }] },
            { ...options(), extra: true }, { multiple: false, labels: [] }, { multiple: false, labels: Array(129).fill({ text: 'x' }) },
            ...[null, 'x', {}, { text: '' }, { text: 1 }, { text: 'x', extra: true }, { text: 'x'.repeat(4097) },
                { text: 'x', icon: null }, { text: 'x', icon: 'fa-' + 'x'.repeat(254) }, { text: 'x', icon: 'fa-check onclick=x' },
                { text: 'x', icon: ' ' }, { text: 'x', tooltip: {} }, { text: 'x', tooltip: 'x'.repeat(4097) }].map(label => ({ multiple: false, labels: [label] })),
            { multiple: true, labels: Array(16).fill({ text: 'x'.repeat(4096) }) },
        ];
        for (const extra of [
            {}, { text: '' }, { buttons: options() }, { ...valid, text: null }, { ...valid, text: '😀'.repeat(32769) },
            ...invalidOptions.map(buttons => ({ ...valid, buttons })),
            ...[{ html: '' }, { headerHtml: '' }, { format: 'text' }, { dialog: {} }, { focus: false }, { nodeId: surface.view.nodes[0].nodeId }, { messageId: 0 }].map(fields => ({ ...valid, ...fields })),
        ]) expect((await request('/tavern-helper/display/commands', 'POST', commandBody(surface, 'showButtons', extra))).status).toBe(400);
        expect((await request('/tavern-helper/display/commands', 'POST', commandBody(surface, 'readInput', { buttons: options() }))).status).toBe(400);
        expect((await poll(surface)).body.commands).toEqual([]);
    });

    test('accepts exact text, label, metadata, count and serialized-options boundaries', async () => {
        const surface = await connect();
        const base = { multiple: true, labels: Array.from({ length: 15 }, () => ({ text: 'x'.repeat(4096) })) };
        base.labels.push({ text: 'x'.repeat(65536 - JSON.stringify({ ...base, labels: [...base.labels, { text: '' }] }).length) });
        expect(JSON.stringify(base).length).toBe(65536);
        for (const buttons of [base, { multiple: true, labels: Array.from({ length: 128 }, () => ({ text: 'x' })) },
            { multiple: false, labels: [{ text: '😀'.repeat(2048), icon: 'fa-' + 'x'.repeat(253), tooltip: '😀'.repeat(2048) }] }]) {
            const pending = request('/tavern-helper/display/commands', 'POST', commandBody(surface, 'showButtons', { text: 'x'.repeat(65536), buttons }));
            const command = await nextCommand(surface);
            expect(command.buttons).toEqual(buttons);
            expect((await ack(surface, command, { closed: true, selection: [0] })).status).toBe(200);
            expect((await pending).status).toBe(200);
        }
        const exactHtml = request('/tavern-helper/display/commands', 'POST', commandBody(surface, 'showButtons', { text: '&'.repeat(52428) + 'xxxx', buttons: options() }));
        const expanded = await nextCommand(surface);
        expect(expanded.html).toBe('&amp;'.repeat(52428) + 'xxxx');
        expect((await ack(surface, expanded, { closed: true, selection: null })).status).toBe(200);
        expect((await exactHtml).status).toBe(200);
        expect((await request('/tavern-helper/display/commands', 'POST', commandBody(surface, 'showButtons', { text: '&'.repeat(65536), buttons: options() }))).status).toBe(400);
        expect((await poll(surface)).body.commands).toEqual([]);
    });

    test.each([false, true])('rejects forged, duplicate and out-of-range results (multiple=%s)', async multiple => {
        const surface = await connect(), pending = request('/tavern-helper/display/commands', 'POST', commandBody(surface, 'showButtons', { text: '', buttons: options(multiple) }));
        const command = await nextCommand(surface);
        for (const result of [{}, { closed: true }, { closed: false, selection: null }, { closed: true, selection: 'Same' },
            { closed: true, selection: [0], extra: true }, ...[[0, 0], [-1], [3], [0.5], ['0'], [null], ...(multiple ? [] : [[], [0, 1]])].map(selection => ({ closed: true, selection }))]) {
            expect((await ack(surface, command, result)).status).toBe(400);
        }
        expect((await poll(surface)).body.dialogCommandId).toBe(command.id);
        expect((await ack(surface, command, { closed: true, selection: null })).status).toBe(200);
        expect((await pending).status).toBe(200);
    });

    test.each([true, false])('addOneMessage excludes headers, rejects caller markup and never repeats a display write (header=%s)', async header => {
        const target = groupConversation(header), surface = await connect(target);
        const message = { name: 'A', mes: 'text', isUser: false, isSystem: false, swipe: true, scroll: false };
        const input = commandBody(surface, 'addOneMessage', { selection: target, message });
        const submit = body => request('/tavern-helper/display/commands', 'POST', body);
        for (const patch of [{ forceId: -1 }, { insertAfter: 0.5 }, { scroll: 0 }, { html: 'markup' }, { mes: 1 }]) {
            expect((await submit({ ...input, message: { ...message, ...patch } })).status).toBe(400);
        }
        expect((await submit({ ...input, html: 'markup' })).status).toBe(400);
        expect((await submit({ ...input, action: 'refresh' })).status).toBe(400);
        const pending = submit(input), command = await nextCommand(surface);
        expect(command.message.forceId).toBe(0);
        expect((await ack(surface, command, { matched: true, mes: 'stored' })).status).toBe(400);
        expect((await ack(surface, command, { matched: true })).status).toBe(200);
        expect((await pending).body.result).toEqual({ matched: true });
        expect((await submit(input)).body.result).toEqual({ matched: true });
        expect((await poll(surface)).body.commands).toEqual([]);
    });

    test('reloadWorldInfoEditor requires a safe exact book selection and never returns editor data or reapplies', async () => {
        const surface = await connect(), editor = { file: 'Forest', loadIfNotSelected: false };
        const submit = body => request('/tavern-helper/display/commands', 'POST', body);
        const input = commandBody(surface, 'reloadWorldInfoEditor', { editor });
        for (const patch of [{ file: '../Forest' }, { file: 'Forest.' }, { file: ' Forest' }, { loadIfNotSelected: 1 }, { book: {} }]) {
            expect((await submit({ ...input, editor: { ...editor, ...patch } })).status).toBe(400);
        }
        expect((await submit({ ...input, action: 'refresh' })).status).toBe(400);
        const pending = submit(input), command = await nextCommand(surface);
        for (const result of [{ matched: 1 }, { matched: true, book: {} }]) expect((await ack(surface, command, result)).status).toBe(400);
        expect((await ack(surface, command, { matched: false })).status).toBe(200);
        expect((await pending).body.result).toEqual({ matched: false });
        expect((await submit(input)).body.result).toEqual({ matched: false });
        expect((await poll(surface)).body.commands).toEqual([]);
    });

    test('setReasoningVisibility rejects invalid ranges, extra data and impossible receipts and never repeats a toggle', async () => {
        const surface = await connect();
        const submit = body => request('/tavern-helper/display/commands', 'POST', body);
        const reasoning = { mode: 'toggle', start: 0, end: 0 };
        const input = commandBody(surface, 'setReasoningVisibility', { reasoning });
        for (const patch of [{ start: 1 }, { end: 0.1 }, { mode: 'read' }, { start: -1 }, { end: 10001 }, { nodeId: randomUUID() }]) {
            expect((await submit({ ...input, reasoning: { ...reasoning, ...patch } })).status).toBe(400);
        }
        expect((await submit({ ...input, action: 'refresh' })).status).toBe(400);
        expect((await submit({ ...input, requestId: randomUUID(), reasoning: { ...reasoning, end: 10000 } })).status).toBe(409);
        const pending = submit(input), command = await nextCommand(surface);
        for (const result of [{ applied: true }, { matched: 1 }, { matched: true, text: 'hidden' }]) expect((await ack(surface, command, result)).status).toBe(400);
        expect((await ack(surface, command, { matched: true })).status).toBe(200);
        expect((await pending).body.result).toEqual({ matched: true });
        expect((await submit(input)).body.result).toEqual({ matched: true });
        expect((await poll(surface)).body.commands).toEqual([]);
    });

    test.each(['togglePanels', 'showChatManager', 'renderPromptManager', 'previewPromptManager'])('%s cannot select another chat and does not replay on duplicate requests', async action => {
        const surface = await connect();
        const submit = body => request('/tavern-helper/display/commands', 'POST', body);
        for (const extra of [{ chatId: 'other' }, { text: 'other' }, { messageId: 0 }, { focus: true }]) {
            expect((await submit(commandBody(surface, action, extra))).status).toBe(400);
        }
        const input = commandBody(surface, action), pending = submit(input), command = await nextCommand(surface);
        for (const result of [{ shown: true }, { applied: false }, { applied: true, chatId: 'other' }]) expect((await ack(surface, command, result)).status).toBe(400);
        expect((await ack(surface, command, { applied: true })).status).toBe(200);
        expect((await pending).body.result).toEqual({ applied: true });
        expect((await submit(input)).body.result).toEqual({ applied: true });
        expect((await poll(surface)).body.commands).toEqual([]);
    });

    test('showIconPicker accepts only packaged primary classes and exact duplicate receipts', async () => {
        const surface = await connect();
        const submit = body => request('/tavern-helper/display/commands', 'POST', body);
        for (const extra of [{ icons: [['fa-user']] }, { text: '' }, { buttons: options() }, { input: inputOptions() }]) {
            expect((await submit(commandBody(surface, 'showIconPicker', extra))).status).toBe(400);
        }
        const input = commandBody(surface, 'showIconPicker');
        const pending = submit(input), command = await nextCommand(surface);
        expect(command.icons[0]).toEqual(['fa-0']);
        expect(command.icons.at(-1)).toEqual(['fa-level-up-alt', 'fa-turn-up']);
        for (const result of [{ closed: true }, { closed: false, value: null }, { closed: true, value: '', extra: true },
            ...[false, 'false', 'fa-gear', 'fa-not-in-catalog', 'fa-cog fa-spin'].map(value => ({ closed: true, value }))]) {
            expect((await ack(surface, command, result)).status).toBe(400);
        }
        const result = { closed: true, value: 'fa-level-up-alt' };
        expect((await ack(surface, command, result)).status).toBe(200);
        expect((await pending).body.result).toEqual(result);
        expect((await ack(surface, command, result)).status).toBe(200);
        expect((await ack(surface, command, { closed: true, value: null })).status).toBe(409);
        expect((await submit(input)).body.result).toEqual(result);
        expect((await poll(surface)).body.commands).toEqual([]);
    });

    test.each(['showButtons', 'showIconPicker', 'showInput', 'showTagImport'].flatMap(action => ['abort-pending', 'abort-delivered', 'owner-pending', 'owner-delivered', 'timeout-pending', 'timeout-delivered', 'failed', 'disconnect', 'lease'].map(reason => ({ action, reason }))))('$reason terminates $action without replay or stale-heartbeat dispatch', async ({ action, reason }) => {
        const surface = await connect(), session = { handle: 'display-http', directories }, abort = new AbortController();
        const input = commandBody(surface, action, action === 'showIconPicker' ? {} : action === 'showTagImport' ? { tagImport: tagImportPreview() } : { text: 'Wait', ...(action === 'showButtons' ? { buttons: options() } : { input: inputOptions() }) });
        let active = true;
        const callbacks = new Map(), originalTimeout = global.setTimeout;
        const timer = jest.spyOn(global, 'setTimeout').mockImplementation((callback, delay, ...args) => {
            if (delay === 8000 || delay === 300000) callbacks.set(delay, callback);
            return originalTimeout(callback, delay, ...args);
        });
        const delivered = !reason.endsWith('-pending');
        const pending = dispatchNativeDisplayCommand(session, input, () => { if (!active) throw Error('Owner stopped'); }, abort.signal);
        const outcome = expect(pending).rejects.toMatchObject({ status: 409, code: delivered ? 'unknown' : 'conflict' });
        let command;
        try {
            if (delivered) command = await nextCommand(surface);
            if (reason.startsWith('abort')) abort.abort();
            else if (reason.startsWith('owner')) { active = false; await poll(surface); }
            else if (reason.startsWith('timeout')) callbacks.get(delivered ? 300000 : 8000)();
            else if (reason === 'failed') {
                const receipt = { surfaceId: surface.surfaceId, commandId: command.id, ok: false, view: surface.view, error: 'Interrupted' };
                expect((await request(surfaceRoute + '/ack', 'POST', receipt)).status).toBe(200);
                expect((await request(surfaceRoute + '/ack', 'POST', receipt)).status).toBe(200);
            } else if (reason === 'disconnect') await request(surfaceRoute, 'DELETE', { surfaceId: surface.surfaceId });
            else {
                const now = Date.now(), clock = jest.spyOn(Date, 'now').mockReturnValue(now + 10001);
                try { expect((await poll(surface)).status).toBe(409); } finally { clock.mockRestore(); }
            }
            await outcome;
            expect((await request('/tavern-helper/display/commands', 'POST', input)).status).toBe(409);
            if (command) expect((await ack(surface, command, action === 'showTagImport' ? { closed: true, tagImport: null } : action === 'showButtons' ? { closed: true, selection: null } : { closed: true, value: null })).status).toBe(409);
            if (reason === 'disconnect' || reason === 'lease') {
                const replacement = await connect();
                expect((await poll(replacement)).body.commands).toEqual([]);
            } else {
                const nextInput = commandBody(surface, 'readInput');
                const nextPending = request('/tavern-helper/display/commands', 'POST', nextInput);
                const stale = await poll({ ...surface, dialogCommandId: command?.id ?? randomUUID() });
                expect(stale.body.commands).toEqual([]);
                expect(stale.body).not.toHaveProperty('dialogCommandId');
                const next = await nextCommand(surface);
                expect(next.action).toBe('readInput');
                expect((await ack(surface, next, { text: '' })).status).toBe(200);
                expect((await nextPending).status).toBe(200);
            }
        } finally { timer.mockRestore(); abort.abort(); }
    });

    test('native API returns chosen indexes and null and disposal revokes an open buttons modal', async () => {
        const surface = await connect();
        const helper = createNativeDisplayApi({ session: () => ({ handle: 'display-http', directories }), selection: () => ({ characterId: selection.id, chatId: selection.chatId }), assertActive() {} });
        try {
            for (const chosen of [[2, 0], [], null]) {
                const pending = helper.api.nativeDisplay.showButtons({ surfaceId: surface.surfaceId, epoch: surface.view.epoch }, '', options(true));
                const command = await nextCommand(surface);
                expect((await ack(surface, command, { closed: true, selection: chosen })).status).toBe(200);
                expect(await pending).toEqual(chosen);
            }
            const pending = helper.api.nativeDisplay.showButtons({ surfaceId: surface.surfaceId, epoch: surface.view.epoch }, '', options());
            const outcome = expect(pending).rejects.toMatchObject({ code: 'unknown', retryable: false });
            const command = await nextCommand(surface);
            helper.dispose();
            await outcome;
            expect((await poll({ ...surface, dialogCommandId: command.id })).body.commands).toEqual([]);
        } finally { helper.dispose(); }
    });
});

describe('bounded native input modals', () => {
    test.each(['confirmed\n原文', '', null])('preserves exact input value %j and idempotent receipts', async value => {
        const surface = await connect(), input = { ...inputOptions(), defaultValue: '<b>literal</b>', placeholder: '<i>literal</i>', tooltip: '', okButton: '' };
        const text = '**not markdown** <b onclick="bad()">raw</b><script>bad()</script><img src="x">';
        const body = commandBody(surface, 'showInput', { text, input });
        const pending = request('/tavern-helper/display/commands', 'POST', body), command = await nextCommand(surface);
        expect(command).toEqual({ id: command.id, action: 'showInput', epoch: surface.view.epoch, revision: surface.view.revision, text, input, html: '**not markdown** <b>raw</b>' });
        const duplicate = request('/tavern-helper/display/commands', 'POST', { ...body, input: Object.fromEntries(Object.entries(input).reverse()) });
        for (const changed of [{ text: text.replace('bad()', 'changed()') }, ...Object.keys(input).map(key => ({ input: { ...input, [key]: typeof input[key] === 'boolean' ? !input[key] : typeof input[key] === 'number' ? 5 : input[key] + ' ' } }))]) {
            expect((await request('/tavern-helper/display/commands', 'POST', { ...body, ...changed })).status).toBe(409);
        }
        expect((await poll({ ...surface, dialogCommandId: command.id })).body).toMatchObject({ commands: [], dialogCommandId: command.id });
        const result = { closed: true, value };
        expect((await ack(surface, command, result)).status).toBe(200);
        const completed = await pending;
        expect(completed).toMatchObject({ status: 200, body: { result } });
        expect((await duplicate).body).toEqual(completed.body);
        expect((await request('/tavern-helper/display/commands', 'POST', body)).body).toEqual(completed.body);
        expect((await ack(surface, command, result)).status).toBe(200);
        expect((await ack(surface, command, { closed: true, value: value === null ? '' : null })).status).toBe(409);
        expect((await poll({ ...surface, dialogCommandId: command.id })).body).not.toHaveProperty('dialogCommandId');
    });

    test('rejects unsafe arguments, missing fields, mismatches and every input cap without invoking hooks', async () => {
        const surface = await connect(), session = { handle: 'display-http', directories }, options = inputOptions(), valid = { text: '', input: options };
        const invalid = [null, [], {}, ...Object.keys(options).map(key => Object.fromEntries(Object.entries(options).filter(([name]) => name !== key))),
            ...['wide', 'large', 'submitOnEnter'].flatMap(key => [1, 'true', null].map(value => ({ ...options, [key]: value }))),
            ...[0, 101, 1.5, '4', null].map(rows => ({ ...options, rows })),
            ...[['defaultValue', 65536], ['okButton', 256], ['placeholder', 4096], ['tooltip', 4096]].flatMap(([key, max]) => [null, 1, '😀'.repeat(Math.floor(max / 2) + 1)].map(value => ({ ...options, [key]: value }))),
            { ...options, unknown: true }, { ...options, defaultValue: '\u0000'.repeat(21846) },
        ];
        for (const extra of [{}, { text: '' }, { input: options }, { ...valid, text: null }, { ...valid, text: '😀'.repeat(32769) },
            ...invalid.map(input => ({ ...valid, input })),
            ...[{ html: '' }, { headerHtml: '' }, { format: 'text' }, { dialog: {} }, { buttons: {} }, { focus: false }, { nodeId: surface.view.nodes[0].nodeId }, { messageId: 0 }].map(fields => ({ ...valid, ...fields })),
        ]) expect((await request('/tavern-helper/display/commands', 'POST', commandBody(surface, 'showInput', extra))).status).toBe(400);
        for (const action of ['readInput', 'writeInput', 'showDialog', 'showButtons', 'showPopup']) {
            const extra = action === 'readInput' ? {} : action === 'showDialog' ? { text: '', dialog: { scroll: true, large: false, wide: false, wider: false, transparent: false, okButton: '' } } : action === 'showButtons' ? { text: '', buttons: { multiple: false, labels: [{ text: 'x' }] } } : action === 'showPopup' ? { text: '', format: 'text' } : { text: '' };
            expect((await request('/tavern-helper/display/commands', 'POST', commandBody(surface, action, { ...extra, input: options }))).status).toBe(400);
        }
        let hooks = 0;
        const accessor = { ...options };
        Object.defineProperty(accessor, 'defaultValue', { get() { hooks++; return ''; } });
        const proxy = new Proxy(options, { ownKeys() { hooks++; return Reflect.ownKeys(options); } });
        for (const input of [accessor, proxy, Object.assign(Object.create({ inherited: true }), options), { ...options, toJSON() { hooks++; return options; } }]) {
            await expect(dispatchNativeDisplayCommand(session, commandBody(surface, 'showInput', { text: '', input }))).rejects.toMatchObject({ status: 400, code: 'validation' });
        }
        expect(hooks).toBe(0);
        expect((await poll(surface)).body.commands).toEqual([]);
    });

    test('accepts exact UTF-16 and serialized boundaries and rejects expanded HTML before dispatch', async () => {
        const surface = await connect(), options = inputOptions();
        const remaining = 131072 - JSON.stringify(options).length;
        const serialized = { ...options, defaultValue: '\u0000'.repeat(Math.floor(remaining / 6)) + 'x'.repeat(remaining % 6) };
        expect(JSON.stringify(serialized).length).toBe(131072);
        for (const input of [serialized, { ...options, defaultValue: '😀'.repeat(32768), rows: 100, okButton: '😀'.repeat(128), placeholder: '😀'.repeat(2048), tooltip: '😀'.repeat(2048), wide: true, large: true, submitOnEnter: false }, { ...options, rows: 1, okButton: '' }]) {
            const pending = request('/tavern-helper/display/commands', 'POST', commandBody(surface, 'showInput', { text: 'x'.repeat(65536), input }));
            const command = await nextCommand(surface);
            expect(command.input).toEqual(input);
            const result = { closed: true, value: '😀'.repeat(32768) };
            expect((await ack(surface, command, result)).status).toBe(200);
            expect((await pending).body.result).toEqual(result);
        }
        const pending = request('/tavern-helper/display/commands', 'POST', commandBody(surface, 'showInput', { text: '&'.repeat(52428) + 'xxxx', input: options }));
        const command = await nextCommand(surface);
        expect(command.html).toBe('&amp;'.repeat(52428) + 'xxxx');
        expect((await ack(surface, command, { closed: true, value: null })).status).toBe(200);
        expect((await pending).status).toBe(200);
        for (const extra of [{ text: '&'.repeat(52429), input: options }, { text: '', input: { ...serialized, defaultValue: serialized.defaultValue + 'x' } }]) {
            const body = commandBody(surface, 'showInput', extra);
            expect((await request('/tavern-helper/display/commands', 'POST', body)).status).toBe(400);
            expect((await request('/tavern-helper/display/commands', 'POST', body)).status).toBe(400);
        }
        expect((await poll(surface)).body.commands).toEqual([]);
    });

    test('rejects forged and unsafe results without closing the pending input', async () => {
        const surface = await connect(), session = { handle: 'display-http', directories };
        const pending = request('/tavern-helper/display/commands', 'POST', commandBody(surface, 'showInput', { text: '', input: inputOptions() }));
        const command = await nextCommand(surface);
        for (const result of [{}, { closed: true }, { value: '' }, { closed: false, value: null }, { closed: true, value: false }, { closed: true, value: 0 }, { closed: true, value: [] }, { closed: true, value: '😀'.repeat(32769) }, { closed: true, value: '', extra: true }]) expect((await ack(surface, command, result)).status).toBe(400);
        let hooks = 0;
        const accessor = { closed: true };
        Object.defineProperty(accessor, 'value', { get() { hooks++; return ''; } });
        for (const result of [accessor, new Proxy({ closed: true, value: '' }, { ownKeys() { hooks++; return []; } }), { closed: true, value: '', toJSON() { hooks++; return {}; } }]) {
            await expect(ackNativeDisplaySurface(session, { surfaceId: surface.surfaceId, commandId: command.id, ok: true, view: surface.view, result })).rejects.toMatchObject({ status: 400, code: 'validation' });
        }
        expect(hooks).toBe(0);
        expect((await poll(surface)).body.dialogCommandId).toBe(command.id);
        expect((await ack(surface, command, { closed: true, value: '' })).status).toBe(200);
        expect((await pending).body.result).toEqual({ closed: true, value: '' });
    });

    test('native facade returns text, confirmed empty and cancellation distinctly', async () => {
        const surface = await connect(), helper = createNativeDisplayApi({ session: () => ({ handle: 'display-http', directories }), selection: () => ({ characterId: selection.id, chatId: selection.chatId }), assertActive() {} });
        try {
            for (const value of ['confirmed', '', null]) {
                const pending = helper.api.nativeDisplay.showInput({ surfaceId: surface.surfaceId, epoch: surface.view.epoch }, '', inputOptions());
                const command = await nextCommand(surface);
                expect((await ack(surface, command, { closed: true, value })).status).toBe(200);
                expect(await pending).toBe(value);
            }
        } finally { helper.dispose(); }
    });
});

describe('bounded native toast outputs', () => {
    test.each([
        { format: 'text', text: '' },
        { format: 'text', text: '<script>literal</script> {{user}} 原文 🧪' },
        { format: 'text', text: '🧪'.repeat(32_768) },
        { format: 'text', text: 'Literal body', title: '<b>Literal title</b>', severity: 'warning' },
        ...['info', 'success', 'error'].map(severity => ({ format: 'text', text: severity, title: '', severity })),
        { format: 'text', text: 'Bounded title', title: '🧪'.repeat(4096), severity: 'success' },
        { format: 'markdown', text: '**Native** _toast_', html: '<p><strong>Native</strong> <em>toast</em></p>' },
        { format: 'markdown', text: '', html: '' },
    ])('$format toast awaits mounted receipt without dialog heartbeat or redisplay', async ({ text, format, html, title, severity }) => {
        const surface = await connect(), transcript = fs.readFileSync(chatFile()), settings = fs.readFileSync(path.join(root, 'settings.json'));
        const input = commandBody(surface, 'showToast', { text, format, ...(title === undefined ? {} : { title }), ...(severity === undefined ? {} : { severity }) });
        let completed = false;
        const pending = request('/tavern-helper/display/commands', 'POST', input).then(value => { completed = true; return value; });
        const command = await nextCommand(surface);
        expect(command).toMatchObject({ action: 'showToast', text, format, epoch: surface.view.epoch, revision: surface.view.revision });
        if (title !== undefined) expect(command).toMatchObject({ title, severity });
        if (format === 'text') expect(command).not.toHaveProperty('html');
        else expect(command.html).toBe(html);
        expect(completed).toBe(false);
        const duplicate = request('/tavern-helper/display/commands', 'POST', input);
        const heartbeat = await poll(surface);
        expect(heartbeat.body.commands).toEqual([]);
        expect(heartbeat.body).not.toHaveProperty('dialogCommandId');
        expect(completed).toBe(false);
        expect((await ack(surface, command, { shown: true })).status).toBe(200);
        const confirmed = await pending;
        expect(confirmed).toMatchObject({ status: 200, body: { commandId: command.id, result: { shown: true } } });
        expect((await duplicate).body).toEqual(confirmed.body);
        expect((await request('/tavern-helper/display/commands', 'POST', input)).body).toEqual(confirmed.body);
        expect((await ack(surface, command, { shown: true })).status).toBe(200);
        expect((await poll(surface)).body.commands).toEqual([]);
        expect(fs.readFileSync(chatFile())).toEqual(transcript);
        expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(settings);
    });

    test('rejects invalid toast fields, HTML injection and non-mount receipts without settling', async () => {
        const surface = await connect(), valid = { text: 'Toast', format: 'text' };
        for (const extra of [
            {}, { text: 'Toast' }, { format: 'text' }, { ...valid, text: null }, { ...valid, text: '🧪'.repeat(32_769) },
            ...[null, '', 'html', 1, {}, []].map(format => ({ ...valid, format })),
            { ...valid, html: '<b>injected</b>' }, { ...valid, html: '' }, { ...valid, nodeId: surface.view.nodes[0].nodeId },
            { ...valid, messageId: 0 }, { ...valid, focus: false },
            ...[null, 1, {}, [], 'x'.repeat(8193)].map(title => ({ ...valid, title })),
            ...[null, '', 'debug', 1, {}, []].map(severity => ({ ...valid, severity })),
        ]) expect((await request('/tavern-helper/display/commands', 'POST', commandBody(surface, 'showToast', extra))).status).toBe(400);
        for (const action of ['showPopup', 'refresh', 'writeInput', 'sendInput']) {
            const extra = action === 'showPopup' ? valid : action === 'refresh' ? {} : { text: 'Toast' };
            for (const metadata of [{ title: '' }, { severity: 'info' }]) expect((await request('/tavern-helper/display/commands', 'POST', commandBody(surface, action, { ...extra, ...metadata }))).status).toBe(400);
        }
        let completed = false;
        const pending = request('/tavern-helper/display/commands', 'POST', commandBody(surface, 'showToast', valid)).then(value => { completed = true; return value; });
        const command = await nextCommand(surface);
        for (const result of [{}, { shown: false }, { shown: 'true' }, { closed: true }, { written: true }, { shown: true, text: 'x' }, { shown: true, html: 'x'.repeat(262_145) }]) {
            expect((await ack(surface, command, result)).status).toBe(400);
        }
        expect((await ack(surface, command, { shown: true }, { ...surface.view, epoch: randomUUID() })).status).toBe(409);
        expect(completed).toBe(false);
        expect((await ack(surface, command, { shown: true })).status).toBe(200);
        expect((await pending).status).toBe(200);
        expect((await ack(surface, command, { shown: true, extra: true })).status).toBe(400);
        expect((await request(surfaceRoute + '/ack', 'POST', { surfaceId: surface.surfaceId, commandId: command.id, ok: false, view: surface.view, error: 'Conflicting failure' })).status).toBe(409);
    });

    test('toast receipts and same-request outcomes remain immutable across native callers', async () => {
        const surface = await connect(), session = { handle: 'display-http', directories };
        const input = commandBody(surface, 'showToast', { text: 'Mounted', format: 'text' });
        const pending = dispatchNativeDisplayCommand(session, input), duplicate = dispatchNativeDisplayCommand(session, input);
        const command = await nextCommand(surface);
        expect((await ack(surface, command, { shown: true })).status).toBe(200);
        const original = await pending;
        original.result.shown = false;
        original.view.nodes[0].nodeId = randomUUID();
        expect((await duplicate).result).toEqual({ shown: true });
        const retained = await dispatchNativeDisplayCommand(session, input);
        expect(retained.result).toEqual({ shown: true });
        expect(retained.view).toEqual(surface.view);
        expect((await ack(surface, command, { shown: true })).status).toBe(200);
        for (const patch of [{ title: 'Different' }, { severity: 'error' }]) {
            expect((await request('/tavern-helper/display/commands', 'POST', { ...input, ...patch })).status).toBe(409);
        }
        expect((await poll(surface)).body.commands).toEqual([]);
    });

    test.each(['account', 'selection', 'view'])('delivered toast loses its %s owner without replay', async loss => {
        const surface = await connect();
        let account = { handle: 'display-http', directories }, selected = { characterId: selection.id, chatId: selection.chatId };
        const helper = createNativeDisplayApi({ session: () => account, selection: () => selected, assertActive() {} });
        try {
            const pending = helper.api.nativeDisplay.showToast({ surfaceId: surface.surfaceId, epoch: surface.view.epoch }, 'Mounted?');
            const outcome = expect(pending).rejects.toMatchObject({ status: 409, code: 'unknown', retryable: false });
            const command = await nextCommand(surface);
            if (loss === 'account') account = { ...account, handle: 'another-account' };
            else if (loss === 'selection') selected = { characterId: selection.id, chatId: 'Another-chat' };
            else expect((await poll({ ...surface, view: await renderedView() })).status).toBe(200);
            expect((await ack(surface, command, { shown: true })).status).toBe(409);
            await outcome;
            expect((await request(surfaceRoute, 'DELETE', { surfaceId: surface.surfaceId })).status).toBe(200);
            const replacement = await connect();
            expect((await poll(replacement)).body.commands).toEqual([]);
        } finally { helper.dispose(); }
    });
    test.each(['success', 'error', 'owner', 'abort', 'rejected', 'view'])('native tool progress awaits a mounted receipt and retires only its own notification on %s', async outcome => {
        const surface = await connect(), session = { handle: 'display-http', directories }, original = fs.readFileSync(chatFile());
        let disposed = false, dispose, release, entered;
        const wait = new Promise(resolve => { release = resolve; }), started = new Promise(resolve => { entered = resolve; });
        const owner = { assertActive() { if (disposed) throw Error('Owner disposed'); }, own(callback) { dispose = () => { disposed = true; callback(); }; } };
        const manager = new NativeHelperFunctionTools(), bound = manager.bind(owner, { session: () => session, selection: () => ({ characterId: selection.id, chatId: selection.chatId }), assertActive: owner.assertActive });
        const controller = new AbortController(), next = jest.fn(() => 'Next'), action = jest.fn(async () => { entered(); await wait; if (outcome === 'error') throw Error('Action failed'); return 'Done'; });
        const tool = (name, callback, message) => ({ name, description: 'Progress proof', parameters: { type: 'object' }, action: callback, ...(message === undefined ? {} : { formatMessage: () => message }) });
        bound.registerFunctionTool(tool('lookup', action, '<img src=x onerror=bad()> & {{user}}'));
        bound.registerFunctionTool(tool('next', next, ''));
        bound.registerFunctionTool(tool('outer', () => bound.ToolManager.invokeFunctionTools([[{ id: 'one', function: { name: 'lookup', arguments: '{}' } }, { id: 'two', function: { name: 'next', arguments: '{}' } }]])));
        const other = createNativeDisplayApi({ session: () => session, selection: () => ({ characterId: selection.id, chatId: selection.chatId }), assertActive() {} });
        try {
            const unrelated = other.api.nativeDisplay.showToast({ surfaceId: surface.surfaceId, epoch: surface.view.epoch }, 'Other owner', 'text', 'Other', 'info', undefined, true);
            const kept = await nextCommand(surface); await ack(surface, kept, { shown: true }); await unrelated;
            const pending = manager.invoke(owner, 'outer', '{}', controller.signal);
            const failure = ['owner', 'abort', 'rejected'].includes(outcome) ? expect(pending).rejects.toThrow() : undefined;
            const command = await nextCommand(surface);
            expect(command).toMatchObject({ action: 'showToast', persistent: true, title: 'Tool Calling', format: 'text', text: '<img src=x onerror=bad()> & {{user}}' });
            expect(command).not.toHaveProperty('html'); expect(action).not.toHaveBeenCalled();
            if (outcome === 'rejected') {
                expect((await request(surfaceRoute + '/ack', 'POST', { ...surface, commandId: command.id, ok: false, error: 'Notification not mounted' })).status).toBe(200);
                await failure; expect(action).not.toHaveBeenCalled(); expect(next).not.toHaveBeenCalled();
            } else {
                await ack(surface, command, { shown: true }); await started;
                expect((await poll(surface)).body).not.toHaveProperty('retiredCommandIds');
                if (outcome === 'owner') dispose();
                if (outcome === 'abort') controller.abort();
                const current = outcome === 'view' ? { ...surface, view: await renderedView() } : surface;
                if (outcome === 'owner' || outcome === 'abort' || outcome === 'view') {
                    const retired = (await poll(current)).body.retiredCommandIds;
                    expect(retired).toContain(command.id);
                    if (outcome !== 'view') expect(retired).not.toContain(kept.id);
                }
                release();
                if (failure) { await failure; expect(next).not.toHaveBeenCalled(); }
                else {
                    const result = JSON.parse(await pending);
                    expect(result.invocations[0]).toMatchObject({ result: outcome === 'error' ? 'Error: Action failed' : 'Done', error: outcome === 'error' });
                    expect(next).toHaveBeenCalledTimes(1);
                }
                const retired = (await poll(current)).body.retiredCommandIds;
                expect(retired).toContain(command.id);
                if (outcome !== 'view') expect(retired).not.toContain(kept.id);
                expect(action).toHaveBeenCalledTimes(1);
            }
            expect(fs.readFileSync(chatFile())).toEqual(original);
        } finally { release(); other.dispose(); if (!disposed) dispose(); }
    });

    test('persistent toast fields are strict and affect request identity', async () => {
        const surface = await connect();
        expect((await request('/tavern-helper/display/commands', 'POST', commandBody(surface, 'showToast', { text: 'Injected', format: 'text', echo: { timeout: 0, extendedTimeout: 0, preventDuplicates: true, awaitDismissal: true } }))).status).toBe(400);
        for (const persistent of [null, 'true', 1, {}]) expect((await request('/tavern-helper/display/commands', 'POST', commandBody(surface, 'showToast', { text: 'Progress', format: 'text', persistent }))).status).toBe(400);
        expect((await request('/tavern-helper/display/commands', 'POST', commandBody(surface, 'showPopup', { text: 'Wrong action', format: 'text', persistent: true }))).status).toBe(400);
        const input = commandBody(surface, 'showToast', { text: 'Progress', format: 'text', persistent: true });
        const pending = request('/tavern-helper/display/commands', 'POST', input), command = await nextCommand(surface);
        expect((await request('/tavern-helper/display/commands', 'POST', { ...input, persistent: false })).status).toBe(409);
        await ack(surface, command, { shown: true }); expect((await pending).status).toBe(200);
    });

    test.each(['owner', 'account', 'selection', 'view', 'lifetime'])('native ToolManager error details mount once and retire after %s loss', async loss => {
        const surface = await connect(); let session = { handle: 'display-http', directories };
        const original = fs.readFileSync(chatFile());
        let disposed = false, dispose, selected = { characterId: selection.id, chatId: selection.chatId };
        const owner = { assertActive() { if (disposed) throw Error('Owner disposed'); }, own(callback) { dispose = () => { disposed = true; callback(); }; } };
        const tools = new NativeHelperFunctionTools().bind(owner, { session: () => session, selection: () => selected, assertActive: owner.assertActive }).ToolManager;
        const hostile = '<img src=x onerror=bad()> & {{setvar::unsafe::yes}}';
        let completed = false;
        const pending = tools.showToolCallError([Object.assign(Error(hostile), { cause: '<b>lookup</b>' })]).then(() => { completed = true; });
        const command = await nextCommand(surface);
        expect(command).toMatchObject({ action: 'showToast', title: 'Tool Calling', severity: 'error', format: 'text', details: { title: 'Tool Calling Errors', text: '<b>lookup</b>: ' + hostile } });
        expect(completed).toBe(false);
        expect(command).not.toHaveProperty('html');
        expect((await ack(surface, command, { shown: true })).status).toBe(200);
        await pending;
        expect(completed).toBe(true);
        expect((await poll(surface)).body).not.toHaveProperty('retiredCommandIds');
        if (loss === 'owner') dispose();
        else if (loss === 'account') session = { ...session, handle: 'other-account' };
        else if (loss === 'selection') selected = { ...selected, chatId: 'Other' };
        const next = loss === 'view' ? { ...surface, view: await renderedView() } : surface;
        if (loss === 'lifetime') {
            const now = Date.now(), clock = jest.spyOn(Date, 'now');
            try {
                for (let elapsed = 9000; elapsed < 300000; elapsed += 9000) {
                    clock.mockReturnValue(now + elapsed);
                    expect((await poll(next)).body).not.toHaveProperty('retiredCommandIds');
                }
                clock.mockReturnValue(now + 300001);
                expect((await poll(next)).body.retiredCommandIds).toEqual([command.id]);
            } finally { clock.mockRestore(); }
        }
        for (let repeat = 0; repeat < 2; repeat++) expect((await poll(next)).body).toMatchObject({ commands: [], retiredCommandIds: [command.id] });
        expect(fs.readFileSync(chatFile())).toEqual(original);
        if (!disposed) dispose();
    });

    test('retiring a delivered native tool error keeps an unknown mount outcome without replay', async () => {
        const surface = await connect(); let disposed = false, dispose;
        const owner = { assertActive() { if (disposed) throw Error('Owner disposed'); }, own(callback) { dispose = () => { disposed = true; callback(); }; } };
        const tools = new NativeHelperFunctionTools().bind(owner, { session: () => ({ handle: 'display-http', directories }), selection: () => ({ characterId: selection.id, chatId: selection.chatId }), assertActive: owner.assertActive }).ToolManager;
        const pending = tools.showToolCallError([Error('Interrupted')]);
        const outcome = expect(pending).rejects.toMatchObject({ status: 409, code: 'unknown', retryable: false });
        const command = await nextCommand(surface);
        dispose(); await outcome;
        expect((await ack(surface, command, { shown: true })).status).toBe(409);
        expect((await poll(surface)).body).toMatchObject({ commands: [], retiredCommandIds: [command.id] });
    });

    test('native tool errors require an active owner, bounded records and connected authenticated display', async () => {
        let disposed = false, dispose;
        const owner = { assertActive() { if (disposed) throw Error('Owner disposed'); }, own(callback) { dispose = () => { disposed = true; callback(); }; } };
        const session = { handle: 'display-http', directories }, tools = new NativeHelperFunctionTools().bind(owner, { session: () => session, selection: () => ({ characterId: selection.id, chatId: selection.chatId }), assertActive: owner.assertActive }).ToolManager;
        await expect(tools.showToolCallError([Error('No display')])).rejects.toThrow('connected');
        const surface = await connect();
        for (const errors of [null, Array.from({ length: 129 }, () => Error('x')), [Error('x'.repeat(65_537))]]) await expect(tools.showToolCallError(errors)).rejects.toThrow();
        expect((await poll(surface)).body.commands).toEqual([]);
        dispose();
        await expect(tools.showToolCallError([])).rejects.toThrow();
        const unbound = new NativeHelperFunctionTools().bind({ assertActive() {}, own() {} }).ToolManager;
        await expect(unbound.showToolCallError([])).rejects.toThrow('authenticated');
    });

    test('toast details are strict literal bounded data and participate in request identity', async () => {
        const surface = await connect(), valid = { text: 'Error', format: 'text', details: { title: 'Details', text: '<script>never()</script>' } };
        for (const details of [null, {}, { title: '' }, { text: '' }, { title: 1, text: '' }, { title: '', text: null }, { title: 'x'.repeat(8193), text: '' }, { title: '', text: 'x'.repeat(65537) }, { ...valid.details, html: '<b>x</b>' }]) {
            expect((await request('/tavern-helper/display/commands', 'POST', commandBody(surface, 'showToast', { ...valid, details }))).status).toBe(400);
        }
        expect((await request('/tavern-helper/display/commands', 'POST', commandBody(surface, 'showPopup', valid))).status).toBe(400);
        const input = commandBody(surface, 'showToast', valid), pending = request('/tavern-helper/display/commands', 'POST', input);
        const command = await nextCommand(surface);
        expect(command.details).toEqual(valid.details);
        expect((await request('/tavern-helper/display/commands', 'POST', { ...input, details: { ...valid.details, text: 'Changed' } })).status).toBe(409);
        expect((await ack(surface, command, { shown: true })).status).toBe(200);
        expect((await pending).status).toBe(200);
        expect((await request('/tavern-helper/display/commands', 'POST', input)).status).toBe(200);
        expect((await poll(surface)).body.commands).toEqual([]);
    });

});

describe('bounded native standalone dialogs', () => {
    const options = { scroll: true, large: false, wide: false, wider: false, transparent: false, okButton: 'OK' };

    test.each([false, true])('raw HTML stays distinct from Markdown and raw options identify requests (group=%s)', async group => {
        const target = group ? groupConversation(false) : selection, surface = await connect(target);
        const transcript = fs.readFileSync(chatFile(target)), settings = fs.readFileSync(path.join(root, 'settings.json'));
        const text = '**not markdown** <b onclick="bad()">safe</b><img src="https://invalid.test/pixel"><script>bad()</script>';
        const dialog = { ...options, cancelButton: 'Cancel', header: '<span style="color:red">**Heading**</span><svg><text>bad</text></svg>', tooltip: 'Literal <b>tip</b>' };
        const input = commandBody(surface, 'showDialog', { selection: target, text, dialog });
        let completed = false;
        const pending = request('/tavern-helper/display/commands', 'POST', input).then(value => { completed = true; return value; });
        const command = await nextCommand(surface);
        expect(command).toMatchObject({ action: 'showDialog', text, dialog, html: '**not markdown** <b>safe</b>', headerHtml: '<span>**Heading**</span>' });
        expect(command).not.toHaveProperty('format');
        expect(completed).toBe(false);
        const duplicate = request('/tavern-helper/display/commands', 'POST', input);
        for (const changed of [
            { text: text.replace('bad()', 'different()') },
            ...Object.keys(options).map(key => ({ dialog: { ...dialog, [key]: typeof options[key] === 'boolean' ? !options[key] : 'Confirm' } })),
            ...['cancelButton', 'tooltip', 'header'].map(key => ({ dialog: { ...dialog, [key]: dialog[key] + ' ' } })),
            { dialog: { ...dialog, header: dialog.header.replace('color:red', 'color:blue') } },
        ]) expect((await request('/tavern-helper/display/commands', 'POST', { ...input, ...changed })).status).toBe(409);
        expect((await poll({ ...surface, dialogCommandId: command.id })).body).toMatchObject({ commands: [], dialogCommandId: command.id });
        expect((await ack(surface, command, { closed: true, choice: 0 })).status).toBe(200);
        const response = await pending;
        expect(response).toMatchObject({ status: 200, body: { result: { closed: true, choice: 0 } } });
        expect((await duplicate).body).toEqual(response.body);
        expect((await request('/tavern-helper/display/commands', 'POST', input)).body).toEqual(response.body);
        expect((await ack(surface, command, { closed: true, choice: 0 })).status).toBe(200);
        expect((await ack(surface, command, { closed: true, choice: 1 })).status).toBe(409);
        expect((await poll(surface)).body.commands).toEqual([]);
        expect(fs.readFileSync(chatFile(target))).toEqual(transcript);
        expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(settings);
    });

    test.each([{ choice: 1 }, { choice: null }, { choice: 1, cancelButton: '' }, { choice: null, header: '' }])('accepts exact choices without a visible cancel button: %j', async ({ choice, ...extra }) => {
        const surface = await connect(), helper = createNativeDisplayApi({ session: () => ({ handle: 'display-http', directories }), selection: () => ({ characterId: selection.id, chatId: selection.chatId }), assertActive() {} });
        try {
            const pending = helper.api.nativeDisplay.showDialog({ surfaceId: surface.surfaceId, epoch: surface.view.epoch }, '', { ...options, okButton: '', ...extra });
            const command = await nextCommand(surface);
            expect(command.html).toBe('');
            if ('header' in extra) expect(command.headerHtml).toBe('');
            else expect(command).not.toHaveProperty('headerHtml');
            for (const result of [{ closed: true }, { choice }, { closed: false, choice }, { closed: true, choice: 0 }, { closed: true, choice: 2 }, { closed: true, choice: '1' }, { closed: true, choice, extra: true }]) expect((await ack(surface, command, result)).status).toBe(400);
            expect((await ack(surface, command, { closed: true, choice })).status).toBe(200);
            expect(await pending).toBe(choice);
        } finally { helper.dispose(); }
    });

    test('requires strict bounded options and never accepts caller-generated HTML', async () => {
        const surface = await connect(), session = { handle: 'display-http', directories }, valid = { text: 'Raw', dialog: options };
        const invalid = [
            {}, { text: 'Raw' }, { dialog: options }, { ...valid, text: null }, { ...valid, text: 'x'.repeat(65_537) },
            ...[null, [], '', 1].map(dialog => ({ ...valid, dialog })),
            ...Object.keys(options).map(key => ({ ...valid, dialog: Object.fromEntries(Object.entries(options).filter(([name]) => name !== key)) })),
            ...['scroll', 'large', 'wide', 'wider', 'transparent'].flatMap(key => ['true', 1, null].map(value => ({ ...valid, dialog: { ...options, [key]: value } }))),
            ...[['okButton', 256], ['cancelButton', 256], ['tooltip', 4096], ['header', 8192]].flatMap(([key, max]) => [null, 1, 'x'.repeat(max + 1)].map(value => ({ ...valid, dialog: { ...options, [key]: value } }))),
            { ...valid, dialog: { ...options, extra: true } }, { ...valid, dialog: { ...options, html: '' } },
            ...[{ format: 'text' }, { focus: false }, { messageId: 0 }, { nodeId: surface.view.nodes[0].nodeId }, { html: '' }, { headerHtml: '' }].map(extra => ({ ...valid, ...extra })),
        ];
        for (const extra of invalid) expect((await request('/tavern-helper/display/commands', 'POST', commandBody(surface, 'showDialog', extra))).status).toBe(400);
        let hooks = 0;
        const accessor = { ...options };
        Object.defineProperty(accessor, 'header', { get() { hooks++; return ''; } });
        const proxy = new Proxy(options, { ownKeys() { hooks++; return Reflect.ownKeys(options); } });
        for (const dialog of [accessor, proxy, Object.assign(Object.create({ inherited: true }), options), { ...options, toJSON() { hooks++; return options; } }]) await expect(dispatchNativeDisplayCommand(session, commandBody(surface, 'showDialog', { text: '', dialog }))).rejects.toMatchObject({ status: 400, code: 'validation' });
        expect(hooks).toBe(0);
        for (const [action, extra] of [['query', {}], ['showPopup', { text: '', format: 'text' }], ['showToast', { text: '', format: 'text' }]]) expect((await request('/tavern-helper/display/commands', 'POST', commandBody(surface, action, { ...extra, dialog: options }))).status).toBe(400);
        expect((await poll(surface)).body.commands).toEqual([]);
    });

    test('accepts boundary-sized captions, tooltip, header and body but rejects expanded HTML before delivery', async () => {
        const surface = await connect(), dialog = { ...options, okButton: 'x'.repeat(256), cancelButton: 'x'.repeat(256), tooltip: 'x'.repeat(4096), header: 'x'.repeat(8192) };
        const pending = request('/tavern-helper/display/commands', 'POST', commandBody(surface, 'showDialog', { text: 'x'.repeat(65_536), dialog }));
        const command = await nextCommand(surface);
        expect(command.headerHtml).toBe(dialog.header);
        expect(command.html).toBe('x'.repeat(65_536));
        expect((await ack(surface, command, { closed: true, choice: 1 })).status).toBe(200);
        expect((await pending).status).toBe(200);
        for (const extra of [{ text: '&'.repeat(65_536), dialog: options }, { text: '', dialog: { ...options, header: '&'.repeat(8192) } }]) {
            const input = commandBody(surface, 'showDialog', extra);
            expect((await request('/tavern-helper/display/commands', 'POST', input)).status).toBe(400);
            expect((await request('/tavern-helper/display/commands', 'POST', input)).status).toBe(400);
        }
        expect((await poll(surface)).body.commands).toEqual([]);
    });

    test.each(['showDialog', 'showInput'])('%s heartbeats never consume the next queued command', async action => {
        const surface = await connect(), popup = request('/tavern-helper/display/commands', 'POST', commandBody(surface, action, { text: '', ...(action === 'showDialog' ? { dialog: options } : { input: inputOptions() }) }));
        const command = await nextCommand(surface), heartbeat = { ...surface, dialogCommandId: command.id };
        const refresh = dispatchNativeDisplayCommand({ handle: 'display-http', directories }, commandBody(surface, 'refresh'));
        expect((await poll({ ...surface, dialogCommandId: randomUUID() })).body.commands).toEqual([]);
        expect((await ack(surface, command, action === 'showDialog' ? { closed: true, choice: null } : { closed: true, value: null })).status).toBe(200);
        expect((await popup).status).toBe(200);
        const stale = await poll(heartbeat);
        expect(stale.body.commands).toEqual([]);
        expect(stale.body).not.toHaveProperty('dialogCommandId');
        const next = await nextCommand(surface), view = await renderedView();
        expect(next.action).toBe('refresh');
        expect((await ack(surface, next, { refreshed: true }, view)).status).toBe(200);
        expect((await refresh).result).toEqual({ refreshed: true });
    });

    test.each(['showDialog', 'showInput'].flatMap(action => ['account', 'selection', 'view', 'dispose'].map(loss => ({ action, loss }))))('delivered $action loses its $loss owner without replay', async ({ action, loss }) => {
        const surface = await connect();
        let account = { handle: 'display-http', directories }, selected = { characterId: selection.id, chatId: selection.chatId };
        const helper = createNativeDisplayApi({ session: () => account, selection: () => selected, assertActive() {} });
        try {
            const pending = action === 'showDialog'
                ? helper.api.nativeDisplay.showDialog({ surfaceId: surface.surfaceId, epoch: surface.view.epoch }, 'Unknown?', options)
                : helper.api.nativeDisplay.showInput({ surfaceId: surface.surfaceId, epoch: surface.view.epoch }, 'Unknown?', inputOptions());
            const outcome = expect(pending).rejects.toMatchObject({ status: 409, code: 'unknown', retryable: false });
            const command = await nextCommand(surface);
            if (loss === 'account') account = { ...account, handle: 'another-account' };
            else if (loss === 'selection') selected = { characterId: selection.id, chatId: 'Another-chat' };
            else if (loss === 'dispose') helper.dispose();
            else expect((await poll({ ...surface, view: await renderedView() })).status).toBe(200);
            expect((await ack(surface, command, action === 'showDialog' ? { closed: true, choice: 1 } : { closed: true, value: 'Unconfirmed' })).status).toBe(409);
            await outcome;
            expect((await request(surfaceRoute, 'DELETE', { surfaceId: surface.surfaceId })).status).toBe(200);
            const replacement = await connect();
            expect((await poll(replacement)).body.commands).toEqual([]);
        } finally { helper.dispose(); }
    });

    test.each([false, true])('abort retains a terminal no-replay result (delivered=%s)', async delivered => {
        const surface = await connect(), abort = new AbortController(), input = commandBody(surface, 'showDialog', { text: '', dialog: options });
        const pending = dispatchNativeDisplayCommand({ handle: 'display-http', directories }, input, () => {}, abort.signal);
        const outcome = expect(pending).rejects.toMatchObject({ status: 409, code: delivered ? 'unknown' : 'conflict' });
        if (delivered) await nextCommand(surface);
        abort.abort();
        await outcome;
        expect((await request('/tavern-helper/display/commands', 'POST', input)).body.error.code).toBe(delivered ? 'unknown' : 'conflict');
        const heartbeat = await poll(surface);
        expect(heartbeat.body.commands).toEqual([]);
        expect(heartbeat.body).not.toHaveProperty('dialogCommandId');
    });

    test.each(['failure', 'disconnect'])('delivered %s remains unknown without replay', async loss => {
        const surface = await connect(), input = commandBody(surface, 'showDialog', { text: '', dialog: options });
        const pending = request('/tavern-helper/display/commands', 'POST', input), command = await nextCommand(surface);
        if (loss === 'failure') {
            const receipt = { surfaceId: surface.surfaceId, commandId: command.id, ok: false, view: surface.view, error: 'Interrupted.' };
            expect((await request(surfaceRoute + '/ack', 'POST', receipt)).status).toBe(200);
            expect((await request(surfaceRoute + '/ack', 'POST', receipt)).status).toBe(200);
            expect((await request('/tavern-helper/display/commands', 'POST', input)).body.error.code).toBe('unknown');
        } else expect((await request(surfaceRoute, 'DELETE', { surfaceId: surface.surfaceId })).status).toBe(200);
        expect(await pending).toMatchObject({ status: 409, body: { error: { code: 'unknown', retryable: false } } });
        if (loss === 'failure') expect((await request(surfaceRoute, 'DELETE', { surfaceId: surface.surfaceId })).status).toBe(200);
        const replacement = await connect();
        expect((await poll(replacement)).body.commands).toEqual([]);
        expect((await ack(surface, command, { closed: true, choice: 1 })).status).toBe(409);
    });

    test.each([false, true])('pending and delivered deadlines retain terminal results (delivered=%s)', async delivered => {
        const surface = await connect(), input = commandBody(surface, 'showDialog', { text: '', dialog: options });
        const nativeTimeout = globalThis.setTimeout, timers = [];
        const timerSpy = jest.spyOn(globalThis, 'setTimeout').mockImplementation((callback, delay, ...args) => {
            const timer = nativeTimeout(callback, delay, ...args);
            if (delay === 8000 || delay === 300000) timers.push({ callback, delay, timer });
            return timer;
        });
        try {
            const pending = dispatchNativeDisplayCommand({ handle: 'display-http', directories }, input);
            const outcome = expect(pending).rejects.toMatchObject({ status: 409, code: delivered ? 'unknown' : 'conflict' });
            if (delivered) await nextCommand(surface);
            const deadline = timers.at(-1);
            expect(deadline.delay).toBe(delivered ? 300000 : 8000);
            clearTimeout(deadline.timer);
            deadline.callback();
            await outcome;
            expect((await request('/tavern-helper/display/commands', 'POST', input)).body.error.code).toBe(delivered ? 'unknown' : 'conflict');
            const heartbeat = await poll(surface);
            expect(heartbeat.body.commands).toEqual([]);
            expect(heartbeat.body).not.toHaveProperty('dialogCommandId');
        } finally { timerSpy.mockRestore(); }
    });
});

describe('bounded native clipboard and composer operations', () => {
    test.each([{ label: 'empty', text: '' }, { label: 'literal markup and Unicode', text: '<b>literal</b> {{user}} 原文\nnext' }, { label: '65536 UTF-16 units', text: '🧪'.repeat(32_768) }])('native composer input round-trips $label through HTTP without storage writes', async ({ text }) => {
        const surface = await connect();
        const transcript = fs.readFileSync(chatFile()), settings = fs.readFileSync(path.join(root, 'settings.json'));
        const write = commandBody(surface, 'writeInput', { text });
        const pending = request('/tavern-helper/display/commands', 'POST', write);
        const command = await nextCommand(surface);
        expect(command).toMatchObject({ action: 'writeInput', text });
        expect((await ack(surface, command, { written: true })).status).toBe(200);
        const completed = await pending;
        expect(completed).toMatchObject({ status: 200, body: { result: { written: true } } });
        expect((await request('/tavern-helper/display/commands', 'POST', write)).body).toEqual(completed.body);
        const read = request('/tavern-helper/display/commands', 'POST', commandBody(surface, 'readInput'));
        const readCommand = await nextCommand(surface);
        expect((await ack(surface, readCommand, { text })).status).toBe(200);
        expect(await read).toMatchObject({ status: 200, body: { result: { text } } });
        expect((await poll(surface)).body.commands).toEqual([]);
        expect(fs.readFileSync(chatFile()).equals(transcript)).toBe(true);
        expect(fs.readFileSync(path.join(root, 'settings.json')).equals(settings)).toBe(true);
    });

    test('composer input validates action fields and receipts before returning real text', async () => {
        const surface = await connect();
        for (const [action, extra] of [['writeInput', {}], ['writeInput', { text: null }], ['writeInput', { text: 'x'.repeat(65_537) }], ['writeInput', { text: 'literal', nodeId: surface.view.nodes[0].nodeId }], ['readInput', { text: '' }], ['readInput', { messageId: 0 }]]) {
            expect((await request('/tavern-helper/display/commands', 'POST', commandBody(surface, action, extra))).status).toBe(400);
        }
        const pending = request('/tavern-helper/display/commands', 'POST', commandBody(surface, 'readInput'));
        const command = await nextCommand(surface);
        for (const result of [{ text: null }, { text: 'x'.repeat(65_537) }, { text: '', written: true }, { written: true }]) expect((await ack(surface, command, result)).status).toBe(400);
        expect((await ack(surface, command, { text: '' })).status).toBe(200);
        expect(await pending).toMatchObject({ status: 200, body: { result: { text: '' } } });
    });

    test.each([false, true])('composer focus is an explicit boolean bound to its immutable write receipt (%s)', async focus => {
        const surface = await connect(), input = commandBody(surface, 'writeInput', { text: 'Draft', focus });
        const pending = request('/tavern-helper/display/commands', 'POST', input);
        const command = await nextCommand(surface);
        expect(command).toMatchObject({ action: 'writeInput', text: 'Draft', focus });
        expect((await ack(surface, command, { written: true })).status).toBe(200);
        expect(await pending).toMatchObject({ status: 200, body: { result: { written: true } } });
        expect((await request('/tavern-helper/display/commands', 'POST', { ...input, focus: !focus })).status).toBe(409);
        expect((await request('/tavern-helper/display/commands', 'POST', input)).status).toBe(200);
        expect((await poll(surface)).body.commands).toEqual([]);
        for (const focus of [null, 0, 1, '', 'true', {}, []]) expect((await request('/tavern-helper/display/commands', 'POST', commandBody(surface, 'writeInput', { text: '', focus }))).status).toBe(400);
        for (const action of ['query', 'readText', 'writeText', 'copyText', 'readInput', 'refresh']) expect((await request('/tavern-helper/display/commands', 'POST', commandBody(surface, action, { focus: false }))).status).toBe(400);
    });

    test.each(['character', 'group-headered', 'group-headerless'])('real Helper /setinput waits for client write and read receipts (%s)', async kind => {
        const target = kind === 'character' ? selection : groupConversation(kind === 'group-headered');
        const key = await startNative(target), surface = await connect(target);
        const text = 'Composer 原文 <b>literal</b>';
        const original = fs.readFileSync(chatFile(target));
        const pending = request('/tavern-helper/runtime/events', 'POST', { event: 'display-input', args: [text] });
        const write = await nextCommand(surface);
        expect(write).toMatchObject({ action: 'writeInput', text });
        expect(write).not.toHaveProperty('focus');
        expect((await ack(surface, write, { written: true })).status).toBe(200);
        const read = await nextCommand(surface);
        expect(read.action).toBe('readInput');
        expect((await ack(surface, read, { text })).status).toBe(200);
        expect((await pending).status).toBe(200);
        const logs = await request(`/tavern-helper/runtime/scripts/${encodeURIComponent(key)}/logs`);
        expect(logs.body.logs.some(log => log.message === 'Composer confirmed: ' + JSON.stringify({ result: text, current: text }))).toBe(true);
        expect(fs.readFileSync(chatFile(target)).equals(original)).toBe(true);
    });

    test.each(['owner', 'account', 'selection', 'disposed'])('native composer write rejects lost %s ownership after delivery without replay', async change => {
        const surface = await connect(), account = { handle: 'display-http', directories };
        let selected = { characterId: selection.id, chatId: selection.chatId }, active = true;
        const helper = createNativeDisplayApi({ session: () => account, selection: () => selected, assertActive() { if (!active) throw Error('owner stopped'); } });
        try {
            const pending = helper.api.nativeDisplay.writeInput({ surfaceId: surface.surfaceId, epoch: surface.view.epoch }, 'possibly applied');
            const outcome = expect(pending).rejects.toMatchObject({ status: 409, code: 'unknown', retryable: false });
            const command = await nextCommand(surface);
            if (change === 'owner') active = false;
            else if (change === 'account') account.handle = 'other';
            else if (change === 'selection') selected = { ...selected, chatId: 'other' };
            else helper.dispose();
            if (change !== 'disposed') expect((await ack(surface, command, { written: true })).status).toBe(409);
            await outcome;
            expect((await poll(surface)).body.commands).toEqual([]);
        } finally { helper.dispose(); }
    });

    test.each([false, true])('cancelling native /setinput revokes pending writes without later pipeline effects (delivered=%s)', async delivered => {
        const key = await startNative(), surface = await connect();
        const slash = `/tavern-helper/runtime/scripts/${encodeURIComponent(key)}/slash`;
        const { instanceId } = (await request(slash)).body;
        const input = { instanceId, commandId: 'composer-cancel', command: '/setinput pending | /setglobalvar key=unexpected forbidden' };
        expect((await request(slash, 'POST', input)).body.admitted).toBe(true);
        if (delivered) expect((await nextCommand(surface)).action).toBe('writeInput');
        expect((await request(`${slash}/${input.commandId}/cancel`, 'POST', { instanceId })).status).toBe(200);
        expect((await poll(surface)).body.commands).toEqual([]);
        const observation = await request(`${slash}/${input.commandId}?instanceId=${instanceId}`);
        expect(observation.body.status).toMatch(/cancel/);
        expect((await request(slash, 'POST', input)).body.admitted).toBe(false);
        expect(JSON.parse(fs.readFileSync(path.join(root, 'settings.json'), 'utf8')).extension_settings.variables?.global ?? {}).not.toHaveProperty('unexpected');
    });

    function quickReply(message, flags = {}) {
        const library = { version: 2, name: 'Draft', disableSend: true, ...flags, qrList: [{ label: 'go', message }] };
        const file = path.join(directories.quickreplies, 'draft.json');
        fs.writeFileSync(file, JSON.stringify(library));
        const settings = readSettings(directories);
        settings.power_user = { experimental_macro_engine: true };
        settings.extension_settings.quickReplyV2 = { config: { setList: [{ set: 'Draft' }] } };
        writeSettings(directories, settings);
        return { file, library };
    }
    async function slashOwner(target = selection) {
        const key = await startNative(target);
        const slash = `/tavern-helper/runtime/scripts/${encodeURIComponent(key)}/slash`;
        return { slash, instanceId: (await request(slash)).body.instanceId };
    }
    async function admit(owner, command, commandId = 'quick-composer') {
        const input = { instanceId: owner.instanceId, commandId, command };
        expect((await request(owner.slash, 'POST', input)).body.admitted).toBe(true);
        return input;
    }
    async function settled(owner, input) {
        for (let index = 0; index < 150; index++) {
            const result = await request(`${owner.slash}/${input.commandId}?instanceId=${owner.instanceId}`);
            expect(result.status).toBe(200);
            if (['done', 'error', 'cancelled'].includes(result.body.status)) return result.body;
            await new Promise(resolve => setTimeout(resolve, 10));
        }
        throw Error('QuickReply composer command did not settle.');
    }
    test.each([
        { label: 'named ignores draft injection', command: '/run who=ignored Draft.go', message: 'Hello {{char}}', injectInput: true, expected: 'Hello Display Character ' },
        { label: 'named slash remains literal', command: '/call Draft.go', message: '/setglobalvar key=unexpected forbidden', expected: '/setglobalvar key=unexpected forbidden ' },
        { label: 'indexed plain text', message: 'Hello {{char}}', expected: 'Hello Display Character ' },
        { label: 'indexed empty text', message: '', expected: ' ' },
        { label: 'indexed input before reply', message: 'Hello {{char}}', injectInput: true, draft: '原文 <b>{{char}}</b>', expected: '原文 <b>Display Character</b> Hello Display Character' },
        { label: 'indexed input after reply', message: 'Hello {{char}}', injectInput: true, placeBeforeInput: true, draft: '原文', expected: 'Hello Display Character 原文' },
        { label: 'indexed empty draft keeps space', message: 'Hello', injectInput: true, draft: '', expected: 'Hello ' },
        { label: 'indexed slash remains literal', message: '/setglobalvar key=unexpected forbidden', injectInput: true, placeBeforeInput: true, draft: 'User draft', expected: '/setglobalvar key=unexpected forbidden User draft' },
        { label: 'maximum composer text including trailing space', message: 'x'.repeat(65_535), expected: 'x'.repeat(65_535) + ' ' },
    ])('QuickReply composer preserves source $label and never sends', async ({ command = '/qr 0', message, injectInput = false, placeBeforeInput = false, draft = 'Ignored existing draft', expected }) => {
        quickReply(message, { injectInput, placeBeforeInput });
        const owner = await slashOwner(), surface = await connect(), transcript = fs.readFileSync(chatFile());
        const input = await admit(owner, command);
        if (injectInput && command === '/qr 0') {
            const read = await nextCommand(surface);
            expect(read.action).toBe('readInput');
            expect((await ack(surface, read, { text: draft })).status).toBe(200);
        }
        const write = await nextCommand(surface);
        expect(write).toMatchObject({ action: 'writeInput', text: expected, focus: true });
        expect((await ack(surface, write, { written: true })).status).toBe(200);
        expect(await settled(owner, input)).toMatchObject({ status: 'done', result: { pipe: '' } });
        expect((await request(owner.slash, 'POST', input)).body).toMatchObject({ admitted: false, status: 'done', result: { pipe: '' } });
        expect((await poll(surface)).body.commands).toEqual([]);
        expect(fs.readFileSync(chatFile())).toEqual(transcript);
        expect(readSettings(directories).extension_settings.variables?.global ?? {}).not.toHaveProperty('unexpected');
    });
    test.each([true, false])('QuickReply injected slash executes the resulting input without rewriting the draft (reply first=%s)', async placeBeforeInput => {
        quickReply(placeBeforeInput ? '/pass PREFIX' : 'suffix', { disableSend: false, injectInput: true, placeBeforeInput });
        const owner = await slashOwner(), surface = await connect(), transcript = fs.readFileSync(chatFile());
        const input = await admit(owner, '/qr 0');
        const read = await nextCommand(surface);
        expect(read.action).toBe('readInput');
        await ack(surface, read, { text: placeBeforeInput ? 'suffix' : '/pass PREFIX' });
        expect(await settled(owner, input)).toMatchObject({ status: 'done', result: { pipe: 'PREFIX suffix' } });
        expect((await poll(surface)).body.commands).toEqual([]);
        expect(fs.readFileSync(chatFile())).toEqual(transcript);
    });
    test('QuickReply native Helper performs macro effects once and duplicate HTTP receipts never replace a later draft', async () => {
        const { file, library } = quickReply('Hello {{char}} {{incglobalvar::composer_count}}');
        const key = await startNative(), surface = await connect(), transcript = fs.readFileSync(chatFile());
        const pending = request('/tavern-helper/runtime/events', 'POST', { event: 'display-quick-reply', args: ['/exec Draft.go'] });
        const helperWrite = await nextCommand(surface);
        expect(helperWrite).toMatchObject({ action: 'writeInput', text: 'Hello Display Character 1 ', focus: true });
        await ack(surface, helperWrite, { written: true });
        expect((await pending).status).toBe(200);
        const logs = await request(`/tavern-helper/runtime/scripts/${encodeURIComponent(key)}/logs`);
        expect(logs.body.logs.some(log => log.message === 'QuickReply confirmed: ""')).toBe(true);
        const owner = { slash: `/tavern-helper/runtime/scripts/${encodeURIComponent(key)}/slash` };
        owner.instanceId = (await request(owner.slash)).body.instanceId;
        const input = await admit(owner, '/run Draft.go');
        const write = await nextCommand(surface);
        expect(write.text).toBe('Hello Display Character 2 ');
        await ack(surface, write, { written: true });
        expect(await settled(owner, input)).toMatchObject({ status: 'done', result: { pipe: '' } });
        library.qrList[0].message = '{{incglobalvar::composer_count}} replacement must not write';
        fs.writeFileSync(file, JSON.stringify(library));
        expect((await request(owner.slash, 'POST', input)).body.admitted).toBe(false);
        expect((await poll(surface)).body.commands).toEqual([]);
        expect(readSettings(directories).extension_settings.variables.global.composer_count).toBe(2);
        expect(fs.readFileSync(chatFile())).toEqual(transcript);
    });
    test.each(['readInput', 'writeInput'])('QuickReply cancellation during %s stops later effects without rolling back earlier macro publication', async phase => {
        quickReply('{{incglobalvar::composer_count}}', { injectInput: true });
        const owner = await slashOwner(), surface = await connect();
        const input = await admit(owner, '/qr 0 | /setglobalvar key=unexpected forbidden');
        const read = await nextCommand(surface);
        expect(read.action).toBe('readInput');
        if (phase === 'writeInput') {
            await ack(surface, read, { text: 'Draft' });
            expect((await nextCommand(surface)).action).toBe('writeInput');
        }
        expect((await request(`${owner.slash}/${input.commandId}/cancel`, 'POST', { instanceId: owner.instanceId })).status).toBe(200);
        expect(await settled(owner, input)).toMatchObject({ status: 'cancelled' });
        expect((await request(owner.slash, 'POST', input)).body.admitted).toBe(false);
        expect((await poll(surface)).body.commands).toEqual([]);
        const global = readSettings(directories).extension_settings.variables?.global ?? {};
        expect(global).not.toHaveProperty('unexpected');
        expect(global.composer_count).toBe(phase === 'writeInput' ? 1 : undefined);
    });
    test('QuickReply delivered composer write remains uncertain after disconnect and is never replayed', async () => {
        quickReply('{{incglobalvar::composer_count}}');
        const owner = await slashOwner(), surface = await connect();
        const input = await admit(owner, '/run Draft.go | /setglobalvar key=unexpected forbidden');
        const write = await nextCommand(surface);
        expect(write).toMatchObject({ action: 'writeInput', text: '1 ' });
        await request(surfaceRoute, 'DELETE', { surfaceId: surface.surfaceId });
        expect(await settled(owner, input)).toMatchObject({ status: 'error' });
        expect((await request(owner.slash, 'POST', input)).body.admitted).toBe(false);
        expect((await ack(surface, write, { written: true })).status).toBe(409);
        const replacement = await connect();
        expect((await poll(replacement)).body.commands).toEqual([]);
        expect(readSettings(directories).extension_settings.variables.global).toEqual({ composer_count: 1 });
    });
    test.each(['/run Draft.go', '/qr 0'].flatMap(command => [false, true].map(sent => [command, sent])))('QuickReply %s awaits a user-confirmed sendInput receipt (sent=%s) and never replays its macro/write/admission', async (commandText, sent) => {
        quickReply('{{incglobalvar::composer_count}}', { disableSend: false, injectInput: true });
        const owner = await slashOwner(), surface = await connect();
        const input = await admit(owner, commandText);
        if (commandText === '/qr 0') {
            const read = await nextCommand(surface); expect(read.action).toBe('readInput');
            expect((await ack(surface, read, { text: 'Existing' })).status).toBe(200);
        }
        const text = commandText === '/qr 0' ? 'Existing 1' : '1 ';
        const write = await nextCommand(surface); expect(write).toMatchObject({ action: 'writeInput', text, focus: true });
        expect((await ack(surface, write, { written: true })).status).toBe(200);
        const send = await nextCommand(surface); expect(send).toMatchObject({ action: 'sendInput', text });
        const result = sent ? { sent: true, requestId: randomUUID() } : { sent: false };
        expect((await ack(surface, send, result)).status).toBe(200);
        expect(await settled(owner, input)).toMatchObject({ status: 'done', result: { pipe: '' } });
        expect((await request(owner.slash, 'POST', input)).body).toMatchObject({ admitted: false, status: 'done' });
        expect((await ack(surface, send, result)).status).toBe(200);
        expect((await poll(surface)).body.commands).toEqual([]);
        expect(readSettings(directories).extension_settings.variables.global.composer_count).toBe(1);
    });
    test.each(['missing connection', 'overlong expanded input', 'changed epoch'])('QuickReply composer rejects %s without a draft write or later pipeline effects', async mode => {
        quickReply(mode === 'overlong expanded input' ? 'x'.repeat(65_536) : '{{incglobalvar::composer_count}}', { disableSend: true, injectInput: mode === 'changed epoch' });
        const owner = await slashOwner();
        const surface = mode === 'missing connection' ? null : await connect();
        const input = await admit(owner, '/qr 0 | /setglobalvar key=unexpected forbidden');
        if (mode === 'changed epoch') {
            const read = await nextCommand(surface);
            expect(read.action).toBe('readInput');
            const moved = { ...surface, view: { ...surface.view, epoch: randomUUID() } };
            expect((await poll(moved)).status).toBe(200);
            expect((await ack(surface, read, { text: 'Old draft' })).status).toBe(409);
        }
        expect(await settled(owner, input)).toMatchObject({ status: 'error' });
        const global = readSettings(directories).extension_settings.variables?.global ?? {};
        expect(global).not.toHaveProperty('unexpected');
        expect(global).not.toHaveProperty('composer_count');
        if (surface && mode !== 'changed epoch') expect((await poll(surface)).body.commands).toEqual([]);
    });
    test('QuickReply named empty bodies remain no-ops even for composer-only injected sets', async () => {
        quickReply('', { injectInput: true });
        const owner = await slashOwner();
        const input = await admit(owner, '/run Draft.go');
        expect(await settled(owner, input)).toMatchObject({ status: 'done', result: { pipe: '' } });
    });

    test.each([
        { label: 'literal Unicode and markup', text: '<script>untrusted()</script>\nLiteral & text — 原文 🧪\u0000' },
        { label: 'empty text', text: '' },
        { label: '65536 UTF-16 characters', text: '🧪'.repeat(32_768) },
    ])('carries $label exactly once without persisting clipboard content', async ({ text }) => {
        const surface = await connect();
        const transcript = fs.readFileSync(chatFile(), 'utf8');
        const settings = fs.readFileSync(path.join(root, 'settings.json'), 'utf8');
        const body = commandBody(surface, 'copyText', { text });
        let completed = false;
        const pending = request('/tavern-helper/display/commands', 'POST', body).then(response => { completed = true; return response; });
        const command = await nextCommand(surface);
        expect(command).toEqual({ id: expect.any(String), action: 'copyText', text, epoch: surface.view.epoch, revision: surface.view.revision });
        expect(completed).toBe(false);
        expect((await poll(surface)).body.commands).toEqual([]);
        expect((await ack(surface, command, { copied: true })).status).toBe(200);
        const response = await pending;
        expect(response).toMatchObject({ status: 200, body: { commandId: command.id, result: { copied: true } } });
        expect((await request('/tavern-helper/display/commands', 'POST', body)).body).toEqual(response.body);
        expect((await request('/tavern-helper/display/commands', 'POST', { ...body, text: text + 'changed' })).status).toBe(text.length === 65_536 ? 400 : 409);
        expect((await ack(surface, command, { copied: true })).status).toBe(200);
        expect((await poll(surface)).body.commands).toEqual([]);
        expect(fs.readFileSync(chatFile(), 'utf8')).toBe(transcript);
        expect(fs.readFileSync(path.join(root, 'settings.json'), 'utf8')).toBe(settings);
    });

    test('requires bounded text and forbids node, message and unrelated command fields', async () => {
        const surface = await connect();
        const invalid = [
            {}, { text: null }, { text: 42 }, { text: {} }, { text: '🧪'.repeat(32_768) + 'x' },
            { text: 'literal', nodeId: surface.view.nodes[0].nodeId }, { text: 'literal', messageId: 0 },
            { text: 'literal', selector: 'body' }, { text: 'literal', clipboard: true },
        ];
        for (const extra of invalid) {
            expect((await request('/tavern-helper/display/commands', 'POST', commandBody(surface, 'copyText', extra))).status).toBe(400);
        }
        let calls = 0;
        const accessor = commandBody(surface, 'copyText');
        Object.defineProperty(accessor, 'text', { get() { calls++; return 'not evaluated'; } });
        await expect(dispatchNativeDisplayCommand({ handle: 'display-http', directories }, accessor)).rejects.toMatchObject({ status: 400, code: 'validation' });
        expect(calls).toBe(0);
        expect((await poll(surface)).body.commands).toEqual([]);
    });

    test('requires an exact successful receipt and the issued view before resolving', async () => {
        const surface = await connect();
        let completed = false;
        const pending = request('/tavern-helper/display/commands', 'POST', commandBody(surface, 'copyText', { text: 'Confirm me' })).then(response => { completed = true; return response; });
        const command = await nextCommand(surface);
        for (const result of [null, {}, { copied: false }, { copied: 1 }, { written: true }, { copied: true, text: 'extra' }]) {
            expect((await ack(surface, command, result)).status).toBe(400);
            expect(completed).toBe(false);
            expect((await poll(surface)).body.commands).toEqual([]);
        }
        expect((await ack(surface, command, { copied: true }, { ...surface.view, epoch: randomUUID() })).status).toBe(409);
        expect(completed).toBe(false);
        expect((await ack(surface, command, { copied: true })).status).toBe(200);
        expect(await pending).toMatchObject({ status: 200, body: { result: { copied: true } } });
        expect((await ack(surface, command, { copied: false })).status).toBe(400);
        expect((await ack(surface, command, { copied: true, written: true })).status).toBe(400);
        expect((await poll(surface)).body.commands).toEqual([]);
    });

    test('records client rejection as delivered uncertainty and never retries the clipboard write', async () => {
        const surface = await connect();
        const body = commandBody(surface, 'copyText', { text: 'Permission may be denied' });
        const pending = request('/tavern-helper/display/commands', 'POST', body);
        const command = await nextCommand(surface);
        const receipt = { surfaceId: surface.surfaceId, commandId: command.id, ok: false, view: surface.view, error: 'Clipboard permission denied.' };
        expect((await request(surfaceRoute + '/ack', 'POST', receipt)).body).toEqual({ acknowledged: true });
        expect(await pending).toMatchObject({ status: 409, body: { error: { code: 'unknown', retryable: false } } });
        expect((await request('/tavern-helper/display/commands', 'POST', body)).body.error).toMatchObject({ code: 'unknown', retryable: false });
        expect((await request(surfaceRoute + '/ack', 'POST', receipt)).status).toBe(200);
        expect((await ack(surface, command, { copied: true })).status).toBe(409);
        expect((await poll(surface)).body.commands).toEqual([]);
    });

    test('retains account, selection, epoch and transcript-revision admission checks', async () => {
        const surface = await connect();
        const body = commandBody(surface, 'copyText', { text: 'Not authorized' });
        expect((await request('/tavern-helper/display/commands', 'POST', body, 'other-display-http')).status).toBe(409);
        expect((await request('/tavern-helper/display/commands', 'POST', { ...body, selection: { ...selection, id: 'other' } })).status).toBe(409);
        expect((await request('/tavern-helper/display/commands', 'POST', { ...body, epoch: randomUUID() })).status).toBe(409);
        fs.appendFileSync(chatFile(), '\n' + JSON.stringify({ name: 'Display Character', is_user: true, mes: 'Changed transcript' }));
        expect((await request('/tavern-helper/display/commands', 'POST', body)).status).toBe(409);
        expect((await poll(surface)).body.commands).toEqual([]);
    });

    test.each(['owner', 'account', 'selection'])('rejects a delivered copy after its %s changes', async changed => {
        const surface = await connect();
        const account = { handle: 'display-http', directories };
        let selected = { characterId: selection.id, chatId: selection.chatId }, active = true;
        const helper = createNativeDisplayApi({
            session: () => account, selection: () => selected,
            assertActive() { if (!active) throw new Error('Owner stopped.'); },
        });
        try {
            const pending = helper.api.nativeDisplay.copyText({ surfaceId: surface.surfaceId, epoch: surface.view.epoch }, 'May already be copied');
            const outcome = expect(pending).rejects.toMatchObject({ status: 409, code: 'unknown', retryable: false });
            const command = await nextCommand(surface);
            if (changed === 'owner') active = false;
            else if (changed === 'account') account.handle = 'replacement';
            else selected = { ...selected, chatId: 'Other' };
            expect((await ack(surface, command, { copied: true })).status).toBe(409);
            await outcome;
            expect((await poll(surface)).body.commands).toEqual([]);
        } finally { helper.dispose(); }
    });

    test.each([false, true])('revokes a clipboard owner on disposal (delivered=%s)', async delivered => {
        const surface = await connect();
        const helper = createNativeDisplayApi({
            session: () => ({ handle: 'display-http', directories }),
            selection: () => ({ characterId: selection.id, chatId: selection.chatId }), assertActive() {},
        });
        const handle = { surfaceId: surface.surfaceId, epoch: surface.view.epoch };
        const pending = helper.api.nativeDisplay.copyText(handle, 'Stopped owner');
        const outcome = expect(pending).rejects.toMatchObject({ status: 409, code: delivered ? 'unknown' : 'conflict' });
        if (delivered) await nextCommand(surface);
        helper.dispose();
        await outcome;
        expect((await poll(surface)).body.commands).toEqual([]);
        await expect(helper.api.nativeDisplay.copyText(handle, 'After stop')).rejects.toThrow(/disposed/);
    });

    test.each(['character', 'group-headered', 'group-headerless'])('awaits builtin clipboard confirmation in a real %s script', async kind => {
        const target = kind === 'character' ? selection : groupConversation(kind === 'group-headered');
        const key = await startNative(target);
        const surface = await connect(target);
        const text = 'Runtime clipboard 原文\n<script>literal</script>';
        const original = fs.readFileSync(chatFile(target), 'utf8');
        const settings = fs.readFileSync(path.join(root, 'settings.json'), 'utf8');
        let completed = false;
        const pending = request('/tavern-helper/runtime/events', 'POST', { event: 'display-copy', args: [text] }).then(response => { completed = true; return response; });
        const command = await nextCommand(surface);
        expect(command).toEqual({ id: expect.any(String), action: 'copyText', text, epoch: surface.view.epoch, revision: surface.view.revision });
        const logsBefore = await request(`/tavern-helper/runtime/scripts/${encodeURIComponent(key)}/logs`);
        expect(logsBefore.body.logs.some(log => log.message.startsWith('Clipboard confirmed:'))).toBe(false);
        expect(completed).toBe(false);
        expect((await ack(surface, command, { copied: true })).status).toBe(200);
        expect((await pending).status).toBe(200);
        const logs = await request(`/tavern-helper/runtime/scripts/${encodeURIComponent(key)}/logs`);
        expect(logs.body.logs.some(log => log.message === 'Clipboard confirmed: ' + text)).toBe(true);
        expect((await poll(surface)).body.commands).toEqual([]);
        expect(fs.readFileSync(chatFile(target), 'utf8')).toBe(original);
        expect(fs.readFileSync(path.join(root, 'settings.json'), 'utf8')).toBe(settings);
    });

    test('aborts a delivered builtin copy when its native script runtime stops, without replay', async () => {
        await startNative();
        const surface = await connect();
        const pending = request('/tavern-helper/runtime/events', 'POST', { event: 'display-copy', args: ['Stopped script clipboard'] });
        const command = await nextCommand(surface);
        expect(command).toMatchObject({ action: 'copyText', text: 'Stopped script clipboard' });
        expect((await request('/tavern-helper/runtime/stop', 'POST')).status).toBe(200);
        expect((await pending).status).toBe(200);
        expect((await ack(surface, command, { copied: true })).status).toBe(409);
        expect((await poll(surface)).body.commands).toEqual([]);
        expect((await request(surfaceRoute, 'DELETE', { surfaceId: surface.surfaceId })).status).toBe(200);
        const replacement = await connect();
        expect((await poll(replacement)).body.commands).toEqual([]);
    });

    test('rejects builtin copying without a connection or through another selected conversation', async () => {
        const key = await startNative();
        for (const otherSurface of [false, true]) {
            const surface = otherSurface ? await connect(groupConversation()) : undefined;
            expect((await request('/tavern-helper/runtime/events', 'POST', { event: 'display-copy', args: ['Do not copy'] })).status).toBe(200);
            const logs = await request(`/tavern-helper/runtime/scripts/${encodeURIComponent(key)}/logs`);
            expect(logs.body.logs.filter(log => log.message.includes('requires a connected native display surface'))).toHaveLength(otherSurface ? 2 : 1);
            expect(logs.body.logs.some(log => log.message.startsWith('Clipboard confirmed:'))).toBe(false);
            if (surface) expect((await poll(surface)).body.commands).toEqual([]);
        }
    });
});

describe('source display depth across paged transcripts', () => {
    test.each(['character', 'group-headered', 'group-headerless'])('%s counts all non-system history rows without coercing non-text rows into displayed nodes', async kind => {
        const group = kind !== 'character';
        const headerPresent = kind !== 'group-headerless';
        const settings = JSON.parse(fs.readFileSync(path.join(root, 'settings.json'), 'utf8'));
        settings.extension_settings.regex = [{
            placement: [2], findRegex: '/raw/g', replaceString: 'depth three', trimStrings: [],
            markdownOnly: true, minDepth: 3, maxDepth: 3,
        }];
        writeSettings(directories, settings);
        const rows = [
            ...(headerPresent ? [{ chat_metadata: {} }] : []),
            { name: 'Display Character', original_avatar: 'display-card.png', is_user: false, mes: 'raw' },
            { is_user: false, mes: 17 },
            { is_user: true },
            { is_system: true, mes: 'Excluded system row' },
            { is_user: true, mes: 'Tail row' },
        ];
        const original = rows.map(JSON.stringify).join('\n');
        let file = chatFile();
        let route = `/chats/${selection.chatId}/render`;
        const body = { limit: 1, ...(headerPresent ? { after: 0 } : {}), ...(group ? {} : { characterId: selection.id }) };
        if (group) {
            fs.writeFileSync(path.join(directories.groups, 'Depth.json'), JSON.stringify({
                name: 'Depth', members: ['display-card.png'], disabled_members: [], chats: ['DepthChat'], chat_id: 'DepthChat',
            }));
            file = path.join(directories.groupChats, 'DepthChat.jsonl');
            route = '/groups/Depth/chats/DepthChat/render';
        }
        fs.writeFileSync(file, original);
        const response = await request(route, 'POST', body);
        expect(response.status).toBe(200);
        expect(response.body.headerPresent).toBe(headerPresent);
        expect(response.body.messages).toMatchObject([{ index: headerPresent ? 1 : 0, mes: 'raw' }]);
        expect(group ? response.body.views[0].display : response.body.messages[0].native_display).toBe('depth three');
        expect(fs.readFileSync(file, 'utf8')).toBe(original);
    });
});

describe('user-confirmed native sendInput admission', () => {
    test.each([
        { label: 'empty', text: '' },
        { label: 'whitespace', text: ' \n\t' },
        { label: 'literal markup, macros and nonleading slash', text: '<b>literal</b> {{user}} 原文 🧪\n/pass not a command\u0000' },
        { label: '65536 UTF-16 units', text: '🧪'.repeat(32_768) },
    ].flatMap(value => [false, true].map(sent => ({ ...value, sent }))))('$label waits for a client admission receipt (sent=$sent) without replay or server storage writes', async ({ text, sent }) => {
        const surface = await connect(), transcript = fs.readFileSync(chatFile()), settings = fs.readFileSync(path.join(root, 'settings.json'));
        const body = commandBody(surface, 'sendInput', { text });
        let completed = false;
        const pending = request('/tavern-helper/display/commands', 'POST', body).then(value => { completed = true; return value; });
        const command = await nextCommand(surface);
        expect(command).toEqual({ id: command.id, action: 'sendInput', epoch: surface.view.epoch, revision: surface.view.revision, text, generationType: 'normal' });
        expect(completed).toBe(false);
        const duplicate = request('/tavern-helper/display/commands', 'POST', body);
        expect((await poll({ ...surface, dialogCommandId: command.id })).body).toMatchObject({ commands: [], dialogCommandId: command.id });
        const result = sent ? { sent: true, requestId: randomUUID() } : { sent: false };
        expect((await ack(surface, command, result)).status).toBe(200);
        const confirmed = await pending;
        expect(confirmed).toMatchObject({ status: 200, body: { commandId: command.id, result } });
        expect((await duplicate).body).toEqual(confirmed.body);
        expect((await request('/tavern-helper/display/commands', 'POST', body)).body).toEqual(confirmed.body);
        expect((await ack(surface, command, result)).status).toBe(200);
        expect((await ack(surface, command, sent ? { sent: false } : { sent: true, requestId: randomUUID() })).status).toBe(409);
        if (sent) expect((await ack(surface, command, { sent: true, requestId: randomUUID() })).status).toBe(409);
        expect((await request('/tavern-helper/display/commands', 'POST', { ...body, text: text + 'changed' })).status).toBe(text.length === 65_536 ? 400 : 409);
        const heartbeat = await poll({ ...surface, dialogCommandId: command.id });
        expect(heartbeat.body.commands).toEqual([]);
        expect(heartbeat.body).not.toHaveProperty('dialogCommandId');
        expect(fs.readFileSync(chatFile())).toEqual(transcript);
        expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(settings);
    });

    test.each([
        { label: 'empty with enabled setting and final assistant', setting: true, generationType: 'continue' },
        { label: 'truthy nonboolean setting', setting: 'enabled', generationType: 'continue' },
        { label: 'disabled setting', setting: false },
        { label: 'absent setting' },
        { label: 'nonempty input', setting: true, text: 'message' },
        { label: 'whitespace input', setting: true, text: ' \n\t' },
        { label: 'headered group', setting: true, group: true, header: true },
        { label: 'headerless group', setting: true, group: true, header: false },
        { label: 'metadata-only character chat', setting: true, empty: true },
        { label: 'empty headerless group chat', setting: true, group: true, header: false, empty: true },
        { label: 'final user', setting: true, last: { is_user: true, is_system: false } },
        { label: 'final system', setting: true, last: { is_user: false, is_system: true } },
    ])('$label captures $generationType routing from canonical transcript and settings', async ({ setting, generationType = 'normal', text = '', group = false, header = true, empty = false, last }) => {
        const settings = readSettings(directories);
        if (setting !== undefined) settings.power_user = { continue_on_send: setting };
        writeSettings(directories, settings);
        const target = group ? groupConversation(header) : selection;
        if (empty) fs.writeFileSync(chatFile(target), header ? JSON.stringify({ chat_metadata: {} }) : '');
        else if (last) fs.appendFileSync(chatFile(target), '\n' + JSON.stringify({ name: 'Final row', mes: 'Final text', ...last }));
        const surface = await connect(target);
        const pending = request('/tavern-helper/display/commands', 'POST', commandBody(surface, 'sendInput', { selection: target, text }));
        const command = await nextCommand(surface);
        expect(command).toEqual({ id: command.id, action: 'sendInput', epoch: surface.view.epoch, revision: surface.view.revision, text, generationType });
        expect((await ack(surface, command, { sent: false })).status).toBe(200);
        expect((await pending).body.result).toEqual({ sent: false });
    });

    test.each([false, true])('captured continue_on_send=%s survives settings changes, duplicate requests and a fast generation commit', async enabled => {
        const settings = readSettings(directories);
        settings.power_user = { continue_on_send: enabled };
        writeSettings(directories, settings);
        const surface = await connect(), body = commandBody(surface, 'sendInput', { text: '' });
        const pending = request('/tavern-helper/display/commands', 'POST', body);
        const command = await nextCommand(surface);
        expect(command.generationType).toBe(enabled ? 'continue' : 'normal');
        settings.power_user.continue_on_send = !enabled;
        writeSettings(directories, settings);
        const duplicate = request('/tavern-helper/display/commands', 'POST', body);
        expect((await poll({ ...surface, dialogCommandId: command.id })).body).toMatchObject({ commands: [], dialogCommandId: command.id });
        fs.appendFileSync(chatFile(), '\n' + JSON.stringify({ name: 'Display Character', is_user: false, mes: 'Fast generated reply' }));
        const result = { sent: true, requestId: randomUUID() };
        expect((await ack(surface, command, result)).status).toBe(200);
        const confirmed = await pending;
        expect(confirmed).toMatchObject({ status: 200, body: { commandId: command.id, result } });
        expect((await duplicate).body).toEqual(confirmed.body);
        expect((await request('/tavern-helper/display/commands', 'POST', body)).body).toEqual(confirmed.body);
        expect((await ack(surface, command, result)).status).toBe(200);
        expect((await poll(surface)).body.commands).toEqual([]);
    });

    test('rejects slash commands, oversized or nonliteral text and every unrelated action field before delivery', async () => {
        const surface = await connect();
        for (const extra of [
            {}, ...[null, 1, false, {}, [], 'x'.repeat(65_537), '🧪'.repeat(32_768) + 'x', '/pass command', ' \n\t/pass command', '\u00a0\uFEFF/qr 0'].map(text => ({ text })),
            ...[{ focus: false }, { format: 'text' }, { dialog: {} }, { buttons: {} }, { input: inputOptions() }, { nodeId: surface.view.nodes[0].nodeId }, { messageId: 0 }, { html: '' }, { headerHtml: '' }, { confirmed: true }, { requestOptions: {} }].map(fields => ({ text: 'ordinary', ...fields })),
        ]) expect((await request('/tavern-helper/display/commands', 'POST', commandBody(surface, 'sendInput', extra))).status).toBe(400);
        for (const generationType of ['normal', 'continue', null]) {
            expect((await request('/tavern-helper/display/commands', 'POST', commandBody(surface, 'sendInput', { text: '', generationType }))).status).toBe(400);
        }
        let hooks = 0;
        const accessor = commandBody(surface, 'sendInput');
        Object.defineProperty(accessor, 'text', { get() { hooks++; return 'not evaluated'; } });
        const proxy = new Proxy(commandBody(surface, 'sendInput', { text: 'ordinary' }), { ownKeys() { hooks++; return []; } });
        for (const body of [accessor, proxy]) await expect(dispatchNativeDisplayCommand({ handle: 'display-http', directories }, body)).rejects.toMatchObject({ status: 400, code: 'validation' });
        expect(hooks).toBe(0);
        expect((await poll(surface)).body.commands).toEqual([]);
    });

    test('validates the exact receipt union, UUID and issued view without settling malformed receipts', async () => {
        const surface = await connect(), session = { handle: 'display-http', directories }, requestId = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa';
        const pending = request('/tavern-helper/display/commands', 'POST', commandBody(surface, 'sendInput', { text: 'ordinary' }));
        const command = await nextCommand(surface);
        for (const result of [
            null, [], {}, { sent: null }, { sent: 1 }, { sent: 'true' }, { sent: true }, { sent: false, requestId }, { sent: false, requestId: null },
            { sent: true, requestId, closed: true }, { sent: false, closed: true }, { written: true },
            ...[null, 1, '', 'not-a-uuid', requestId.toUpperCase(), '00000000-0000-0000-0000-000000000000', 'aaaaaaaa-aaaa-4aaa-7aaa-aaaaaaaaaaaa', 'aaaaaaaa-aaaa-9aaa-aaaa-aaaaaaaaaaaa'].map(requestId => ({ sent: true, requestId })),
        ]) expect((await ack(surface, command, result)).status).toBe(400);
        let hooks = 0;
        const accessor = { sent: true };
        Object.defineProperty(accessor, 'requestId', { get() { hooks++; return requestId; } });
        for (const result of [accessor, new Proxy({ sent: false }, { ownKeys() { hooks++; return []; } }), { sent: false, toJSON() { hooks++; return {}; } }]) {
            await expect(ackNativeDisplaySurface(session, { surfaceId: surface.surfaceId, commandId: command.id, ok: true, view: surface.view, result })).rejects.toMatchObject({ status: 400, code: 'validation' });
        }
        expect(hooks).toBe(0);
        expect((await ack(surface, command, { sent: true, requestId }, { ...surface.view, epoch: randomUUID() })).status).toBe(409);
        expect((await ack(surface, command, { sent: true, requestId }, { ...surface.view, revision: '0'.repeat(64) })).status).toBe(409);
        expect((await poll({ ...surface, dialogCommandId: command.id })).body).toMatchObject({ commands: [], dialogCommandId: command.id });
        expect((await ack(surface, command, { sent: true, requestId })).status).toBe(200);
        expect((await pending).body.result).toEqual({ sent: true, requestId });
        expect((await ack(surface, command, { sent: false, requestId })).status).toBe(400);
        expect((await ack(surface, command, { sent: true, requestId: requestId.toUpperCase() })).status).toBe(400);
        expect((await ack(surface, command, { sent: true, requestId })).status).toBe(200);
    });

    test.each([false, true])('only confirmed admission tolerates generation committing before its receipt (sent=%s)', async sent => {
        const surface = await connect(), original = fs.readFileSync(chatFile());
        const pending = request('/tavern-helper/display/commands', 'POST', commandBody(surface, 'sendInput', { text: 'ordinary' }));
        const command = await nextCommand(surface), result = sent ? { sent: true, requestId: randomUUID() } : { sent: false };
        fs.appendFileSync(chatFile(), '\n' + JSON.stringify({ name: 'Display Character', is_user: false, mes: 'Fast completed generation' }));
        if (!sent) {
            expect((await ack(surface, command, result)).status).toBe(409);
            expect((await poll({ ...surface, dialogCommandId: command.id })).body.dialogCommandId).toBe(command.id);
            fs.writeFileSync(chatFile(), original);
        }
        expect((await ack(surface, command, result)).status).toBe(200);
        expect((await pending).body.result).toEqual(result);
    });

    test('modal heartbeat polls cannot consume another command after a send admission', async () => {
        const surface = await connect(), body = commandBody(surface, 'sendInput', { text: 'ordinary' });
        const pending = request('/tavern-helper/display/commands', 'POST', body), command = await nextCommand(surface);
        const queued = dispatchNativeDisplayCommand({ handle: 'display-http', directories }, commandBody(surface, 'readInput'));
        expect((await poll({ ...surface, dialogCommandId: command.id })).body).toMatchObject({ commands: [], dialogCommandId: command.id });
        const mismatch = await poll({ ...surface, dialogCommandId: randomUUID() });
        expect(mismatch.body.commands).toEqual([]);
        expect(mismatch.body).not.toHaveProperty('dialogCommandId');
        expect((await ack(surface, command, { sent: false })).status).toBe(200);
        expect((await pending).body.result).toEqual({ sent: false });
        const stale = await poll({ ...surface, dialogCommandId: command.id });
        expect(stale.body.commands).toEqual([]);
        expect(stale.body).not.toHaveProperty('dialogCommandId');
        const read = await nextCommand(surface);
        expect(read.action).toBe('readInput');
        expect((await ack(surface, read, { text: 'unchanged draft' })).status).toBe(200);
        expect((await queued).result).toEqual({ text: 'unchanged draft' });
    });

    test.each(['abort-pending', 'abort-delivered', 'owner-pending', 'owner-delivered', 'timeout-pending', 'timeout-delivered', 'failed', 'disconnect', 'lease', 'view'])('%s preserves sendInput uncertainty and never replays a delivered command', async reason => {
        const surface = await connect(), abort = new AbortController(), input = commandBody(surface, 'sendInput', { text: 'ordinary' });
        let active = true;
        const timers = new Map(), nativeTimeout = globalThis.setTimeout;
        const timerSpy = jest.spyOn(globalThis, 'setTimeout').mockImplementation((callback, delay, ...args) => {
            const timer = nativeTimeout(callback, delay, ...args);
            if (delay === 8000 || delay === 300000) timers.set(delay, { callback, timer });
            return timer;
        });
        const delivered = !reason.endsWith('-pending');
        const pending = dispatchNativeDisplayCommand({ handle: 'display-http', directories }, input, () => { if (!active) throw Error('Owner stopped'); }, abort.signal);
        const outcome = expect(pending).rejects.toMatchObject({ status: 409, code: delivered ? 'unknown' : 'conflict', ...(delivered ? { retryable: false } : {}) });
        let command, current = surface;
        try {
            if (delivered) command = await nextCommand(surface);
            if (reason.startsWith('abort')) abort.abort();
            else if (reason.startsWith('owner')) { active = false; await poll(surface); }
            else if (reason.startsWith('timeout')) {
                const deadline = timers.get(delivered ? 300000 : 8000);
                expect(deadline).toBeDefined();
                clearTimeout(deadline.timer);
                deadline.callback();
            } else if (reason === 'failed') {
                const receipt = { surfaceId: surface.surfaceId, commandId: command.id, ok: false, view: surface.view, error: 'Admission outcome unavailable.' };
                expect((await request(surfaceRoute + '/ack', 'POST', receipt)).status).toBe(200);
                expect((await request(surfaceRoute + '/ack', 'POST', receipt)).status).toBe(200);
            } else if (reason === 'disconnect') expect((await request(surfaceRoute, 'DELETE', { surfaceId: surface.surfaceId })).status).toBe(200);
            else if (reason === 'lease') {
                const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 10001);
                try { expect((await poll(surface)).status).toBe(409); } finally { clock.mockRestore(); }
            } else {
                current = { ...surface, view: { ...surface.view, epoch: randomUUID() } };
                expect((await poll(current)).status).toBe(200);
            }
            await outcome;
            const repeated = await request('/tavern-helper/display/commands', 'POST', input);
            expect(repeated.status).toBe(409);
            if (reason !== 'disconnect' && reason !== 'lease') expect(repeated.body.error).toMatchObject({ code: delivered ? 'unknown' : 'conflict' });
            if (command) expect((await ack(surface, command, { sent: true, requestId: randomUUID() })).status).toBe(409);
            if (reason === 'disconnect' || reason === 'lease') current = await connect();
            const heartbeat = await poll({ ...current, dialogCommandId: command?.id ?? randomUUID() });
            expect(heartbeat.body.commands).toEqual([]);
            expect(heartbeat.body).not.toHaveProperty('dialogCommandId');
            expect((await poll(current)).body.commands).toEqual([]);
        } finally { timerSpy.mockRestore(); abort.abort(); }
    });

    test('retains account, selection, epoch and pre-delivery transcript admission checks', async () => {
        const surface = await connect(), body = commandBody(surface, 'sendInput', { text: 'ordinary' });
        expect((await request('/tavern-helper/display/commands', 'POST', body, 'other-display-http')).status).toBe(409);
        expect((await request('/tavern-helper/display/commands', 'POST', { ...body, selection: { ...selection, id: 'other' } })).status).toBe(409);
        expect((await request('/tavern-helper/display/commands', 'POST', { ...body, epoch: randomUUID() })).status).toBe(409);
        fs.appendFileSync(chatFile(), '\n' + JSON.stringify({ name: 'User', is_user: true, mes: 'Changed before admission' }));
        expect((await request('/tavern-helper/display/commands', 'POST', body)).status).toBe(409);
        expect((await poll(surface)).body.commands).toEqual([]);
    });

    test('native sendInput facade returns cancellation or admission without waiting for terminal generation', async () => {
        const surface = await connect(), helper = createNativeDisplayApi({ session: () => ({ handle: 'display-http', directories }), selection: () => ({ characterId: selection.id, chatId: selection.chatId }), assertActive() {} });
        try {
            const commandIds = new Set();
            for (const result of [{ sent: false }, { sent: true, requestId: randomUUID() }]) {
                const pending = helper.api.nativeDisplay.sendInput({ surfaceId: surface.surfaceId, epoch: surface.view.epoch }, 'literal {{user}}');
                const command = await nextCommand(surface);
                expect(commandIds.has(command.id)).toBe(false);
                commandIds.add(command.id);
                expect(command.text).toBe('literal {{user}}');
                expect((await ack(surface, command, result)).status).toBe(200);
                expect(await pending).toEqual(result);
            }
        } finally { helper.dispose(); }
    });

    test.each(['owner', 'account', 'selection', 'dispose'])('rejects a delivered sendInput receipt after %s changes', async changed => {
        const surface = await connect(), account = { handle: 'display-http', directories };
        let selected = { characterId: selection.id, chatId: selection.chatId }, active = true;
        const helper = createNativeDisplayApi({ session: () => account, selection: () => selected, assertActive() { if (!active) throw Error('Owner stopped'); } });
        try {
            const pending = helper.api.nativeDisplay.sendInput({ surfaceId: surface.surfaceId, epoch: surface.view.epoch }, 'ordinary');
            const outcome = expect(pending).rejects.toMatchObject({ status: 409, code: 'unknown', retryable: false });
            const command = await nextCommand(surface);
            if (changed === 'owner') active = false;
            else if (changed === 'account') account.handle = 'replacement';
            else if (changed === 'selection') selected = { ...selected, chatId: 'Other' };
            else helper.dispose();
            expect((await ack(surface, command, { sent: true, requestId: randomUUID() })).status).toBe(409);
            await outcome;
            expect((await poll(surface)).body.commands).toEqual([]);
        } finally { helper.dispose(); }
    });
});

describe('native tag import decisions', () => {
    test.each([
        null,
        { action: 'selected', selected: [0, 2, 3], remember: false },
        { action: 'all', selected: [1, 3], remember: true },
        { action: 'existing', selected: [2, 3], remember: true },
        { action: 'none', selected: [], remember: true },
        { action: 'cancel', selected: [], remember: false },
    ])('preserves exact decision %j and exact duplicate acknowledgements', async decision => {
        const surface = await connect(), input = commandBody(surface, 'showTagImport', { tagImport: tagImportPreview() });
        const pending = request('/tavern-helper/display/commands', 'POST', input), command = await nextCommand(surface);
        expect(command.tagImport).toEqual(input.tagImport);
        expect(command).not.toHaveProperty('html');
        expect((await poll({ ...surface, dialogCommandId: command.id })).body).toMatchObject({ commands: [], dialogCommandId: command.id });
        const result = { closed: true, tagImport: decision };
        expect((await ack(surface, command, result)).status).toBe(200);
        expect(await pending).toMatchObject({ status: 200, body: { result } });
        expect((await ack(surface, command, result)).status).toBe(200);
        expect((await ack(surface, command, { closed: true, tagImport: decision === null ? { action: 'none', selected: [], remember: false } : null })).status).toBe(409);
        expect((await request('/tavern-helper/display/commands', 'POST', input)).body.result).toEqual(result);
    });

    test('rejects forged decisions against the immutable issued candidates without invoking getters', async () => {
        const surface = await connect(), session = { handle: 'display-http', directories }, preview = tagImportPreview();
        const pending = dispatchNativeDisplayCommand(session, commandBody(surface, 'showTagImport', { tagImport: preview }));
        preview.candidates[1].kind = 'existing'; preview.candidates.push({ kind: 'existing', name: 'Not issued' });
        const command = await nextCommand(surface), decision = { action: 'selected', selected: [0], remember: false };
        expect(command.tagImport.candidates).toHaveLength(4);
        for (const invalid of [
            {}, { ...decision, action: 'unknown' }, { ...decision, selected: [0, 0] }, { ...decision, selected: [4] },
            { ...decision, selected: [-1] }, { ...decision, selected: [0.5] }, { ...decision, selected: ['0'] },
            { ...decision, selected: new Array(1) }, { ...decision, remember: 1 }, { ...decision, extra: true },
            { ...decision, action: 'existing', selected: [1] }, { ...decision, action: 'none' },
            { ...decision, action: 'cancel', selected: [], remember: true },
        ]) await expect(ackNativeDisplaySurface(session, { surfaceId: surface.surfaceId, commandId: command.id, ok: true, view: surface.view, result: { closed: true, tagImport: invalid } })).rejects.toMatchObject({ status: 400 });
        const getter = jest.fn(() => false), hostile = { ...decision };
        Object.defineProperty(hostile, 'remember', { enumerable: true, get: getter });
        await expect(ackNativeDisplaySurface(session, { surfaceId: surface.surfaceId, commandId: command.id, ok: true, view: surface.view, result: { closed: true, tagImport: hostile } })).rejects.toMatchObject({ status: 400 });
        expect(getter).not.toHaveBeenCalled();
        expect((await ack(surface, command, { closed: true, tagImport: null })).status).toBe(200);
        expect((await pending).result).toEqual({ closed: true, tagImport: null });
    });

    test('bounds preview shape and keeps native API cancellation and disposal distinct', async () => {
        const surface = await connect(), preview = tagImportPreview(), valid = { tagImport: preview };
        for (const extra of [
            {}, { tagImport: { ...preview, revision: 'A'.repeat(64) } }, { tagImport: { ...preview, mode: 'other' } },
            { tagImport: { ...preview, candidates: Array(101).fill(preview.candidates[0]) } },
            { tagImport: { ...preview, candidates: [{ kind: 'new', name: 'x'.repeat(65537) }] } },
            { tagImport: { ...preview, candidates: [{ kind: 'other', name: '' }] } },
            { tagImport: { ...preview, extra: true } }, { ...valid, text: '' }, { ...valid, html: '' },
        ]) expect((await request('/tavern-helper/display/commands', 'POST', commandBody(surface, 'showTagImport', extra))).status).toBe(400);
        const helper = createNativeDisplayApi({ session: () => ({ handle: 'display-http', directories }), selection: () => ({ characterId: selection.id, chatId: selection.chatId }), assertActive() {} });
        try {
            const handle = { surfaceId: surface.surfaceId, epoch: surface.view.epoch };
            const cancelled = helper.api.nativeDisplay.showTagImport(handle, preview), command = await nextCommand(surface);
            expect((await ack(surface, command, { closed: true, tagImport: null })).status).toBe(200);
            expect(await cancelled).toBeNull();
            const pending = helper.api.nativeDisplay.showTagImport(handle, preview), rejected = expect(pending).rejects.toMatchObject({ code: 'unknown' });
            await nextCommand(surface); helper.dispose(); await rejected;
        } finally { helper.dispose(); }
    });

    test('accepts a preview above the ordinary command cap but rejects escaped preview bytes above 16 MiB', async () => {
        const surface = await connect(), session = { handle: 'display-http', directories };
        const preview = { ...tagImportPreview(), candidates: Array.from({ length: 20 }, () => ({ kind: 'existing', name: 'x'.repeat(65536) })) };
        const pending = dispatchNativeDisplayCommand(session, commandBody(surface, 'showTagImport', { tagImport: preview }));
        const command = await nextCommand(surface);
        expect(command.tagImport).toEqual(preview);
        expect((await ack(surface, command, { closed: true, tagImport: null })).status).toBe(200);
        await pending;
        const oversized = { ...preview, candidates: Array.from({ length: 50 }, () => ({ kind: 'new', name: '\u0000'.repeat(65536) })) };
        await expect(dispatchNativeDisplayCommand(session, commandBody(surface, 'showTagImport', { tagImport: oversized }))).rejects.toMatchObject({ status: 400 });
        expect((await poll(surface)).body.commands).toEqual([]);
    });

    test('a replacement transcript view revokes an open tag import and its late receipt', async () => {
        const surface = await connect(), session = { handle: 'display-http', directories };
        const pending = dispatchNativeDisplayCommand(session, commandBody(surface, 'showTagImport', { tagImport: tagImportPreview() }));
        const rejected = expect(pending).rejects.toMatchObject({ code: 'unknown' }), command = await nextCommand(surface);
        const next = { ...surface, view: { ...surface.view, epoch: randomUUID() } };
        expect((await poll(next)).status).toBe(200); await rejected;
        expect((await ack(surface, command, { closed: true, tagImport: null })).status).toBe(409);
        expect((await poll(next)).body.commands).toEqual([]);
    });
});

describe('user-confirmed native clipboard reads', () => {
    test.each([
        { label: 'empty', text: '' },
        { label: 'whitespace', text: ' \n\t\u00a0' },
        { label: 'literal markup, macros and Unicode', text: '<script>literal</script> {{user}} 原文 🧪\n/pass literal\u0000' },
        { label: '65536 UTF-16 units', text: '🧪'.repeat(32_768) },
    ])('preserves $label and observes duplicate requests without another read or storage writes', async ({ text }) => {
        const surface = await connect(), transcript = fs.readFileSync(chatFile()), settings = fs.readFileSync(path.join(root, 'settings.json'));
        const input = commandBody(surface, 'readClipboard');
        let completed = false;
        const pending = request('/tavern-helper/display/commands', 'POST', input).then(value => { completed = true; return value; });
        const command = await nextCommand(surface);
        expect(command).toEqual({ id: expect.any(String), action: 'readClipboard', epoch: surface.view.epoch, revision: surface.view.revision });
        expect(completed).toBe(false);
        const duplicate = request('/tavern-helper/display/commands', 'POST', input);
        expect((await poll({ ...surface, dialogCommandId: command.id })).body).toMatchObject({ commands: [], dialogCommandId: command.id });
        const result = { read: true, text };
        expect((await ack(surface, command, result)).status).toBe(200);
        const response = await pending;
        expect(response).toMatchObject({ status: 200, body: { commandId: command.id, result } });
        expect((await duplicate).body).toEqual(response.body);
        expect((await request('/tavern-helper/display/commands', 'POST', input)).body).toEqual(response.body);
        expect((await request('/tavern-helper/display/commands', 'POST', { ...input, action: 'readInput' })).status).toBe(409);
        expect((await ack(surface, command, result)).status).toBe(200);
        expect((await ack(surface, command, { read: false })).status).toBe(409);
        expect((await ack(surface, command, { read: true, text: text === '' ? 'changed' : '' })).status).toBe(409);
        expect((await poll(surface)).body.commands).toEqual([]);
        expect(fs.readFileSync(chatFile())).toEqual(transcript);
        expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(settings);
    });

    test('only exact false-only cancellation declines a read and cannot later become success', async () => {
        const surface = await connect(), input = commandBody(surface, 'readClipboard');
        const pending = request('/tavern-helper/display/commands', 'POST', input), command = await nextCommand(surface);
        for (const result of [{ read: false, text: '' }, { read: false, text: null }, { read: false, closed: true }, { read: null }, { read: 0 }, { read: 'false' }]) {
            expect((await ack(surface, command, result)).status).toBe(400);
        }
        expect((await ack(surface, command, { read: false })).status).toBe(200);
        const response = await pending;
        expect(response).toMatchObject({ status: 200, body: { result: { read: false } } });
        expect((await request('/tavern-helper/display/commands', 'POST', input)).body).toEqual(response.body);
        expect((await ack(surface, command, { read: false })).status).toBe(200);
        expect((await ack(surface, command, { read: true, text: '' })).status).toBe(409);
        expect((await poll(surface)).body.commands).toEqual([]);
    });

    test('rejects all action payload fields and hostile accessors before clipboard-read admission', async () => {
        const surface = await connect(), session = { handle: 'display-http', directories };
        for (const extra of [
            { text: '' }, { nodeId: surface.view.nodes[0].nodeId }, { messageId: 0 }, { focus: false }, { format: 'text' },
            { title: '' }, { severity: 'info' }, { dialog: {} }, { buttons: {} }, { input: inputOptions() }, { tagImport: tagImportPreview() },
            { html: '' }, { headerHtml: '' }, { generationType: 'normal' }, { confirmed: true }, { read: true }, { revision: surface.view.revision },
        ]) expect((await request('/tavern-helper/display/commands', 'POST', commandBody(surface, 'readClipboard', extra))).status).toBe(400);
        let hooks = 0;
        const accessor = commandBody(surface, 'readClipboard');
        Object.defineProperty(accessor, 'action', { get() { hooks++; return 'readClipboard'; } });
        const proxy = new Proxy(commandBody(surface, 'readClipboard'), { ownKeys() { hooks++; return []; } });
        for (const input of [accessor, proxy]) await expect(dispatchNativeDisplayCommand(session, input)).rejects.toMatchObject({ status: 400, code: 'validation' });
        expect(hooks).toBe(0);
        expect((await poll(surface)).body.commands).toEqual([]);
    });

    test('rejects malformed, oversized and stale-view receipts without settling or evaluating hostile values', async () => {
        const surface = await connect(), session = { handle: 'display-http', directories };
        let completed = false;
        const pending = request('/tavern-helper/display/commands', 'POST', commandBody(surface, 'readClipboard')).then(value => { completed = true; return value; });
        const command = await nextCommand(surface);
        for (const result of [
            null, [], {}, { text: '' }, { read: true }, { read: 1, text: '' }, { read: 'true', text: '' },
            ...[null, false, 42, {}, [], 'x'.repeat(65_537), '🧪'.repeat(32_768) + 'x'].map(text => ({ read: true, text })),
            { read: true, text: '', closed: true }, { read: true, text: '', copied: true },
        ]) expect((await ack(surface, command, result)).status).toBe(400);
        let hooks = 0;
        const accessor = { read: true };
        Object.defineProperty(accessor, 'text', { get() { hooks++; return ''; } });
        for (const result of [accessor, new Proxy({ read: false }, { ownKeys() { hooks++; return []; } }), { read: false, toJSON() { hooks++; return {}; } }, { read: false, text: undefined }]) {
            await expect(ackNativeDisplaySurface(session, { surfaceId: surface.surfaceId, commandId: command.id, ok: true, view: surface.view, result })).rejects.toMatchObject({ status: 400, code: 'validation' });
        }
        expect(hooks).toBe(0);
        for (const view of [{ ...surface.view, epoch: randomUUID() }, { ...surface.view, revision: '0'.repeat(64) }]) {
            expect((await ack(surface, command, { read: true, text: '' }, view)).status).toBe(409);
        }
        expect(completed).toBe(false);
        expect((await poll({ ...surface, dialogCommandId: command.id })).body).toMatchObject({ commands: [], dialogCommandId: command.id });
        expect((await ack(surface, command, { read: true, text: '' })).status).toBe(200);
        expect(await pending).toMatchObject({ status: 200, body: { result: { read: true, text: '' } } });
        expect((await ack(surface, command, { read: false, text: '' })).status).toBe(400);
        expect((await poll(surface)).body.commands).toEqual([]);
    });

    test('heartbeat polls keep the modal alive without redelivery or consuming the next command', async () => {
        const surface = await connect();
        const pending = request('/tavern-helper/display/commands', 'POST', commandBody(surface, 'readClipboard')), command = await nextCommand(surface);
        const queued = dispatchNativeDisplayCommand({ handle: 'display-http', directories }, commandBody(surface, 'readInput'));
        const now = Date.now(), clock = jest.spyOn(Date, 'now');
        try {
            for (const elapsed of [9000, 18000, 27000]) {
                clock.mockReturnValue(now + elapsed);
                expect((await poll({ ...surface, dialogCommandId: command.id })).body).toMatchObject({ commands: [], dialogCommandId: command.id });
            }
        } finally { clock.mockRestore(); }
        const mismatch = await poll({ ...surface, dialogCommandId: randomUUID() });
        expect(mismatch.body.commands).toEqual([]);
        expect(mismatch.body).not.toHaveProperty('dialogCommandId');
        expect((await ack(surface, command, { read: false })).status).toBe(200);
        expect((await pending).body.result).toEqual({ read: false });
        const stale = await poll({ ...surface, dialogCommandId: command.id });
        expect(stale.body.commands).toEqual([]);
        expect(stale.body).not.toHaveProperty('dialogCommandId');
        const read = await nextCommand(surface);
        expect(read.action).toBe('readInput');
        expect((await ack(surface, read, { text: 'unchanged draft' })).status).toBe(200);
        expect((await queued).result).toEqual({ text: 'unchanged draft' });
    });

    test.each(['abort-pending', 'abort-delivered', 'owner-pending', 'owner-delivered', 'timeout-pending', 'timeout-delivered', 'failed', 'disconnect', 'lease', 'view'])('%s rejects late clipboard reads and preserves immutable outcomes without replay', async reason => {
        const surface = await connect(), abort = new AbortController(), input = commandBody(surface, 'readClipboard');
        let active = true;
        const timers = new Map(), nativeTimeout = globalThis.setTimeout;
        const timerSpy = jest.spyOn(globalThis, 'setTimeout').mockImplementation((callback, delay, ...args) => {
            const timer = nativeTimeout(callback, delay, ...args);
            if (delay === 8000 || delay === 300000) timers.set(delay, { callback, timer });
            return timer;
        });
        const delivered = !reason.endsWith('-pending');
        const pending = dispatchNativeDisplayCommand({ handle: 'display-http', directories }, input, () => { if (!active) throw Error('Owner stopped'); }, abort.signal);
        const outcome = expect(pending).rejects.toMatchObject({ status: 409, code: delivered ? 'unknown' : 'conflict', ...(delivered ? { retryable: false } : {}) });
        let command, current = surface;
        try {
            if (delivered) command = await nextCommand(surface);
            if (reason.startsWith('abort')) abort.abort();
            else if (reason.startsWith('owner')) { active = false; await poll(surface); }
            else if (reason.startsWith('timeout')) {
                const deadline = timers.get(delivered ? 300000 : 8000);
                expect(deadline).toBeDefined();
                clearTimeout(deadline.timer);
                deadline.callback();
            } else if (reason === 'failed') {
                const receipt = { surfaceId: surface.surfaceId, commandId: command.id, ok: false, view: surface.view, error: 'Clipboard permission denied or API unavailable.' };
                expect((await request(surfaceRoute + '/ack', 'POST', { ...receipt, result: { read: false } })).status).toBe(400);
                expect((await request(surfaceRoute + '/ack', 'POST', receipt)).status).toBe(200);
                expect((await request(surfaceRoute + '/ack', 'POST', receipt)).status).toBe(200);
                expect((await request(surfaceRoute + '/ack', 'POST', { ...receipt, error: 'Changed failure' })).status).toBe(409);
            } else if (reason === 'disconnect') expect((await request(surfaceRoute, 'DELETE', { surfaceId: surface.surfaceId })).status).toBe(200);
            else if (reason === 'lease') {
                const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 10001);
                try { expect((await poll(surface)).status).toBe(409); } finally { clock.mockRestore(); }
            } else {
                current = { ...surface, view: { ...surface.view, epoch: randomUUID() } };
                expect((await poll(current)).status).toBe(200);
            }
            await outcome;
            const repeated = await request('/tavern-helper/display/commands', 'POST', input);
            expect(repeated.status).toBe(409);
            if (reason !== 'disconnect' && reason !== 'lease') expect(repeated.body.error).toMatchObject({ code: delivered ? 'unknown' : 'conflict' });
            if (command) {
                expect((await ack(surface, command, { read: true, text: 'late clipboard' })).status).toBe(409);
                expect((await ack(surface, command, { read: false })).status).toBe(409);
            }
            if (reason === 'disconnect' || reason === 'lease') current = await connect();
            const heartbeat = await poll({ ...current, dialogCommandId: command?.id ?? randomUUID() });
            expect(heartbeat.body.commands).toEqual([]);
            expect(heartbeat.body).not.toHaveProperty('dialogCommandId');
            expect((await poll(current)).body.commands).toEqual([]);
        } finally { timerSpy.mockRestore(); abort.abort(); }
    });

    test('retains account, selection, epoch and transcript-revision admission checks', async () => {
        const surface = await connect(), input = commandBody(surface, 'readClipboard');
        expect((await request('/tavern-helper/display/commands', 'POST', input, 'other-display-http')).status).toBe(409);
        expect((await request('/tavern-helper/display/commands', 'POST', { ...input, selection: { ...selection, id: 'other' } })).status).toBe(409);
        expect((await request('/tavern-helper/display/commands', 'POST', { ...input, epoch: randomUUID() })).status).toBe(409);
        fs.appendFileSync(chatFile(), '\n' + JSON.stringify({ name: 'User', is_user: true, mes: 'Changed before admission' }));
        expect((await request('/tavern-helper/display/commands', 'POST', input)).status).toBe(409);
        expect((await poll(surface)).body.commands).toEqual([]);
    });

    test.each([false, true])('a clipboard receipt cannot bypass transcript validation (read=%s)', async read => {
        const surface = await connect(), original = fs.readFileSync(chatFile());
        const pending = request('/tavern-helper/display/commands', 'POST', commandBody(surface, 'readClipboard')), command = await nextCommand(surface);
        const result = read ? { read: true, text: 'clipboard' } : { read: false };
        fs.appendFileSync(chatFile(), '\n' + JSON.stringify({ name: 'User', is_user: true, mes: 'Changed while confirming' }));
        expect((await ack(surface, command, result)).status).toBe(409);
        fs.writeFileSync(chatFile(), original);
        expect((await ack(surface, command, result)).status).toBe(200);
        expect((await pending).body.result).toEqual(result);
    });

    test('native clipboard facade returns null only for decline and requests a fresh modal for every read', async () => {
        const surface = await connect(), helper = createNativeDisplayApi({ session: () => ({ handle: 'display-http', directories }), selection: () => ({ characterId: selection.id, chatId: selection.chatId }), assertActive() {} });
        try {
            const commandIds = new Set();
            for (const text of [null, '', ' \n\t', '<b>{{user}}</b> 原文 🧪']) {
                const pending = helper.api.nativeDisplay.readClipboard({ surfaceId: surface.surfaceId, epoch: surface.view.epoch });
                const command = await nextCommand(surface);
                expect(commandIds.has(command.id)).toBe(false);
                commandIds.add(command.id);
                expect(command).toEqual({ id: command.id, action: 'readClipboard', epoch: surface.view.epoch, revision: surface.view.revision });
                expect((await ack(surface, command, text === null ? { read: false } : { read: true, text })).status).toBe(200);
                expect(await pending).toBe(text);
            }
        } finally { helper.dispose(); }
    });

    test.each(['owner', 'account', 'selection', 'dispose'])('rejects a clipboard read receipt after %s changes', async changed => {
        const surface = await connect(), account = { handle: 'display-http', directories };
        let selected = { characterId: selection.id, chatId: selection.chatId }, active = true;
        const helper = createNativeDisplayApi({ session: () => account, selection: () => selected, assertActive() { if (!active) throw Error('Owner stopped'); } });
        try {
            const pending = helper.api.nativeDisplay.readClipboard({ surfaceId: surface.surfaceId, epoch: surface.view.epoch });
            const outcome = expect(pending).rejects.toMatchObject({ status: 409, code: 'unknown', retryable: false });
            const command = await nextCommand(surface);
            if (changed === 'owner') active = false;
            else if (changed === 'account') account.handle = 'replacement';
            else if (changed === 'selection') selected = { ...selected, chatId: 'Other' };
            else helper.dispose();
            expect((await ack(surface, command, { read: true, text: 'revoked' })).status).toBe(409);
            await outcome;
            expect((await poll(surface)).body.commands).toEqual([]);
        } finally { helper.dispose(); }
    });
});

describe('native committed message navigation', () => {
    test.each(['character', 'group-headered', 'group-headerless'])('%s facade reveals visible and omitted history with committed header offsets and fresh handles', async kind => {
        fs.appendFileSync(chatFile(), '\n' + JSON.stringify({ name: 'User', is_user: true, mes: 'Tail row' }));
        const target = kind === 'character' ? selection : groupConversation(kind === 'group-headered');
        const complete = await renderedView(target), initial = { ...complete, nodes: [complete.nodes[1]] };
        const registration = await request(surfaceRoute, 'POST', { selection: target, view: initial });
        expect(registration.status).toBe(200);
        let surface = { surfaceId: registration.body.surfaceId, view: initial };
        const transcript = fs.readFileSync(chatFile(target)), settings = fs.readFileSync(path.join(root, 'settings.json'));
        const helper = createNativeDisplayApi({ session: () => ({ handle: 'display-http', directories }), selection: () => ({ ...(target.kind === 'group' ? { groupId: target.id } : { characterId: target.id }), chatId: target.chatId }), assertActive() {} });
        try {
            const oldHandle = helper.api.nativeDisplay.getSurface().handle;
            for (const messageId of [1, 0]) {
                let completed = false;
                const pending = helper.api.nativeDisplay.revealMessage(helper.api.nativeDisplay.getSurface().handle, messageId).then(value => { completed = true; return value; });
                const command = await nextCommand(surface);
                expect(command).toEqual({ id: expect.any(String), action: 'revealMessage', epoch: surface.view.epoch, revision: complete.revision, messageId });
                expect(completed).toBe(false);
                expect((await poll(surface)).body.commands).toEqual([]);
                const view = messageId === 1 ? initial : { ...complete, epoch: randomUUID(), nodes: [{ ...complete.nodes[0], nodeId: randomUUID() }] };
                expect(view.nodes[0].index).toBe(messageId + (complete.headerPresent ? 1 : 0));
                expect((await ack(surface, command, { revealed: true }, view)).status).toBe(200);
                expect(await pending).toEqual({ surfaceId: surface.surfaceId, epoch: view.epoch });
                surface = { ...surface, view };
                expect(helper.api.nativeDisplay.getSurface()).toMatchObject({ connected: true, view });
            }
            await expect(helper.api.nativeDisplay.revealMessage(oldHandle, 0)).rejects.toMatchObject({ status: 409 });
            await expect(helper.api.nativeDisplay.readText({ ...oldHandle, nodeId: initial.nodes[0].nodeId })).rejects.toMatchObject({ status: 409 });
            const queryPending = helper.api.nativeDisplay.query(helper.api.nativeDisplay.getSurface().handle, 0);
            const query = await nextCommand(surface);
            expect((await ack(surface, query, { nodes: surface.view.nodes })).status).toBe(200);
            expect(await queryPending).toEqual([{ index: complete.headerPresent ? 1 : 0, messageId: 0, handle: { surfaceId: surface.surfaceId, epoch: surface.view.epoch, nodeId: surface.view.nodes[0].nodeId } }]);
            expect(fs.readFileSync(chatFile(target))).toEqual(transcript);
            expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(settings);
        } finally { helper.dispose(); }
    });

    test.each([false, true])('observes navigation exactly once and cancels obsolete queued work only when publishing a new epoch (%s)', async rotate => {
        const surface = await connect(), input = commandBody(surface, 'revealMessage', { messageId: 0 });
        const pending = request('/tavern-helper/display/commands', 'POST', input), command = await nextCommand(surface);
        const duplicate = request('/tavern-helper/display/commands', 'POST', input);
        const queued = dispatchNativeDisplayCommand({ handle: 'display-http', directories }, commandBody(surface, 'readText', { nodeId: surface.view.nodes[0].nodeId }));
        const queuedOutcome = rotate ? expect(queued).rejects.toMatchObject({ status: 409, code: 'conflict' }) : queued;
        const view = rotate ? { ...surface.view, epoch: randomUUID(), nodes: surface.view.nodes.map(node => ({ ...node, nodeId: randomUUID() })) } : surface.view;
        expect((await ack(surface, command, { revealed: true }, view)).status).toBe(200);
        const response = await pending;
        expect(response).toMatchObject({ status: 200, body: { commandId: command.id, view, result: { revealed: true } } });
        expect((await duplicate).body).toEqual(response.body);
        expect((await request('/tavern-helper/display/commands', 'POST', input)).body).toEqual(response.body);
        expect((await request('/tavern-helper/display/commands', 'POST', { ...input, messageId: 1 })).status).toBe(409);
        expect((await ack(surface, command, { revealed: true }, view)).status).toBe(200);
        expect((await ack(surface, command, { revealed: true }, { ...view, epoch: randomUUID() })).status).toBe(409);
        const current = { ...surface, view };
        if (rotate) await queuedOutcome;
        else {
            const read = await nextCommand(current);
            expect(read.action).toBe('readText');
            expect((await ack(current, read, { text: 'Still displayed' })).status).toBe(200);
            expect((await queuedOutcome).result).toEqual({ text: 'Still displayed' });
        }
        expect((await poll(current)).body.commands).toEqual([]);
        expect((await request(surfaceRoute)).body.view).toEqual(view);
    });

    test('requires an existing numeric target and rejects all unrelated fields and hostile input without hooks or delivery', async () => {
        const surface = await connect(), session = { handle: 'display-http', directories };
        expect((await request('/tavern-helper/display/commands', 'POST', commandBody(surface, 'revealMessage'))).status).toBe(400);
        for (const messageId of [null, false, '0', {}, [], -1, 0.5, 10001, Number.MAX_SAFE_INTEGER]) {
            expect((await request('/tavern-helper/display/commands', 'POST', commandBody(surface, 'revealMessage', { messageId }))).status).toBe(400);
        }
        for (const messageId of [undefined, NaN, Infinity, -Infinity]) {
            await expect(dispatchNativeDisplayCommand(session, commandBody(surface, 'revealMessage', { messageId }))).rejects.toMatchObject({ status: 400, code: 'validation' });
        }
        for (const messageId of [1, 9999, 10000]) {
            expect((await request('/tavern-helper/display/commands', 'POST', commandBody(surface, 'revealMessage', { messageId }))).status).toBe(409);
        }
        for (const extra of [
            { text: '' }, { nodeId: surface.view.nodes[0].nodeId }, { focus: false }, { format: 'text' }, { title: '' }, { severity: 'info' },
            { dialog: {} }, { buttons: {} }, { input: inputOptions() }, { tagImport: tagImportPreview() }, { selector: '#chat' }, { html: '' },
            { headerHtml: '' }, { generationType: 'normal' }, { revision: surface.view.revision }, { revealed: true },
        ]) expect((await request('/tavern-helper/display/commands', 'POST', commandBody(surface, 'revealMessage', { messageId: 0, ...extra }))).status).toBe(400);
        let hooks = 0;
        const accessor = commandBody(surface, 'revealMessage');
        Object.defineProperty(accessor, 'messageId', { get() { hooks++; return 0; } });
        const coercible = { valueOf() { hooks++; return 0; }, toJSON() { hooks++; return 0; } };
        const proxy = new Proxy(commandBody(surface, 'revealMessage', { messageId: 0 }), { ownKeys() { hooks++; return []; } });
        for (const input of [accessor, proxy, commandBody(surface, 'revealMessage', { messageId: coercible })]) {
            await expect(dispatchNativeDisplayCommand(session, input)).rejects.toMatchObject({ status: 400, code: 'validation' });
        }
        expect(hooks).toBe(0);
        expect((await poll(surface)).body.commands).toEqual([]);
    });

    test('mounted scroll cannot replace or page a view and print requires the exact saved suffix', async () => {
        fs.appendFileSync(chatFile(), '\n' + JSON.stringify({ mes: 'Tail' }));
        const view = await renderedView();
        const registration = await request(surfaceRoute, 'POST', { selection, view });
        const surface = { surfaceId: registration.body.surfaceId, view };
        const send = (action, options) => request('/tavern-helper/display/commands', 'POST', commandBody(surface, action, options));
        const scroll = { align: 'start', waitForFrame: false }, print = { limit: 1, scroll: 'end' };
        expect((await send('refresh', { scroll })).status).toBe(400);
        expect((await send('refresh', { print: { ...print, limit: 501 } })).status).toBe(400);
        expect((await send('revealMessage', { messageId: 1, history: 'keep', scroll })).status).toBe(400);
        expect((await send('revealMessage', { messageId: 0, scroll })).status).toBe(409);
        const pending = send('revealMessage', { messageId: 1, scroll });
        const command = await nextCommand(surface);
        const changed = { ...view, epoch: randomUUID() };
        expect((await ack(surface, command, { revealed: true }, changed)).status).toBe(409);
        expect((await ack(surface, command, { revealed: true }, view)).status).toBe(200);
        expect((await pending).status).toBe(200);
        const refresh = send('refresh', { print });
        const page = await nextCommand(surface);
        expect((await ack(surface, page, { refreshed: true }, changed)).status).toBe(409);
        expect((await ack(surface, page, { refreshed: true }, { ...changed, nodes: view.nodes.slice(-1) })).status).toBe(200);
        expect((await refresh).body.view.nodes).toEqual(view.nodes.slice(-1));
    });
    test.each([true, false])('history reveal rejects incomplete receipts even from an empty view (%s)', async empty => {
        fs.appendFileSync(chatFile(), '\n' + [{ mes: 'Middle' }, { mes: 'Tail' }].map(row => JSON.stringify(row)).join('\n'));
        const full = await renderedView(), initial = { ...full, epoch: randomUUID(), nodes: empty ? [] : full.nodes.slice(-1) };
        const registration = await request(surfaceRoute, 'POST', { selection, view: initial });
        expect(registration.status).toBe(200);
        const surface = { surfaceId: registration.body.surfaceId, view: initial };
        const pending = request('/tavern-helper/display/commands', 'POST', commandBody(surface, 'revealMessage', { messageId: 0, history: 'keep' }));
        const command = await nextCommand(surface);
        for (const nodes of [full.nodes.slice(0, -1), [full.nodes[0], full.nodes[2]]]) {
            expect((await ack(surface, command, { revealed: true }, { ...full, nodes })).status).toBe(409);
        }
        expect((await request(surfaceRoute)).body.view).toEqual(initial);
        expect((await ack(surface, command, { revealed: true }, full)).status).toBe(200);
        expect((await pending).body.view).toEqual(full);
    });

    test('requires exact success and target-containing committed views without accepting same-epoch mutations', async () => {
        fs.appendFileSync(chatFile(), '\n' + JSON.stringify({ name: 'User', mes: 'Omitted target' }));
        const full = await renderedView(), initial = { ...full, nodes: [full.nodes[0]] };
        const registration = await request(surfaceRoute, 'POST', { selection, view: initial });
        expect(registration.status).toBe(200);
        const surface = { surfaceId: registration.body.surfaceId, view: initial }, session = { handle: 'display-http', directories };
        let completed = false;
        const pending = request('/tavern-helper/display/commands', 'POST', commandBody(surface, 'revealMessage', { messageId: 1 })).then(value => { completed = true; return value; });
        const command = await nextCommand(surface), valid = { ...full, epoch: randomUUID(), nodes: [full.nodes[1]] };
        for (const result of [null, [], {}, { revealed: false }, { revealed: 1 }, { revealed: 'true' }, { shown: true }, { revealed: true, messageId: 1 }, { revealed: true, closed: true }]) {
            expect((await ack(surface, command, result, valid)).status).toBe(400);
        }
        let hooks = 0;
        const accessor = {};
        Object.defineProperty(accessor, 'revealed', { get() { hooks++; return true; } });
        for (const result of [accessor, new Proxy({ revealed: true }, { ownKeys() { hooks++; return []; } }), { revealed: true, toJSON() { hooks++; return {}; } }]) {
            await expect(ackNativeDisplaySurface(session, { surfaceId: surface.surfaceId, commandId: command.id, ok: true, view: valid, result })).rejects.toMatchObject({ status: 400 });
        }
        expect(hooks).toBe(0);
        for (const view of [
            initial, { ...valid, epoch: initial.epoch }, { ...valid, nodes: [] }, { ...valid, nodes: [full.nodes[0]] },
            { ...valid, revision: '0'.repeat(64) },
            { ...valid, headerPresent: false, nodes: [{ ...valid.nodes[0], index: 1 }] },
            { ...valid, nodes: [...valid.nodes, { nodeId: randomUUID(), messageId: 2, index: 3 }] },
        ]) expect((await ack(surface, command, { revealed: true }, view)).status).toBe(409);
        expect(completed).toBe(false);
        expect((await request(surfaceRoute)).body.view).toEqual(initial);
        expect((await poll(surface)).body.commands).toEqual([]);
        expect((await ack(surface, command, { revealed: true }, valid)).status).toBe(200);
        expect(await pending).toMatchObject({ status: 200, body: { view: valid, result: { revealed: true } } });
    });

    test.each(['readText', 'copyText'])('does not grant ordinary %s commands navigation epoch privileges', async action => {
        const surface = await connect();
        const extra = action === 'readText' ? { nodeId: surface.view.nodes[0].nodeId } : { text: 'Copy' };
        const pending = request('/tavern-helper/display/commands', 'POST', commandBody(surface, action, extra)), command = await nextCommand(surface);
        const result = action === 'readText' ? { text: 'Displayed' } : { copied: true };
        expect((await ack(surface, command, result, { ...surface.view, epoch: randomUUID() })).status).toBe(409);
        expect((await ack(surface, command, result)).status).toBe(200);
        expect((await pending).status).toBe(200);
    });

    test.each(['admission', 'delivery', 'same-epoch-receipt', 'new-epoch-receipt'])('rechecks the on-disk transcript at %s instead of navigating stale history', async stage => {
        const surface = await connect(), original = fs.readFileSync(chatFile()), session = { handle: 'display-http', directories };
        const input = commandBody(surface, 'revealMessage', { messageId: 0 });
        if (stage === 'admission') {
            fs.appendFileSync(chatFile(), '\n' + JSON.stringify({ mes: 'Changed' }));
            await expect(dispatchNativeDisplayCommand(session, input)).rejects.toMatchObject({ status: 409 });
        } else if (stage === 'delivery') {
            const pending = dispatchNativeDisplayCommand(session, input);
            const outcome = expect(pending).rejects.toMatchObject({ status: 409 });
            // Snapshot admission uses the original bytes, but delivery must read again.
            await new Promise(resolve => setImmediate(resolve));
            fs.appendFileSync(chatFile(), '\n' + JSON.stringify({ mes: 'Changed' }));
            expect((await poll(surface)).body.commands).toEqual([]);
            await outcome;
        } else {
            const pending = request('/tavern-helper/display/commands', 'POST', input), command = await nextCommand(surface);
            fs.writeFileSync(chatFile(), JSON.stringify({ chat_metadata: {} }));
            const view = stage === 'same-epoch-receipt' ? surface.view : { ...surface.view, epoch: randomUUID() };
            expect((await ack(surface, command, { revealed: true }, view)).status).toBe(409);
            const changed = await renderedView();
            expect((await ack(surface, command, { revealed: true }, changed)).status).toBe(409);
            fs.writeFileSync(chatFile(), original);
            expect((await ack(surface, command, { revealed: true }, view)).status).toBe(200);
            expect((await pending).status).toBe(200);
        }
    });

    test.each(['abort-pending', 'abort-delivered', 'owner-pending', 'owner-delivered', 'timeout-pending', 'timeout-delivered', 'failed', 'disconnect', 'lease', 'view'])('%s rejects navigation and late responses without replay or successful no-ops', async reason => {
        const surface = await connect(), abort = new AbortController(), input = commandBody(surface, 'revealMessage', { messageId: 0 });
        let active = true;
        const timers = [], nativeTimeout = globalThis.setTimeout;
        const timerSpy = jest.spyOn(globalThis, 'setTimeout').mockImplementation((callback, delay, ...args) => {
            const timer = nativeTimeout(callback, delay, ...args);
            if (delay === 8000) timers.push({ callback, timer });
            return timer;
        });
        const delivered = !reason.endsWith('-pending');
        const pending = dispatchNativeDisplayCommand({ handle: 'display-http', directories }, input, () => { if (!active) throw Error('Owner stopped'); }, abort.signal);
        const outcome = expect(pending).rejects.toMatchObject({ status: 409, code: delivered ? 'unknown' : 'conflict', ...(delivered ? { retryable: false } : {}) });
        let command, current = surface;
        try {
            if (delivered) command = await nextCommand(surface);
            if (reason.startsWith('abort')) abort.abort();
            else if (reason.startsWith('owner')) { active = false; await poll(surface); }
            else if (reason.startsWith('timeout')) {
                const deadline = timers.at(-1);
                expect(deadline).toBeDefined();
                clearTimeout(deadline.timer);
                deadline.callback();
            } else if (reason === 'failed') {
                const receipt = { surfaceId: surface.surfaceId, commandId: command.id, ok: false, view: surface.view, error: 'Message could not be mounted or scrolled.' };
                expect((await request(surfaceRoute + '/ack', 'POST', { ...receipt, result: { revealed: true } })).status).toBe(400);
                expect((await request(surfaceRoute + '/ack', 'POST', receipt)).status).toBe(200);
                expect((await request(surfaceRoute + '/ack', 'POST', receipt)).status).toBe(200);
                expect((await request(surfaceRoute + '/ack', 'POST', { ...receipt, error: 'Changed failure' })).status).toBe(409);
            } else if (reason === 'disconnect') expect((await request(surfaceRoute, 'DELETE', { surfaceId: surface.surfaceId })).status).toBe(200);
            else if (reason === 'lease') {
                const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 10001);
                try { expect((await poll(surface)).status).toBe(409); } finally { clock.mockRestore(); }
            } else {
                current = { ...surface, view: { ...surface.view, epoch: randomUUID() } };
                expect((await poll(current)).status).toBe(200);
            }
            await outcome;
            const repeated = await request('/tavern-helper/display/commands', 'POST', input);
            expect(repeated.status).toBe(409);
            if (reason !== 'disconnect' && reason !== 'lease') expect(repeated.body.error.code).toBe(delivered ? 'unknown' : 'conflict');
            if (command) expect((await ack(surface, command, { revealed: true })).status).toBe(409);
            if (reason === 'disconnect' || reason === 'lease') current = await connect();
            expect((await poll(current)).body.commands).toEqual([]);
        } finally { timerSpy.mockRestore(); abort.abort(); }
    });

    test.each(['owner', 'account', 'selection', 'dispose'])('facade revokes delivered navigation after %s changes', async changed => {
        const surface = await connect(), account = { handle: 'display-http', directories };
        let selected = { characterId: selection.id, chatId: selection.chatId }, active = true;
        const helper = createNativeDisplayApi({ session: () => account, selection: () => selected, assertActive() { if (!active) throw Error('Owner stopped'); } });
        try {
            const pending = helper.api.nativeDisplay.revealMessage(helper.api.nativeDisplay.getSurface().handle, 0);
            const outcome = expect(pending).rejects.toMatchObject({ status: 409, code: 'unknown', retryable: false });
            const command = await nextCommand(surface);
            if (changed === 'owner') active = false;
            else if (changed === 'account') account.handle = 'replacement';
            else if (changed === 'selection') selected = { ...selected, chatId: 'Other' };
            else helper.dispose();
            expect((await ack(surface, command, { revealed: true }, { ...surface.view, epoch: randomUUID() })).status).toBe(409);
            await outcome;
            expect((await request(surfaceRoute)).body.view).toEqual(surface.view);
            expect((await poll(surface)).body.commands).toEqual([]);
        } finally { helper.dispose(); }
    });

    test('requires its selected connected account and current epoch before admission', async () => {
        const missing = createNativeDisplayApi({ session: () => ({ handle: 'display-http', directories }), selection: () => ({ characterId: selection.id, chatId: selection.chatId }), assertActive() {} });
        try {
            await expect(missing.api.nativeDisplay.revealMessage({ surfaceId: randomUUID(), epoch: randomUUID() }, 0)).rejects.toMatchObject({ status: 409 });
        } finally { missing.dispose(); }
        const surface = await connect(), input = commandBody(surface, 'revealMessage', { messageId: 0 });
        expect((await request('/tavern-helper/display/commands', 'POST', input, 'other-display-http')).status).toBe(409);
        expect((await request('/tavern-helper/display/commands', 'POST', { ...input, selection: { ...selection, id: 'other' } })).status).toBe(409);
        expect((await request('/tavern-helper/display/commands', 'POST', { ...input, epoch: randomUUID() })).status).toBe(409);
        expect((await poll(surface)).body.commands).toEqual([]);
    });

    test.each(['character', 'group-headerless'])('%s admits the last snapshot message with correct offsets but never a nonexistent upper-bound target', async kind => {
        const target = kind === 'character' ? selection : groupConversation(false);
        const headerPresent = kind === 'character';
        fs.writeFileSync(chatFile(target), [
            ...(headerPresent ? [{ chat_metadata: {} }] : []),
            ...Array.from({ length: 10000 }, (_, messageId) => ({ mes: `Message ${messageId}`, is_user: true })),
        ].map(JSON.stringify).join('\n'));
        const response = await request(target.kind === 'group' ? `/groups/${target.id}/chats/${target.chatId}/render` : `/chats/${target.chatId}/render`, 'POST', {
            ...(target.kind === 'character' ? { characterId: target.id } : {}), after: headerPresent ? 9999 : 9998, limit: 1,
        });
        expect(response.status).toBe(200);
        expect(response.body.messages).toMatchObject([{ index: headerPresent ? 10000 : 9999, mes: 'Message 9999' }]);
        const view = { epoch: randomUUID(), revision: response.body.revision, headerPresent, nodes: [{ nodeId: randomUUID(), index: headerPresent ? 10000 : 9999, messageId: 9999 }] };
        const registration = await request(surfaceRoute, 'POST', { selection: target, view });
        expect(registration.status).toBe(200);
        const surface = { surfaceId: registration.body.surfaceId, view };
        expect((await request('/tavern-helper/display/commands', 'POST', commandBody(surface, 'revealMessage', { selection: target, messageId: 9499, history: 'top' }))).status).toBe(409);
        const pending = request('/tavern-helper/display/commands', 'POST', commandBody(surface, 'revealMessage', { selection: target, messageId: 9999 }));
        const command = await nextCommand(surface);
        expect(command.messageId).toBe(9999);
        const oversized = { ...view, epoch: randomUUID(), nodes: Array.from({ length: 501 }, (_, messageId) => ({ nodeId: randomUUID(), index: messageId + (headerPresent ? 1 : 0), messageId })) };
        expect((await ack(surface, command, { revealed: true }, oversized)).status).toBe(400);
        expect((await ack(surface, command, { revealed: true })).status).toBe(200);
        expect((await pending).status).toBe(200);
        expect((await request('/tavern-helper/display/commands', 'POST', commandBody(surface, 'revealMessage', { selection: target, messageId: 10000 }))).status).toBe(409);
        expect((await poll(surface)).body.commands).toEqual([]);
    });
});

describe('native read-only character definitions', () => {
    test.each(['character', 'group'])('%s hydrates the complete literal card and confirms mounting exactly once without a modal', async kind => {
        const session = { handle: 'display-http', directories }, characterId = 'definition-member';
        const literal = '<img src=x onerror="bad()"><script>bad()</script>{{setvar::peek::changed}} {{user}}';
        const card = { spec: 'chara_card_v3', spec_version: '3.0', vendor_top: { retained: [1, literal] }, description: 'Opaque legacy field', data: {
            name: 'Definition member', description: literal, personality: 'Literal personality', scenario: 'Scenario {{char}}', first_mes: literal,
            mes_example: '<START>\n{{char}}: Example', creator_notes: literal, system_prompt: 'System', post_history_instructions: 'After history',
            alternate_greetings: ['', literal, 'Alternate 🧪'], tags: ['One', 'Two'], creator: 'Creator', character_version: 'v1',
            character_book: { name: 'Embedded', entries: [{ keys: ['key'], content: literal, enabled: true }] },
            extensions: { vendor: { nested: { untouched: literal } }, depth_prompt: { prompt: literal, depth: 2, role: 'system' } },
        } };
        await saveCharacter(session, { characterId, card });
        const target = kind === 'group' ? groupConversation() : selection, surface = await connect(target);
        const file = path.join(directories.characters, `${characterId}.png`), original = fs.readFileSync(file);
        const transcript = fs.readFileSync(chatFile(target)), settings = fs.readFileSync(path.join(root, 'settings.json'));
        const input = commandBody(surface, 'showCharacter', { selection: target, characterId });
        let completed = false;
        const pending = request('/tavern-helper/display/commands', 'POST', input).then(value => { completed = true; return value; });
        const command = await nextCommand(surface);
        expect(command).toEqual({ id: expect.any(String), action: 'showCharacter', epoch: surface.view.epoch, revision: surface.view.revision,
            characterId, character: { avatar: `${characterId}.png`, name: card.data.name, card: JSON.stringify(card) } });
        expect(JSON.parse(command.character.card)).toEqual(card);
        expect(completed).toBe(false);
        const duplicate = request('/tavern-helper/display/commands', 'POST', input), empty = await poll(surface);
        expect(empty.body.commands).toEqual([]);
        expect(empty.body).not.toHaveProperty('dialogCommandId');
        expect(completed).toBe(false);
        expect((await ack(surface, command, { shown: true })).status).toBe(200);
        const confirmed = await pending;
        expect(confirmed).toMatchObject({ status: 200, body: { commandId: command.id, view: surface.view, result: { shown: true } } });
        expect((await duplicate).body).toEqual(confirmed.body);
        expect((await request('/tavern-helper/display/commands', 'POST', input)).body).toEqual(confirmed.body);
        expect((await ack(surface, command, { shown: true })).status).toBe(200);
        expect((await request('/tavern-helper/display/commands', 'POST', { ...input, characterId: selection.id })).status).toBe(409);
        expect((await poll(surface)).body.commands).toEqual([]);
        expect(fs.readFileSync(file)).toEqual(original);
        expect(fs.readFileSync(chatFile(target))).toEqual(transcript);
        expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(settings);
    });

    test('accepts only a safe character ID, never caller-provided definitions, text or formatting', async () => {
        const surface = await connect(), valid = { characterId: selection.id }, session = { handle: 'display-http', directories };
        for (const extra of [
            {}, ...[null, false, 0, {}, [], '', ' ', '../escape', 'a..b', '/absolute', 'a/b', 'a\\b', 'a\u0000b', 'x'.repeat(257)].map(characterId => ({ characterId })),
            ...[{ text: '' }, { format: 'text' }, { html: '' }, { headerHtml: '' }, { character: { avatar: 'forged.png', name: 'Forged', card: '{}' } },
                { nodeId: surface.view.nodes[0].nodeId }, { messageId: 0 }, { focus: false }, { title: '' }, { severity: 'info' },
                { dialog: {} }, { buttons: {} }, { input: inputOptions() }, { tagImport: tagImportPreview() }, { generationType: 'normal' }, { selector: '#chat' }].map(extra => ({ ...valid, ...extra })),
        ]) expect((await request('/tavern-helper/display/commands', 'POST', commandBody(surface, 'showCharacter', extra))).status).toBe(400);
        for (const action of ['query', 'refresh', 'showToast']) {
            expect((await request('/tavern-helper/display/commands', 'POST', commandBody(surface, action, { ...valid, ...(action === 'showToast' ? { text: '', format: 'text' } : {}) }))).status).toBe(400);
        }
        let hooks = 0;
        const accessor = commandBody(surface, 'showCharacter');
        Object.defineProperty(accessor, 'characterId', { get() { hooks++; return selection.id; } });
        const coercible = { toString() { hooks++; return selection.id; }, toJSON() { hooks++; return selection.id; } };
        const proxy = new Proxy(commandBody(surface, 'showCharacter', valid), { ownKeys() { hooks++; return []; } });
        for (const input of [accessor, proxy, commandBody(surface, 'showCharacter', { characterId: coercible })]) {
            await expect(dispatchNativeDisplayCommand(session, input)).rejects.toMatchObject({ status: 400, code: 'validation' });
        }
        expect(hooks).toBe(0);
        expect((await poll(surface)).body.commands).toEqual([]);
    });

    test.each(['missing', 'invalid-image', 'invalid-json', 'array', 'null'])('%s card fails before delivery rather than inventing a definition', async kind => {
        const surface = await connect(), characterId = 'unreadable-definition', file = path.join(directories.characters, `${characterId}.png`);
        if (kind === 'invalid-image') fs.writeFileSync(file, 'not a PNG');
        else if (kind !== 'missing') fs.writeFileSync(file, writePng(fs.readFileSync(path.join(directories.characters, `${selection.id}.png`)), kind === 'invalid-json' ? '{invalid' : kind === 'array' ? '[]' : 'null', { preserveSpec: true }));
        const response = await request('/tavern-helper/display/commands', 'POST', commandBody(surface, 'showCharacter', { characterId }));
        expect(response.status).toBe(kind === 'missing' ? 404 : 422);
        expect((await poll(surface)).body.commands).toEqual([]);
    });

    test('preserves UTF-8 cards above the ordinary command cap and hard-rejects oversized cards without truncation', async () => {
        const surface = await connect(), characterId = 'large-definition', file = path.join(directories.characters, `${characterId}.png`);
        const image = fs.readFileSync(path.join(directories.characters, `${selection.id}.png`));
        const card = { name: 'Large definition', description: '🧪'.repeat(300_000), vendor: { tail: 'Complete end {{user}} <b>literal</b>' } };
        expect(Buffer.byteLength(JSON.stringify(card), 'utf8')).toBeGreaterThan(1024 * 1024);
        fs.writeFileSync(file, writePng(image, JSON.stringify(card), { preserveSpec: true }));
        const pending = request('/tavern-helper/display/commands', 'POST', commandBody(surface, 'showCharacter', { characterId })), command = await nextCommand(surface);
        expect(command.character.card).toBe(JSON.stringify(card));
        expect((await ack(surface, command, { shown: true })).status).toBe(200);
        expect((await pending).status).toBe(200);
        const oversized = { ...card, description: '🧪'.repeat(1024 * 1024) };
        expect(Buffer.byteLength(JSON.stringify(oversized), 'utf8')).toBeGreaterThan(4 * 1024 * 1024);
        fs.writeFileSync(file, writePng(image, JSON.stringify(oversized), { preserveSpec: true }));
        expect((await request('/tavern-helper/display/commands', 'POST', commandBody(surface, 'showCharacter', { characterId }))).status).toBe(413);
        expect((await poll(surface)).body.commands).toEqual([]);
    });

    test('requires exactly shown true and retains exact receipts while rejecting conflicting outcomes', async () => {
        const surface = await connect(), session = { handle: 'display-http', directories };
        let completed = false;
        const pending = request('/tavern-helper/display/commands', 'POST', commandBody(surface, 'showCharacter', { characterId: selection.id })).then(value => { completed = true; return value; });
        const command = await nextCommand(surface);
        for (const result of [null, [], {}, { shown: false }, { shown: 1 }, { shown: 'true' }, { closed: true }, { shown: true, characterId: selection.id }, { shown: true, closed: true }]) {
            expect((await ack(surface, command, result)).status).toBe(400);
        }
        let hooks = 0;
        const accessor = {};
        Object.defineProperty(accessor, 'shown', { get() { hooks++; return true; } });
        for (const result of [accessor, new Proxy({ shown: true }, { ownKeys() { hooks++; return []; } }), { shown: true, toJSON() { hooks++; return {}; } }]) {
            await expect(ackNativeDisplaySurface(session, { surfaceId: surface.surfaceId, commandId: command.id, ok: true, view: surface.view, result })).rejects.toMatchObject({ status: 400 });
        }
        expect(hooks).toBe(0);
        expect((await ack(surface, command, { shown: true }, { ...surface.view, epoch: randomUUID() })).status).toBe(409);
        expect(completed).toBe(false);
        expect((await ack(surface, command, { shown: true })).status).toBe(200);
        expect((await pending).status).toBe(200);
        expect((await ack(surface, command, { shown: true })).status).toBe(200);
        expect((await ack(surface, command, { shown: true, extra: true })).status).toBe(400);
        expect((await request(surfaceRoute + '/ack', 'POST', { surfaceId: surface.surfaceId, commandId: command.id, ok: false, view: surface.view, error: 'Conflicting failure' })).status).toBe(409);
        expect((await poll(surface)).body.commands).toEqual([]);
    });

    test.each(['owner-pending', 'owner-delivered', 'disconnect-pending', 'disconnect-delivered', 'view-pending', 'view-delivered', 'abort-pending', 'abort-delivered'])('%s revokes definitions and late receipts without redelivery', async reason => {
        const surface = await connect(), abort = new AbortController(), input = commandBody(surface, 'showCharacter', { characterId: selection.id });
        const delivered = reason.endsWith('-delivered');
        let active = true, command, current = surface;
        const pending = dispatchNativeDisplayCommand({ handle: 'display-http', directories }, input, () => { if (!active) throw Error('Owner stopped'); }, abort.signal);
        const outcome = expect(pending).rejects.toMatchObject({ status: 409, code: delivered ? 'unknown' : 'conflict', ...(delivered ? { retryable: false } : {}) });
        try {
            if (delivered) command = await nextCommand(surface);
            else await new Promise(resolve => setImmediate(resolve));
            if (reason.startsWith('owner')) { active = false; await poll(surface); }
            else if (reason.startsWith('disconnect')) expect((await request(surfaceRoute, 'DELETE', { surfaceId: surface.surfaceId })).status).toBe(200);
            else if (reason.startsWith('abort')) abort.abort();
            else {
                current = { ...surface, view: { ...surface.view, epoch: randomUUID() } };
                expect((await poll(current)).status).toBe(200);
            }
            await outcome;
            expect((await request('/tavern-helper/display/commands', 'POST', input)).status).toBe(409);
            if (command) expect((await ack(surface, command, { shown: true })).status).toBe(409);
            if (reason.startsWith('disconnect')) current = await connect();
            expect((await poll(current)).body.commands).toEqual([]);
        } finally { abort.abort(); }
    });

    test.each(['admission', 'delivery', 'receipt'])('revalidates the selected transcript at %s without presenting stale definitions', async stage => {
        const surface = await connect(), original = fs.readFileSync(chatFile()), session = { handle: 'display-http', directories };
        const input = commandBody(surface, 'showCharacter', { characterId: selection.id });
        const change = () => fs.appendFileSync(chatFile(), '\n' + JSON.stringify({ mes: 'External transcript change' }));
        if (stage === 'admission') {
            change();
            await expect(dispatchNativeDisplayCommand(session, input)).rejects.toMatchObject({ status: 409 });
        } else if (stage === 'delivery') {
            const pending = dispatchNativeDisplayCommand(session, input), outcome = expect(pending).rejects.toMatchObject({ status: 409 });
            await new Promise(resolve => setImmediate(resolve));
            change();
            expect((await poll(surface)).body.commands).toEqual([]);
            await outcome;
        } else {
            const pending = request('/tavern-helper/display/commands', 'POST', input), command = await nextCommand(surface);
            change();
            expect((await ack(surface, command, { shown: true })).status).toBe(409);
            fs.writeFileSync(chatFile(), original);
            expect((await ack(surface, command, { shown: true })).status).toBe(200);
            expect((await pending).status).toBe(200);
        }
        expect((await poll(surface)).body.commands).toEqual([]);
    });

    test.each([false, true])('uses the ordinary eight-second deadline without modal extension (delivered=%s)', async delivered => {
        const surface = await connect(), timers = [], nativeTimeout = globalThis.setTimeout;
        const timerSpy = jest.spyOn(globalThis, 'setTimeout').mockImplementation((callback, delay, ...args) => {
            const timer = nativeTimeout(callback, delay, ...args);
            if (delay === 8000) timers.push({ callback, timer });
            return timer;
        });
        const input = commandBody(surface, 'showCharacter', { characterId: selection.id });
        const pending = dispatchNativeDisplayCommand({ handle: 'display-http', directories }, input);
        const outcome = expect(pending).rejects.toMatchObject({ status: 409, code: delivered ? 'unknown' : 'conflict', ...(delivered ? { retryable: false } : {}) });
        let command;
        try {
            if (delivered) command = await nextCommand(surface);
            else await new Promise(resolve => setImmediate(resolve));
            const deadline = timers.at(-1);
            expect(deadline).toBeDefined();
            clearTimeout(deadline.timer);
            deadline.callback();
            await outcome;
            expect((await request('/tavern-helper/display/commands', 'POST', input)).status).toBe(409);
            if (command) expect((await ack(surface, command, { shown: true })).status).toBe(409);
            expect((await poll(surface)).body.commands).toEqual([]);
        } finally { timerSpy.mockRestore(); }
    });

    test('the native facade resolves only after mounting and disposal revokes a delivered definition', async () => {
        const surface = await connect();
        const helper = createNativeDisplayApi({ session: () => ({ handle: 'display-http', directories }), selection: () => ({ characterId: selection.id, chatId: selection.chatId }), assertActive() {} });
        try {
            const handle = helper.api.nativeDisplay.getSurface().handle;
            let completed = false;
            const pending = helper.api.nativeDisplay.showCharacter(handle, selection.id).then(value => { completed = true; return value; });
            const command = await nextCommand(surface);
            expect(completed).toBe(false);
            expect((await ack(surface, command, { shown: true })).status).toBe(200);
            expect(await pending).toBeUndefined();
            const retired = helper.api.nativeDisplay.showCharacter(handle, selection.id), outcome = expect(retired).rejects.toMatchObject({ code: 'unknown', retryable: false });
            const late = await nextCommand(surface);
            helper.dispose();
            await outcome;
            expect((await ack(surface, late, { shown: true })).status).toBe(409);
            expect((await poll(surface)).body.commands).toEqual([]);
        } finally { helper.dispose(); }
    });
});

describe('native trigger display handoff transport', () => {
    test('source input facade awaits an exact receipt and retains bounded managed attachment paths without transcript writes', async () => {
        const surface = await connect(), before = fs.readFileSync(chatFile(), 'utf8');
        const helper = createNativeDisplayApi({ session: () => ({ handle: 'display-http', directories }), selection: () => ({ characterId: selection.id, chatId: selection.chatId }), assertActive() {} });
        try {
            let completed = false;
            const pending = helper.api.nativeDisplay.takeSourceInput(helper.api.nativeDisplay.getSurface().handle).then(value => { completed = true; return value; });
            const command = await nextCommand(surface);
            expect(command.action).toBe('takeSourceInput'); expect(completed).toBe(false);
            const file = { url: '/user/files/captured.txt', name: 'captured.txt', size: 4, created: 1000 };
            for (const result of [{ text: '' }, { input: 'x'.repeat(65537) }, { input: '', extra: true }, { input: '', files: [{ ...file, url: '../outside.txt' }] }, { input: '', files: [{ ...file, size: 4194305 }] }, { input: '', files: [{ ...file, extra: true }] }]) expect((await ack(surface, command, result)).status).toBe(400);
            expect((await ack(surface, command, { input: '', files: [{ ...file, size: 4194304 }, file] })).status).toBe(413);
            const result = { input: '  Literal {{user}} <script>text</script>  ', files: [file] };
            expect((await ack(surface, command, result)).status).toBe(200); expect(await pending).toEqual(result);
            expect((await ack(surface, command, result)).status).toBe(200);
            expect((await ack(surface, command, { input: 'changed' })).status).toBe(409);
            expect((await poll(surface)).body.commands).toEqual([]);
            expect(fs.readFileSync(chatFile(), 'utf8')).toBe(before);
        } finally { helper.dispose(); }
    });
    test('empty group facade waits for mounting then retires acknowledged local output when its owner is disposed', async () => {
        const target = groupConversation(false), surface = await connect(target), before = fs.readFileSync(chatFile(target), 'utf8');
        const helper = createNativeDisplayApi({ session: () => ({ handle: 'display-http', directories }), selection: () => ({ groupId: target.id, chatId: target.chatId }), assertActive() {} });
        try {
            const pending = helper.api.nativeDisplay.showEmptyGroup(helper.api.nativeDisplay.getSurface().handle), command = await nextCommand(surface);
            expect(command.action).toBe('showEmptyGroup');
            for (const result of [{}, { shown: false }, { shown: true, text: '' }]) expect((await ack(surface, command, result)).status).toBe(400);
            expect((await ack(surface, command, { shown: true })).status).toBe(200); expect(await pending).toBeUndefined();
            helper.dispose();
            expect((await poll(surface)).body).toMatchObject({ commands: [], retiredCommandIds: [command.id] });
            expect(fs.readFileSync(chatFile(target), 'utf8')).toBe(before);
        } finally { helper.dispose(); }
    });
    test('new actions reject payload fields and character-only empty-group requests before delivery', async () => {
        const surface = await connect();
        expect((await request('/tavern-helper/display/commands', 'POST', commandBody(surface, 'showEmptyGroup'))).status).toBe(400);
        for (const action of ['takeSourceInput', 'showEmptyGroup']) for (const extra of [{ text: '' }, { focus: false }, { messageId: 0 }, { files: [] }]) expect((await request('/tavern-helper/display/commands', 'POST', commandBody(surface, action, extra))).status).toBe(400);
        expect((await poll(surface)).body.commands).toEqual([]);
    });
    test.each(['takeSourceInput', 'showEmptyGroup', 'togglePanels', 'showChatManager', 'renderPromptManager', 'previewPromptManager', 'addOneMessage', 'reloadWorldInfoEditor', 'setReasoningVisibility'])('disposing a delivered %s never accepts or replays a late success', async action => {
        const target = action === 'showEmptyGroup' ? groupConversation(false) : selection, surface = await connect(target);
        const helper = createNativeDisplayApi({ session: () => ({ handle: 'display-http', directories }), selection: () => ({ ...(target.kind === 'group' ? { groupId: target.id } : { characterId: target.id }), chatId: target.chatId }), assertActive() {} });
        const pending = helper.api.nativeDisplay[action](helper.api.nativeDisplay.getSurface().handle, ...(action === 'addOneMessage' ? [{ name: 'X', mes: 'test', isUser: false, isSystem: false, swipe: false, scroll: false }] : action === 'reloadWorldInfoEditor' ? [{ file: 'Forest', loadIfNotSelected: true }] : action === 'setReasoningVisibility' ? [{ mode: 'toggle', start: 0, end: 0 }] : [])), outcome = expect(pending).rejects.toMatchObject({ code: 'unknown', retryable: false });
        const command = await nextCommand(surface); helper.dispose(); await outcome;
        expect((await ack(surface, command, action === 'addOneMessage' || action === 'reloadWorldInfoEditor' || action === 'setReasoningVisibility' ? { matched: true } : action === 'takeSourceInput' ? { input: '' } : action === 'showEmptyGroup' ? { shown: true } : { applied: true })).status).toBe(409);
        const polled = (await poll(surface)).body; expect(polled.commands).toEqual([]);
        if (action === 'showEmptyGroup') expect(polled.retiredCommandIds).toContain(command.id);
    });
});
