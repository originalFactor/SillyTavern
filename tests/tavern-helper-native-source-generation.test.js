import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import express from 'express';
import { afterEach, beforeAll, beforeEach, expect, jest, test } from '@jest/globals';
import { createNativeSourceGeneration } from '../dist/src/headless/tavern-helper-native-source-generation.js';
import { acknowledgeGeneration, assertCharacterIdle, cancel, clearGenerations, createGeneration, fail, getGeneration, isTerminal, listGenerations } from '../dist/src/headless/generation-store.js';
import { createSession, readSettings, writeChat, readChat, writeSettings } from '../dist/src/headless/session.js';
import { readCharacterChatSnapshot } from '../dist/src/headless/chat-snapshot.js';
import { journalEntries } from '../dist/src/headless/generation-journal.js';
import { registerNativeDisplaySurface, pollNativeDisplaySurface, ackNativeDisplaySurface, clearNativeDisplaySurfaces } from '../dist/src/headless/tavern-helper-display-transport.js';
import { setConfigFilePath } from '../dist/src/util.js';
import { serverDirectory } from '../dist/src/server-directory.js';
import { USER_DIRECTORY_TEMPLATE } from '../dist/src/constants.js';
import { write as writePng } from '../dist/src/character-card-parser.js';
import { readTavernHelperRuntimeMode, setTavernHelperRuntimeMode, emitTavernHelperRuntimeEvent, stopAllTavernHelperRuntimes } from '../dist/src/headless/tavern-helper-runtime.js';
import { NativeHelperSlash } from '../dist/src/headless/tavern-helper-slash.js';
import { createNativeVariableApi } from '../dist/src/headless/tavern-helper-variables.js';
import { createNativeResourceApi } from '../dist/src/headless/tavern-helper-resource-api.js';
import { router } from '../dist/src/endpoints/api-v1.js';

let root, directories, request, server, host, bridge, events, calls, bodies, route, surface, commands, active, selected, driving, driveJob, driveError, onCommand, dialogChoice, inputHandoff;
const initial = [{ chat_metadata: {} }, { name: 'Aria', is_user: false, mes: 'Historical greeting' }];
let rejectNextDisplayAck = false;
const originalEnv = { ...process.env };
const selectedCharacter = { characterId: 'Aria', chatId: 'Chat' };
function deferred() { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; }
async function waitUntil(check, label) {
    for (let attempt = 0; attempt < 1000; attempt++) { if (check()) return; await new Promise(resolve => setTimeout(resolve, 2)); }
    throw Error(`Expected native source lifecycle: ${label}`);
}
beforeAll(() => setConfigFilePath(path.join(serverDirectory, 'default/config.yaml')));
beforeEach(async () => {
    process.env.SILLYTAVERN_API_V1_HEADLESSPLUGINS = 'true';
    process.env.SILLYTAVERN_API_V1_ENABLED = 'true';
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-native-source-generation-'));
    directories = Object.fromEntries(Object.entries(USER_DIRECTORY_TEMPLATE).map(([key, value]) => [key, path.join(root, value)]));
    for (const directory of Object.values(directories)) fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(path.join(directories.characters, 'Aria.png'), writePng(fs.readFileSync(path.join(serverDirectory, 'default/content/default_Seraphina.png')), JSON.stringify({ name: 'Aria', description: 'Source character description' })));
    fs.mkdirSync(path.join(directories.chats, 'Aria'), { recursive: true });
    writeChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'), initial);
    calls = 0; bodies = []; events = []; commands = []; active = true; selected = { ...selectedCharacter }; driving = false; driveJob = undefined; driveError = undefined; onCommand = undefined;
    rejectNextDisplayAck = false;
    dialogChoice = 1; inputHandoff = { input: '' };
    route = (_req, res) => res.json({ choices: [{ index: 0, message: { content: 'Aria: Complete sentence. unfinished', reasoning_content: 'Private thought' }, finish_reason: 'stop' }] });
    const app = express(); app.use(express.json());
    app.post('/v1/chat/completions', (req, res) => { calls++; bodies.push(req.body); route(req, res); });
    app.use('/api/v1', (req, _res, next) => { req.user = request.user; next(); }, router);
    server = await new Promise(resolve => { const value = app.listen(0, '127.0.0.1', () => resolve(value)); });
    request = { user: { directories, profile: { handle: 'native-source-owner' } }, headers: {} };
    const { SECRET_KEYS, writeSecret } = await import('../dist/src/endpoints/secrets.js');
    writeSecret({ root }, SECRET_KEYS.CUSTOM, 'native-source-test-secret');
    writeSettings(directories, { main_api: 'openai', oai_settings: { stream_openai: false, show_thoughts: true, chat_completion_source: 'custom', custom_url: `http://127.0.0.1:${server.address().port}/v1`, custom_model: 'gpt-4' }, power_user: { trim_spaces: true, trim_sentences: false } });
    host = {
        session: () => createSession(request), selection: () => ({ ...selected }),
        assertActive() { if (!active) throw Error('Owner retired'); },
        async emit(event, args) { events.push({ event, args }); },
        applyMacroLike: text => text, diagnostic() {},
    };
    bridge = createNativeSourceGeneration(host, request);
});
afterEach(async () => {
    bridge.dispose(); active = false; driving = false;
    try {
        await stopAllTavernHelperRuntimes();
        const owned = journalEntries(directories).map(entry => getGeneration(entry.requestId, 'native-source-owner', directories));
        for (const record of owned) if (!isTerminal(record.status)) cancel(record);
        if (driveJob) await driveJob;
        clearNativeDisplaySurfaces();
        await waitUntil(() => owned.every(record => !record.workerActive && record.drained), 'all native generation workers drained before fixture removal');
        if (driveError) throw driveError;
    } finally {
        server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
        clearGenerations();
        fs.rmSync(root, { recursive: true, force: true }); process.env = { ...originalEnv };
    }
});
async function connectDisplay({ autoPublishMetadata = false, throughHttp = false, mountRows = false } = {}) {
    const session = createSession(request), snapshot = selected.groupId ? (await import('../dist/src/headless/group-management.js')).readGroupConversation(session, selected.groupId, selected.chatId).snapshot : readCharacterChatSnapshot(session, 'Aria', 'Chat');
    const view = { epoch: randomUUID(), revision: snapshot.revision, headerPresent: snapshot.headerPresent, nodes: [] };
    const registered = throughHttp ? await http('/tavern-helper/display/surface', { selection: { kind: selected.groupId ? 'group' : 'character', id: selected.groupId ?? 'Aria', chatId: selected.chatId }, view }) : await registerNativeDisplaySurface(session, { selection: { kind: selected.groupId ? 'group' : 'character', id: selected.groupId ?? 'Aria', chatId: selected.chatId }, view });
    surface = { surfaceId: registered.surfaceId, view };
    let displayedCount = snapshot.messages.length;
    driving = true;
    driveJob = (async () => {
        while (driving) {
            // Quiet-only observations may publish metadata without a requested refresh.
            const current = selected.groupId ? (await import('../dist/src/headless/group-management.js')).readGroupConversation(session, selected.groupId, selected.chatId).snapshot : readCharacterChatSnapshot(session, 'Aria', 'Chat');
            if (autoPublishMetadata && current.revision !== surface.view.revision && current.messages.length === displayedCount) surface.view = { ...surface.view, epoch: randomUUID(), revision: current.revision, headerPresent: current.headerPresent };
            const delivery = throughHttp ? await http('/tavern-helper/display/surface/poll', surface) : await pollNativeDisplaySurface(session, surface);
            for (const command of delivery.commands) {
                commands.push(command);
                const ok = onCommand ? await onCommand(command) : true;
                if (ok && command.action === 'refresh') {
                    // HTTP polling yields to the generation worker. Read the rows
                    // actually rendered now, not the snapshot from before poll.
                    const rendered = selected.groupId ? (await import('../dist/src/headless/group-management.js')).readGroupConversation(session, selected.groupId, selected.chatId).snapshot : readCharacterChatSnapshot(session, 'Aria', 'Chat');
                    displayedCount = rendered.messages.length;
                    surface.view = { ...surface.view, epoch: randomUUID(), revision: rendered.revision, headerPresent: rendered.headerPresent };
                    if (mountRows) surface.view.nodes = rendered.messages.map((_, messageId) => ({ nodeId: randomUUID(), index: messageId + Number(rendered.headerPresent), messageId }));
                }
                const result = command.action === 'readInput' ? { text: inputHandoff.input } : command.action === 'showDialog' ? { choice: dialogChoice, closed: true } : command.action === 'takeSourceInput' ? inputHandoff : command.action === 'showToast' || command.action === 'showEmptyGroup' ? { shown: true } : command.action === 'refresh' ? { refreshed: true } : { written: true };
                const acknowledgement = Promise.resolve().then(() => {
                    const body = { ...surface, commandId: command.id, ok, ...(ok ? { result } : { error: 'The display operation was not acknowledged.' }) };
                    return throughHttp ? http('/tavern-helper/display/surface/ack', body) : ackNativeDisplaySurface(session, body);
                });
                if (!active || rejectNextDisplayAck) {
                    rejectNextDisplayAck = false;
                    if (throughHttp) await expect(acknowledgement).rejects.toThrow(/HTTP 409/);
                    else await expect(acknowledgement).rejects.toMatchObject({ code: 'conflict' });
                }
                else await acknowledgement;
            }
            await new Promise(resolve => setTimeout(resolve, 1));
        }
    })().catch(error => {
        driveError = error;
        driving = false;
        // A failed client must disconnect rather than strand an awaited receipt.
        clearNativeDisplaySurfaces();
        bridge.dispose();
    });
}
function run(command, args = {}, value = 'Question', controller = new AbortController()) { return bridge.run(command, args, value, controller.signal); }
function records() { return listGenerations('native-source-owner', directories, { characterId: selected.groupId ?? selected.characterId, chatId: selected.chatId, targetKind: selected.groupId ? 'group' : 'character', limit: 100 }).generations; }

test('quiet uses history/source events while raw has only source raw rows and no Helper events', async () => {
    await connectDisplay();
    expect(await run('gen', { trim: 'true', name: 'Aria.png', length: '23', stop: '["HALT"]' }, 'Quiet question')).toBe('Complete sentence.');
    expect(bodies[0].messages.map(row => row.content).join('\n')).toContain('Historical greeting');
    expect(bodies[0].messages.map(row => row.content).join('\n')).toContain('Quiet question');
    expect(bodies[0].max_tokens).toBe(23); expect(bodies[0].stop).toContain('HALT');
    expect(events.map(row => row.event)).toEqual(expect.arrayContaining(['generation_started', 'GENERATION_AFTER_COMMANDS', 'chat_completion_prompt_ready', 'generate_after_data', 'chat_completion_settings_ready']));
    expect(events.some(row => row.event.startsWith('js_'))).toBe(false);
    events.length = 0;
    expect(await run('genraw', { system: 'Raw system', prefill: 'Raw prefill', trim: 'false' }, ' Raw question ')).toBe('Complete sentence. unfinished');
    expect(bodies[1].messages).toEqual([{ role: 'system', content: 'Raw system' }, { role: 'user', content: 'Raw question' }, { role: 'assistant', content: 'Raw prefill' }]);
    expect(bodies[1].stop ?? []).not.toContain('HALT');
    expect(events.map(row => row.event)).toEqual(['chat_completion_prompt_ready', 'chat_completion_settings_ready']);
    expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(initial);
    expect(records()).toHaveLength(2); expect(records().every(record => record.status === 'done' && !record.committed)).toBe(true);
    const locks = commands.filter(command => command.action === 'setSendButtonsEnabled');
    expect(locks).toEqual(expect.arrayContaining([expect.objectContaining({ enabled: false, generationId: expect.any(String) }), expect.objectContaining({ enabled: true })]));
});

test('source raw prefill macros precede prompt and system in the bounded worker', async () => {
    await connectDisplay();
    await run('genraw', { system: '{{getglobalvar::order}}', prefill: '{{setglobalvar::order::prefill}}prefix' }, '{{getglobalvar::order}}{{setglobalvar::order::prompt}}');
    expect(bodies[0].messages).toEqual([{ role: 'system', content: 'prompt' }, { role: 'user', content: 'prefill' }, { role: 'assistant', content: 'prefix' }]);
    expect(readSettings(directories).extension_settings.variables.global.order).toBe('prompt');
});

