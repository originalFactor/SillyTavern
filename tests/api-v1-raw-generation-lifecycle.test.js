import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterEach, beforeAll, beforeEach, describe, expect, test } from '@jest/globals';
import { router } from '../dist/src/endpoints/api-v1.js';
import { clearGenerations } from '../dist/src/headless/generation-store.js';
import { readChat, readSettings, writeChat, writeSettings } from '../dist/src/headless/session.js';
import { USER_DIRECTORY_TEMPLATE } from '../dist/src/constants.js';
import { write as writePng } from '../dist/src/character-card-parser.js';
import { setConfigFilePath } from '../dist/src/util.js';

const types = ['normal', 'quiet', 'regenerate', 'continue'];
const environment = { ...process.env };
let root, directories, apiServer, providerServer, base, chatFile, initial, calls, providerMode, providerEntered, enterProvider;
const listen = app => new Promise(resolve => { const server = app.listen(0, '127.0.0.1', () => resolve(server)); });
beforeAll(() => setConfigFilePath(path.resolve('default/config.yaml')));
beforeEach(async () => {
    clearGenerations();
    process.env.SILLYTAVERN_API_V1_ENABLED = 'true';
    process.env.SILLYTAVERN_API_V1_HEADLESSPLUGINS = 'false';
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-raw-lifecycle-'));
    directories = Object.fromEntries(Object.entries(USER_DIRECTORY_TEMPLATE).map(([key, value]) => [key, path.join(root, value)]));
    for (const directory of Object.values(directories)) fs.mkdirSync(directory, { recursive: true });
    const image = fs.readFileSync(path.resolve('default/content/default_Seraphina.png'));
    fs.writeFileSync(path.join(directories.characters, 'Aria.png'), writePng(image, JSON.stringify({ name: 'Aria', description: 'Guide', first_mes: 'Greeting' })));
    const { SECRET_KEYS, writeSecret } = await import('../dist/src/endpoints/secrets.js');
    writeSecret(directories, SECRET_KEYS.CUSTOM, 'raw-lifecycle-fixture');
    fs.mkdirSync(path.join(directories.chats, 'Aria'), { recursive: true });
    chatFile = path.join(directories.chats, 'Aria', 'Chat.jsonl');
    initial = [
        { chat_metadata: { vendor: { keep: true } }, vendorHeader: 'keep' },
        { name: 'Reader', is_user: true, mes: 'Old question' },
        { name: 'Aria', is_user: false, mes: 'Old answer', swipe_id: 1, swipes: ['Unselected', 'Old answer'], swipe_info: [{ extra: { old: 0 } }, { extra: { old: 1 } }], extra: { reasoning: 'Stored reasoning', vendor: 'keep' } },
    ];
    writeChat(chatFile, initial);
    calls = []; providerMode = 'complete';
    providerEntered = new Promise(resolve => { enterProvider = resolve; });
    const provider = express();
    provider.use(express.json());
    provider.post('/v1/chat/completions', (request, response) => {
        calls.push(request.body);
        response.type('text/event-stream');
        if (providerMode === 'complete') {
            response.end(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Reply' } }] })}\n\ndata: [DONE]\n\n`);
        } else {
            response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Partial' } }] })}\n\n`);
            if (providerMode === 'interrupt') response.end();
        }
        enterProvider();
    });
    providerServer = await listen(provider);
    writeSettings(directories, {
        username: 'Reader', main_api: 'openai', power_user: {}, extension_settings: {},
        oai_settings: { chat_completion_source: 'custom', custom_url: `http://127.0.0.1:${providerServer.address().port}/v1`, custom_model: 'fixture', new_chat_prompt: '', continue_nudge_prompt: 'Continue {{lastChatMessage}}', continue_prefill: false },
    });
    const app = express();
    app.use(express.json());
    app.use((request, _response, next) => { request.user = { directories, profile: { handle: 'raw-lifecycle-user' } }; next(); });
    app.use('/api/v1', router);
    apiServer = await listen(app);
    base = `http://127.0.0.1:${apiServer.address().port}/api/v1`;
});
afterEach(async () => {
    for (const server of [apiServer, providerServer]) {
        if (!server) continue;
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
    }
    clearGenerations();
    fs.rmSync(root, { recursive: true, force: true });
    process.env = { ...environment };
});
async function request(url, method = 'GET', body) {
    const response = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
}
function input(type, extra = {}) {
    return { characterId: 'Aria', chatId: 'Chat', clientRequestId: `raw-${type}`, type, input: type === 'continue' ? '' : 'Question', rawPrompt: { ordered_prompts: ['chat_history', 'user_input'] }, ...extra };
}
async function settled(requestId, predicate = value => ['done', 'error', 'unknown', 'cancelled'].includes(value.status) && value.drained) {
    for (let attempt = 0; attempt < 150; attempt++) {
        const response = await request(`/generations/${requestId}`);
        if (response.status !== 200) throw Error(JSON.stringify(response));
        if (predicate(response.body)) return response.body;
        await new Promise(resolve => setTimeout(resolve, 10));
    }
    throw Error('Raw generation did not reach the expected observable state.');
}

describe('raw character generation HTTP lifecycle', () => {
    test.each(types)('%s preview and dispatch share assembly; persistence and restart observation retain native semantics', async type => {
        const body = input(type), original = fs.readFileSync(chatFile);
        const preview = await request('/generations/preview', 'POST', body);
        expect(preview.status).toBe(200);
        expect(preview.body.warnings.rawPrompt).toBe(true);
        expect(fs.readFileSync(chatFile)).toEqual(original);
        expect(calls).toEqual([]);
        const accepted = await request('/generations', 'POST', body);
        expect(accepted.status).toBe(202);
        const result = await settled(accepted.body.requestId);
        expect(result.status).toBe('done');
        expect(result.text).toBe('Reply');
        expect(result.committed).toBe(type !== 'quiet');
        expect(calls).toHaveLength(1);
        expect(calls[0].messages).toEqual(preview.body.messages);
        const chat = readChat(chatFile);
        expect(chat[0]).toMatchObject(initial[0]);
        if (type === 'quiet') {
            expect(fs.readFileSync(chatFile)).toEqual(original);
        } else if (type === 'normal') {
            expect(chat.slice(1, initial.length)).toEqual(initial.slice(1));
            expect(chat.slice(-2).map(row => row.mes)).toEqual(['Question', 'Reply']);
        } else if (type === 'regenerate') {
            expect(chat.slice(1, -1)).toEqual(initial.slice(1, -1));
            expect(chat.at(-1)).toMatchObject({ mes: 'Reply', swipe_id: 2, swipes: ['Unselected', 'Old answer', 'Reply'], extra: { vendor: 'keep' } });
            expect(JSON.stringify(calls[0].messages)).not.toContain('Old answer');
        } else {
            expect(chat.slice(1, -1)).toEqual(initial.slice(1, -1));
            expect(chat.at(-1)).toMatchObject({ mes: 'Old answerReply', swipe_id: 1, swipes: ['Unselected', 'Old answerReply'], extra: { reasoning: 'Stored reasoning', vendor: 'keep' } });
            expect(calls[0].messages.slice(-2)).toEqual([{ role: 'assistant', content: 'Old answer' }, { role: 'system', content: 'Continue Old answer' }]);
        }
        clearGenerations();
        const restored = await request(`/generations/${result.requestId}`);
        expect(restored.body).toMatchObject({ status: 'done', text: 'Reply', committed: type !== 'quiet', restored: true });
        const repeated = await request('/generations', 'POST', body);
        expect(repeated.status).toBe(202);
        expect(repeated.body).toMatchObject({ idempotent: true, requestId: result.requestId });
        expect(calls).toHaveLength(1);
        const conflicting = await request('/generations', 'POST', { ...body, rawPrompt: { ordered_prompts: ['char_description'] } });
        expect(conflicting.status).toBe(409);
        expect(calls).toHaveLength(1);
    });

    test.each(types)('%s squashes raw system messages identically in preview and the actual provider request', async type => {
        const settings = readSettings(directories);
        settings.oai_settings.squash_system_messages = true;
        writeSettings(directories, settings);
        const savedSettings = fs.readFileSync(path.join(directories.root, 'settings.json'));
        const original = fs.readFileSync(chatFile);
        const body = input(type, { rawPrompt: { ordered_prompts: [
            { role: 'system', content: 'First' }, { role: 'system', content: '' }, { role: 'system', content: 'Second' }, 'CHAT_HISTORY', 'UsEr_InPuT',
        ] } });
        const preview = await request('/generations/preview', 'POST', body);
        expect(preview.status).toBe(200);
        expect(preview.body.messages[0]).toEqual({ role: 'system', content: 'First\nSecond' });
        expect(calls).toEqual([]);
        expect(fs.readFileSync(chatFile)).toEqual(original);
        const accepted = await request('/generations', 'POST', body);
        expect(accepted.status).toBe(202);
        expect(await settled(accepted.body.requestId)).toMatchObject({ status: 'done', committed: type !== 'quiet' });
        expect(calls).toHaveLength(1);
        expect(calls[0].messages).toEqual(preview.body.messages);
        expect(fs.readFileSync(path.join(directories.root, 'settings.json'))).toEqual(savedSettings);
        if (type === 'quiet') expect(fs.readFileSync(chatFile)).toEqual(original);
    });

    test.each(types)('%s delivers source message-received arguments only for a committed reply', async type => {
        const inspected = await request('/tavern-helper?scope=global');
        expect(inspected.status).toBe(200);
        const data = { ...inspected.body.data, script: { enabled: { global: true, presets: [], characters: [] }, scripts: [{
            type: 'script', id: 'generation-events', name: 'Generation events', enabled: true,
            content: 'eventOn(tavern_events.MESSAGE_RECEIVED, (messageId, type) => console.info(JSON.stringify([messageId, type])));',
        }] } };
        expect((await request('/tavern-helper', 'PUT', { scope: 'global', expectedRevision: inspected.body.revision, data })).status).toBe(200);
        try {
            const mode = await request('/tavern-helper/runtime');
            const started = await request('/tavern-helper/runtime/mode', 'PUT', { mode: 'native', expectedRevision: mode.body.revision, characterId: 'Aria', chatId: 'Chat' });
            expect(started.status).toBe(200);
            const scriptKey = started.body.scripts[0].key;
            const accepted = await request('/generations', 'POST', input(type));
            expect(accepted.status).toBe(202);
            expect(await settled(accepted.body.requestId)).toMatchObject({ status: 'done', committed: type !== 'quiet' });
            const logs = await request(`/tavern-helper/runtime/scripts/${encodeURIComponent(scriptKey)}/logs`);
            expect(logs.status).toBe(200);
            expect(logs.body.logs.map(entry => entry.message)).toEqual(type === 'quiet' ? [] : [JSON.stringify([readChat(chatFile).length - 1, type])]);
            expect(calls).toHaveLength(1);
        } finally {
            const mode = await request('/tavern-helper/runtime');
            expect((await request('/tavern-helper/runtime/mode', 'PUT', { mode: 'legacy', expectedRevision: mode.body.revision })).status).toBe(200);
        }
    });

    test.each(types)('%s cancellation retains original transcript and never replays a provider request', async type => {
        providerMode = 'hold';
        const original = fs.readFileSync(chatFile), body = input(type);
        const accepted = await request('/generations', 'POST', body);
        expect(accepted.status).toBe(202);
        await providerEntered;
        await settled(accepted.body.requestId, result => result.text === 'Partial');
        const cancelled = await request(`/generations/${accepted.body.requestId}/cancel`, 'POST', {});
        expect(cancelled.status).toBe(202);
        const result = await settled(accepted.body.requestId);
        expect(result.status).toBe('cancelled');
        expect(result.committed).toBe(false);
        expect(result.text).toBe('Partial');
        expect(fs.readFileSync(chatFile)).toEqual(original);
        expect(calls).toHaveLength(1);
        clearGenerations();
        const restored = await request(`/generations/${result.requestId}`);
        expect(restored.body.text).toBe('Partial');
        expect(restored.body.committed).toBe(false);
        expect(calls).toHaveLength(1);
    });

    test.each(types)('%s interrupted SSE is unknown and preserves partial output without a transcript commit', async type => {
        providerMode = 'interrupt';
        const original = fs.readFileSync(chatFile);
        const accepted = await request('/generations', 'POST', input(type));
        expect(accepted.status).toBe(202);
        const result = await settled(accepted.body.requestId);
        expect(result).toMatchObject({ status: 'unknown', text: 'Partial', committed: false });
        expect(fs.readFileSync(chatFile)).toEqual(original);
        clearGenerations();
        const restored = await request(`/generations/${result.requestId}`);
        expect(restored.body).toMatchObject({ status: 'unknown', text: 'Partial', committed: false });
        expect(calls).toHaveLength(1);
    });

    test.each([['regenerate', false], ['continue', false], ['regenerate', true], ['continue', true]])('%s rejects a non-assistant tail (system: %s) without provider dispatch or transcript edits', async (type, system) => {
        writeChat(chatFile, system ? [...initial.slice(0, -1), { name: 'System', is_system: true, mes: 'Not an assistant reply' }] : initial.slice(0, -1));
        const original = fs.readFileSync(chatFile);
        expect((await request('/generations/preview', 'POST', input(type))).status).toBe(409);
        const accepted = await request('/generations', 'POST', input(type));
        expect(accepted.status).toBe(202);
        const result = await settled(accepted.body.requestId);
        expect(result).toMatchObject({ status: 'error', committed: false, providerDispatched: false });
        expect(fs.readFileSync(chatFile)).toEqual(original);
        expect(calls).toEqual([]);
    });
    test('advertises character and group raw separately while rejecting quiet group preview', async () => {
        const capabilities = (await request('/capabilities')).body;
        expect(capabilities.resources.rawPromptLifecycle).toBe(true);
        expect(capabilities.resources.groupChatRawPrompt).toBe(true);
        expect(capabilities.features.groupChats).toBe(false);
        const rejected = await request('/groups/missing/chats/Chat/preview', 'POST', input('quiet'));
        expect(rejected.status).toBe(422);
        expect(rejected.body.error.code).toBe('unsupported');
        expect(calls).toEqual([]);
    });
});
