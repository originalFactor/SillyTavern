import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import express from 'express';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from '@jest/globals';
import { router } from '../dist/src/endpoints/api-v1.js';
import { DEFAULT_USER, USER_DIRECTORY_TEMPLATE } from '../dist/src/constants.js';
import { createChat, readSettings, resolveChatPath, writeChat, writeSettings } from '../dist/src/headless/session.js';
import { saveCharacter } from '../dist/src/headless/character-management.js';
import { getTavernHelperRuntime, stopAllTavernHelperRuntimes } from '../dist/src/headless/tavern-helper-runtime.js';
import { clearNativeDisplaySurfaces } from '../dist/src/headless/tavern-helper-display-transport.js';
import { serverDirectory } from '../dist/src/server-directory.js';
import { setConfigFilePath } from '../dist/src/util.js';
import { admitBrowserExecution, readBrowserExecutionGrant, saveBrowserExecutionGrant, stopBrowserExecution } from '../dist/src/headless/tavern-helper-browser-owner.js';

const route = '/tavern-helper/runtime/quick-reply-automation';
const surfaceRoute = '/tavern-helper/display/surface';
const config = (...names) => ({ setList: names.map(set => ({ set, isVisible: false })) });
let root, directories, otherDirectories, base, server;
function account(directory) {
    const result = Object.fromEntries(Object.entries(USER_DIRECTORY_TEMPLATE).map(([key, value]) => [key, path.join(directory, value)]));
    for (const entry of Object.values(result)) fs.mkdirSync(entry, { recursive: true });
    writeSettings(result, { main_api: 'openai', oai_settings: { chat_completion_source: 'openai', openai_model: 'test' }, extension_settings: { quickReplyV2: { isEnabled: true, config: config('Work') }, tavern_helper: { script: { enabled: { global: true }, scripts: [] } } } });
    return result;
}
async function request(endpoint, method = 'GET', body, foreign = false) {
    const response = await fetch(base + endpoint, { method, headers: { 'Content-Type': 'application/json', ...(foreign ? { 'X-Test-Account': foreign === true ? 'other' : foreign } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: await response.json(), headers: response.headers };
}
function replies(values, extra = {}) {
    const value = { version: 2, name: 'Work', disableSend: false, injectInput: true, placeBeforeInput: true, ...extra,
        qrList: values.map((value, index) => ({ id: index + 1, label: 'same', isHidden: true, executeOnStartup: true, preventAutoExecute: true, ...(typeof value === 'string' ? { message: value } : value) })) };
    fs.writeFileSync(path.join(directories.quickreplies, 'Work.json'), JSON.stringify(value));
}
function variables() { return readSettings(directories).extension_settings.variables?.global ?? {}; }
async function eventually(read, accepts) {
    for (let attempt = 0; attempt < 150; attempt++) {
        const value = await read();
        if (accepts(value)) return value;
        await new Promise(resolve => setTimeout(resolve, 5));
    }
    throw Error('The startup controller did not reach the expected observable effect.');
}
async function activate(selection = {}) {
    const inspected = await request('/tavern-helper/runtime');
    const started = await request('/tavern-helper/runtime/mode', 'PUT', { mode: 'native', expectedRevision: inspected.body.revision, ...selection });
    expect(started.status).toBe(200);
    return started.body;
}
async function review() {
    const value = await request(route);
    expect(value.status).toBe(200);
    expect(value.headers.get('cache-control')).toBe('no-store');
    return value.body;
}
function authorization(plan, previousActivationId = plan.controller?.activationId ?? null) {
    return { executionId: plan.executionId, activationId: randomUUID(), previousActivationId, expectedRevision: plan.plan.revision, confirmExecution: true };
}
async function settled() {
    const value = await eventually(() => request(route + '?includePlan=false'), value => value.body.controller?.finishedAt !== undefined);
    expect(value.status).toBe(200);
    return value.body.controller;
}
async function connect() {
    const session = { handle: 'startup-owner', directories, settings: {}, extensionSettings: {}, userName: 'User', characterAvatar: '' };
    await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria' } });
    createChat(session, 'Aria', 'startup', 'Hello', 'Aria');
    await activate({ characterId: 'Aria', chatId: 'startup' });
    const rendered = await request('/chats/startup/render', 'POST', { characterId: 'Aria' });
    expect(rendered.status).toBe(200);
    const view = { epoch: randomUUID(), revision: rendered.body.revision, headerPresent: rendered.body.headerPresent,
        nodes: rendered.body.messages.filter(row => typeof row.mes === 'string').map(row => ({ nodeId: randomUUID(), index: row.index, messageId: row.index - (rendered.body.headerPresent ? 1 : 0) })) };
    const connected = await request(surfaceRoute, 'POST', { selection: { kind: 'character', id: 'Aria', chatId: 'startup' }, view });
    expect(connected.status).toBe(200);
    return { file: resolveChatPath(session, 'Aria', 'startup'), surface: { surfaceId: connected.body.surfaceId, view } };
}
async function command(surface, action) {
    const value = await eventually(() => request(surfaceRoute + '/poll', 'POST', surface), value => value.body.commands?.length);
    expect(value.status).toBe(200);
    expect(value.body.commands[0].action).toBe(action);
    return value.body.commands[0];
}
const ack = (surface, command, result) => request(surfaceRoute + '/ack', 'POST', { ...surface, commandId: command.id, ok: true, result });

beforeAll(async () => {
    process.env.SILLYTAVERN_API_V1_ENABLED = 'true';
    setConfigFilePath(path.join(serverDirectory, 'default/config.yaml'));
    const app = express();
    app.use(express.json({ limit: '2mb' }));
    app.use((req, _response, next) => {
        const foreign = req.headers['x-test-account'] === 'other';
        req.user = { profile: { ...DEFAULT_USER, handle: foreign ? 'startup-other' : req.headers['x-test-account'] === 'alias' ? 'startup-alias' : 'startup-owner' }, directories: foreign ? otherDirectories : directories };
        next();
    });
    app.use('/api/v1', router);
    server = await new Promise(resolve => { const result = app.listen(0, '127.0.0.1', () => resolve(result)); });
    base = `http://127.0.0.1:${server.address().port}/api/v1`;
});
beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-qr-startup-'));
    directories = account(path.join(root, 'owner'));
    otherDirectories = account(path.join(root, 'other'));
});
afterEach(async () => { clearNativeDisplaySurfaces(); await stopAllTavernHelperRuntimes(); fs.rmSync(root, { recursive: true, force: true }); });
afterAll(async () => { delete process.env.SILLYTAVERN_API_V1_ENABLED; await new Promise(resolve => server.close(resolve)); });

describe('explicit native Quick Reply startup lifetime', () => {
    test('imported settings, runtime startup, plan reads and general events cannot authorize execution with zero JS scripts', async () => {
        replies(['/incglobalvar startup_count']);
        expect((await review()).available).toBe(false);
        const runtime = await activate();
        expect(runtime.scripts).toEqual([]);
        const plan = await review();
        expect(plan).toMatchObject({ available: true, executionId: runtime.executionId, controller: null, plan: { enabled: true, replies: [{ message: '/incglobalvar startup_count' }] } });
        await review();
        for (const event of ['app_ready', 'app_initialized', 'startup', 'quick-reply-startup']) expect((await request('/tavern-helper/runtime/events', 'POST', { event })).status).toBe(200);
        expect(variables()).not.toHaveProperty('startup_count');
        const input = authorization(plan);
        const admitted = await request(route + '/arm', 'POST', input);
        expect(admitted.status).toBe(200);
        expect(await settled()).toMatchObject({ activationId: input.activationId, status: 'done', completed: 1, total: 1, diagnostics: [] });
        expect(variables().startup_count).toBe(1);
        expect((await request(route + '/arm', 'POST', { confirmExecution: true, expectedRevision: input.expectedRevision, previousActivationId: null, activationId: input.activationId, executionId: input.executionId })).status).toBe(200);
        expect(variables().startup_count).toBe(1);
        expect((await request(route + '/arm', 'POST', { ...input, expectedRevision: 'a'.repeat(64) })).status).toBe(409);
        expect((await request(route + '/arm', 'POST', { ...input, activationId: randomUUID() })).status).toBe(409);
        const next = authorization(await review());
        expect((await request(route + '/arm', 'POST', next)).status).toBe(200);
        expect((await settled()).activationId).toBe(next.activationId);
        expect(variables().startup_count).toBe(2);
        expect((await request(route + '/arm', 'POST', input)).status).toBe(200);
        expect(variables().startup_count).toBe(2);
    });
    test('authorizes only the inspected automatic trigger catalog, preserving WI matching and repeat events without rearming', async () => {
        const definitions = [
            ['user', 'executeOnUser'], ['ai', 'executeOnAi'], ['chat', 'executeOnChatChange'],
            ['draft', 'executeOnGroupMemberDraft'], ['newchat', 'executeOnNewChat'], ['before', 'executeBeforeGeneration'],
        ];
        replies([...definitions.map(([name, flag]) => ({ executeOnStartup: false, [flag]: true, message: `/incglobalvar ${name}` })),
            { executeOnStartup: false, automationId: 'chapter', message: '/incglobalvar wi' }]);
        await activate();
        const emit = async (event, args = []) => expect((await request('/tavern-helper/runtime/events', 'POST', { event, args })).status).toBe(200);
        await emit('user_message_rendered', [0]); expect(variables()).toEqual({});
        const plan = await review(), input = { ...authorization(plan), events: ['user', 'ai', 'chatChanged', 'groupMemberDraft', 'newChat', 'beforeGeneration', 'worldInfo'] };
        expect(plan.plan.replies).toEqual([]);
        expect((await request(route + '/arm', 'POST', input)).status).toBe(200);
        await eventually(() => request(route + '?includePlan=false'), value => value.body.controller?.status === 'listening');
        await emit('app_ready'); await emit('GENERATION_AFTER_COMMANDS', ['normal', {}, true]);
        expect(variables()).toEqual({});
        await emit('user_message_rendered', [0]); await emit('user_message_rendered', [0]);
        await emit('character_message_rendered', [0]); await emit('chat_id_changed', ['chat']);
        await emit('group_member_drafted', ['Aria']); await emit('chat_created'); await emit('group_chat_created');
        await emit('GENERATION_AFTER_COMMANDS', ['normal', {}, false]);
        await emit('world_info_activated', [[{ automationId: 'chapter' }, { automationId: 'chapter' }, { automationId: 'other' }]]);
        expect(variables()).toEqual({ user: 2, ai: 1, chat: 1, draft: 1, newchat: 2, before: 1, wi: 1 });
        expect((await request(route + '/arm', 'POST', input)).body.controller).toMatchObject({ status: 'listening', completed: 9, total: 9 });
        expect((await request(route + '/arm', 'POST', { ...input, events: ['user'] })).status).toBe(409);
        expect((await request(route + '/stop', 'POST', { executionId: input.executionId, activationId: input.activationId })).body.controller.status).toBe('cancelled');
        await emit('user_message_rendered', [0]); expect(variables().user).toBe(2);
    });

    test('runs rendered-user automation before source listeners and suppresses AI placeholder swipes', async () => {
        replies([{ executeOnStartup: false, executeOnUser: true, message: '/incglobalvar user' }, { executeOnStartup: false, executeOnAi: true, message: '/incglobalvar ai' }]);
        const settings = readSettings(directories);
        settings.extension_settings.tavern_helper.script.scripts = [{ type: 'script', id: 'observer', name: 'Observer', enabled: true,
            content: "eventOn(tavern_events.USER_MESSAGE_RENDERED, () => triggerSlash('/setglobalvar key=seen {{getglobalvar::user}}')); console.info('observing');",
            info: '', data: {}, button: { enabled: false, buttons: [] }, export_with: { data: true, button: true } }];
        writeSettings(directories, settings);
        const { file } = await connect();
        await eventually(() => request('/tavern-helper/runtime/scripts/global%3Aglobal%3Aobserver/logs'), value => value.body.logs?.some(log => log.message === 'observing'));
        const plan = await review(), input = { ...authorization(plan), events: ['user', 'ai'] };
        expect((await request(route + '/arm', 'POST', input)).status).toBe(200);
        await eventually(() => request(route + '?includePlan=false'), value => value.body.controller?.status === 'listening');
        expect((await request('/tavern-helper/runtime/events', 'POST', { event: 'user_message_rendered', args: [0] })).status).toBe(200);
        expect(variables()).toEqual({ user: 1, seen: '1' });
        const rows = fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse); rows[1].mes = '...'; writeChat(file, rows);
        expect((await request('/tavern-helper/runtime/events', 'POST', { event: 'character_message_rendered', args: [0] })).status).toBe(200);
        expect(variables()).not.toHaveProperty('ai');
    });

    test('ordinary source event listeners run synchronously when no automatic handler is approved', async () => {
        const settings = readSettings(directories);
        settings.extension_settings.tavern_helper.script.scripts = [{ type: 'script', id: 'timing', name: 'Timing', enabled: true,
            content: `
                let called = false;
                eventOn('ordinary-timing-probe', () => { called = true; });
                eventOn('ordinary-timing-probe', () => {});
                const pending = eventEmit('ordinary-timing-probe');
                const immediate = called;
                await pending;
                await triggerSlash('/setglobalvar key=immediate ' + (immediate ? 'yes' : 'no'));
            `, info: '', data: {}, button: { enabled: false, buttons: [] }, export_with: { data: true, button: true } }];
        writeSettings(directories, settings);
        const runtime = await activate();
        await eventually(() => request('/tavern-helper/runtime/scripts/global%3Aglobal%3Atiming/logs'), value => value.body.logs?.some(log => log.message?.includes('ordinary-timing-probe')) || variables().immediate !== undefined);
        expect(variables()).toEqual({ immediate: 'yes' });
        expect((await request('/tavern-helper/runtime/stop', 'POST', { executionId: runtime.executionId })).status).toBe(200);
    });

    test.each([
        ['user_message_rendered', 'executeOnUser', [0]],
        ['character_message_rendered', 'executeOnAi', [0]],
        ['chat_id_changed', 'executeOnChatChange', ['chat']],
        ['group_member_drafted', 'executeOnGroupMemberDraft', ['Aria']],
        ['chat_created', 'executeOnNewChat', []],
        ['group_chat_created', 'executeOnNewChat', []],
        ['GENERATION_AFTER_COMMANDS', 'executeBeforeGeneration', ['normal', {}, false]],
        ['world_info_activated', 'automationId', [[{ automationId: 'chapter' }]]],
    ])('keeps approved %s automation between later makeFirst and ordinary listeners', async (event, flag, args) => {
        replies([{ executeOnStartup: false, [flag]: flag === 'automationId' ? 'chapter' : true, message: '/incglobalvar automatic' }]);
        const settings = readSettings(directories);
        settings.extension_settings.tavern_helper.script.scripts = [{ type: 'script', id: 'observer', name: 'Observer', enabled: true,
            content: `
                const event = ${JSON.stringify(event)};
                const first = () => triggerSlash('/setglobalvar key=first {{getglobalvar::automatic}}');
                eventOn(event, () => triggerSlash('/setglobalvar key=ordinary {{getglobalvar::automatic}}'));
                eventMakeFirst(event, first);
                eventMakeLast(event, () => triggerSlash('/setglobalvar key=last {{getglobalvar::automatic}}'));
                eventOn('move-first-last', () => eventMakeLast(event, first));
                console.info('ordering-ready');
            `, info: '', data: {}, button: { enabled: false, buttons: [] }, export_with: { data: true, button: true } }];
        writeSettings(directories, settings);
        await activate();
        await eventually(() => request('/tavern-helper/runtime/scripts/global%3Aglobal%3Aobserver/logs'), value => value.body.logs?.some(log => log.message === 'ordering-ready'));
        const trigger = { executeOnUser: 'user', executeOnAi: 'ai', executeOnChatChange: 'chatChanged', executeOnGroupMemberDraft: 'groupMemberDraft', executeOnNewChat: 'newChat', executeBeforeGeneration: 'beforeGeneration', automationId: 'worldInfo' }[flag];
        expect((await request(route + '/arm', 'POST', { ...authorization(await review()), events: [trigger] })).status).toBe(200);
        await eventually(() => request(route + '?includePlan=false'), value => value.body.controller?.status === 'listening');
        const emit = async (event, args = []) => expect((await request('/tavern-helper/runtime/events', 'POST', { event, args })).status).toBe(200);
        await emit(event, args);
        expect(variables()).toEqual({ first: '', automatic: 1, ordinary: '1', last: '1' });
        await emit('move-first-last');
        await emit(event, args);
        expect(variables()).toEqual({ first: '2', automatic: 2, ordinary: '2', last: '2' });
    });

    test('listener moves and additions during delivery affect only later automatic-event emissions', async () => {
        replies([{ executeOnStartup: false, executeOnUser: true, message: '/incglobalvar automatic' }]);
        const settings = readSettings(directories);
        settings.extension_settings.tavern_helper.script.scripts = [{ type: 'script', id: 'observer', name: 'Observer', enabled: true,
            content: `
                const event = tavern_events.USER_MESSAGE_RENDERED;
                const moved = () => triggerSlash('/setglobalvar key=moved {{getglobalvar::automatic}}');
                eventMakeFirst(event, moved);
                eventMakeFirst(event, () => {
                    eventMakeLast(event, moved);
                    eventOn(event, () => triggerSlash('/incglobalvar added'));
                });
                console.info('snapshot-ready');
            `, info: '', data: {}, button: { enabled: false, buttons: [] }, export_with: { data: true, button: true } }];
        writeSettings(directories, settings);
        await activate();
        await eventually(() => request('/tavern-helper/runtime/scripts/global%3Aglobal%3Aobserver/logs'), value => value.body.logs?.some(log => log.message === 'snapshot-ready'));
        expect((await request(route + '/arm', 'POST', { ...authorization(await review()), events: ['user'] })).status).toBe(200);
        await eventually(() => request(route + '?includePlan=false'), value => value.body.controller?.status === 'listening');
        const emit = () => request('/tavern-helper/runtime/events', 'POST', { event: 'user_message_rendered', args: [0] });
        expect((await emit()).status).toBe(200);
        expect(variables()).toEqual({ moved: '', automatic: 1 });
        expect((await emit()).status).toBe(200);
        expect(variables()).toEqual({ moved: '2', automatic: 2, added: 1 });
    });

    test('arming does not repeat ready scripts; imported functions stay inert and native macros use the live custom chain', async () => {
        replies(['/setglobalvar key=custom_macro "{{startup_macro}}" | /incglobalvar startup_count']);
        fs.writeFileSync(path.join(directories.quickreplies, 'Library.json'), JSON.stringify({ version: 2, name: 'Library', disableSend: true,
            qrList: [{ label: 'functions', executeOnStartup: true, message: '/incglobalvar imported_top | /let callable {: /incglobalvar imported_function :}' }] }));
        const settings = readSettings(directories);
        settings.extension_settings.tavern_helper.script.scripts = [{ type: 'script', id: 'observer', name: 'Observer', enabled: true,
            content: "registerMacroLike(/\\{\\{startup_macro\\}\\}/g, () => 'custom-native'); eventOn(tavern_events.APP_READY, () => triggerSlash('/incglobalvar ready_count')); await triggerSlash('/import from=Library.functions callable'); console.info('imported');",
            info: '', data: {}, button: { enabled: false, buttons: [] }, export_with: { data: true, button: true } }];
        writeSettings(directories, settings);
        await activate();
        await eventually(() => request('/tavern-helper/runtime/scripts/global%3Aglobal%3Aobserver/logs'), value => value.body.logs?.some(log => log.message === 'imported'));
        expect(variables()).toEqual({ ready_count: 1 });
        const input = authorization(await review());
        expect((await request(route + '/arm', 'POST', input)).status).toBe(200);
        expect(await settled()).toMatchObject({ status: 'done', diagnostics: [] });
        expect(variables()).toEqual({ ready_count: 1, startup_count: 1, custom_macro: 'custom-native' });
    });

    test('active source browser ownership blocks native start and automation admissions through existing fences', async () => {
        replies(['/incglobalvar forbidden']);
        await activate();
        const input = authorization(await review());
        const session = { handle: 'startup-owner', directories };
        const grant = saveBrowserExecutionGrant(session, { expectedRevision: readBrowserExecutionGrant(session).revision, confirmExecution: true,
            plan: { bundleDigest: 'a'.repeat(64), bridgeVersion: 'browser-bridge-v1', selection: {}, scripts: [] }, capabilities: ['dom'] });
        const { owner } = admitBrowserExecution(session, { admissionId: 'source-tab', expectedGrantRevision: grant.revision, plan: grant.plan });
        try {
            expect((await request(route + '/arm', 'POST', input)).status).toBe(409);
            expect((await request('/tavern-helper/runtime/reload', 'POST', {})).status).toBe(409);
            expect(variables()).not.toHaveProperty('forbidden');
        } finally { stopBrowserExecution(session, { ownerId: owner.ownerId, executionId: owner.executionId, realmDestroyed: true }); }
    });
    test('drains non-awaited Slash work before advancing and fences its deferred continuation after stop', async () => {
        replies(['/swipe direction=left', '/setglobalvar key=after_deferred forbidden']);
        const settings = readSettings(directories);
        settings.extension_settings.tavern_helper.script.scripts = [{ type: 'script', id: 'observer', name: 'Observer', enabled: true,
            content: "eventOn('message_swiped', async () => { console.info('deferred-blocked'); await new Promise(resolve => eventOnce('release-deferred', resolve)); console.info('deferred-released'); });",
            info: '', data: {}, button: { enabled: false, buttons: [] }, export_with: { data: true, button: true } }];
        writeSettings(directories, settings);
        const session = { handle: 'startup-owner', directories, settings: {}, extensionSettings: {}, userName: 'User', characterAvatar: '' };
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria' } });
        createChat(session, 'Aria', 'deferred', 'First', 'Aria');
        const file = resolveChatPath(session, 'Aria', 'deferred');
        const initial = fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
        Object.assign(initial[1], { swipe_id: 0, swipes: ['First', 'Second'] });
        writeChat(file, initial);
        await activate({ characterId: 'Aria', chatId: 'deferred' });
        const input = authorization(await review());
        expect((await request(route + '/arm', 'POST', input)).status).toBe(200);
        const logs = '/tavern-helper/runtime/scripts/global%3Aglobal%3Aobserver/logs';
        await eventually(() => request(logs), value => value.body.logs?.some(log => log.message === 'deferred-blocked'));
        expect((await request(route + '?includePlan=false')).body.controller).toMatchObject({ status: 'running', completed: 0 });
        expect(variables()).not.toHaveProperty('after_deferred');
        expect((await request(route + '/stop', 'POST', { executionId: input.executionId, activationId: input.activationId })).status).toBe(200);
        const newer = fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
        newer[1].mes = 'External edit';
        writeChat(file, newer);
        const bytes = fs.readFileSync(file);
        expect((await request('/tavern-helper/runtime/events', 'POST', { event: 'release-deferred' })).status).toBe(200);
        await eventually(() => request(logs), value => value.body.logs?.some(log => log.message === 'deferred-released'));
        expect((await request(route + '/arm', 'POST', input)).body.controller.status).toBe('cancelled');
        expect(fs.readFileSync(file)).toEqual(bytes);
        expect(variables()).not.toHaveProperty('after_deferred');
    });

    test('runs exact repeated occurrences, continues after failure and keeps automatic scopes fresh despite source mutation', async () => {
        const settings = readSettings(directories);
        settings.extension_settings.quickReplyV2.config = config('missing', 'Work', 'Work');
        writeSettings(directories, settings);
        replies(['/delay 40 | /incglobalvar first', '/not-a-real-command', '/let private secret', '/var private', '/setglobalvar key=empty_args "{{arg::unknown}}:{{pipe}}" | /incglobalvar second']);
        await activate();
        const plan = await review();
        expect(plan.plan.replies.map(reply => [reply.linkIndex, reply.replyIndex])).toEqual([1, 2].flatMap(link => [0, 1, 2, 3, 4].map(reply => [link, reply])));
        expect((await request(route + '/arm', 'POST', authorization(plan))).status).toBe(200);
        replies(['/incglobalvar wrong_reresolution']);
        const result = await settled();
        expect(result).toMatchObject({ status: 'done', completed: 10, total: 10 });
        expect(result.diagnostics).toHaveLength(4);
        expect(variables()).toMatchObject({ first: 2, second: 2, empty_args: ':' });
        expect(variables()).not.toHaveProperty('wrong_reresolution');
    });

    test('rejects unsafe/stale review, cross-account, disabled source and old lifetime without allocating an authorization', async () => {
        replies(['/incglobalvar count']);
        await activate();
        const plan = await review(), input = authorization(plan);
        for (const change of [{ confirmExecution: false }, { previousActivationId: undefined }, { extra: true }, { activationId: 'not-uuid' }]) expect((await request(route + '/arm', 'POST', { ...input, ...change })).status).toBe(400);
        expect((await request(route + '/arm', 'POST', input, true)).status).toBe(409);
        replies(['/incglobalvar changed']);
        expect((await request(route + '/arm', 'POST', input)).status).toBe(409);
        expect((await review()).controller).toBeNull();
        const settings = readSettings(directories);
        settings.extension_settings.quickReplyV2.isEnabled = false;
        writeSettings(directories, settings);
        expect((await request(route + '/arm', 'POST', authorization(await review()))).status).toBe(409);
        expect((await request('/tavern-helper/runtime/reload', 'POST', {})).status).toBe(200);
        expect((await request(route + '/arm', 'POST', input)).status).toBe(409);
        expect(variables()).toEqual({});
        fs.writeFileSync(path.join(directories.quickreplies, 'Work.json'), '{unsafe');
        expect((await request(route)).status).toBe(422);
        const light = await request(route + '?includePlan=false');
        expect(light.status).toBe(200);
        expect(light.body).not.toHaveProperty('plan');
        expect(light.body.controller).toBeNull();
    });

    test.each(['stop', 'replace', 'restart', 'selection', 'mode'])('%s cancels delayed old work and never replays it', async action => {
        replies(['/setglobalvar key=started yes | /delay 500 | /setglobalvar key=late forbidden', '/setglobalvar key=remaining forbidden']);
        await activate();
        const input = authorization(await review());
        expect((await request(route + '/arm', 'POST', input)).status).toBe(200);
        await eventually(async () => variables(), value => value.started === 'yes');
        if (action === 'stop') {
            expect((await request(route + '/stop', 'POST', { executionId: input.executionId, activationId: randomUUID() })).status).toBe(409);
            expect((await request(route + '/stop', 'POST', { executionId: input.executionId, activationId: input.activationId })).status).toBe(200);
        } else if (action === 'replace') {
            replies(['/incglobalvar replacement']);
            const next = authorization(await review());
            expect((await request(route + '/arm', 'POST', next)).status).toBe(200);
            expect((await settled()).activationId).toBe(next.activationId);
            expect(variables().replacement).toBe(1);
        } else if (action === 'restart' || action === 'selection') {
            const selection = {};
            if (action === 'selection') {
                await saveCharacter({ handle: 'startup-owner', directories }, { characterId: 'Aria', card: { name: 'Aria' } });
                selection.characterId = 'Aria';
            }
            expect((await request('/tavern-helper/runtime/reload', 'POST', selection)).status).toBe(200);
        } else {
            const runtime = await request('/tavern-helper/runtime');
            expect((await request('/tavern-helper/runtime/mode', 'PUT', { mode: 'legacy', expectedRevision: runtime.body.revision })).status).toBe(200);
        }
        await new Promise(resolve => setTimeout(resolve, 550));
        expect(variables()).not.toHaveProperty('late');
        expect(variables()).not.toHaveProperty('remaining');
        const duplicate = await request(route + '/arm', 'POST', input);
        expect(duplicate.status).toBe(['stop', 'replace'].includes(action) ? 200 : 409);
        expect(variables()).not.toHaveProperty('late');
        if (action === 'stop') expect(duplicate.body.controller.status).toBe('cancelled');
    });

    test('plain automatic text preserves trailing space, never reads drafts, and waits for exact per-message send confirmation', async () => {
        replies(['{{incglobalvar expanded}} text']);
        const { file, surface } = await connect();
        const before = fs.readFileSync(file);
        const input = authorization(await review());
        expect((await request(route + '/arm', 'POST', input)).status).toBe(200);
        const write = await command(surface, 'writeInput');
        expect(write).toMatchObject({ text: '1 text ', focus: true });
        expect((await ack(surface, write, { written: true })).status).toBe(200);
        const send = await command(surface, 'sendInput');
        expect(send.text).toBe('1 text ');
        expect((await request(route + '?includePlan=false')).body.controller).toMatchObject({ status: 'running', completed: 0 });
        expect((await request(route + '/arm', 'POST', input)).status).toBe(200);
        expect((await request(surfaceRoute + '/poll', 'POST', { ...surface, dialogCommandId: send.id })).body.commands).toEqual([]);
        expect(fs.readFileSync(file)).toEqual(before);
        expect((await ack(surface, send, { sent: false })).status).toBe(200);
        expect(await settled()).toMatchObject({ status: 'done', completed: 1, diagnostics: [] });
        expect(variables().expanded).toBe(1);
        expect(fs.readFileSync(file)).toEqual(before);
        expect((await request(surfaceRoute + '/poll', 'POST', surface)).body.commands).toEqual([]);
    });

    test('stopping invalidates pending display confirmation and subsequent occurrences without replay', async () => {
        replies(['pending text', '/setglobalvar key=after_send forbidden']);
        const { file, surface } = await connect();
        const before = fs.readFileSync(file), input = authorization(await review());
        expect((await request(route + '/arm', 'POST', input)).status).toBe(200);
        const write = await command(surface, 'writeInput');
        expect((await ack(surface, write, { written: true })).status).toBe(200);
        const send = await command(surface, 'sendInput');
        expect((await request(route + '/stop', 'POST', { executionId: input.executionId, activationId: input.activationId })).status).toBe(200);
        expect((await ack(surface, send, { sent: true, requestId: randomUUID() })).status).toBe(409);
        expect((await request(route + '/arm', 'POST', input)).body.controller.status).toBe('cancelled');
        expect(variables()).not.toHaveProperty('after_send');
        expect(fs.readFileSync(file)).toEqual(before);
    });
});