test('empty raw returns before reading the owner, clearing input, locks or admission', async () => {
    const sessionRead = jest.spyOn(host, 'session');
    bridge.dispose();
    await expect(run('genraw', { lock: 'true', stop: '[42]' }, '')).resolves.toBe('');
    expect(sessionRead).not.toHaveBeenCalled(); expect(commands).toEqual([]); expect(calls).toBe(0); expect(events).toEqual([]);
});

test('abort disposes only its owning generation, removes its listener, and never replays', async () => {
    await connectDisplay();
    const entered = deferred();
    route = (_req, res) => { res.on('close', () => {}); entered.resolve(); };
    const controller = new AbortController(), remove = jest.spyOn(controller.signal, 'removeEventListener');
    const pending = run('genraw', { lock: 'true', stop: '["FIRST"]' }, 'First', controller);
    void pending.catch(() => {});
    await entered.promise; controller.abort('stop exactly first');
    await expect(pending).rejects.toThrow(/stop|cancel|retir/i);
    expect(calls).toBe(1); expect(remove).toHaveBeenCalledWith('abort', expect.any(Function));
    route = (_req, res) => res.json({ choices: [{ message: { content: 'Second.' }, finish_reason: 'stop' }] });
    await expect(run('genraw', {}, 'Blocked until inspected')).rejects.toThrow('unresolved generation');
    expect(calls).toBe(1);
    const cancelled = getGeneration(records()[0].requestId, 'native-source-owner', directories);
    expect(cancelled).toMatchObject({ status: 'cancelled', cancelOutcome: 'unknown', acknowledged: false });
    acknowledgeGeneration(cancelled, cancelled.seq);
    await expect(run('genraw', {}, 'Second')).resolves.toBe('Second.');
    controller.abort(); expect(calls).toBe(2); expect(bodies[1].stop ?? []).not.toContain('FIRST');
    expect(records().filter(record => record.status === 'done')).toHaveLength(1);
});

test('owner retirement during awaited prompt hook prevents dispatch and input replay', async () => {
    await connectDisplay();
    const entered = deferred(), release = deferred();
    host.emit = async event => { if (event === 'chat_completion_prompt_ready') { entered.resolve(); await release.promise; } };
    const pending = run('genraw'); void pending.catch(() => {});
    await entered.promise; bridge.dispose(); release.resolve();
    await expect(pending).rejects.toThrow(/stop|cancel|retir/i);
    expect(calls).toBe(0); expect(commands.filter(command => command.action === 'writeInput')).toHaveLength(1);
});

test('native runtime constructs the private source adapter and executes raw without Helper generation events', async () => {
    await connectDisplay();
    const settings = readSettings(directories);
    settings.extension_settings.tavern_helper = { script: { enabled: { global: true }, scripts: [{ type: 'script', id: 'source-runtime', name: 'Source runtime', enabled: true, data: {}, content: `eventOn('source-runtime', async () => { const result = await triggerSlash('/genraw system="Only source" Question'); replaceVariables({result}, {type:'script'}); });` }] } };
    writeSettings(directories, settings);
    const session = createSession(request), mode = readTavernHelperRuntimeMode(session);
    await setTavernHelperRuntimeMode(session, { mode: 'native', expectedRevision: mode.revision, ...selected }, request);
    await emitTavernHelperRuntimeEvent(session, 'source-runtime');
    expect(readSettings(directories).extension_settings.tavern_helper.script.scripts[0].data.result).toBe('Complete sentence. unfinished');
    expect(bodies[0].messages).toEqual([{ role: 'system', content: 'Only source' }, { role: 'user', content: 'Question' }]);
    expect(calls).toBe(1);
});

test('native runtime routes actual Helper triggerSlash through durable ordinary generation without Helper generation events', async () => {
    await connectDisplay(); const settings = readSettings(directories);
    settings.extension_settings.tavern_helper = { script: { enabled: { global: true }, scripts: [{ type: 'script', id: 'trigger-runtime', name: 'Trigger runtime', enabled: true, data: {}, content: `eventOn('trigger-runtime', async () => { const result = await triggerSlash('/trigger await=true'); replaceVariables({result, completed:true}, {type:'script'}); });` }] } };
    writeSettings(directories, settings); const session = createSession(request), mode = readTavernHelperRuntimeMode(session);
    await setTavernHelperRuntimeMode(session, { mode: 'native', expectedRevision: mode.revision, ...selected }, request);
    await emitTavernHelperRuntimeEvent(session, 'trigger-runtime');
    expect(readSettings(directories).extension_settings.tavern_helper.script.scripts[0].data).toMatchObject({ result: '', completed: true });
    expect(calls).toBe(1); expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl')).at(-1)).toMatchObject({ is_user: false, mes: 'Complete sentence. unfinished' });
    expect(records()).toEqual([expect.objectContaining({ status: 'done', committed: true, type: 'normal' })]);
    expect(commands.find(row => row.action === 'showDialog')).toMatchObject({ dialog: { header: 'Native /trigger generation' } });
});

test('zero-member native group quiet rejects before source events or generation admission', async () => {
    fs.writeFileSync(path.join(directories.groups, 'empty.json'), JSON.stringify({ name: 'Empty', members: [], disabled_members: [], chat_id: 'shared', chats: ['shared'] }));
    writeChat(path.join(directories.groupChats, 'shared.jsonl'), []);
    selected = { groupId: 'empty', chatId: 'shared' };
    const session = createSession(request);
    const { readGroupChatSnapshot } = await import('../dist/src/headless/group-management.js');
    const snapshot = await readGroupChatSnapshot(session, 'empty', 'shared');
    await registerNativeDisplaySurface(session, { selection: { kind: 'group', id: 'empty', chatId: 'shared' }, view: { epoch: randomUUID(), revision: snapshot.revision, headerPresent: snapshot.headerPresent, nodes: [] } });
    await expect(run('gen')).rejects.toMatchObject({ code: 'unsupported' });
    expect(events).toEqual([]); expect(calls).toBe(0); expect(records()).toEqual([]);
});

test('active-member group quiet keeps the idle group journal identity and drafts the actual member', async () => {
    fs.writeFileSync(path.join(directories.groups, 'team.json'), JSON.stringify({ name: 'Team', members: ['Aria.png'], disabled_members: [], chat_id: 'shared', chats: ['shared'], activation_strategy: 1, generation_mode: 1 }));
    writeChat(path.join(directories.groupChats, 'shared.jsonl'), [{ name: 'Aria', is_user: false, mes: 'Group greeting', original_avatar: 'Aria.png' }]);
    selected = { groupId: 'team', chatId: 'shared' };
    await connectDisplay();
    await expect(run('gen', { trim: 'true' }, 'Group question')).resolves.toBe('Complete sentence.');
    expect(events.map(row => row.event)).toEqual(expect.arrayContaining(['group_wrapper_started', 'group_member_drafted', 'group_wrapper_finished']));
    expect(bodies[0].messages.map(row => row.content).join('\n')).toContain('Group greeting');
    expect(records()).toEqual([expect.objectContaining({ targetKind: 'group', characterId: 'team', chatId: 'shared', status: 'done', committed: false })]);
    expect(commands).toEqual(expect.arrayContaining([expect.objectContaining({ action: 'setSendButtonsEnabled', enabled: false, generationId: records()[0].requestId })]));
});

test('quiet local macro publication advances the real view epoch without losing its owned controls', async () => {
    await connectDisplay({ autoPublishMetadata: true });
    const originalEpoch = surface.view.epoch;
    await expect(run('gen', { lock: 'true', trim: 'true' }, '{{setvar::published::yes}}Question')).resolves.toBe('Complete sentence.');
    expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))[0].chat_metadata.variables.published).toBe('yes');
    expect(surface.view.epoch).not.toBe(originalEpoch);
    expect(commands).toEqual(expect.arrayContaining([expect.objectContaining({ action: 'setSendButtonsEnabled', epoch: surface.view.epoch })]));
    expect(calls).toBe(1);
});

test.each(['gen', 'genraw'])('%s reports a redacted definite provider rejection once and returns an empty pipe', async command => {
    await connectDisplay();
    route = (_req, res) => res.status(429).json({ error: { message: '<img src=x onerror=alert(1)> native-source-test-secret' } });
    await expect(run(command, { lock: 'true' })).resolves.toBe('');
    expect(calls).toBe(1);
    const outcomes = records();
    expect(outcomes).toEqual([expect.objectContaining({ status: 'error', committed: false, drained: true })]);
    expect(getGeneration(outcomes[0].requestId, 'native-source-owner', directories)).toMatchObject({ error: { code: 'provider' } });
    const notifications = commands.filter(value => value.action === 'showToast');
    expect(notifications).toEqual([expect.objectContaining({ format: 'text', title: 'API Error', severity: 'error', text: expect.stringContaining('HTTP 429') })]);
    expect(notifications[0].text).toContain('<img src=x onerror=alert(1)>');
    expect(notifications[0].text).not.toContain('native-source-test-secret');
    expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(initial);
});

test.each(['gen', 'genraw'])('%s keeps malformed provider output unknown without an error fallback or replay', async command => {
    await connectDisplay();
    route = (_req, res) => res.type('application/json').send('{incomplete');
    await expect(run(command)).rejects.toMatchObject({ code: 'unknown' });
    expect(records()).toEqual([expect.objectContaining({ status: 'unknown', acknowledged: false })]);
    expect(commands.filter(value => value.action === 'showToast')).toEqual([]);
    expect(calls).toBe(1);
});

test('owner loss after provider rejection cannot mount a notification or continue the pipe', async () => {
    await connectDisplay();
    route = (_req, res) => { active = false; res.status(403).json({ error: 'Rejected' }); };
    await expect(run('genraw')).rejects.toThrow(/owner|cancel|retir/i);
    expect(commands.filter(value => value.action === 'showToast')).toEqual([]);
    expect(calls).toBe(1);
});

test('a rejected notification receipt blocks the empty pipe without replaying the provider', async () => {
    await connectDisplay();
    route = (_req, res) => res.status(429).json({ error: 'Rejected' });
    onCommand = command => command.action !== 'showToast';
    await expect(run('genraw')).rejects.toMatchObject({ code: 'unknown' });
    expect(calls).toBe(1);
    expect(commands.filter(value => value.action === 'showToast')).toHaveLength(1);
    expect(records()).toEqual([expect.objectContaining({ status: 'error', committed: false })]);
    expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(initial);
});

test('owner retirement while mounting the provider notification blocks the empty pipe', async () => {
    await connectDisplay();
    route = (_req, res) => res.status(429).json({ error: 'Rejected' });
    onCommand = command => { if (command.action === 'showToast') active = false; return true; };
    await expect(run('genraw')).rejects.toMatchObject({ code: 'unknown' });
    expect(calls).toBe(1);
    expect(commands.filter(value => value.action === 'showToast')).toHaveLength(1);
    expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(initial);
});

function systemSlash() {
    const session = createSession(request);
    const owned = { ...host, session: () => session };
    const unavailable = () => { throw Error('Script variable scopes are not part of this Slash fixture'); };
    const variables = createNativeVariableApi({ ...owned, script: unavailable, persistScript: unavailable, scope: unavailable });
    return new NativeHelperSlash('system-source', owned, { ...createNativeResourceApi(owned), getVariables: variables.get, replaceVariables: variables.replace, substitudeMacros: text => text.replaceAll('{{char}}', 'Aria') }, text => text, { sourceGeneration: bridge });
}

