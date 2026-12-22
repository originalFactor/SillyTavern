import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterEach, beforeAll, beforeEach, expect, test } from '@jest/globals';
import { USER_DIRECTORY_TEMPLATE } from '../dist/src/constants.js';
import { write as writePng } from '../dist/src/character-card-parser.js';
import { clearGenerations } from '../dist/src/headless/generation-store.js';
import { createSession, readChat, readSettings, writeChat, writeSettings } from '../dist/src/headless/session.js';
import { emitTavernHelperRuntimeEvent, readTavernHelperRuntimeMode, setTavernHelperRuntimeMode, stopAllTavernHelperRuntimes } from '../dist/src/headless/tavern-helper-runtime.js';
import { serverDirectory } from '../dist/src/server-directory.js';
import { setConfigFilePath } from '../dist/src/util.js';

const selection = { characterId: 'Aria', chatId: 'Chat' };
const initial = [{ chat_metadata: {} }, { name: 'Aria', is_user: false, mes: 'Final assistant' }];
const oldEnvironment = { ...process.env };
let root, directories, server, sourceRequest, bodies;

beforeAll(() => { setConfigFilePath(path.join(serverDirectory, 'default/config.yaml')); });
beforeEach(async () => {
    process.env.SILLYTAVERN_API_V1_HEADLESSPLUGINS = 'true';
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-helper-raw-empty-depth-'));
    directories = Object.fromEntries(Object.entries(USER_DIRECTORY_TEMPLATE).map(([key, value]) => [key, path.join(root, value)]));
    for (const directory of Object.values(directories)) fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(path.join(directories.characters, 'Aria.png'), writePng(fs.readFileSync(path.join(serverDirectory, 'default/content/default_Seraphina.png')), JSON.stringify({ name: 'Aria', description: 'Guide' })));
    fs.mkdirSync(path.join(directories.chats, 'Aria'), { recursive: true });
    writeChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'), initial);
    bodies = [];
    const app = express();
    app.use(express.json());
    app.post('/v1/chat/completions', (req, res) => {
        bodies.push(req.body);
        res.json({ choices: [{ index: 0, message: { role: 'assistant', content: 'Reply' }, finish_reason: 'stop' }] });
    });
    server = await new Promise(resolve => { const value = app.listen(0, '127.0.0.1', () => resolve(value)); });
    sourceRequest = { user: { directories, profile: { handle: 'raw-empty-depth-owner' } }, headers: {} };
    const { SECRET_KEYS, writeSecret } = await import('../dist/src/endpoints/secrets.js');
    writeSecret({ root }, SECRET_KEYS.CUSTOM, 'raw-empty-depth-test-credential');
    writeSettings(directories, {
        main_api: 'openai',
        oai_settings: { chat_completion_source: 'custom', custom_url: `http://127.0.0.1:${server.address().port}/v1`, custom_model: 'gpt-4', send_if_empty: '', new_chat_prompt: '', squash_system_messages: false },
        extension_settings: {},
    });
});
afterEach(async () => {
    await stopAllTavernHelperRuntimes();
    clearGenerations();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
    process.env = { ...oldEnvironment };
});

test.each(['raw', 'named'].flatMap(mode => [undefined, ''].map(userInput => [mode, userInput])))('%s history-only plan counts an empty temporary user for depth injections (input=%p)', async (mode, userInput) => {
    fs.writeFileSync(path.join(directories.openAI_Settings, 'History only.json'), JSON.stringify({
        prompts: [{ identifier: 'chatHistory', marker: true }],
        prompt_order: [{ character_id: 100001, order: [{ identifier: 'chatHistory', enabled: true }] }],
    }));
    const config = {
        ...(userInput === undefined ? {} : { user_input: userInput }),
        injects: [{ position: 'in_chat', depth: 1, role: 'system', content: 'After final assistant' }],
        ...(mode === 'raw' ? { ordered_prompts: ['chat_history'] } : { preset_name: 'History only' }),
    };
    const settings = readSettings(directories);
    settings.extension_settings.tavern_helper = { script: { enabled: { global: true }, scripts: [{
        type: 'script', id: 'raw-empty-depth', name: 'Raw empty depth', enabled: true, data: {},
        content: `eventOn('raw-empty-depth', async () => {
            const result = await ${mode === 'raw' ? 'generateRaw' : 'generate'}(${JSON.stringify(config)});
            insertOrAssignVariables({ result }, { type: 'script' });
        });`,
    }] } };
    writeSettings(directories, settings);
    const session = createSession(sourceRequest), runtimeMode = readTavernHelperRuntimeMode(session);
    await setTavernHelperRuntimeMode(session, { mode: 'native', expectedRevision: runtimeMode.revision, ...selection }, sourceRequest);
    await emitTavernHelperRuntimeEvent(session, 'raw-empty-depth');

    expect(readSettings(directories).extension_settings.tavern_helper.script.scripts[0].data.result).toBe('Reply');
    expect(bodies).toHaveLength(1);
    expect(bodies[0].messages).toEqual([
        { role: 'assistant', content: 'Final assistant' },
        { role: 'system', content: 'After final assistant' },
    ]);
    expect(readSettings(directories).oai_settings).toEqual(settings.oai_settings);
    expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(initial);
});

 test('raw generation inserts each World Info depth entry once', async () => {
    const config = readSettings(directories);
    config.world_info_settings = { world_info: { globalSelect: ['Probe'] }, world_info_depth: 1, world_info_budget: 100 };
    fs.writeFileSync(path.join(directories.worlds, 'Probe.json'), JSON.stringify({ entries: {
        0: { uid: 0, key: ['needle'], keysecondary: [], position: 4, depth: 1, role: 0, order: 100, content: 'Depth worldbook entry' },
    } }));
    config.extension_settings.tavern_helper = { script: { enabled: { global: true }, scripts: [{
        type: 'script', id: 'raw-worldbook-depth', name: 'Raw Worldbook Depth', enabled: true, data: {},
        content: `eventOn('raw-worldbook-depth', async () => {
            const result = await generateRaw({ user_input: 'needle', ordered_prompts: ['chat_history'] });
            insertOrAssignVariables({ result }, { type: 'script' });
        });`,
    }] } };
    writeSettings(directories, config);
    const session = createSession(sourceRequest), runtimeMode = readTavernHelperRuntimeMode(session);
    await setTavernHelperRuntimeMode(session, { mode: 'native', expectedRevision: runtimeMode.revision, ...selection }, sourceRequest);
    await emitTavernHelperRuntimeEvent(session, 'raw-worldbook-depth');

    expect(readSettings(directories).extension_settings.tavern_helper.script.scripts[0].data.result).toBe('Reply');
    expect(bodies).toHaveLength(1);
    const depthEntries = bodies[0].messages.filter(message => message.content === 'Depth worldbook entry');
    expect(depthEntries).toHaveLength(1);
    expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(initial);
});