describe('execution-bound native runtime HTTP events', () => {
    const eventRoute = '/tavern-helper/runtime/events';
    const logs = '/tavern-helper/runtime/scripts/global%3Aglobal%3Aobserver/logs';
    function observer(content) {
        const settings = readSettings(directories);
        settings.extension_settings.tavern_helper.script.scripts = [{ type: 'script', id: 'observer', name: 'Observer', enabled: true,
            content: content + "; console.info('bound-ready');", info: '', data: {}, button: { enabled: false, buttons: [] }, export_with: { data: true, button: true } }];
        writeSettings(directories, settings);
    }
    async function selected(content) {
        if (content) observer(content);
        await connect();
        if (content) await eventually(() => request(logs), value => value.body.logs?.some(log => log.message === 'bound-ready'));
        const runtime = (await request('/tavern-helper/runtime')).body;
        return { event: 'user_message_rendered', args: [0], executionId: runtime.executionId, selection: { kind: 'character', id: 'Aria', chatId: 'startup' }, eventId: randomUUID() };
    }
    test('pending and completed duplicates observe without waiting or repeating persisted effects', async () => {
        const input = await selected("eventOn(tavern_events.USER_MESSAGE_RENDERED, async () => { await triggerSlash('/incglobalvar delivered'); console.info('bound-pending'); await new Promise(resolve => eventOnce('bound-release', resolve)); await triggerSlash('/incglobalvar completed'); })");
        const pending = request(eventRoute, 'POST', input);
        try {
            await eventually(() => request(logs), value => value.body.logs?.some(log => log.message === 'bound-pending'));
            expect(variables().delivered).toBe(1);
            const duplicate = await request(eventRoute, 'POST', input);
            expect(duplicate).toMatchObject({ status: 200, body: { emitted: false, admitted: false, eventId: input.eventId, status: 'running' } });
            for (const change of [{ args: [1] }, { event: 'character_message_rendered' }]) expect((await request(eventRoute, 'POST', { ...input, ...change })).status).toBe(409);
        } finally { await request(eventRoute, 'POST', { event: 'bound-release' }); }
        expect(await pending).toMatchObject({ status: 200, body: { emitted: true, admitted: true, eventId: input.eventId, status: 'done' } });
        expect((await request(eventRoute, 'POST', input)).body).toEqual({ emitted: false, admitted: false, eventId: input.eventId, status: 'done' });
        expect(variables()).toEqual({ delivered: 1, completed: 1 });
    });
    test('canonical payloads deduplicate, malformed tuples fail, and validation never consumes an ID', async () => {
        const input = await selected();
        for (const key of ['executionId', 'selection', 'eventId']) {
            const partial = { ...input }; delete partial[key];
            expect((await request(eventRoute, 'POST', partial)).status).toBe(400);
        }
        for (const change of [{ executionId: 'not-uuid' }, { eventId: 'not-uuid' }, { selection: null }, { selection: { ...input.selection, extra: true } },
            { selection: { ...input.selection, kind: 'preset' } }, { selection: { ...input.selection, id: '../escape' } }, { selection: { ...input.selection, chatId: '' } },
            { args: ['x'.repeat(1_048_576)] }, { args: Array(65).fill(null) }]) {
            expect((await request(eventRoute, 'POST', { ...input, ...change })).status).toBe(change.args?.[0]?.length > 1_048_575 ? 413 : 400);
        }
        const first = { ...input, args: [{ a: 1, b: { x: true, y: null } }] };
        expect((await request(eventRoute, 'POST', first)).body.admitted).toBe(true);
        expect((await request(eventRoute, 'POST', { ...first, args: [{ b: { y: null, x: true }, a: 1 }] })).body).toMatchObject({ admitted: false, status: 'done' });
        expect((await request(eventRoute, 'POST', { ...first, args: [{ a: 2, b: { x: true, y: null } }] })).status).toBe(409);
        expect((await request(eventRoute, 'POST', { event: 'unbound-still-works' })).body).toEqual({ emitted: true, listeners: 0 });
    });
    test('bound delivery does not authorize automatic Quick Replies, and authorized user then AI remains ordered once', async () => {
        replies([{ executeOnStartup: false, executeOnUser: true, message: '/setglobalvar key=order U' }, { executeOnStartup: false, executeOnAi: true, message: '/setglobalvar key=order {{getglobalvar::order}}A' }]);
        const first = await selected();
        expect((await request(eventRoute, 'POST', first)).body.admitted).toBe(true);
        expect(variables()).toEqual({});
        expect((await request(route + '/arm', 'POST', { ...authorization(await review()), events: ['user', 'ai'] })).status).toBe(200);
        await eventually(() => request(route + '?includePlan=false'), value => value.body.controller?.status === 'listening');
        const user = { ...first, eventId: randomUUID() }, ai = { ...first, eventId: randomUUID(), event: 'character_message_rendered' };
        expect((await request(eventRoute, 'POST', user)).body.status).toBe('done');
        expect((await request(eventRoute, 'POST', ai)).body.status).toBe('done');
        expect(variables().order).toBe('UA');
        for (const input of [first, user, ai]) expect((await request(eventRoute, 'POST', input)).body.admitted).toBe(false);
        expect(variables().order).toBe('UA');
    });
    test('failed listener and automatic occurrences retain terminal errors instead of replaying partial effects', async () => {
        const listener = await selected("eventOn('bound-failure', async () => { await triggerSlash('/incglobalvar partial'); throw Error('bound listener failed'); })");
        listener.event = 'bound-failure';
        expect((await request(eventRoute, 'POST', listener)).status).toBe(500);
        expect((await request(eventRoute, 'POST', listener)).body).toEqual({ emitted: false, admitted: false, eventId: listener.eventId, status: 'error' });
        expect(variables().partial).toBe(1);
        replies([{ executeOnStartup: false, executeOnUser: true, message: '/incglobalvar automatic_partial | /delay Infinity' }]);
        expect((await request(route + '/arm', 'POST', { ...authorization(await review()), events: ['user'] })).status).toBe(200);
        await eventually(() => request(route + '?includePlan=false'), value => value.body.controller?.status === 'listening');
        const automatic = { ...listener, eventId: randomUUID(), event: 'user_message_rendered' };
        expect((await request(eventRoute, 'POST', automatic)).status).not.toBe(200);
        expect((await request(eventRoute, 'POST', automatic)).body).toMatchObject({ admitted: false, status: 'error' });
        expect(variables().automatic_partial).toBe(1);
    });
    test('cross-account, selection drift and replacement never retarget or reexecute an old event', async () => {
        const input = await selected("eventOn(tavern_events.USER_MESSAGE_RENDERED, () => triggerSlash('/incglobalvar delivery'))");
        for (const foreign of [true, 'alias']) expect((await request(eventRoute, 'POST', input, foreign)).status).toBe(409);
        const hidden = (await request('/tavern-helper/runtime', 'GET', undefined, 'alias')).body;
        expect(hidden).toMatchObject({ active: false, selection: {}, scripts: [], diagnostics: [] });
        expect(hidden).not.toHaveProperty('executionId');
        for (const selection of [{ ...input.selection, chatId: 'elsewhere' }, { ...input.selection, id: 'Other' }, { ...input.selection, kind: 'group' }]) expect((await request(eventRoute, 'POST', { ...input, selection })).status).toBe(409);
        expect(variables()).toEqual({});
        expect((await request(eventRoute, 'POST', input)).body.status).toBe('done');
        const replaced = await request('/tavern-helper/runtime/reload', 'POST', {});
        expect(replaced.status).toBe(200);
        expect(replaced.body.executionId).not.toBe(input.executionId);
        expect((await request(eventRoute, 'POST', input)).status).toBe(409);
        expect(variables().delivery).toBe(1);
    });
    test('a runtime replacement cancels pending delivery before later source listeners can write', async () => {
        const input = await selected("eventOn(tavern_events.USER_MESSAGE_RENDERED, async () => { console.info('bound-pending'); await new Promise(resolve => setTimeout(resolve, 150)); }); eventOn(tavern_events.USER_MESSAGE_RENDERED, () => triggerSlash('/incglobalvar forbidden'))");
        const pending = request(eventRoute, 'POST', input);
        await eventually(() => request(logs), value => value.body.logs?.some(log => log.message === 'bound-pending'));
        expect((await request('/tavern-helper/runtime/reload', 'POST', {})).status).toBe(200);
        expect((await pending).status).toBe(409);
        expect((await request(eventRoute, 'POST', input)).status).toBe(409);
        expect(variables()).not.toHaveProperty('forbidden');
    });
    test('group identity is exact even when two groups share one headerless chat', async () => {
        replies([{ executeOnStartup: false, executeOnAi: true, message: '/incglobalvar group_ai' }]);
        writeChat(path.join(directories.groupChats, 'shared.jsonl'), [{ name: 'Former member', mes: 'Visible headerless row', is_user: false }]);
        for (const id of ['first', 'second']) fs.writeFileSync(path.join(directories.groups, id + '.json'), JSON.stringify({ name: id, members: [], chats: ['shared'], chat_id: 'shared' }));
        const runtime = await activate({ groupId: 'first', chatId: 'shared' });
        const input = { executionId: runtime.executionId, selection: { kind: 'group', id: 'first', chatId: 'shared' }, eventId: randomUUID(), event: 'character_message_rendered', args: [0] };
        expect((await request(eventRoute, 'POST', { ...input, selection: { ...input.selection, id: 'second' } })).status).toBe(409);
        expect((await request(route + '/arm', 'POST', { ...authorization(await review()), events: ['ai'] })).status).toBe(200);
        await eventually(() => request(route + '?includePlan=false'), value => value.body.controller?.status === 'listening');
        expect((await request(eventRoute, 'POST', input)).body.status).toBe('done');
        expect(variables().group_ai).toBe(1);
        expect((await request('/tavern-helper/runtime/reload', 'POST', { groupId: 'second', chatId: 'shared' })).status).toBe(200);
        expect((await request(eventRoute, 'POST', input)).status).toBe(409);
        expect(variables().group_ai).toBe(1);
    });
    test.each([false, true])('idle group before-generation skips automation without hiding source events (memberPresent=%s)', async memberPresent => {
        replies([{ executeOnStartup: false, executeBeforeGeneration: true, message: '/incglobalvar automatic_before' }]);
        const session = { handle: 'startup-owner', directories };
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria' } });
        observer("eventOn(tavern_events.GENERATION_AFTER_COMMANDS, () => triggerSlash('/incglobalvar observed_before'))");
        writeChat(path.join(directories.groupChats, 'idle.jsonl'), [{ name: 'Aria', mes: 'Stored group speaker', is_user: false }]);
        fs.writeFileSync(path.join(directories.groups, 'idle.json'), JSON.stringify({ name: 'Idle', members: memberPresent ? ['Aria.png'] : [], chats: ['idle'], chat_id: 'idle' }));
        const runtime = await activate({ groupId: 'idle', chatId: 'idle' });
        await eventually(() => request(logs), value => value.body.logs?.some(log => log.message === 'bound-ready'));
        expect((await request(route + '/arm', 'POST', { ...authorization(await review()), events: ['beforeGeneration'] })).status).toBe(200);
        await eventually(() => request(route + '?includePlan=false'), value => value.body.controller?.status === 'listening');
        const input = { executionId: runtime.executionId, selection: { kind: 'group', id: 'idle', chatId: 'idle' }, event: 'GENERATION_AFTER_COMMANDS', args: ['quiet', {}, false] };
        for (const args of [input.args, ['quiet', { automatic_trigger: false, force_chid: 0 }, false], ['normal', {}, true]]) {
            expect((await request(eventRoute, 'POST', { ...input, args, eventId: randomUUID() })).body.status).toBe('done');
        }
        expect((await request(eventRoute, 'POST', { event: input.event, args: input.args })).status).toBe(200);
        expect(variables()).toEqual({ observed_before: 4 });
        expect((await request(route + '?includePlan=false')).body.controller).toMatchObject({ status: 'listening', completed: 0, total: 0 });
        createChat(session, 'Aria', 'character', 'Hello', 'Aria');
        expect((await request('/tavern-helper/runtime/reload', 'POST', { characterId: 'Aria', chatId: 'character' })).status).toBe(200);
        expect((await request(route + '/arm', 'POST', { ...authorization(await review()), events: ['beforeGeneration'] })).status).toBe(200);
        await eventually(() => request(route + '?includePlan=false'), value => value.body.controller?.status === 'listening');
        expect((await request(eventRoute, 'POST', { event: input.event, args: input.args })).status).toBe(200);
        expect(variables().automatic_before).toBe(1);
        expect((await request(eventRoute, 'POST', { ...input, eventId: randomUUID() })).status).toBe(409);
        expect(variables().automatic_before).toBe(1);
    });
    test('4096 retained event IDs reject exhaustion without eviction and reset only on runtime replacement', async () => {
        const input = await selected();
        input.event = 'cheap-no-listener';
        expect((await request(eventRoute, 'POST', input)).body.admitted).toBe(true);
        const session = { handle: 'startup-owner', directories, settings: {}, extensionSettings: {}, userName: 'User', characterAvatar: '' };
        // Exercise the full admission state without repeating thousands of filesystem-backed lifetime checks.
        const retained = getTavernHelperRuntime(session).boundEvents;
        const completed = retained.get(input.eventId);
        for (let index = 1; index < 4096; index++) retained.set(randomUUID(), { ...completed });
        const overflow = { ...input, eventId: randomUUID() };
        expect((await request(eventRoute, 'POST', overflow)).status).toBe(409);
        expect((await request(eventRoute, 'POST', input)).body).toMatchObject({ admitted: false, status: 'done' });
        expect((await request(eventRoute, 'POST', { ...input, args: [1] })).status).toBe(409);
        const replaced = await request('/tavern-helper/runtime/reload', 'POST', {});
        expect((await request(eventRoute, 'POST', overflow)).status).toBe(409);
        expect((await request(eventRoute, 'POST', { ...overflow, executionId: replaced.body.executionId })).body.admitted).toBe(true);
    });
});