test.each([false, true])('autobg journals one quiet choice without consuming the composer or leaking custom titles (locked=%s)', async locked => {
    const file = path.join(directories.chats, 'Aria', 'Chat.jsonl');
    const rows = readChat(file);
    rows[0].chat_metadata = { ...rows[0].chat_metadata, chat_backgrounds: ['/user/images/Private.jpg'], ...(locked ? { custom_background: 'old' } : {}) };
    writeChat(file, rows);
    for (const name of ['Forest.jpg', 'Bay Sunset.png']) fs.writeFileSync(path.join(directories.backgrounds, name), '');
    route = (_req, res) => res.json({ choices: [{ index: 0, message: { content: 'Bay Sunset' }, finish_reason: 'stop' }] });
    await connectDisplay();
    const slash = systemSlash();
    try {
        expect(await slash.trigger('/bgauto')).toBe('');
        expect(calls).toBe(1);
        const text = bodies[0].messages.map(row => row.content).join('\n');
        expect(text).toContain('Historical greeting');
        expect(text).toContain('- Bay Sunset\n- Forest');
        expect(text).not.toContain('Private');
        expect(commands.some(command => ['writeInput', 'takeSourceInput'].includes(command.action))).toBe(false);
        expect(records()).toEqual([expect.objectContaining({ status: 'done', committed: false })]);
        if (locked) rows[0].chat_metadata.custom_background = 'url("backgrounds/Bay%20Sunset.png")';
        expect(readChat(file)).toEqual(rows);
        expect(readSettings(directories).background?.name).toBe(locked ? undefined : 'Bay Sunset.png');
    } finally { slash.dispose(); }
});

test('sysgen trims then applies Slash regex, substitutes narrator macros and renders an inserted compact message', async () => {
    const settings = readSettings(directories);
    settings.extension_settings.regex = [{ id: 'sysgen-slash', scriptName: 'System proof', findRegex: '/Complete sentence\\./g', replaceString: '{{setvar::narrated::yes}}Narration by {{char}}.', placement: [3], disabled: false, markdownOnly: false, promptOnly: false, runOnEdit: true, substituteRegex: 0 }];
    writeSettings(directories, settings);
    await connectDisplay({ mountRows: true });
    const slash = systemSlash();
    try {
        const result = JSON.parse(await slash.trigger('/sysgen trim=true compact=true at=-1 name=Narrator return=object Question'));
        expect(result).toMatchObject({ name: 'Narrator', mes: 'Narration by Aria.', extra: { type: 'narrator', isSmallSys: true, api: 'manual', model: 'slash command' } });
        expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl')).slice(1).map(row => row.mes)).toEqual(['Narration by Aria.', 'Historical greeting']);
        expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))[0].chat_metadata.variables.narrated).toBe('yes');
        expect(events.filter(row => ['message_sent', 'user_message_rendered'].includes(row.event))).toEqual([
            { event: 'message_sent', args: [0] }, { event: 'user_message_rendered', args: [0] },
        ]);
        expect(records()).toEqual([expect.objectContaining({ status: 'done', committed: false })]);
        expect(commands.filter(row => row.action === 'showToast')).toEqual([expect.objectContaining({ title: 'Generating...', text: 'Please wait', persistent: true })]);
        expect(commands.at(-1).action).toBe('refresh');
        expect(bodies[0].messages.map(row => row.content).join('\n')).toContain('Historical greeting');
        expect(calls).toBe(1);
    } finally { slash.dispose(); }
});

test('sysgen empty prompt clears the actual composer and acknowledges a warning without admission or a message', async () => {
    await connectDisplay();
    const slash = systemSlash();
    try {
        expect(await slash.trigger('/sysgen')).toBe('');
        expect(commands.map(row => row.action)).toEqual(['writeInput', 'showToast']);
        expect(commands[1]).toMatchObject({ severity: 'warning', text: 'You must provide a prompt for the system message' });
        expect(calls).toBe(0); expect(records()).toEqual([]); expect(events).toEqual([]);
        expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(initial);
    } finally { slash.dispose(); }
});

test('sysgen definite provider rejection reports the error without saving a narrator or continuing the pipe', async () => {
    await connectDisplay();
    route = (_req, res) => res.status(429).json({ error: 'native-source-test-secret rejected' });
    const slash = systemSlash();
    try {
        await expect(slash.trigger('/sysgen return=pipe Question | /sys forbidden')).rejects.toThrow();
        expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(initial);
        expect(commands.filter(row => row.action === 'showToast').map(row => row.title)).toEqual(['Generating...', 'API Error']);
        expect(commands.find(row => row.title === 'API Error').text).not.toContain('native-source-test-secret');
        expect(records()).toEqual([expect.objectContaining({ status: 'error', committed: false })]); expect(calls).toBe(1);
    } finally { slash.dispose(); }
});

test.each(['unknown', 'cancel', 'owner', 'progress-rejected'])('sysgen %s cannot save narrator rows or run subsequent commands', async outcome => {
    await connectDisplay();
    const entered = deferred(), release = deferred(), controller = new AbortController();
    if (outcome === 'unknown') route = (_req, res) => res.type('application/json').send('{incomplete');
    if (outcome === 'progress-rejected') onCommand = command => command.action !== 'showToast';
    if (outcome === 'cancel' || outcome === 'owner') host.emit = async event => { if (event === 'chat_completion_prompt_ready') { entered.resolve(); await release.promise; } };
    const pending = run('sysgen', {}, 'Question', controller); void pending.catch(() => {});
    if (outcome === 'cancel' || outcome === 'owner') { await entered.promise; if (outcome === 'cancel') controller.abort(); else active = false; release.resolve(); }
    await expect(pending).rejects.toThrow();
    expect(calls).toBe(outcome === 'unknown' ? 1 : 0);
    expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(initial);
    expect(commands.some(row => row.action === 'refresh')).toBe(false);
});

test('sysgen lost refresh receipt retains the saved row and does not replay provider or run the next command', async () => {
    await connectDisplay(); onCommand = command => command.action !== 'refresh';
    const slash = systemSlash();
    try {
        await expect(slash.trigger('/sysgen Question | /sys forbidden')).rejects.toThrow();
        expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl')).slice(1).map(row => row.mes)).toEqual(['Historical greeting', 'Complete sentence. unfinished']);
        expect(calls).toBe(1);
    } finally { slash.dispose(); }
});

function installGuest(description = 'Guest-only description') {
    fs.writeFileSync(path.join(directories.characters, 'Guest.png'), writePng(fs.readFileSync(path.join(serverDirectory, 'default/content/default_Seraphina.png')), JSON.stringify({ name: 'Mira', description })));
}

test('ask uses the borrowed card for generation only and returns the exact committed reply', async () => {
    installGuest();
    const settings = readSettings(directories);
    settings.extension_settings.regex = [['Hello', 'Intermediate', 3], ['Intermediate', 'Welcome {{char}}', 1]].map(([find, replaceString, placement]) => ({
        id: find, scriptName: find, findRegex: `/${find}/g`, replaceString, placement: [placement], disabled: false, markdownOnly: false, promptOnly: false, runOnEdit: true, substituteRegex: 0,
    }));
    writeSettings(directories, settings);
    await connectDisplay({ mountRows: true });
    const file = path.join(directories.chats, 'Aria', 'Chat.jsonl');
    const slash = systemSlash();
    route = (_req, res) => res.json({ choices: [{ message: { content: 'Mira: Guest response.' }, finish_reason: 'stop' }] });
    onCommand = command => {
        if (command.action === 'showDialog') {
            expect(command.text).toContain('Speaker: Mira (Guest.png)');
            expect(command.text).toContain('Target: character Aria');
            expect(readChat(file).at(-1)).toMatchObject({ is_user: true, mes: 'Welcome Aria' });
            expect(() => assertCharacterIdle('native-source-owner', 'Guest', directories)).toThrow(/active generation/);
        }
        return true;
    };
    try {
        const reply = JSON.parse(await slash.trigger('/ask name=Guest.png return=object Hello'));
        const rows = readChat(file);
        expect(rows.slice(1).map(row => row.mes)).toEqual(['Historical greeting', 'Welcome Aria', 'Guest response.']);
        expect(reply).toEqual(rows.at(-1)); expect(reply.name).toBe('Mira');
        expect(reply.force_avatar).toBeUndefined(); expect(reply.original_avatar).toBeUndefined();
        expect(commands[0]).toMatchObject({ action: 'writeInput', text: '' });
        const sequence = events.map(row => row.event);
        expect(sequence.slice(0, 3)).toEqual(['message_sent', 'user_message_rendered', 'generation_started']);
        expect(sequence).toContain('message_received');
        const prompt = bodies[0].messages.map(row => row.content).join('\n');
        expect(prompt).toContain('Guest-only description'); expect(prompt).not.toContain('Source character description');
        expect(prompt).toContain('Historical greeting'); expect(prompt.match(/Welcome Aria/g)).toHaveLength(1);
        expect(records()).toEqual([expect.objectContaining({ characterId: 'Aria', chatId: 'Chat', committed: true })]);
        expect(fs.existsSync(path.join(directories.chats, 'Guest'))).toBe(false);
        assertCharacterIdle('native-source-owner', 'Guest', directories);
        onCommand = undefined;
        expect(await slash.trigger('/ask name=mira')).toBe('Guest response.');
        expect(readChat(file).filter(row => row.is_user)).toHaveLength(1);
        route = (_req, res) => res.json({ choices: [{ message: { content: 'Aria: Returned.' }, finish_reason: 'stop' }] });
        await slash.trigger('/trigger await=true');
        expect(readChat(file).at(-1)).toMatchObject({ name: 'Aria', mes: 'Returned.' });
        expect(bodies[2].messages.map(row => row.content).join('\n')).toContain('Source character description');
    } finally { slash.dispose(); }
});

test.each(['declined', 'changed'])('ask keeps only the original user row when consent is %s', async reason => {
    installGuest(); await connectDisplay(); const slash = systemSlash();
    if (reason === 'declined') dialogChoice = 0;
    else onCommand = command => { if (command.action === 'showDialog') installGuest('Changed guest'); return true; };
    try {
        await expect(slash.trigger('/ask name=Mira Saved | /sys forbidden')).rejects.toThrow();
        expect(commands.filter(row => row.action === 'showDialog')).toHaveLength(1);
        expect(calls).toBe(0);
        expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl')).slice(1).map(row => row.mes)).toEqual(['Historical greeting', 'Saved']);
        expect(records()).toEqual([expect.objectContaining({ committed: false, status: expect.stringMatching(/cancelled|error/) })]);
    } finally { slash.dispose(); }
});

test.each(['group', 'missing', 'unnamed'])('ask clears the composer without sending in the %s case', async kind => {
    if (kind === 'group') {
        fs.writeFileSync(path.join(directories.groups, 'team.json'), JSON.stringify({ name: 'Team', members: ['Aria.png'], disabled_members: [], chat_id: 'shared', chats: ['shared'] }));
        writeChat(path.join(directories.groupChats, 'shared.jsonl'), []);
        selected = { groupId: 'team', chatId: 'shared' };
    }
    await connectDisplay(); const slash = systemSlash();
    try {
        expect(await slash.trigger(kind === 'unnamed' ? '/ask Hello' : `/ask name=${kind === 'group' ? 'Aria' : 'Missing'} Hello`)).toBe('');
        expect(commands.map(row => row.action)).toEqual(['writeInput', 'showToast']);
        expect(commands[1].severity).toBe(kind === 'missing' ? 'error' : 'warning');
        expect(records()).toEqual([]); expect(calls).toBe(0); expect(events).toEqual([]);
    } finally { slash.dispose(); }
});

test('ask rejects unsupported output before clearing or saving and never returns a stale reply on provider error', async () => {
    await connectDisplay(); const slash = systemSlash();
    try {
        await expect(slash.trigger('/ask name=Aria return=invalid Hi')).rejects.toThrow();
        expect(commands).toEqual([]);
        route = (_req, res) => res.status(400).json({ error: { message: 'Rejected request' } });
        expect(await slash.trigger('/ask name=Aria return=object')).toBe('');
        expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(initial);
        expect(calls).toBe(1);
    } finally { slash.dispose(); }
});

