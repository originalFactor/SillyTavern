import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterEach, beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { router } from '../dist/src/endpoints/api-v1.js';
import { clearGenerations } from '../dist/src/headless/generation-store.js';
import { readChat, readSettings, writeChat, writeSettings } from '../dist/src/headless/session.js';
import { USER_DIRECTORY_TEMPLATE } from '../dist/src/constants.js';
import { write as writePng } from '../dist/src/character-card-parser.js';
import { setConfigFilePath } from '../dist/src/util.js';

const environment = { ...process.env };
const groupUrl = '/groups/RawGroup/chats/GroupChat';
const listen = app => new Promise(resolve => { const server = app.listen(0, '127.0.0.1', () => resolve(server)); });
let root, directories, apiServer, providerServer, base, chatFile, initial, calls, dispatchSnapshots, providerModes;

beforeAll(() => setConfigFilePath(path.resolve('default/config.yaml')));
beforeEach(async () => {
    clearGenerations();
    process.env.SILLYTAVERN_API_V1_ENABLED = 'true';
    process.env.SILLYTAVERN_API_V1_HEADLESSPLUGINS = 'false';
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-group-raw-'));
    directories = Object.fromEntries(Object.entries(USER_DIRECTORY_TEMPLATE).map(([key, value]) => [key, path.join(root, value)]));
    for (const directory of Object.values(directories)) fs.mkdirSync(directory, { recursive: true });
    const png = fs.readFileSync(path.resolve('default/content/default_Seraphina.png'));
    for (const name of ['Aria', 'Bob']) {
        const card = { spec: 'chara_card_v2', spec_version: '2.0', data: { name, description: 'Speaker {{char}}; group {{group}}; reader {{user}}', first_mes: 'Greeting' } };
        fs.writeFileSync(path.join(directories.characters, `${name}.png`), writePng(png, JSON.stringify(card)));
    }
    fs.writeFileSync(path.join(directories.groups, 'RawGroup.json'), JSON.stringify({
        name: 'Raw group', members: ['Aria.png', 'Bob.png'], disabled_members: [], activation_strategy: 1,
        generation_mode: 0, chats: ['GroupChat'], chat_id: 'GroupChat',
    }));
    chatFile = path.join(directories.groupChats, 'GroupChat.jsonl');
    initial = [
        { chat_metadata: { variables: { inputCount: 0 }, note_prompt: '', note_depth: 7, note_interval: 3, note_position: 1, note_role: 0, vendor: { keep: true } }, vendorHeader: 'keep' },
        { name: 'Reader', is_user: true, mes: 'Prior question' },
        { name: 'Aria', is_user: false, mes: 'Old Aria', original_avatar: 'Aria.png', extra: { gen_id: 42 } },
        { name: 'Bob', is_user: false, mes: 'Old Bob', original_avatar: 'Bob.png', swipe_id: 1, swipes: ['Other Bob', 'Old Bob'], swipe_info: [{ extra: { old: 0 } }, { extra: { old: 1 } }], extra: { gen_id: 42, vendor: 'keep' } },
    ];
    writeChat(chatFile, initial);
    fs.writeFileSync(path.join(directories.worlds, 'GroupLore.json'), JSON.stringify({ entries: {
        1: { uid: 1, key: ['stored-token'], keysecondary: [], content: 'GROUP-RAW-LORE {{char}}/{{group}}', order: 100, position: 0, disable: false },
    } }));
    calls = []; dispatchSnapshots = []; providerModes = [];
    const provider = express();
    provider.use(express.json());
    provider.post('/v1/chat/completions', (request, response) => {
        const index = calls.length;
        calls.push(request.body);
        dispatchSnapshots.push({ chat: readChat(chatFile), settings: readSettings(directories) });
        response.type('text/event-stream');
        const mode = providerModes[index] ?? 'complete';
        const text = mode === 'complete' ? `Reply ${index + 1}` : `Partial ${index + 1}`;
        response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`);
        if (mode === 'complete') response.end('data: [DONE]\n\n');
        else if (mode === 'interrupt') response.end();
    });
    providerServer = await listen(provider);
    const { SECRET_KEYS, writeSecret } = await import('../dist/src/endpoints/secrets.js');
    writeSecret(directories, SECRET_KEYS.CUSTOM, 'group-raw-fixture');
    writeSettings(directories, {
        username: 'Reader', main_api: 'openai', power_user: { experimental_macro_engine: true },
        extension_settings: {
            variables: { global: { globalCount: 0 } }, unrelated: { keep: true },
            regex: [
                { placement: [1], findRegex: '/raw-token/g', replaceString: 'stored-token', trimStrings: [], substituteRegex: 0 },
                { placement: [1], findRegex: '/Prior question/g', replaceString: 'Prior prompt {{char}}', trimStrings: [], substituteRegex: 0, promptOnly: true },
            ],
        },
        world_info_settings: { world_info: { globalSelect: ['GroupLore'] }, world_info_depth: 2 },
        oai_settings: {
            chat_completion_source: 'custom', custom_url: `http://127.0.0.1:${providerServer.address().port}/v1`, custom_model: 'fixture',
            new_chat_prompt: '', send_if_empty: 'EMPTY-FILLER', continue_nudge_prompt: 'Continue {{lastChatMessage}} for {{char}}', continue_prefill: false,
            prompts: [{ identifier: 'main', content: 'PRESET-MUST-NOT-APPEAR' }],
        },
    });
    const app = express();
    app.use(express.json());
    app.use((request, _response, next) => { request.user = { directories, profile: { handle: 'group-raw-user' } }; next(); });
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
function input(type = 'normal', extra = {}) {
    return { clientRequestId: `group-raw-${type}`, type, input: type === 'normal' ? 'Question' : '', rawPrompt: { ordered_prompts: ['char_description', 'chat_history', 'user_input'] }, ...extra };
}
async function settled(requestId, predicate = value => ['done', 'error', 'unknown', 'cancelled'].includes(value.status) && value.drained) {
    for (let attempt = 0; attempt < 150; attempt++) {
        const response = await request(`/generations/${requestId}`);
        if (response.status !== 200) throw Error(JSON.stringify(response));
        if (predicate(response.body)) return response.body;
        await new Promise(resolve => setTimeout(resolve, 10));
    }
    throw Error('Raw group generation did not reach the expected observable state.');
}
async function generate(body) {
    const accepted = await request(`${groupUrl}/generations`, 'POST', body);
    expect(accepted.status).toBe(202);
    return settled(accepted.body.requestId);
}
async function observeWithoutReplay(body, result, count) {
    clearGenerations();
    const restored = await request(`/generations/${result.requestId}`);
    expect(restored.status).toBe(200);
    expect(restored.body).toMatchObject({ status: result.status, committed: result.committed, text: result.text, groupProgress: result.groupProgress, restored: true });
    const repeated = await request(`${groupUrl}/generations`, 'POST', body);
    expect(repeated.status).toBe(202);
    expect(repeated.body).toMatchObject({ requestId: result.requestId, idempotent: true });
    expect(calls).toHaveLength(count);
}
const contents = call => call.messages.map(message => message.content);

describe('raw group generation through HTTP admission and journal observation', () => {
    test.each([
        ...['chara_card_v2', 'chara_card_v3'].flatMap(spec => [
            ...[0.25, 0.75].map(roll => ({ label: `${spec} extension 0 and 1 at roll ${roll}`, spec,
                talkativeness: [1, 0], legacy: [0.5, 0.5], roll, members: ['Aria'] })),
            { label: `${spec} null extension as zero`, spec,
                talkativeness: [null, 1], legacy: [1, 0], roll: 0.25, members: ['Bob'] },
            { label: `${spec} missing extension as default, not legacy`, spec,
                talkativeness: [undefined, 1], legacy: [1, 0], roll: 0.75, members: ['Bob'] },
        ]),
        { label: 'V1 legacy 0 and 1 instead of extensions', topLevel: true,
            talkativeness: [0, 1], legacy: [1, 0], roll: 0.75, members: ['Aria'] },
        { label: 'versioned card without data retaining legacy values', spec: 'chara_card_v2', topLevel: true,
            talkativeness: [0, 1], legacy: [1, 0], roll: 0.25, members: ['Aria'] },
    ])('natural HTTP activation honors $label', async ({ spec, topLevel, talkativeness, legacy, roll, members }) => {
        const png = fs.readFileSync(path.resolve('default/content/default_Seraphina.png'));
        const cards = ['Aria', 'Bob'].map((name, index) => {
            const file = path.join(directories.characters, `${name}.png`);
            const data = { name, description: `Speaker ${name}`, first_mes: 'Greeting',
                extensions: { talkativeness: talkativeness[index], vendor: { opaque: ['keep', index] } } };
            const card = { spec, spec_version: spec === 'chara_card_v3' ? '3.0' : '2.0',
                talkativeness: legacy[index], ...(topLevel ? data : { data }), vendor: { opaque: true } };
            const bytes = writePng(png, JSON.stringify(card));
            fs.writeFileSync(file, bytes);
            return { file, bytes };
        });
        const groupFile = path.join(directories.groups, 'RawGroup.json');
        const group = JSON.parse(fs.readFileSync(groupFile, 'utf8'));
        group.activation_strategy = 0;
        fs.writeFileSync(groupFile, JSON.stringify(group));
        const groupBytes = fs.readFileSync(groupFile);
        const random = jest.spyOn(Math, 'random').mockReturnValue(roll);
        let result;
        try {
            result = await generate(input('normal', { rawPrompt: undefined }));
        } finally {
            random.mockRestore();
        }
        expect(result).toMatchObject({ status: 'done', committed: true, groupProgress: {
            members: members.map(name => `${name}.png`),
            completed: members.map((name, index) => ({ member: `${name}.png`, messageIndex: initial.length + 1 + index })),
        } });
        expect(calls).toHaveLength(members.length);
        expect(readChat(chatFile).slice(initial.length)).toMatchObject([
            { is_user: true, mes: 'Question' },
            ...members.map((name, index) => ({ name, original_avatar: `${name}.png`, mes: `Reply ${index + 1}` })),
        ]);
        for (const { file, bytes } of cards) expect(fs.readFileSync(file)).toEqual(bytes);
        expect(fs.readFileSync(groupFile)).toEqual(groupBytes);
    });

    test('saved custom YAML expands for each selected speaker, never during preview or restored observation', async () => {
        const settings = readSettings(directories); settings.oai_settings.custom_include_body = 'routing: "{{char}}/{{group}}/{{incvar::yaml_calls}}"'; writeSettings(directories, settings);
        const body = input(), before = fs.readFileSync(chatFile);
        expect((await request(`${groupUrl}/preview`, 'POST', { ...body, characterId: 'Aria' })).status).toBe(200);
        expect(fs.readFileSync(chatFile)).toEqual(before); expect(calls).toEqual([]);
        const result = await generate(body); expect(result.status).toBe('done');
        expect(calls.map(value => value.routing)).toEqual(['Aria/Aria, Bob/1', 'Bob/Aria, Bob/2']);
        expect(readChat(chatFile)[0].chat_metadata.variables.yaml_calls).toBe(2);
        await observeWithoutReplay(body, result, 2);
        expect(readChat(chatFile)[0].chat_metadata.variables.yaml_calls).toBe(2);
    });

    test.each([true, false])('normal preview matches first dispatch and consumes input once (history: %s)', async history => {
        if (!history) {
            const settings = readSettings(directories);
            settings.extension_settings.regex.push({ placement: [1], findRegex: '/^$/g', replaceString: 'EMPTY-INPUT-REGEX', trimStrings: [], substituteRegex: 0, promptOnly: true });
            writeSettings(directories, settings);
        }
        const ordered_prompts = ['world_info_before', { role: 'system', content: '' }, 'char_description', ...(history ? ['CHAT_HISTORY'] : []), 'UsEr_InPuT'];
        const body = input('normal', { input: '{{incvar::inputCount}}{{incglobalvar::globalCount}} {{user}} raw-token', rawPrompt: { ordered_prompts } });
        const beforeChat = fs.readFileSync(chatFile), beforeSettings = fs.readFileSync(path.join(root, 'settings.json'));
        const preview = await request(`${groupUrl}/preview`, 'POST', { ...body, characterId: 'Aria' });
        expect(preview.status).toBe(200);
        expect(preview.body.warnings).toMatchObject({ rawPrompt: true, macroStateChanges: { local: true, global: true } });
        expect(fs.readFileSync(chatFile)).toEqual(beforeChat);
        expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(beforeSettings);
        expect(calls).toEqual([]);
        const result = await generate(body);
        expect(result).toMatchObject({ status: 'done', targetKind: 'group', committed: true, groupProgress: {
            members: ['Aria.png', 'Bob.png'], completed: [{ member: 'Aria.png', messageIndex: 5 }, { member: 'Bob.png', messageIndex: 6 }],
        } });
        expect(calls).toHaveLength(2);
        expect(calls[0].messages).toEqual(preview.body.messages);
        expect(contents(calls[0])).toContain('Speaker Aria; group Aria, Bob; reader Reader');
        expect(contents(calls[1])).toContain('Speaker Bob; group Aria, Bob; reader Reader');
        expect(contents(calls[0])).toContain('GROUP-RAW-LORE Aria/Aria, Bob');
        expect(JSON.stringify(calls)).not.toContain('PRESET-MUST-NOT-APPEAR');
        expect(contents(calls[0]).filter(text => text.includes('stored-token'))).toEqual(['11 Reader stored-token']);
        if (history) {
            expect(contents(calls[0])).toContain('Prior prompt Aria');
            expect(contents(calls[1])).toContain('Prior prompt Bob');
            expect(contents(calls[1]).filter(text => text.includes('stored-token'))).toEqual(['11 Reader stored-token']);
            expect(contents(calls[1])).toContain('Aria: Reply 1');
        } else {
            expect(contents(calls[1]).some(text => text.includes('stored-token'))).toBe(false);
            expect(contents(calls[1])).not.toContain('EMPTY-FILLER');
            expect(contents(calls[1])).not.toContain('EMPTY-INPUT-REGEX');
        }
        expect(dispatchSnapshots[0].chat.slice(1)).toEqual(initial.slice(1));
        expect(dispatchSnapshots[0].chat[0].chat_metadata.variables.inputCount).toBe(1);
        expect(dispatchSnapshots[0].settings.extension_settings.variables.global.globalCount).toBe(1);
        expect(dispatchSnapshots[1].chat.at(-1)).toMatchObject({ name: 'Aria', mes: 'Reply 1', original_avatar: 'Aria.png' });
        const chat = readChat(chatFile);
        expect(chat[0]).toMatchObject({ vendorHeader: 'keep', chat_metadata: { vendor: { keep: true }, variables: { inputCount: 1 } } });
        expect(chat.slice(1, initial.length)).toEqual(initial.slice(1));
        expect(chat.slice(-3).map(row => row.mes)).toEqual(['11 Reader stored-token', 'Reply 1', 'Reply 2']);
        expect(chat.slice(-2).map(row => [row.name, row.original_avatar, row.extra.gen_id])).toEqual([
            ['Aria', 'Aria.png', result.groupProgress.generationId], ['Bob', 'Bob.png', result.groupProgress.generationId],
        ]);
        expect(readSettings(directories).extension_settings).toMatchObject({ variables: { global: { globalCount: 1 } }, unrelated: { keep: true } });
        expect((await request(groupUrl)).status).toBe(200);
        await observeWithoutReplay(body, result, 2);
        const conflicting = await request(`${groupUrl}/generations`, 'POST', { ...body, rawPrompt: { ordered_prompts: ['char_personality'] } });
        expect(conflicting.status).toBe(409);
        expect(calls).toHaveLength(2);
        expect(readChat(chatFile)[0].chat_metadata.variables.inputCount).toBe(1);
        expect(readSettings(directories).extension_settings.variables.global.globalCount).toBe(1);
    });

    test('empty-input turns retain per-member historical user transforms without staging another user row', async () => {
        const result = await generate(input('normal', { input: '' }));
        expect(result).toMatchObject({ status: 'done', committed: true });
        expect(calls).toHaveLength(2);
        expect(contents(calls[0])).toContain('Prior prompt Aria');
        expect(contents(calls[0])).toContain('EMPTY-FILLER');
        expect(contents(calls[1])).toContain('Prior prompt Bob');
        expect(contents(calls[1])).not.toContain('EMPTY-FILLER');
        expect(contents(calls[1])).toContain('Aria: Reply 1');
        const chat = readChat(chatFile);
        expect(chat.slice(0, initial.length)).toEqual(initial);
        expect(chat.slice(initial.length).map(row => ({ name: row.name, is_user: row.is_user, mes: row.mes }))).toEqual([
            { name: 'Aria', is_user: false, mes: 'Reply 1' },
            { name: 'Bob', is_user: false, mes: 'Reply 2' },
        ]);
    });

    test.each([0, 1])('regenerate failure at member %s preserves the atomic batch boundary and completed replacements', async failingMember => {
        providerModes = failingMember === 0 ? ['interrupt'] : ['complete', 'interrupt'];
        const body = input('regenerate'), before = fs.readFileSync(chatFile);
        const preview = await request(`${groupUrl}/preview`, 'POST', { ...body, characterId: 'Aria' });
        expect(preview.status).toBe(200);
        expect(fs.readFileSync(chatFile)).toEqual(before);
        const result = await generate(body);
        const completed = failingMember === 0 ? [] : [{ member: 'Aria.png', messageIndex: 2 }];
        expect(result).toMatchObject({ status: 'unknown', committed: failingMember === 1, groupProgress: { members: ['Aria.png', 'Bob.png'], completed } });
        expect(result.text).toContain(`Partial ${failingMember + 1}`);
        expect(calls).toHaveLength(failingMember + 1);
        expect(calls[0].messages).toEqual(preview.body.messages);
        expect(JSON.stringify(calls)).not.toContain('Old Aria');
        expect(JSON.stringify(calls)).not.toContain('Old Bob');
        if (failingMember === 0) expect(fs.readFileSync(chatFile)).toEqual(before);
        else {
            const chat = readChat(chatFile);
            expect(chat.slice(0, 2)).toEqual(initial.slice(0, 2));
            expect(chat.slice(2)).toHaveLength(1);
            expect(chat[2]).toMatchObject({ name: 'Aria', mes: 'Reply 1', original_avatar: 'Aria.png', extra: { gen_id: result.groupProgress.generationId } });
            expect(chat[2].extra.gen_id).not.toBe(42);
        }
        await observeWithoutReplay(body, result, failingMember + 1);
    });

    test.each([false, true])('continue selects the last speaker and preserves the real target (replacement history: %s)', async replacement => {
        const rawPrompt = {
            ordered_prompts: ['chat_history', 'user_input', { role: 'system', content: 'Caller tail' }], max_chat_history: 0,
            ...(replacement ? { overrides: { chat_history: { prompts: [{ role: 'assistant', content: 'Virtual reply' }] } } } : {}),
        };
        const body = input('continue', { rawPrompt });
        const before = fs.readFileSync(chatFile);
        const wrongSpeaker = await request(`${groupUrl}/preview`, 'POST', { ...body, characterId: 'Aria' });
        expect(wrongSpeaker.status).toBe(409);
        const preview = await request(`${groupUrl}/preview`, 'POST', { ...body, characterId: 'Bob' });
        expect(preview.status).toBe(200);
        expect(fs.readFileSync(chatFile)).toEqual(before);
        const result = await generate(body);
        expect(result).toMatchObject({ status: 'done', committed: true, groupProgress: { members: ['Bob.png'], completed: [{ member: 'Bob.png', messageIndex: 3 }] } });
        expect(calls).toHaveLength(1);
        expect(calls[0].messages).toEqual(preview.body.messages);
        expect(calls[0].messages).toEqual([
            ...(replacement ? [{ role: 'assistant', content: 'Virtual reply' }] : []),
            { role: 'system', content: 'Caller tail' }, { role: 'assistant', content: 'Bob: Old Bob' },
            { role: 'system', content: 'Continue Old Bob for Bob' },
        ]);
        const chat = readChat(chatFile);
        expect(chat.slice(0, -1)).toEqual(initial.slice(0, -1));
        expect(chat.at(-1)).toMatchObject({ name: 'Bob', original_avatar: 'Bob.png', mes: 'Old BobReply 1', swipe_id: 1, swipes: ['Other Bob', 'Old BobReply 1'], extra: { gen_id: 42, vendor: 'keep' } });
        await observeWithoutReplay(body, result, 1);
    });

    test('cancelling the second member preserves the first commit without publishing or replaying the pending row', async () => {
        providerModes = ['complete', 'hold'];
        const body = input();
        const accepted = await request(`${groupUrl}/generations`, 'POST', body);
        expect(accepted.status).toBe(202);
        await settled(accepted.body.requestId, value => value.groupProgress?.completed.length === 1 && value.text.includes('Partial 2'));
        const cancelled = await request(`/generations/${accepted.body.requestId}/cancel`, 'POST', {});
        expect(cancelled.status).toBe(202);
        const result = await settled(accepted.body.requestId);
        expect(result).toMatchObject({ status: 'cancelled', committed: true, groupProgress: { members: ['Aria.png', 'Bob.png'], completed: [{ member: 'Aria.png', messageIndex: 5 }] } });
        expect(result.text).toContain('Partial 2');
        expect(calls).toHaveLength(2);
        const chat = readChat(chatFile);
        expect(chat.slice(0, initial.length)).toEqual(initial);
        expect(chat.slice(initial.length).map(row => row.mes)).toEqual(['Question', 'Reply 1']);
        expect(chat.at(-1)).toMatchObject({ name: 'Aria', original_avatar: 'Aria.png', extra: { gen_id: result.groupProgress.generationId } });
        expect(dispatchSnapshots[1].chat).toEqual(chat);
        await observeWithoutReplay(body, result, 2);
    });

    test('rejects conflicting raw plans and quiet group requests before admission or provider dispatch', async () => {
        const chat = fs.readFileSync(chatFile), settings = fs.readFileSync(path.join(root, 'settings.json'));
        const conflict = input('normal', { promptOverrides: { char_description: 'Conflicting field' } });
        for (const route of [`${groupUrl}/preview`, `${groupUrl}/generations`]) {
            const rejected = await request(route, 'POST', { ...conflict, characterId: 'Aria' });
            expect(rejected.status).toBe(400);
            expect(rejected.body.error.code).toBe('validation');
        }
        const quiet = await request(`${groupUrl}/generations`, 'POST', input('quiet'));
        expect(quiet.status).toBe(422);
        expect(quiet.body.error.code).toBe('unsupported');
        expect(calls).toEqual([]);
        expect(fs.readFileSync(chatFile)).toEqual(chat);
        expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(settings);
    });
});