test('trigger await=true waits for actual consent, provider completion and saved refresh before continuing the pipe', async () => {
    await connectDisplay();
    const entered = deferred(), complete = deferred(), consent = deferred();
    onCommand = async command => { if (command.action === 'showDialog') await consent.promise; return true; };
    route = async (_req, res) => { entered.resolve(); await complete.promise; res.json({ choices: [{ message: { content: 'Aria: Ordinary reply.', reasoning_content: 'Reasoning retained' }, finish_reason: 'stop' }] }); };
    const slash = systemSlash(); let settled = false;
    try {
        const pending = slash.trigger('/trigger await=true | /setglobalvar key=triggerDone yes').then(result => { settled = true; return result; }); void pending.catch(() => {});
        await waitUntil(() => commands.some(row => row.action === 'showDialog'), 'provider consent');
        expect(calls).toBe(0); expect(settled).toBe(false);
        expect(commands[0]).toMatchObject({ action: 'writeInput', text: '' });
        expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(initial);
        consent.resolve(); await entered.promise;
        expect(settled).toBe(false); expect(readSettings(directories).extension_settings?.variables?.global?.triggerDone).toBeUndefined();
        complete.resolve(); expect(await pending).toBe('yes');
        const rows = readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'));
        expect(rows.slice(1).map(row => row.mes)).toEqual(['Historical greeting', 'Ordinary reply.']);
        expect(rows.at(-1).extra.reasoning).toBe('Reasoning retained');
        expect(records()).toEqual([expect.objectContaining({ status: 'done', committed: true })]);
        expect(commands.some(row => row.action === 'refresh')).toBe(true);
        expect(events.map(row => row.event)).toEqual(expect.arrayContaining(['message_received', 'character_message_rendered', 'generation_ended']));
        expect(calls).toBe(1);
    } finally { consent.resolve(); complete.resolve(); slash.dispose(); }
});

test('trigger default returns before dispatch but retains its owning deferred operation until terminal completion', async () => {
    await connectDisplay(); const entered = deferred(), complete = deferred();
    route = async (_req, res) => { entered.resolve(); await complete.promise; res.json({ choices: [{ message: { content: 'Detached reply.' }, finish_reason: 'stop' }] }); };
    const slash = systemSlash();
    try {
        expect(await slash.trigger('/trigger')).toBe(''); expect(calls).toBe(0);
        await entered.promise; expect(records()[0].status).not.toBe('done'); complete.resolve();
        await waitUntil(() => records()[0].status === 'done', 'detached terminal generation');
        expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl')).at(-1).mes).toBe('Detached reply.');
        expect(calls).toBe(1);
    } finally { complete.resolve(); slash.dispose(); }
});

test.each(['trigger', 'continue', 'regenerate', 'impersonate', 'imp'].flatMap(command => [0, null].map(choice => [command, choice])))('%s declined consent %s never dispatches or runs the following command', async (command, choice) => {
    await connectDisplay(); dialogChoice = choice; const slash = systemSlash();
    try {
        await expect(slash.trigger(`/${command} await=true | /setglobalvar key=triggerDenied forbidden`)).rejects.toThrow();
        expect(calls).toBe(0); expect(records()).toEqual([expect.objectContaining({ status: expect.stringMatching(/cancelled|error/), committed: false })]);
        expect(getGeneration(records()[0].requestId, 'native-source-owner', directories).providerDispatched).toBe(false);
        expect(readSettings(directories).extension_settings?.variables?.global?.triggerDenied).toBeUndefined();
        expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(initial);
    } finally { slash.dispose(); }
});

test.each(['trigger', 'continue', 'regenerate', 'impersonate', 'imp'].flatMap(command => ['unknown', 'cancel', 'owner', ...(['impersonate', 'imp'].includes(command) ? ['output-rejected'] : ['refresh-rejected'])].map(outcome => [command, outcome])))('%s %s never replays or continues the pipe', async (command, outcome) => {
    await connectDisplay(); const entered = deferred(), release = deferred(); const slash = systemSlash();
    if (outcome === 'unknown') route = (_req, res) => res.type('application/json').send('{incomplete');
    if (outcome === 'refresh-rejected') onCommand = command => command.action !== 'refresh';
    if (outcome === 'output-rejected') {
        route = (_req, res) => res.json({ choices: [{ message: { content: 'A user draft.' }, finish_reason: 'stop' }] });
        onCommand = command => command.action !== 'writeInput' || command.text === '';
    }
    if (outcome === 'cancel' || outcome === 'owner') host.emit = async event => { if (event === 'chat_completion_prompt_ready') { entered.resolve(); await release.promise; } };
    try {
        const pending = slash.trigger(`/${command} await=true | /setglobalvar key=triggerLate forbidden`); void pending.catch(() => {});
        if (outcome === 'cancel' || outcome === 'owner') { await entered.promise; if (outcome === 'cancel') slash.dispose(); else active = false; release.resolve(); }
        await expect(pending).rejects.toThrow();
        expect(calls).toBe(['unknown', 'refresh-rejected', 'output-rejected'].includes(outcome) ? 1 : 0);
        expect(readSettings(directories).extension_settings?.variables?.global?.triggerLate).toBeUndefined();
        const rows = readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'));
        if (outcome === 'refresh-rejected') expect(rows.at(-1).mes).toContain('Complete sentence. unfinished');
        else expect(rows).toEqual(initial);
    } finally { release.resolve(); slash.dispose(); }
});

test.each(['trigger', 'continue', 'regenerate', 'impersonate', 'imp'].flatMap(command => ['release', 'cancel', 'owner'].map(mode => [command, mode])))('%s busy wait handles %s before clearing the actual input', async (command, mode) => {
    await connectDisplay(); const slash = systemSlash();
    const { record } = createGeneration({ handle: 'native-source-owner', directories, clientRequestId: randomUUID(), characterId: 'Aria', chatId: 'Chat', type: 'normal' });
    try {
        const pending = slash.trigger(`/${command} await=true`); void pending.catch(() => {});
        await new Promise(resolve => setTimeout(resolve, 15)); expect(commands).toEqual([]); expect(calls).toBe(0);
        if (mode === 'release') fail(record, 'validation', 'Fixture finished without dispatch');
        else if (mode === 'cancel') slash.dispose(); else active = false;
        if (mode === 'release') { await expect(pending).resolves.toBe(''); expect(calls).toBe(1); }
        else { await expect(pending).rejects.toThrow(); expect(commands).toEqual([]); expect(calls).toBe(0); }
    } finally { slash.dispose(); }
});

test.each(['trigger', 'continue', 'regenerate', 'impersonate', 'imp'])('%s busy timeout acknowledges a warning without input clearing, admission or dispatch', async command => {
    await connectDisplay(); const slash = systemSlash();
    createGeneration({ handle: 'native-source-owner', directories, clientRequestId: randomUUID(), characterId: 'Aria', chatId: 'Chat', type: 'normal' });
    const clock = Date.now;
    let offset = 0;
    jest.spyOn(Date, 'now').mockImplementation(() => clock() + offset);
    try {
        const pending = slash.trigger(`/${command} await=true`); void pending.catch(() => {});
        await new Promise(resolve => setTimeout(resolve, 20));
        expect(commands).toEqual([]);
        // Keep real display polling alive while crossing the busy deadline.
        for (let step = 0; step < 101; step++) { offset += 100; await new Promise(resolve => setTimeout(resolve, 2)); }
        if (command === 'continue') await expect(pending).rejects.toThrow();
        else await expect(pending).resolves.toBe('');
        expect(commands).toEqual([expect.objectContaining({ action: 'showToast', severity: 'warning', text: `Cannot run /${command === 'imp' ? 'impersonate' : command} command while the reply is being generated.` })]);
        expect(records()).toHaveLength(1); expect(calls).toBe(0); expect(events).toEqual([]);
    } finally { jest.restoreAllMocks(); slash.dispose(); }
});

test.each(['0', 'Aria.png', 'missing'])('trigger group member %s uses source member lookup and durable group generation', async member => {
    fs.writeFileSync(path.join(directories.groups, 'team.json'), JSON.stringify({ name: 'Team', members: ['Aria.png'], disabled_members: [], chat_id: 'shared', chats: ['shared'], activation_strategy: 1, generation_mode: 1 }));
    writeChat(path.join(directories.groupChats, 'shared.jsonl'), [{ name: 'Aria', is_user: false, mes: 'Group greeting', original_avatar: 'Aria.png' }]);
    selected = { groupId: 'team', chatId: 'shared' }; await connectDisplay(); const slash = systemSlash();
    try {
        await expect(slash.trigger(`/trigger await=true ${member}`)).resolves.toBe('');
        expect(calls).toBe(1); expect(records()).toEqual([expect.objectContaining({ targetKind: 'group', characterId: 'team', status: 'done', committed: true })]);
        expect(events.find(row => row.event === 'group_member_drafted')?.args).toEqual([0]);
        expect(readChat(path.join(directories.groupChats, 'shared.jsonl')).at(-1).mes).toBe('Complete sentence. unfinished');
        expect(commands.filter(row => row.action === 'showDialog')).toHaveLength(1);
    } finally { slash.dispose(); }
});

test('trigger empty group acknowledges the actual local source system row without provider or transcript writes', async () => {
    fs.writeFileSync(path.join(directories.groups, 'empty.json'), JSON.stringify({ name: 'Empty', members: [], disabled_members: [], chat_id: 'shared', chats: ['shared'] }));
    writeChat(path.join(directories.groupChats, 'shared.jsonl'), []); selected = { groupId: 'empty', chatId: 'shared' }; await connectDisplay();
    const slash = systemSlash();
    try {
        await expect(slash.trigger('/trigger await=true')).resolves.toBe('');
        expect(commands.filter(row => row.action === 'showEmptyGroup')).toHaveLength(1); expect(calls).toBe(0);
        const hint = commands.find(row => row.action === 'showEmptyGroup');
        expect((await pollNativeDisplaySurface(createSession(request), surface)).retiredCommandIds ?? []).not.toContain(hint.id);
        bridge.dispose();
        expect((await pollNativeDisplaySurface(createSession(request), surface)).retiredCommandIds).toContain(hint.id);
        expect(readChat(path.join(directories.groupChats, 'shared.jsonl'))).toEqual([]);
    } finally { slash.dispose(); }
});

test.each(['trigger', 'impersonate', 'imp'].flatMap(command => [false, true].map(detached => [command, detached])))('/%s parent signal cancels native Slash after detached return=%s without cancelling unrelated work', async (command, detached) => {
    await connectDisplay(); const slash = systemSlash(), controller = new AbortController(), entered = deferred();
    const original = bridge.run.bind(bridge); let observedSignal;
    bridge.run = async (command, args, value, signal) => {
        if (value !== 'owned') return original(command, args, value, signal);
        observedSignal = signal; entered.resolve();
        await new Promise((resolve, reject) => { signal.addEventListener('abort', () => reject(Error('Parent execution stopped')), { once: true }); });
        return '';
    };
    try {
        const pending = slash.trigger(`/${command} await=${!detached} owned`, controller.signal); void pending.catch(() => {});
        if (detached) expect(await pending).toBe('');
        await entered.promise; controller.abort('Only this parent');
        expect(observedSignal.aborted).toBe(true);
        if (!detached) await expect(pending).rejects.toThrow(/stopped|cancel|failed/i);
        expect(await slash.trigger('/setglobalvar key=unrelated survives')).toBe('survives');
        expect(calls).toBe(0);
    } finally { slash.dispose(); bridge.run = original; }
});

test('trigger consumes only newly typed actual input after clearing, applying input regex and macros once', async () => {
    const settings = readSettings(directories);
    settings.extension_settings.regex = [{ id: 'trigger-input', scriptName: 'Input proof', findRegex: '/Fresh/g', replaceString: '{{setvar::triggerInput::once}}Processed', placement: [1], disabled: false, markdownOnly: false, promptOnly: false, runOnEdit: true, substituteRegex: 0 }];
    writeSettings(directories, settings); inputHandoff = { input: 'Fresh question for {{char}}' };
    await connectDisplay(); const slash = systemSlash();
    try {
        expect(await slash.trigger('/trigger await=true')).toBe('');
        const rows = readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'));
        expect(rows.slice(1).map(row => row.mes)).toEqual(['Historical greeting', 'Processed question for Aria', 'Complete sentence. unfinished']);
        expect(rows[0].chat_metadata.variables.triggerInput).toBe('once');
        expect(bodies[0].messages.map(row => row.content).join('\n')).toContain('Processed question for Aria');
        expect(commands.filter(row => row.action === 'takeSourceInput')).toHaveLength(1);
    } finally { slash.dispose(); }
});

test('trigger streaming persists full transformed output and reasoning without a fabricated source stream', async () => {
    const settings = readSettings(directories); settings.oai_settings.stream_openai = true;
    settings.extension_settings.regex = [{ id: 'trigger-stream', scriptName: 'Stream proof', findRegex: '/Reply/g', replaceString: 'Cleaned', placement: [2, 6], disabled: false, markdownOnly: false, promptOnly: false, runOnEdit: true, substituteRegex: 0 }];
    writeSettings(directories, settings);
    route = (_req, res) => res.type('text/event-stream').end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'Aria: Reply. unfinished', reasoning_content: 'Reply thought' } }] })}\n\ndata: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`);
    await connectDisplay(); const slash = systemSlash();
    try {
        expect(await slash.trigger('/trigger await=true')).toBe('');
        expect(bodies[0].stream).toBe(true);
        expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl')).at(-1)).toMatchObject({ mes: 'Cleaned. unfinished', extra: { reasoning: 'Cleaned thought' } });
        expect(records()).toEqual([expect.objectContaining({ status: 'done', committed: true })]);
        expect(events.some(row => row.event.startsWith('js_stream_token_'))).toBe(false);
    } finally { slash.dispose(); }
});

test('trigger definite provider rejection acknowledges a credential-redacted literal API Error and returns source empty pipe', async () => {
    await connectDisplay(); route = (_req, res) => res.status(429).json({ error: 'native-source-test-secret rejected <img src=x>' });
    const slash = systemSlash();
    try {
        expect(await slash.trigger('/trigger await=true')).toBe(''); expect(calls).toBe(1);
        const error = commands.find(row => row.title === 'API Error');
        expect(error).toMatchObject({ action: 'showToast', format: 'text', severity: 'error' });
        expect(error.text).not.toContain('native-source-test-secret'); expect(error.text).toContain('<img src=x>');
        expect(records()).toEqual([expect.objectContaining({ status: 'error', committed: false })]);
        expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(initial);
    } finally { slash.dispose(); }
});

test('trigger disabled member activation publishes processed user input without dispatch or changing idle selection', async () => {
    fs.writeFileSync(path.join(directories.groups, 'team.json'), JSON.stringify({ name: 'Team', members: ['Aria.png'], disabled_members: ['Aria.png'], chat_id: 'shared', chats: ['shared'], activation_strategy: 1, generation_mode: 1 }));
    writeChat(path.join(directories.groupChats, 'shared.jsonl'), [{ name: 'Aria', is_user: false, mes: 'Group greeting', original_avatar: 'Aria.png' }]);
    selected = { groupId: 'team', chatId: 'shared' }; inputHandoff = { input: 'Fresh {{char}}' }; await connectDisplay(); const slash = systemSlash();
    try {
        expect(await slash.trigger('/trigger await=true')).toBe('');
        expect(calls).toBe(0); expect(readChat(path.join(directories.groupChats, 'shared.jsonl')).at(-1)).toMatchObject({ is_user: true, mes: 'Fresh Aria' });
        expect(selected).toEqual({ groupId: 'team', chatId: 'shared' });
        expect(events.map(row => row.event)).toEqual(expect.arrayContaining(['message_sent', 'user_message_rendered', 'group_wrapper_started', 'group_wrapper_finished']));
        expect(records()).toEqual([expect.objectContaining({ targetKind: 'group', status: 'done', committed: true })]);
    } finally { slash.dispose(); }
});

test.each(['continue', 'cont'])('%s waits for consent and saved continuation, trims the quiet instruction and never appends a user row', async command => {
    await connectDisplay(); const slash = systemSlash(), consent = deferred(), entered = deferred(), complete = deferred();
    onCommand = async value => { if (value.action === 'showDialog') await consent.promise; return true; };
    route = async (_req, res) => { entered.resolve(); await complete.promise; res.json({ choices: [{ message: { content: ' extended.', reasoning_content: 'Next thought' }, finish_reason: 'stop' }] }); };
    let settled = false;
    try {
        const pending = slash.trigger(`/${command} await=true   Explore {{char}}   | /setglobalvar key=continued yes`).then(value => { settled = true; return value; }); void pending.catch(() => {});
        await waitUntil(() => commands.some(value => value.action === 'showDialog'), 'continuation consent');
        expect(calls).toBe(0); expect(settled).toBe(false);
        expect(commands[0]).toMatchObject({ action: 'writeInput', text: '' });
        expect(commands.find(value => value.action === 'showDialog')).toMatchObject({ dialog: { header: 'Native /continue generation' } });
        consent.resolve(); await entered.promise; expect(settled).toBe(false);
        expect(bodies[0].messages.map(value => value.content).join('\n')).toContain('Explore Aria');
        expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(initial);
        complete.resolve(); expect(await pending).toBe('yes');
        const rows = readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'));
        expect(rows).toHaveLength(initial.length); expect(rows.at(-1).mes).toBe('Historical greeting extended.');
        expect(rows.at(-1).extra.reasoning).toBe('Next thought');
        expect(records()).toEqual([expect.objectContaining({ type: 'continue', status: 'done', committed: true })]);
        expect(commands.some(value => value.action === 'refresh')).toBe(true); expect(calls).toBe(1);
    } finally { consent.resolve(); complete.resolve(); slash.dispose(); }
});

test('continue default returns before consent while its owner retains the actual terminal operation', async () => {
    await connectDisplay(); const slash = systemSlash(), consent = deferred();
    onCommand = async command => { if (command.action === 'showDialog') await consent.promise; return true; };
    try {
        expect(await slash.trigger('/continue')).toBe('');
        await waitUntil(() => commands.some(command => command.action === 'showDialog'), 'detached continuation consent'); expect(calls).toBe(0);
        consent.resolve(); await waitUntil(() => records()[0]?.status === 'done', 'detached continuation completion');
        expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl')).at(-1).mes).toContain('Historical greeting');
        expect(records()).toEqual([expect.objectContaining({ type: 'continue', committed: true })]); expect(calls).toBe(1);
    } finally { consent.resolve(); slash.dispose(); }
});

test('continue group targets the historical speaker without appending a new turn or changing idle selection', async () => {
    fs.writeFileSync(path.join(directories.groups, 'team.json'), JSON.stringify({ name: 'Team', members: ['Aria.png'], disabled_members: [], chat_id: 'shared', chats: ['shared'], activation_strategy: 1, generation_mode: 1 }));
    writeChat(path.join(directories.groupChats, 'shared.jsonl'), [{ name: 'Aria', is_user: false, mes: 'Group greeting', original_avatar: 'Aria.png' }]);
    selected = { groupId: 'team', chatId: 'shared' }; await connectDisplay(); const slash = systemSlash();
    route = (_req, res) => res.json({ choices: [{ message: { content: ' extended.' }, finish_reason: 'stop' }] });
    try {
        expect(await slash.trigger('/continue await=true Group instruction')).toBe('');
        const rows = readChat(path.join(directories.groupChats, 'shared.jsonl'));
        expect(rows.filter(row => typeof row.mes === 'string')).toEqual([expect.objectContaining({ mes: 'Group greeting extended.', original_avatar: 'Aria.png' })]);
        expect(bodies[0].messages.map(row => row.content).join('\n')).toContain('Group instruction');
        expect(selected).toEqual({ groupId: 'team', chatId: 'shared' }); expect(calls).toBe(1);
        expect(records()).toEqual([expect.objectContaining({ type: 'continue', targetKind: 'group', status: 'done', committed: true })]);
    } finally { slash.dispose(); }
});

test.each(['regenerate', 'regen'])('%s replaces a reply only after consent and terminal completion without consuming the pending draft', async command => {
    await connectDisplay(); const slash = systemSlash(), consent = deferred();
    inputHandoff = { input: 'Retained draft' };
    onCommand = async command => { if (command.action === 'showDialog') await consent.promise; return true; };
    try {
        const pending = slash.trigger(`/${command} await=true | /setglobalvar key=regenerated yes`); void pending.catch(() => {});
        await waitUntil(() => commands.some(command => command.action === 'showDialog'), 'regeneration consent');
        expect(calls).toBe(0); expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(initial);
        consent.resolve(); expect(await pending).toBe('yes');
        const rows = readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'));
        expect(rows).toHaveLength(initial.length); expect(rows.at(-1).mes).toBe('Complete sentence. unfinished');
        expect(commands.some(command => command.action === 'writeInput' || command.action === 'takeSourceInput')).toBe(false);
        expect(bodies[0].messages.map(row => row.content).join('\n')).not.toContain('Retained draft');
        expect(records()).toEqual([expect.objectContaining({ type: 'regenerate', status: 'done', committed: true })]); expect(calls).toBe(1);
    } finally { consent.resolve(); slash.dispose(); }
});

test('regenerate default retains its deferred owner through actual provider completion', async () => {
    await connectDisplay(); const slash = systemSlash(), entered = deferred(), complete = deferred();
    route = async (_req, res) => { entered.resolve(); await complete.promise; res.json({ choices: [{ message: { content: 'Replacement.' }, finish_reason: 'stop' }] }); };
    try {
        expect(await slash.trigger('/regen')).toBe(''); expect(calls).toBe(0);
        await entered.promise; expect(records()[0].status).not.toBe('done'); complete.resolve();
        await waitUntil(() => records()[0].status === 'done', 'detached regeneration completion');
        expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl')).at(-1).mes).toBe('Replacement.'); expect(calls).toBe(1);
    } finally { complete.resolve(); slash.dispose(); }
});

test.each(['impersonate', 'imp'])('%s awaits fresh consent and composer output without publishing a transcript row', async command => {
    const settings = readSettings(directories); settings.username = 'You';
    settings.power_user.auto_continue = { enabled: true, target_length: 100, allow_chat_completions: true };
    settings.extension_settings.regex = [{ id: 'impersonate-input', scriptName: 'User draft cleanup', findRegex: '/Draft/g', replaceString: 'Cleaned', placement: [1], disabled: false, markdownOnly: false, promptOnly: false, runOnEdit: true, substituteRegex: 0 }];
    writeSettings(directories, settings); inputHandoff = { input: 'Do not submit this draft' };
    await connectDisplay(); const slash = systemSlash(), consent = deferred(), entered = deferred(), complete = deferred();
    onCommand = async value => { if (value.action === 'showDialog') await consent.promise; return true; };
    route = async (_req, res) => { entered.resolve(); await complete.promise; res.json({ choices: [{ message: { content: 'You: Draft answer.', reasoning_content: 'Private thought' }, finish_reason: 'stop' }] }); };
    let settled = false;
    try {
        const pending = slash.trigger(`/${command} await=true   Explore {{char}}   | /setglobalvar key=impersonated yes`).then(value => { settled = true; return value; }); void pending.catch(() => {});
        await waitUntil(() => commands.some(value => value.action === 'showDialog'), 'impersonation consent');
        expect(calls).toBe(0); expect(settled).toBe(false);
        expect(commands[0]).toMatchObject({ action: 'writeInput', text: '' });
        const dialog = commands.find(value => value.action === 'showDialog');
        expect(dialog).toMatchObject({ dialog: { header: 'Native /impersonate generation' } });
        expect(dialog.text).toContain('Quiet prompt: Explore {{char}}');
        consent.resolve(); await entered.promise; expect(settled).toBe(false);
        expect(bodies[0].messages.map(value => value.content).join('\n')).toContain('Explore Aria');
        expect(bodies[0].messages.map(value => value.content).join('\n')).not.toContain('Do not submit this draft');
        complete.resolve(); expect(await pending).toBe('yes');
        expect(commands.filter(value => value.action === 'writeInput').at(-1)).toMatchObject({ text: 'Cleaned answer.' });
        expect(commands.some(value => ['takeSourceInput', 'refresh'].includes(value.action))).toBe(false);
        expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(initial);
        expect(records()).toEqual([expect.objectContaining({ type: 'impersonate', status: 'done', committed: false })]);
        expect(events.filter(value => ['impersonate_ready', 'generation_ended'].includes(value.event))).toEqual([
            { event: 'impersonate_ready', args: ['Cleaned answer.'] }, { event: 'generation_ended', args: [1] },
        ]);
        expect(events.some(value => ['message_received', 'character_message_rendered', 'message_sent', 'user_message_rendered'].includes(value.event))).toBe(false);
        expect(calls).toBe(1);
        dialogChoice = 0;
        await expect(slash.trigger(`/${command} await=true`)).rejects.toThrow();
        expect(commands.filter(value => value.action === 'showDialog')).toHaveLength(2);
        expect(calls).toBe(1); expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(initial);
    } finally { consent.resolve(); complete.resolve(); slash.dispose(); }
});

test.each(['impersonate', 'imp'])('%s default detaches but retains ownership through consent and final composer receipt', async command => {
    await connectDisplay(); const slash = systemSlash(), consent = deferred(), finalReceipt = deferred();
    route = (_req, res) => res.json({ choices: [{ message: { content: 'Detached user draft.' }, finish_reason: 'stop' }] });
    onCommand = async value => { if (value.action === 'showDialog') await consent.promise; if (value.action === 'writeInput' && value.text) await finalReceipt.promise; return true; };
    try {
        expect(await slash.trigger(`/${command}`)).toBe(''); expect(calls).toBe(0);
        await waitUntil(() => commands.some(value => value.action === 'showDialog'), 'detached impersonation consent');
        expect(calls).toBe(0); consent.resolve();
        await waitUntil(() => commands.some(value => value.action === 'writeInput' && value.text), 'detached composer output');
        expect(events.some(value => value.event === 'impersonate_ready')).toBe(false);
        finalReceipt.resolve(); await waitUntil(() => records()[0]?.status === 'done', 'detached impersonation completion');
        expect(events.find(value => value.event === 'impersonate_ready')?.args).toEqual(['Detached user draft.']);
        expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(initial); expect(calls).toBe(1);
    } finally { consent.resolve(); finalReceipt.resolve(); slash.dispose(); }
});

test('impersonate streaming writes cleaned partial and final composer output without native transcript streaming', async () => {
    const settings = readSettings(directories); settings.username = 'You'; settings.oai_settings.stream_openai = true;
    settings.extension_settings.regex = [{ id: 'impersonate-stream', scriptName: 'User stream cleanup', findRegex: '/Draft/g', replaceString: 'Cleaned', placement: [1], disabled: false, markdownOnly: false, promptOnly: false, runOnEdit: true, substituteRegex: 0 }];
    writeSettings(directories, settings);
    const partial = deferred(), finish = deferred();
    route = async (_req, res) => {
        res.type('text/event-stream'); res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'You: Draft' } }] })}\n\n`);
        await finish.promise;
        res.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: ' answer.' } }] })}\n\ndata: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`);
    };
    await connectDisplay(); const slash = systemSlash();
    onCommand = value => { if (value.action === 'writeInput' && value.text === 'Cleaned') partial.resolve(); return true; };
    try {
        const pending = slash.trigger('/impersonate await=true'); void pending.catch(() => {});
        await partial.promise; expect(events.some(value => value.event === 'impersonate_ready')).toBe(false);
        expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(initial);
        finish.resolve(); expect(await pending).toBe('');
        expect(commands.filter(value => value.action === 'writeInput').map(value => value.text)).toEqual(expect.arrayContaining(['', 'Cleaned', 'Cleaned answer.']));
        expect(commands.some(value => value.action === 'refresh' || value.action.toLowerCase().includes('stream'))).toBe(false);
        expect(events.find(value => value.event === 'impersonate_ready')?.args).toEqual(['You: Draft answer.']);
        expect(events.some(value => ['message_received', 'character_message_rendered'].includes(value.event) || value.event.startsWith('js_stream_token_'))).toBe(false);
        expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(initial); expect(calls).toBe(1);
    } finally { finish.resolve(); slash.dispose(); }
});

test('impersonate group drafts one member and writes only the user composer while retaining idle selection', async () => {
    fs.writeFileSync(path.join(directories.characters, 'Bram.png'), writePng(fs.readFileSync(path.join(serverDirectory, 'default/content/default_Seraphina.png')), JSON.stringify({ name: 'Bram', description: 'Other member' })));
    fs.writeFileSync(path.join(directories.groups, 'team.json'), JSON.stringify({ name: 'Team', members: ['Aria.png', 'Bram.png'], disabled_members: [], chat_id: 'shared', chats: ['shared'], activation_strategy: 1, generation_mode: 1 }));
    const rows = [{ name: 'Aria', is_user: false, mes: 'Group greeting', original_avatar: 'Aria.png' }];
    writeChat(path.join(directories.groupChats, 'shared.jsonl'), rows);
    selected = { groupId: 'team', chatId: 'shared' }; await connectDisplay(); const slash = systemSlash();
    route = (_req, res) => res.json({ choices: [{ message: { content: 'User group draft.' }, finish_reason: 'stop' }] });
    try {
        expect(await slash.trigger('/imp await=true Group instruction')).toBe('');
        expect(calls).toBe(1); expect(commands.filter(value => value.action === 'showDialog')).toHaveLength(1);
        expect(events.filter(value => value.event === 'group_member_drafted')).toHaveLength(1);
        expect(events.find(value => value.event === 'impersonate_ready')?.args).toEqual(['User group draft.']);
        expect(commands.filter(value => value.action === 'writeInput').at(-1)).toMatchObject({ text: 'User group draft.' });
        expect(readChat(path.join(directories.groupChats, 'shared.jsonl'))).toEqual(rows);
        expect(selected).toEqual({ groupId: 'team', chatId: 'shared' });
        expect(records()).toEqual([expect.objectContaining({ type: 'impersonate', targetKind: 'group', status: 'done', committed: false })]);
    } finally { slash.dispose(); }
});

test.each(['cancel', 'owner', 'selection'])('impersonate stream %s loss fences subsequent composer writes and terminal events without replay', async outcome => {
    const settings = readSettings(directories); settings.oai_settings.stream_openai = true; writeSettings(directories, settings);
    const finish = deferred();
    route = async (_req, res) => {
        res.type('text/event-stream'); res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'First draft' } }] })}\n\n`);
        await finish.promise;
        res.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: ' forbidden completion.' } }] })}\n\ndata: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`);
    };
    await connectDisplay(); const slash = systemSlash();
    try {
        const pending = slash.trigger('/imp await=true | /setglobalvar key=impersonateLate forbidden'); void pending.catch(() => {});
        await waitUntil(() => commands.some(value => value.action === 'writeInput' && value.text === 'First draft'), 'first impersonation partial');
        if (outcome === 'cancel') slash.dispose();
        else if (outcome === 'owner') active = false;
        else host.selection = () => ({ ...selected, chatId: 'other' });
        finish.resolve(); await expect(pending).rejects.toThrow();
        expect(commands.filter(value => value.action === 'writeInput').every(value => !value.text.includes('forbidden'))).toBe(true);
        expect(events.some(value => ['impersonate_ready', 'generation_ended', 'message_received', 'character_message_rendered'].includes(value.event))).toBe(false);
        expect(readSettings(directories).extension_settings?.variables?.global?.impersonateLate).toBeUndefined();
        expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(initial); expect(calls).toBe(1);
    } finally { finish.resolve(); slash.dispose(); }
});

test.each(['cancel', 'owner', 'selection'])('impersonate %s loss during consent never dispatches or writes generated input', async outcome => {
    await connectDisplay(); const slash = systemSlash(), consent = deferred();
    onCommand = async value => { if (value.action === 'showDialog') await consent.promise; return true; };
    try {
        const pending = slash.trigger('/impersonate await=true | /setglobalvar key=impersonateConsentLate forbidden'); void pending.catch(() => {});
        await waitUntil(() => commands.some(value => value.action === 'showDialog'), 'owned impersonation consent');
        if (outcome === 'cancel') slash.dispose();
        else if (outcome === 'owner') active = false;
        else host.selection = () => ({ ...selected, chatId: 'other' });
        rejectNextDisplayAck = true; consent.resolve(); await expect(pending).rejects.toThrow();
        expect(calls).toBe(0); expect(commands.filter(value => value.action === 'writeInput').every(value => value.text === '')).toBe(true);
        expect(events.some(value => ['impersonate_ready', 'message_received', 'character_message_rendered'].includes(value.event))).toBe(false);
        expect(readSettings(directories).extension_settings?.variables?.global?.impersonateConsentLate).toBeUndefined();
        expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(initial);
    } finally { consent.resolve(); slash.dispose(); }
});

test.each(['success', 'decline', 'unknown', 'cancel', 'later decline', 'disabled'])('group regeneration %s preserves old rows until the first atomic replacement and retains partial commits', async outcome => {
    fs.writeFileSync(path.join(directories.characters, 'Bea.png'), writePng(fs.readFileSync(path.join(serverDirectory, 'default/content/default_Seraphina.png')), JSON.stringify({ name: 'Bea' })));
    fs.writeFileSync(path.join(directories.groups, 'team.json'), JSON.stringify({ name: 'Team', members: ['Aria.png', 'Bea.png'], disabled_members: outcome === 'disabled' ? ['Aria.png', 'Bea.png'] : [], chat_id: 'shared', chats: ['shared'], activation_strategy: 1, generation_mode: 1 }));
    const file = path.join(directories.groupChats, 'shared.jsonl');
    const before = [{ chat_metadata: { retained: true } }, { name: 'User', is_user: true, mes: 'Keep question' }, { name: 'Aria', is_user: false, mes: 'Old Aria batch', original_avatar: 'Aria.png', extra: { gen_id: 77 } }, { name: 'Bea', is_user: false, mes: 'Old Bea batch', original_avatar: 'Bea.png', extra: { gen_id: 77 } }];
    writeChat(file, before); selected = { groupId: 'team', chatId: 'shared' }; await connectDisplay(); const slash = systemSlash(); let confirmations = 0;
    onCommand = command => {
        if (command.action === 'showDialog') {
            confirmations++;
            if (confirmations === 1) expect(readChat(file)).toEqual(before);
            if (outcome === 'decline' || outcome === 'later decline' && confirmations === 2) dialogChoice = 0;
        }
        return true;
    };
    if (outcome === 'unknown') route = (_req, res) => res.type('application/json').send('{incomplete');
    if (outcome === 'cancel') host.emit = async event => { if (event === 'chat_completion_prompt_ready') slash.dispose(); };
    try {
        const pending = slash.trigger('/regen await=true');
        if (['decline', 'unknown', 'cancel', 'later decline'].includes(outcome)) await expect(pending).rejects.toThrow(); else expect(await pending).toBe('');
        const saved = readChat(file);
        if (['decline', 'unknown', 'cancel', 'disabled'].includes(outcome)) expect(saved).toEqual(before);
        else {
            expect(saved.slice(1).map(row => row.mes)).toEqual(['Keep question', 'Complete sentence. unfinished', ...(outcome === 'success' ? ['Aria: Complete sentence. unfinished'] : [])]);
            expect(saved[0].chat_metadata.retained).toBe(true);
            expect(saved[2].original_avatar).toBe('Aria.png');
        }
        expect(calls).toBe(outcome === 'success' ? 2 : ['unknown', 'later decline'].includes(outcome) ? 1 : 0);
        for (const body of bodies) expect(body.messages.map(row => row.content).join('\n')).not.toMatch(/Old (Aria|Bea) batch/);
        expect(selected).toEqual({ groupId: 'team', chatId: 'shared' });
    } finally { slash.dispose(); }
});

test.each([true, false].flatMap(header => ['same-id', 'different-id', 'legacy'].map(kind => ({ header, kind }))))('group regeneration respects batch boundaries and optional headers: %j', async ({ header, kind }) => {
    fs.writeFileSync(path.join(directories.groups, 'team.json'), JSON.stringify({ name: 'Team', members: ['Aria.png'], disabled_members: [], chat_id: 'shared', chats: ['shared'], activation_strategy: 1, generation_mode: 1 }));
    const question = { name: 'User', is_user: true, mes: 'Question boundary' };
    const older = { name: 'Aria', is_user: false, mes: 'Earlier reply', original_avatar: 'Aria.png', ...(kind === 'legacy' ? {} : { extra: { gen_id: kind === 'different-id' ? 10 : 20 } }) };
    const last = { name: 'Aria', is_user: false, mes: 'Latest reply', original_avatar: 'Aria.png', ...(kind === 'legacy' ? {} : { extra: { gen_id: 20 } }) };
    const file = path.join(directories.groupChats, 'shared.jsonl');
    writeChat(file, [...(header ? [{ chat_metadata: { opaque: 'kept' } }] : []), question, older, last]);
    selected = { groupId: 'team', chatId: 'shared' }; await connectDisplay(); const slash = systemSlash();
    try {
        expect(await slash.trigger('/regen await=true')).toBe('');
        const rows = readChat(file), messages = rows.filter(row => typeof row.mes === 'string');
        expect(messages.map(row => row.mes)).toEqual(['Question boundary', ...(kind === 'different-id' ? ['Earlier reply'] : []), 'Complete sentence. unfinished']);
        if (header) expect(rows[0].chat_metadata.opaque).toBe('kept');
        const prompt = bodies[0].messages.map(row => row.content).join('\n');
        expect(prompt).not.toContain('Latest reply');
        expect(prompt.includes('Earlier reply')).toBe(kind === 'different-id');
        expect(calls).toBe(1);
    } finally { slash.dispose(); }
});

async function http(endpoint, body, method = 'POST') {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/v1${endpoint}`, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const result = await response.json();
    if (!response.ok) throw Error(`HTTP ${response.status}: ${JSON.stringify(result)}`);
    return result;
}

test.each(['normal', 'continue', 'regenerate', 'swipe', 'quiet', 'impersonate'])('direct Generate %s preserves actual input, public options and source return metadata', async type => {
    inputHandoff = { input: 'Original composer {{char}}' };
    if (type === 'swipe') writeChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'), [initial[0], { ...initial[1], swipe_id: 0, swipes: ['Historical greeting'], swipe_info: [{}] }]);
    await connectDisplay();
    const sourceOptions = { automatic_trigger: false, force_name2: true, quiet_prompt: '  Direct instruction {{char}}  ', quietToLoud: false, skipWIAN: true, force_chid: null, quietName: 'Literal name', depth: 0 };
    const result = await bridge.generate(type, sourceOptions);
    expect(calls).toBe(1);
    expect(commands.some(command => command.action === 'showDialog')).toBe(true);
    // Source impersonation discards a completion beginning with the character's
    // name, so its final composer write is empty; it is not a Slash preclear.
    expect(commands.filter(command => command.action === 'writeInput' && command.text === '')).toHaveLength(type === 'impersonate' ? 1 : 0);
    expect(events.find(event => event.event === 'generation_started').args).toEqual([type, { automatic_trigger: false, force_name2: true, quiet_prompt: '  Direct instruction {{char}}  ', quietToLoud: false, skipWIAN: true, force_chid: null }, false]);
    expect(bodies[0].messages.map(row => row.content).join('\n')).toContain('Direct instruction Aria');
    if (type === 'quiet') expect(result).toBe('Complete sentence. unfinished');
    else {
        expect(result).toBeInstanceOf(String);
        expect(typeof result.messageChunk).toBe('string');
        expect(Object.getOwnPropertyDescriptor(result, 'messageChunk')).toEqual({ value: result.messageChunk, enumerable: false, writable: false, configurable: false });
        if (type === 'impersonate') {
            expect(String(result)).toBe('');
            expect(result.messageChunk).toBe('');
            expect(events.find(event => event.event === 'impersonate_ready').args).toEqual(['']);
        }
    }
    const rows = readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'));
    if (type === 'normal') expect(rows.some(row => row.is_user && row.mes === 'Original composer Aria')).toBe(true);
    if (type === 'quiet' || type === 'impersonate') expect(rows).toEqual(initial);
    // Continue cleans the full prefixed text: an inline "Aria:" is not a
    // leading/line-start name and remains part of the user's continued row.
    if (type === 'continue') expect(rows.at(-1)).toMatchObject({ is_user: true, mes: 'Original composer AriaAria: Complete sentence. unfinished' });
    // Calling Generate directly does not advance swipe_id like the swipe UI.
    // saveReply grows the array, then overwrites the currently selected slot.
    if (type === 'swipe') expect(rows.at(-1)).toMatchObject({ mes: 'Complete sentence. unfinished', swipe_id: 0, swipes: ['Complete sentence. unfinished', null] });
    expect(commands.filter(command => command.action === 'takeSourceInput')).toHaveLength(['normal', 'continue'].includes(type) ? 1 : 0);
    expect(events.some(event => event.event.startsWith('js_'))).toBe(false);
});

test.each([undefined, 'normal', 'continue', 'regenerate', 'swipe', 'quiet', 'impersonate'])('direct Generate dryRun %s returns undefined without input handoff, consent, admission or macro publication', async type => {
    await connectDisplay(); inputHandoff = { input: 'Do not consume' };
    const result = await bridge.generate(type, { quiet_prompt: '{{setvar::dryRunOnly::discarded}}Preview instruction', jsonSchema: { invalid: true }, depth: 2 }, true);
    expect(result).toBeUndefined(); expect(calls).toBe(0); expect(records()).toEqual([]);
    expect(commands).toEqual([]);
    expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(initial);
    expect(events.find(event => event.event === 'generation_started').args).toEqual([type, { quiet_prompt: '{{setvar::dryRunOnly::discarded}}Preview instruction' }, true]);
    expect(events.find(event => event.event === 'generate_after_data').args[1]).toBe(true);
});

test.each(['quiet', 'normal'])('direct Generate %s schema keeps the source schema result without output regex cleanup', async type => {
    const settings = readSettings(directories);
    settings.extension_settings.regex = [{ id: 'schema-proof', scriptName: 'Schema proof', findRegex: '/Answer/g', replaceString: 'Changed', placement: [2], disabled: false, markdownOnly: false, promptOnly: false, runOnEdit: true, substituteRegex: 0 }];
    writeSettings(directories, settings);
    route = (_req, res) => res.json({ choices: [{ message: { content: '{"answer":"Answer"}' }, finish_reason: 'stop' }] });
    await connectDisplay();
    const result = await bridge.generate(type, { jsonSchema: { name: 'answer', strict: true, value: { type: 'object', properties: { answer: { type: 'string' } } } } });
    expect(String(result)).toBe('{"answer":"Answer"}');
    expect(bodies[0].response_format).toMatchObject({ type: 'json_schema', json_schema: { name: 'answer', strict: true } });
});

test.each(['normal', 'quiet'])('direct Generate %s requires approved display and fresh dispatch consent', async type => {
    await expect(bridge.generate(type)).rejects.toThrow(/display/i);
    expect(events).toEqual([]); expect(records()).toEqual([]); expect(calls).toBe(0);
    await connectDisplay(); dialogChoice = 0;
    await expect(bridge.generate(type)).rejects.toThrow(/approv/i);
    expect(calls).toBe(0); expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(initial);
});

test.each(['normal', 'quiet'].flatMap(type => ['cancel', 'retired', 'selection'].map(outcome => [type, outcome])))('direct Generate %s fences %s after awaited hooks', async (type, outcome) => {
    await connectDisplay();
    const entered = deferred(), release = deferred(), controller = new AbortController();
    host.emit = async event => { if (event === 'chat_completion_prompt_ready') { entered.resolve(); await release.promise; } };
    const pending = bridge.generate(type, { signal: controller.signal }); void pending.catch(() => {});
    await entered.promise;
    if (outcome === 'cancel') controller.abort();
    else if (outcome === 'retired') bridge.dispose();
    else selected = { characterId: 'Aria', chatId: 'Other' };
    release.resolve();
    await expect(pending).rejects.toThrow(); expect(calls).toBe(0);
    expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(initial);
});

test.each(['normal', 'quiet'])('direct Generate %s retains uncertain outcomes and blocks a new call without replay', async type => {
    await connectDisplay(); route = (_req, res) => res.type('application/json').send('{incomplete');
    await expect(bridge.generate(type)).rejects.toThrow();
    expect(records()).toEqual([expect.objectContaining({ status: 'unknown', committed: false })]);
    expect(calls).toBe(1);
    await expect(bridge.generate(type)).rejects.toThrow(/unresolved generation/);
    expect(calls).toBe(1); expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(initial);
});

test.each(['normal', 'continue', 'regenerate', 'swipe', 'quiet', 'impersonate'].flatMap(type => [false, true].map(dryRun => [type, dryRun])))('HTTP native VM public Generate %s dryRun=%s uses the source adapter and approved display', async (type, dryRun) => {
    inputHandoff = { input: 'HTTP original input' };
    await connectDisplay({ throughHttp: true });
    const settings = readSettings(directories);
    if (type === 'impersonate') {
        settings.username = 'You';
        route = (_req, res) => res.json({ choices: [{ index: 0, message: { content: 'You: Complete sentence. unfinished', reasoning_content: 'Private thought' }, finish_reason: 'stop' }] });
    }
    settings.extension_settings.tavern_helper = { script: { enabled: { global: true }, scripts: [{ type: 'script', id: 'public-generate', name: 'Public Generate', enabled: true, data: {}, content: `
        const context = SillyTavern.getContext();
        eventOn('public-generate', async () => {
            const result = await context.generate(${JSON.stringify(type)}, { quiet_prompt: 'Public instruction {{char}}', skipWIAN: true }, ${dryRun});
            replaceVariables({ undefinedResult: result === undefined, text: result === undefined ? null : String(result), boxed: typeof result === 'object', chunk: result?.messageChunk ?? null, fromStream: result?.fromStream ?? null }, {type:'script'});
        });` }] } };
    writeSettings(directories, settings);
    const mode = readTavernHelperRuntimeMode(createSession(request));
    const runtime = await http('/tavern-helper/runtime/mode', { mode: 'native', expectedRevision: mode.revision, ...selected }, 'PUT');
    const binding = { event: 'public-generate', executionId: runtime.executionId, selection: { kind: 'character', id: 'Aria', chatId: 'Chat' }, eventId: randomUUID() };
    await http('/tavern-helper/runtime/events', binding);
    const data = readSettings(directories).extension_settings.tavern_helper.script.scripts[0].data;
    expect(data.undefinedResult).toBe(dryRun);
    if (!dryRun) {
        expect(data.text).toContain('Complete sentence. unfinished');
        expect(data.boxed).toBe(type !== 'quiet');
        if (type !== 'quiet') expect(typeof data.chunk).toBe('string');
    }
    expect(calls).toBe(dryRun ? 0 : 1);
    expect(commands.filter(command => command.action === 'showDialog')).toHaveLength(dryRun ? 0 : 1);
    expect(commands.some(command => command.action === 'writeInput' && command.text === '')).toBe(false);
    await http('/tavern-helper/runtime/events', binding);
    expect(calls).toBe(dryRun ? 0 : 1);
});

test.each([false, true])('direct Generate streaming=%s preserves boxed metadata and full source output', async stream => {
    const settings = readSettings(directories); settings.oai_settings.stream_openai = stream; writeSettings(directories, settings);
    route = (req, res) => req.body.stream ? res.type('text/event-stream').end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'Aria: Reply.', reasoning_content: 'Thought' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`) : res.json({ choices: [{ message: { content: 'Aria: Reply.', reasoning_content: 'Thought' }, finish_reason: 'stop' }] });
    await connectDisplay();
    const result = await bridge.generate();
    expect(String(result)).toBe(stream ? 'Aria: Reply.' : 'Reply.'); expect(result.messageChunk).toBe('Reply.');
    expect(result.fromStream).toBe(stream ? true : undefined);
    expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl')).at(-1).mes).toBe('Reply.');
});

test.each([{ automatic_trigger: true }, { depth: 1 }])('direct Generate preserves automatic/recursive source options %j without publishing the pending input', async options => {
    await connectDisplay(); inputHandoff = { input: 'Retained or automatic draft' };
    await bridge.generate('normal', options);
    expect(bodies[0].messages.map(row => row.content).join('\n')).not.toContain('Retained or automatic draft');
    expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl')).some(row => row.is_user)).toBe(false);
    expect(commands.filter(command => command.action === 'takeSourceInput')).toHaveLength(options.depth ? 0 : 1);
});

test('direct Generate rejects an already-aborted signal before display, lifecycle or admission', async () => {
    const controller = new AbortController(); controller.abort();
    await expect(bridge.generate('quiet', { signal: controller.signal })).rejects.toThrow(/aborted/);
    expect(events).toEqual([]); expect(records()).toEqual([]); expect(calls).toBe(0); expect(commands).toEqual([]);
});

test.each(['active', 'disabled', 'empty', 'dryrun'])('direct Generate group quiet %s uses source activation and actual empty-group rendering', async mode => {
    const group = { name: 'Team', members: mode === 'empty' ? [] : ['Aria.png'], disabled_members: mode === 'disabled' ? ['Aria.png'] : [], chat_id: 'shared', chats: ['shared'], activation_strategy: 1, generation_mode: 1 };
    fs.writeFileSync(path.join(directories.groups, 'team.json'), JSON.stringify(group));
    const file = path.join(directories.groupChats, 'shared.jsonl');
    const before = [{ chat_metadata: {} }, { name: 'Aria', is_user: false, mes: 'Group history', original_avatar: 'Aria.png' }];
    writeChat(file, before); selected = { groupId: 'team', chatId: 'shared' }; inputHandoff = { input: 'Empty activation input {{char}}' };
    await connectDisplay();
    const result = await bridge.generate('quiet', { quiet_prompt: 'Group instruction', quietToLoud: true, skipWIAN: true, ...(mode === 'active' ? { force_chid: 0 } : {}) }, mode === 'dryrun');
    expect(selected).toEqual({ groupId: 'team', chatId: 'shared' });
    // Quiet activation uses all group members, not only enabled members.
    expect(calls).toBe(mode === 'active' || mode === 'disabled' ? 1 : 0);
    if (mode === 'empty' || mode === 'dryrun') expect(result).toBeUndefined();
    if (mode === 'empty') expect(commands.some(command => command.action === 'showEmptyGroup')).toBe(true);
    expect(readChat(file)).toEqual(before);
    if (mode === 'active' || mode === 'disabled') {
        expect(result).toContain('Complete sentence. unfinished');
        expect(commands.some(command => command.action === 'takeSourceInput')).toBe(false);
        expect(events.some(event => event.event === 'message_sent' || event.event === 'user_message_rendered')).toBe(false);
        expect(events.some(event => event.event === 'group_member_drafted')).toBe(true);
    }
    if (mode === 'active') {
        expect(events.filter(event => event.event === 'generation_started')[1].args[1]).toEqual({ automatic_trigger: false, quiet_prompt: 'Group instruction', force_chid: 0 });
    }
});

test.each(['signal', 'stop event'])('HTTP native VM public Generate cancellation by %s fences the consent await', async cancellation => {
    await connectDisplay({ throughHttp: true }); const consent = deferred();
    onCommand = async command => { if (command.action === 'showDialog') await consent.promise; return true; };
    const settings = readSettings(directories);
    settings.extension_settings.tavern_helper = { script: { enabled: { global: true }, scripts: [{ type: 'script', id: 'cancel-public', name: 'Cancel public', enabled: true, data: {}, content: `
        const controller = new AbortController();
        eventOn('cancel-public', async () => { try { await SillyTavern.getContext().generate('quiet', {signal: controller.signal}); replaceVariables({completed:true}, {type:'script'}); } catch { replaceVariables({cancelled:true}, {type:'script'}); } });
        eventOn('cancel-signal', () => controller.abort());` }] } };
    writeSettings(directories, settings);
    const mode = readTavernHelperRuntimeMode(createSession(request));
    await http('/tavern-helper/runtime/mode', { mode: 'native', expectedRevision: mode.revision, ...selected }, 'PUT');
    const pending = http('/tavern-helper/runtime/events', { event: 'cancel-public' }); void pending.catch(() => {});
    try {
        await waitUntil(() => commands.some(command => command.action === 'showDialog'), 'public direct consent');
        rejectNextDisplayAck = true;
        await http('/tavern-helper/runtime/events', { event: cancellation === 'signal' ? 'cancel-signal' : 'generation_stopped' });
    } finally { consent.resolve(); }
    await pending;
    expect(readSettings(directories).extension_settings.tavern_helper.script.scripts[0].data).toEqual({ cancelled: true });
    expect(calls).toBe(0); expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(initial);
});

test('native stopGeneration aborts direct Generate before ordinary listeners, without interpreting Helper IDs as a main stop', async () => {
    await connectDisplay({ throughHttp: true });
    const consent = deferred();
    onCommand = async command => { if (command.action === 'showDialog') await consent.promise; return true; };
    const settings = readSettings(directories);
    settings.extension_settings.tavern_helper = { script: { enabled: { global: true }, scripts: [
        { type: 'script', id: 'direct-owner', name: 'Direct owner', enabled: true, data: {}, content: `
            eventOn('direct-start', async () => {
                try { await SillyTavern.generate('quiet'); replaceVariables({ completed: true }, { type: 'script' }); }
                catch { replaceVariables({ cancelled: true }, { type: 'script' }); }
            });
            eventOn('clear-stop-listeners', () => eventClearEvent('generation_stopped'));
        ` },
        { type: 'script', id: 'main-stop', name: 'Main stop', enabled: true, data: {}, content: `
            let notices = 0, release;
            eventOn('generation_stopped', (...args) => {
                if (args.length) return;
                notices++;
                if (notices === 1) return new Promise(resolve => { release = resolve; });
            });
            eventOn('main-stop', () => {
                const first = SillyTavern.getContext().stopGeneration();
                insertOrAssignVariables({ first, notices }, { type: 'script' });
            });
            eventOn('idle-stop', () => {
                release();
                const idle = SillyTavern.stopGeneration();
                insertOrAssignVariables({ idle, notices }, { type: 'script' });
            });
        ` },
    ] } };
    writeSettings(directories, settings);
    const mode = readTavernHelperRuntimeMode(createSession(request));
    await http('/tavern-helper/runtime/mode', { mode: 'native', expectedRevision: mode.revision, ...selected }, 'PUT');
    const emit = (event, args = []) => http('/tavern-helper/runtime/events', { event, args });
    const data = () => readSettings(directories).extension_settings.tavern_helper.script.scripts.map(script => script.data);
    const pending = emit('direct-start'); void pending.catch(() => {});
    try {
        await waitUntil(() => commands.some(command => command.action === 'showDialog'), 'public direct consent');
        await emit('generation_stopped', ['helper-id']);
        expect(data()).toEqual([{}, {}]);
        await emit('clear-stop-listeners');
        rejectNextDisplayAck = true;
        await emit('main-stop');
        await pending;
        expect(data()).toEqual([{ cancelled: true }, { first: true, notices: 1 }]);
        await emit('idle-stop');
        expect(data()[1]).toEqual({ first: true, idle: true, notices: 2 });
    } finally { consent.resolve(); }
    expect(calls).toBe(0);
    expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(initial);
});

test('HTTP native VM public Generate tool batches require explicit native execution claims and fresh followup display consent', async () => {
    await connectDisplay({ throughHttp: true }); inputHandoff = { input: 'Tool question' };
    const settings = readSettings(directories); settings.oai_settings.function_calling = true;
    settings.extension_settings.tavern_helper = { script: { enabled: { global: true }, scripts: [{ type: 'script', id: 'public-tool', name: 'Public tool', enabled: true, data: {}, content: `
        const context = SillyTavern.getContext();
        context.registerFunctionTool({name:'lookup', description:'Lookup a query', parameters:{type:'object',properties:{query:{type:'string'}}}, action: args => { insertOrAssignVariables({ran:true},{type:'script'}); return JSON.stringify({found:args.query}); }});
        eventOn('public-tool', async () => { const result = await context.generate('normal'); insertOrAssignVariables({result:String(result)}, {type:'script'}); });` }] } };
    writeSettings(directories, settings);
    route = (_req, res) => res.json({ choices: [{ index: 0, message: calls === 1 ? { role: 'assistant', content: 'Before lookup', tool_calls: [{ id: 'public-call', type: 'function', function: { name: 'lookup', arguments: '{"query":"hello"}' } }] } : { role: 'assistant', content: 'Final reply.' }, finish_reason: calls === 1 ? 'tool_calls' : 'stop' }] });
    const mode = readTavernHelperRuntimeMode(createSession(request));
    const runtime = await http('/tavern-helper/runtime/mode', { mode: 'native', expectedRevision: mode.revision, ...selected }, 'PUT');
    const pending = http('/tavern-helper/runtime/events', { event: 'public-tool' }); void pending.catch(() => {});
    let current;
    await waitUntil(() => { const admitted = records()[0]; current = admitted && getGeneration(admitted.requestId, 'native-source-owner', directories); return current?.toolBatches?.[0]?.status === 'awaiting_approval'; }, 'public native tool batch');
    expect(calls).toBe(1); expect(readSettings(directories).extension_settings.tavern_helper.script.scripts[0].data.ran).toBeUndefined();
    const batch = current.toolBatches[0];
    const endpoint = `/tavern-helper/runtime/generations/${current.requestId}/tool-batches/${batch.id}/execute`;
    const body = { runtimeExecutionId: runtime.executionId, expectedRevision: batch.revision, catalogRevision: batch.catalogRevision, executionId: 'public-execution', callId: 'public-call', attemptId: 'public-attempt' };
    await expect(http(endpoint, { ...body, catalogRevision: '0'.repeat(64) })).rejects.toThrow(/HTTP 409/);
    expect(calls).toBe(1);
    expect(await http(endpoint, body)).toMatchObject({ executed: true, dispatchAuthorized: false });
    await pending;
    expect(readSettings(directories).extension_settings.tavern_helper.script.scripts[0].data).toEqual({ ran: true, result: 'Final reply.' });
    expect(calls).toBe(2); expect(commands.filter(command => command.action === 'showDialog')).toHaveLength(2);
    expect(bodies[1].messages).toContainEqual(expect.objectContaining({ role: 'tool', tool_call_id: 'public-call', content: '{"found":"hello"}' }));
    await expect(http(endpoint, body)).rejects.toThrow(/HTTP 409/); expect(calls).toBe(2);
    expect(JSON.parse(fs.readFileSync(path.join(root, 'api-v1-generations', `${current.requestId}.json`), 'utf8')).toolBatches[0].calls[0]).toMatchObject({ attemptId: 'public-attempt', result: '{"found":"hello"}' });
});

test.each([false, true])('direct Generate quiet quietToLoud=%s keeps public sentence/reasoning semantics rather than /gen defaults', async quietToLoud => {
    const settings = readSettings(directories);
    settings.power_user.trim_sentences = true;
    settings.power_user.reasoning = { auto_parse: true, prefix: '<think>', suffix: '</think>' };
    writeSettings(directories, settings);
    route = (_req, res) => res.json({ choices: [{ message: { content: '<think>Visible reasoning</think>Complete sentence. unfinished' }, finish_reason: 'stop' }] });
    await connectDisplay();
    const result = await bridge.generate('quiet', { quietToLoud });
    expect(result).toContain('<think>Visible reasoning</think>');
    expect(result.endsWith('unfinished')).toBe(!quietToLoud);
    expect(commands.some(command => command.action === 'writeInput' || command.action === 'takeSourceInput')).toBe(false);
    expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(initial);
});

test('HTTP native VM public Generate retains uncertain output and bound event redelivery cannot replay it', async () => {
    await connectDisplay({ throughHttp: true });
    const settings = readSettings(directories);
    settings.extension_settings.tavern_helper = { script: { enabled: { global: true }, scripts: [{ type: 'script', id: 'uncertain-public', name: 'Uncertain public', enabled: true, data: {}, content: `
        eventOn('uncertain-public', async () => { try { await SillyTavern.getContext().generate('quiet'); insertOrAssignVariables({completed:true},{type:'script'}); } catch { insertOrAssignVariables({uncertain:true},{type:'script'}); } });` }] } };
    writeSettings(directories, settings);
    route = (_req, res) => res.type('application/json').send('{incomplete');
    const mode = readTavernHelperRuntimeMode(createSession(request));
    const runtime = await http('/tavern-helper/runtime/mode', { mode: 'native', expectedRevision: mode.revision, ...selected }, 'PUT');
    const binding = { event: 'uncertain-public', executionId: runtime.executionId, selection: { kind: 'character', id: 'Aria', chatId: 'Chat' }, eventId: randomUUID() };
    await http('/tavern-helper/runtime/events', binding);
    expect(readSettings(directories).extension_settings.tavern_helper.script.scripts[0].data).toEqual({ uncertain: true });
    expect(records()).toEqual([expect.objectContaining({ status: 'unknown', committed: false })]);
    await http('/tavern-helper/runtime/events', binding);
    await http('/tavern-helper/runtime/events', { ...binding, eventId: randomUUID() });
    expect(calls).toBe(1);
    expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(initial);
});
