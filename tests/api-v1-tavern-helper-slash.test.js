import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import express from 'express';
import { parseHTML } from 'linkedom';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { router } from '../dist/src/endpoints/api-v1.js';
import { DEFAULT_USER, USER_DIRECTORY_TEMPLATE } from '../dist/src/constants.js';
import { createChat, listCharacters, readCharacter, readSettings, resolveChatPath, writeChat, writeSettings } from '../dist/src/headless/session.js';
import { saveCharacter } from '../dist/src/headless/character-management.js';
import { captureTavernHelperIgnoredMessages, stopAllTavernHelperRuntimes } from '../dist/src/headless/tavern-helper-runtime.js';
import { resolveNativeGroupMember } from '../dist/src/headless/slash-group-member.js';
import { publicTextCompletionSettings } from '../dist/src/headless/tavern-helper-context.js';
import { saveGroup } from '../dist/src/headless/group-management.js';
import { getChatWorldBook, saveChatWorldBook } from '../dist/src/headless/world-info-management.js';
import { serverDirectory } from '../dist/src/server-directory.js';
import { setConfigFilePath } from '../dist/src/util.js';
import { createGeneration, fail } from '../dist/src/headless/generation-store.js';
import { clearNativeDisplaySurfaces } from '../dist/src/headless/tavern-helper-display-transport.js';
import { collectNativeHelperExtensionPrompts, finishNativeHelperPromptGeneration } from '../dist/src/headless/tavern-helper-generation.js';
import { removeNativeScriptInjections, saveNativeScriptInjection } from '../dist/src/headless/tavern-helper-script-injections.js';

let root, directories, otherDirectories, server, base;
const scriptKey = 'global:global:slash-script';
const slashPath = `/tavern-helper/runtime/scripts/${encodeURIComponent(scriptKey)}/slash`;
const script = {
    type: 'script', id: 'slash-script', name: 'Slash owner', enabled: true,
    content: "console.info(await triggerSlash('/pass helper result'));", info: '', data: {},
    button: { enabled: true, buttons: [] }, export_with: { data: true, button: true },
};
const settings = () => ({ main_api: 'openai', oai_settings: { chat_completion_source: 'openai', openai_model: 'test' },
    extension_settings: { tavern_helper: { script: { enabled: { global: true }, scripts: [script] } } }, future: { keep: true } });
function userDirectories(directory) {
    const result = Object.fromEntries(Object.entries(USER_DIRECTORY_TEMPLATE).map(([key, value]) => [key, path.join(directory, value)]));
    for (const entry of Object.values(result)) fs.mkdirSync(entry, { recursive: true });
    writeSettings(result, settings());
    return result;
}
async function request(endpoint, method = 'GET', body, foreign = false) {
    const response = await fetch(base + endpoint, { method, headers: { 'Content-Type': 'application/json', Connection: 'close', ...(foreign ? { 'X-Test-Account': 'other' } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: await response.json(), headers: response.headers };
}
async function eventually(read, accepts, attempts = 100) {
    for (let attempt = 0; attempt < attempts; attempt++) {
        const value = await read();
        if (accepts(value)) return value;
        await new Promise(resolve => setTimeout(resolve, 5));
    }
    throw Error('Expected Slash observation did not settle.');
}
async function activate(selection = {}) {
    const mode = await request('/tavern-helper/runtime');
    expect((await request('/tavern-helper/runtime/mode', 'PUT', { mode: 'native', expectedRevision: mode.body.revision, ...selection })).status).toBe(200);
    const catalog = await request(slashPath);
    if (catalog.status !== 200) throw Error(JSON.stringify({ catalog: catalog.body, runtime: (await request('/tavern-helper/runtime')).body }));
    expect(catalog.status).toBe(200);
    return catalog.body;
}
function observe(instanceId, commandId) {
    return request(`${slashPath}/${commandId}?instanceId=${encodeURIComponent(instanceId)}`);
}
async function settled(instanceId, commandId, attempts = 100) {
    const response = await eventually(() => observe(instanceId, commandId), value => value.body.finishedAt !== undefined, attempts);
    expect(response.status).toBe(200);
    return response.body;
}
async function injectionFilterOwner() {
    const configuration = settings();
    writeSettings(directories, configuration);
    const session = { handle: 'slash-owner', directories, settings: configuration, extensionSettings: configuration.extension_settings, userName: 'Reader', characterAvatar: '' };
    await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria' } });
    createChat(session, 'Aria', 'owned-filter', 'Greeting', 'Aria');
    const selection = { characterId: 'Aria', chatId: 'owned-filter' };
    const { instanceId } = await activate(selection);
    const run = async command => {
        const commandId = randomUUID();
        expect((await request(slashPath, 'POST', { instanceId, commandId, command })).status).toBe(202);
        const observation = await settled(instanceId, commandId);
        expect(observation).toMatchObject({ status: 'done' });
        return observation.result.pipe;
    };
    return { session, selection, run, collect: signal => collectNativeHelperExtensionPrompts(session, selection, signal) };
}
beforeAll(async () => {
    process.env.SILLYTAVERN_API_V1_ENABLED = 'true';
    setConfigFilePath(path.join(serverDirectory, 'default/config.yaml'));
    const app = express();
    app.use(express.json({ limit: '2mb' }));
    app.use((req, _response, next) => {
        const foreign = req.headers['x-test-account'] === 'other';
        req.user = { profile: { ...DEFAULT_USER, handle: foreign ? 'slash-other' : 'slash-owner' }, directories: foreign ? otherDirectories : directories };
        next();
    });
    app.use('/api/v1', router);
    server = await new Promise(resolve => { const result = app.listen(0, '127.0.0.1', () => resolve(result)); });
    base = `http://127.0.0.1:${server.address().port}/api/v1`;
});
beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-helper-slash-http-'));
    directories = userDirectories(path.join(root, 'owner'));
    otherDirectories = userDirectories(path.join(root, 'other'));
});
afterEach(async () => { clearNativeDisplaySurfaces(); await stopAllTavernHelperRuntimes(); fs.rmSync(root, { recursive: true, force: true }); });
afterAll(async () => { delete process.env.SILLYTAVERN_API_V1_ENABLED; if (server) await new Promise(resolve => server.close(resolve)); });

describe('instance-bound native Tavern Helper Slash HTTP', () => {
    test('saved connection selectors query the current account while command receipts keep their original value', async () => {
        const { instanceId } = await activate();
        const input = { instanceId, commandId: randomUUID(), command: '/model' };
        expect((await request(slashPath, 'POST', input)).body.admitted).toBe(true);
        expect(await settled(instanceId, input.commandId)).toMatchObject({ status: 'done', result: { pipe: 'test' } });
        const current = readSettings(directories);
        current.oai_settings.openai_model = 'new-selection';
        writeSettings(directories, current);
        expect((await request(slashPath, 'POST', input)).body.admitted).toBe(false);
        expect((await settled(instanceId, input.commandId)).result.pipe).toBe('test');
        const next = { ...input, commandId: randomUUID() };
        expect((await request(slashPath, 'POST', next)).body.admitted).toBe(true);
        expect((await settled(instanceId, next.commandId)).result.pipe).toBe('new-selection');
    });

    test('native timestampToMoment localizes VM dates and legacy timestamps without sharing cached moments or prototypes', async () => {
        const config = settings();
        config.extension_settings.tavern_helper.script.scripts = [{ ...script, content: `
            const { timestampToMoment: parse } = SillyTavern.getContext();
            const date = new Date('2024-07-12T01:31:37.123Z');
            const retained = parse(date);
            const formats = [date, date.toISOString(), 1720747897123, '1720747897123', '2024-07-12@01h31m37s123ms',
                '2024-7-12@1h31m37s', '2024-7-12 @01h 31m 37s 2ms', '0'].map(input => parse(input).toISOString());
            const errors = [new Date(NaN), 1e100, '1'.repeat(1025)].map(input => {
                try { parse(input); } catch (error) { return error.name; }
            });
            console.info('dates:' + JSON.stringify([formats, parse('June 19, 2023 2:20pm').format('YYYY-MM-DD HH:mm'),
                parse('2024-07-12T01:31:37').format('LL LT'), retained.locale(), moment.locale(),
                moment.isMoment(retained), retained === SillyTavern.timestampToMoment(date), errors,
                [undefined, null, '', 0, -1, 'not a date', Infinity, NaN].every(input => !parse(input).isValid())]));
            for (let i = 1; i <= 4096; i++) parse(i);
            console.info('evicted:' + (parse(date) !== retained && retained.valueOf() === date.getTime()));
            moment.fn.privateField = true;
            parse(7).add(1, 'day');
            moment.locale('fr');
        ` }, { ...script, id: 'date-reader', content: `
            eventOn('date-probe', () => {
                const date = SillyTavern.timestampToMoment(7);
                console.info('isolated:' + JSON.stringify([date.valueOf(), !!date.privateField, window.moment.locale()]));
            });
        ` }];
        writeSettings(directories, config);
        await activate({ nativeContext: { locale: 'zh-CN' } });
        expect((await request('/tavern-helper/runtime/events', 'POST', { event: 'date-probe' })).status).toBe(200);
        const logs = async key => (await request('/tavern-helper/runtime/scripts/' + encodeURIComponent(key) + '/logs')).body.logs.map(entry => entry.message);
        const first = await logs(scriptKey);
        const iso = '2024-07-12T01:31:37.123Z';
        expect(first).toContain('dates:' + JSON.stringify([[iso, iso, iso, iso, iso, '2024-07-12T01:31:37.000Z', '2024-07-12T01:31:37.002Z', '1970-01-01T00:00:00.000Z'],
            '2023-06-19 14:20', '2024年7月12日 01:31', 'zh-cn', 'en', true, true, Array(3).fill('RangeError'), true]));
        expect(first).toContain('evicted:true');
        expect(await logs('global:global:date-reader')).toContain('isolated:[7,false,"en"]');
    });

    test('native character extension writes merge fields and distinguish missing filters, null and deletion', async () => {
        const session = { handle: 'slash-owner', directories };
        for (const name of ['Ada', 'Bea']) {
            const extensions = { vendor: { keep: 42, obsolete: true, tags: [1, 2] }, ...(name === 'Ada' ? { match: null } : {}) };
            await saveCharacter(session, { characterId: name, card: { spec: 'chara_card_v3', spec_version: '3.0', data: { name, extensions, opaque: { preserve: true } } } });
        }
        const config = settings();
        config.extension_settings.tavern_helper.script.scripts = [{ ...script, content: `
            eventOn('write-fields', async () => {
                const ctx = SillyTavern.getContext(), unset = ctx.constants.unset;
                const merged = await ctx.writeExtensionFieldBulk(null, 'vendor', { tags: [3], obsolete: unset }, { filterPath: 'data.extensions.match' });
                const created = await SillyTavern.writeExtensionFieldBulk(['Bea.png', 'Unknown.png'], 'extra', null);
                const removed = await ctx.writeExtensionFieldBulk([], 'extra', SillyTavern.constants.unset);
                const index = getCharacterIds().indexOf('Ada.png');
                await ctx.writeExtensionField(index, 'match', '__@@UNSET@@__');
                await TavernHelper._th_impl.writeExtensionField(String(index), 'vendor.nested', null);
                console.info('fields:' + JSON.stringify([merged, created, removed, ctx.characters.find(c => c.avatar === 'Ada.png').data.extensions]));
            });
        ` }];
        writeSettings(directories, config);
        await activate();
        expect((await request('/tavern-helper/runtime/events', 'POST', { event: 'write-fields' })).status).toBe(200);
        const logs = (await request('/tavern-helper/runtime/scripts/' + encodeURIComponent(scriptKey) + '/logs')).body.logs;
        const extensions = { vendor: { keep: 42, tags: [3], nested: null } };
        expect(JSON.parse(logs.find(entry => entry.message.startsWith('fields:')).message.slice(7))).toEqual([
            { updated: ['Ada.png'], skipped: ['Bea.png'], failed: [] },
            { updated: ['Bea.png'], skipped: [], failed: ['Unknown.png'] },
            { updated: ['Bea.png'], skipped: ['Ada.png'], failed: [] }, extensions,
        ]);
        expect((await readCharacter(session, 'Ada')).raw).toEqual({ spec: 'chara_card_v3', spec_version: '3.0', data: { name: 'Ada', extensions, opaque: { preserve: true } } });
        expect((await readCharacter(session, 'Bea')).data.extensions).toEqual({ vendor: { keep: 42, obsolete: true, tags: [1, 2] } });
    });

    test('native character extension batches validate before writing and report active generation separately', async () => {
        const session = { handle: 'slash-owner', directories };
        for (const name of ['Ada', 'Bea']) await saveCharacter(session, { characterId: name, card: { name, extensions: {} } });
        const config = settings();
        config.extension_settings.tavern_helper.script.scripts = [{ ...script, content: `
            eventOn('bulk-write', async () => {
                const { writeExtensionFieldBulk: write } = SillyTavern;
                let errors = 0;
                for (const args of [[['Ada.png', '../Bad.png'], 'bad', 1], [null, 'constructor.x', 1], [[], 'bad', NaN], ['Ada.png', 'bad', 1]]) {
                    try { await write(...args); } catch { errors++; }
                }
                console.info('bulk:' + JSON.stringify([errors, await write(['Bea.png', 'Ada.png', 'Ada.png'], 'ok', true)]));
            });
        ` }];
        writeSettings(directories, config);
        await activate();
        const { record } = createGeneration({ handle: session.handle, directories, characterId: 'Bea', chatId: 'Main', type: 'normal', clientRequestId: randomUUID() });
        try {
            expect((await request('/tavern-helper/runtime/events', 'POST', { event: 'bulk-write' })).status).toBe(200);
            const logs = (await request('/tavern-helper/runtime/scripts/' + encodeURIComponent(scriptKey) + '/logs')).body.logs;
            expect(logs.map(entry => entry.message)).toContain('bulk:' + JSON.stringify([4, { updated: ['Ada.png'], skipped: [], failed: ['Bea.png'] }]));
            expect((await readCharacter(session, 'Ada')).data.extensions).toEqual({ ok: true });
            expect((await readCharacter(session, 'Bea')).data.extensions).toEqual({});
        } finally { fail(record, 'validation', 'Fixture finished before dispatch.'); }
    });

    test.each([false, true])('native context import provenance uses source order and catalog indexes (selected=%s)', async selected => {
        const session = { handle: 'slash-owner', directories, settings: {}, extensionSettings: {}, userName: 'Reader', characterAvatar: '' };
        const sources = [
            [{ chub: { full_path: 'user/a' } }, 'https://chub.ai/characters/user/a'],
            [{ pygmalion_id: 'b' }, 'https://pygmalion.chat/b'],
            [{ github_repo: 'owner/c' }, 'https://github.com/owner/c'],
            [{ source_url: 'https://example.org/card' }, 'https://example.org/card'],
            [{ risuai: { source: ['risurealm:d:other'] } }, 'https://realm.risuai.net/character/d'],
            [{ perchance_data: { slug: 'e' } }, 'https://perchance.org/ai-character-chat?data=e'],
            [{}, ''],
        ];
        for (const [index] of sources.entries()) {
            const name = 'Card' + index, extensions = Object.assign({}, ...sources.slice(index).map(([value]) => value));
            await saveCharacter(session, { characterId: name, card: { spec: 'chara_card_v3', spec_version: '3.0', data: { name, extensions } } });
        }
        const configuration = settings();
        configuration.extension_settings.tavern_helper.script.scripts = [{ ...script, content: `
            const ctx = SillyTavern.getContext(), { getCharacterSource } = ctx;
            const byCard = getCharacterIds().map((avatar, index) => [avatar, getCharacterSource(String(index))]);
            console.info('provenance:' + JSON.stringify([SillyTavern.getCharacterSource(), byCard.sort(),
                [null, -1, '01', 99, 'Card0.png', 'constructor'].map(index => getCharacterSource(index))]));
            const file = 'A & B#.png';
            const id = ctx.uuidv4();
            console.info('utilities:' + JSON.stringify([ctx.getThumbnailUrl('avatar', file), SillyTavern.getThumbnailUrl('persona', file, true),
                ctx.humanizedDateTime(new Date(2024, 0, 2, 3, 4, 5, 6).getTime()), id, SillyTavern.uuidv4()]));
        ` }];
        writeSettings(directories, configuration);
        await activate(selected ? { characterId: 'Card2' } : {});
        const logs = (await request(`/tavern-helper/runtime/scripts/${encodeURIComponent(scriptKey)}/logs`)).body.logs.map(entry => entry.message);
        expect(logs).toContain('provenance:' + JSON.stringify([selected ? sources[2][1] : '',
            sources.map(([, url], index) => ['Card' + index + '.png', url]), ['', '', '', '', '', '']]));
        const utilities = JSON.parse(logs.find(line => line.startsWith('utilities:')).slice('utilities:'.length));
        const uuid = expect.stringMatching(/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
        expect(utilities).toEqual(['/thumbnail?type=avatar&file=A%20%26%20B%23.png',
            expect.stringMatching(/^\/thumbnail\?type=persona&file=A%20%26%20B%23.png&t=\d+$/), '2024-01-02@03h04m05s006ms', uuid, uuid]);
        expect(utilities[3]).not.toBe(utilities[4]);
    });

    test('native context import provenance preserves detached non-string explicit sources ahead of fallback providers', async () => {
        const session = { handle: 'slash-owner', directories };
        const values = [{ opaque: ['literal', 7], api_key: 'private-source-field' }, ['literal', 7], 17, true, 0, false, null, ''];
        for (const [index, value] of values.entries()) {
            const name = 'Origin' + index;
            await saveCharacter(session, { characterId: name, card: { spec: 'chara_card_v3', spec_version: '3.0', data: { name,
                extensions: { source_url: value, risuai: { source: ['risurealm:fallback'] } } } } });
        }
        const configuration = settings();
        configuration.extension_settings.tavern_helper.script.scripts = [{ ...script, content: `
            const ctx = SillyTavern.getContext();
            const results = getCharacterIds().map((avatar, index) => [avatar, ctx.getCharacterSource(index)]).sort();
            console.info('source-values:' + JSON.stringify(results));
            results[0][1].opaque[0] = 'mutated';
            console.info('source-reread:' + JSON.stringify(ctx.getCharacterSource(getCharacterIds().indexOf('Origin0.png'))));
        ` }];
        writeSettings(directories, configuration);
        await activate();
        const logs = (await request(`/tavern-helper/runtime/scripts/${encodeURIComponent(scriptKey)}/logs`)).body.logs.map(entry => entry.message);
        expect(logs).toContain('source-values:' + JSON.stringify(values.map((value, index) => ['Origin' + index + '.png',
            index === 0 ? { opaque: ['literal', 7], api_key: '[redacted]' } : value || 'https://realm.risuai.net/character/fallback'])));
        expect(logs).toContain('source-reread:' + JSON.stringify({ opaque: ['literal', 7], api_key: '[redacted]' }));
        expect((await readCharacter(session, 'Origin0')).data.extensions.source_url).toEqual(values[0]);
    });

    test('native tokenizer model follows saved providers without treating settings as a successful connection', async () => {
        const config = settings();
        config.extension_settings.tavern_helper.script.scripts = [{ ...script, content: `
            const ctx = SillyTavern.getContext();
            ctx.registerSlashCommand('encoding', () => JSON.stringify([ctx.getTokenizerModel(), SillyTavern.getTokenizerModel(), ctx.onlineStatus]));
        ` }];
        writeSettings(directories, config);
        const { instanceId } = await activate();
        const current = readSettings(directories);
        for (const [source, value, expected] of [
            ['openai', 'gpt-4.1', 'gpt-4.1'], ['custom', 'project', 'project'], ['azure_openai', '', 'gpt-3.5-turbo'],
            ['openrouter', 'OR_Website', 'gpt-3.5-turbo'], ['openrouter', 'anthropic/claude-3', 'claude'],
            ['makersuite', 'gemini', 'gemma'], ['mistralai', 'pixtral', 'nemo'], ['cohere', 'command-a-03', 'command-a'],
            ['workers_ai', 'llama-4', 'llama3'], ['minimax', 'unknown', 'gpt-3.5-turbo'],
        ]) {
            current.oai_settings.chat_completion_source = source;
            current.oai_settings[source === 'makersuite' ? 'google_model' : source + '_model'] = value;
            writeSettings(directories, current);
            const commandId = randomUUID();
            expect((await request(slashPath, 'POST', { instanceId, commandId, command: '/encoding' })).status).toBe(202);
            expect((await settled(instanceId, commandId)).result.pipe).toBe(JSON.stringify([expected, expected, 'no_connection']));
        }
    });
    test('native tokenizer query preserves Text Completion OpenRouter name fallback and source priority', async () => {
        const config = settings();
        config.extension_settings.tavern_helper.script.scripts = [{ ...script, content: `
            const ctx = SillyTavern.getContext();
            ctx.registerSlashCommand('encoding', () => JSON.stringify([ctx.getTokenizerModel(), SillyTavern.getTokenizerModel()]));
        ` }];
        writeSettings(directories, config);
        const { instanceId } = await activate();
        const current = readSettings(directories);
        current.main_api = 'textgenerationwebui';
        current.textgenerationwebui_settings = { type: 'openrouter', openrouter_model: 'vendor/llama3' };
        for (const [source, model, fallback, expected] of [
            ['openai', 'gpt-4.1', 'anthropic/claude', 'gpt-4.1'],
            ['azure_openai', '', 'anthropic/claude', 'gpt-3.5-turbo'],
            ['deepseek', 'deepseek-chat', 'anthropic/claude', 'deepseek'],
            ['custom', 'custom-tokenizer', 'anthropic/claude', 'claude'],
            ['custom', 'custom-tokenizer', 'vendor/unknown', 'custom-tokenizer'],
            ['cohere', 'command-a', 'vendor/unknown', 'command-a'],
            ['openrouter', 'vendor/unknown', 'vendor/unknown', 'gpt-3.5-turbo'],
        ]) {
            current.oai_settings = { chat_completion_source: source, [source + '_model']: model, openrouter_model: fallback };
            writeSettings(directories, current);
            const commandId = randomUUID();
            expect((await request(slashPath, 'POST', { instanceId, commandId, command: '/encoding' })).status).toBe(202);
            expect((await settled(instanceId, commandId)).result.pipe).toBe(JSON.stringify([expected, expected]));
        }
    });
    test('native extension settings return isolated current data, migrated regexes and only public preferences', async () => {
        const config = settings();
        Object.assign(config.extension_settings, {
            variables: { global: { score: 1, api_key: 'private-variable' } }, note: { allowWIScan: true, other: 'private-note' },
            regex: [{ scriptName: 'example', findRegex: 'x', replaceString: 'y', placement: [0], other: 'private-regex' }],
            character_allowed_regex: ['Aria.png'], preset_allowed_regex: { openai: ['test'] },
            disabledExtensions: ['caption'], quickReplyV2: { isCombined: true, hidden: 'private-qr' }, other: { data: 'private-addon' },
        });
        config.extension_settings.tavern_helper.script.scripts = [{ ...script, data: { score: 5, password: 'private-data' }, content: `
            const ctx = SillyTavern.getContext();
            ctx.registerSlashCommand('extension-view', () => {
                const ext = ctx.extensionSettings;
                ext.variables.global.score = 99;
                ext.regex[0].placement.push(99);
                ext.tavern_helper.script.scripts[0].data.score = 99;
                const view = SillyTavern.extensionSettings;
                return JSON.stringify([view.note.allowWIScan, view.variables.global.score, view.regex[0].placement,
                    view.character_allowed_regex, view.preset_allowed_regex.openai, view.disabledExtensions, view.quickReplyV2.isCombined,
                    view.tavern_helper.script.scripts, JSON.stringify(view).includes('private-')]);
            });
        ` }, { ...script, id: 'peer', data: { other: 'private-peer' }, content: 'void 0;' }];
        writeSettings(directories, config);
        const { instanceId } = await activate();
        const probe = async () => {
            const commandId = randomUUID();
            expect((await request(slashPath, 'POST', { instanceId, commandId, command: '/extension-view' })).status).toBe(202);
            return settled(instanceId, commandId);
        };
        const expected = [true, 1, [1, 2, 3, 5, 6], ['Aria.png'], ['test'], ['caption'], true, [{ id: script.id, data: { score: 5 } }], false];
        expect((await probe()).result.pipe).toBe(JSON.stringify(expected));
        const saved = readSettings(directories);
        expect(saved.extension_settings.regex[0].placement).toEqual([0]);
        saved.extension_settings.variables.global.score = 2;
        writeSettings(directories, saved);
        expected[1] = 2;
        expect((await probe()).result.pipe).toBe(JSON.stringify(expected));
        saved.extension_settings.note.allowWIScan = { hidden: 'private-bad' };
        writeSettings(directories, saved);
        expect((await probe()).status).toBe('error');
    });

    test('native extension manifest finds disabled source names and isolates returned metadata without exposing package internals', async () => {
        const configuration = settings();
        configuration.extension_settings.disabledExtensions = ['third-party/Café'];
        configuration.extension_settings.tavern_helper.script.scripts = [{ ...script, content: `
            const ctx = SillyTavern.getContext();
            ctx.registerSlashCommand('read-manifest', () => {
                const first = ctx.getExtensionManifest('CAFE');
                first.requires.push('changed');
                first.i18n.en = 'changed';
                return JSON.stringify([SillyTavern.getExtensionManifest('third-party/café'),
                    ...['afé', 'Display title', 'local/Café', 'unknown', '../Café', 'Broken'].map(ctx.getExtensionManifest)]);
            });
        ` }];
        const visible = { display_name: 'Display title', js: 'index.js', requires: ['extras'], optional: [],
            version: '1.2.3', loading_order: 0, auto_update: false, i18n: { en: 'lang/en.json' } };
        const stored = JSON.stringify({ ...visible, settings_namespace: 'private', hooks: { prepare: 'private' },
            entry: 'backend.js', custom: { secret: 'private' } });
        const install = (name, text) => {
            const directory = path.join(directories.extensions, name);
            fs.mkdirSync(directory);
            fs.writeFileSync(path.join(directory, 'manifest.json'), text);
        };
        install('Café', stored);
        writeSettings(directories, configuration);
        const { instanceId } = await activate();
        install('Broken', '{');
        const commandId = randomUUID();
        expect((await request(slashPath, 'POST', { instanceId, commandId, command: '/read-manifest' })).status).toBe(202);
        expect(JSON.parse((await settled(instanceId, commandId)).result.pipe)).toEqual([visible, null, null, null, null, null, null]);
        expect(fs.readFileSync(path.join(directories.extensions, 'Café', 'manifest.json'), 'utf8')).toBe(stored);
        expect(readSettings(directories).extension_settings.disabledExtensions).toEqual(['third-party/Café']);
    });

    test('native settings projections isolate drafts and exclude transport, private extensions and unknown nested fields', async () => {
        const config = settings();
        Object.assign(config.oai_settings, { openai_model: 'first', openai_max_tokens: 123, stream_openai: true, request_image_resolution: '2K', request_image_aspect_ratio: '16:9',
            custom_url: 'private-endpoint', custom_include_headers: 'private-header', extensions: { note: 'private-extension' } });
        config.power_user = { token_padding: 32, chat_display: 2, instruct: { enabled: false, input_sequence: 'First', custom: 'private-instruct' },
            auto_continue: { target_length: 321, nested: 'private-value' }, extra: 'private-power' };
        config.extension_settings.tavern_helper.script.scripts = [{ ...script, content: `
            const ctx = SillyTavern.getContext();
            ctx.registerSlashCommand('preferences', () => {
                const oai = ctx.chatCompletionSettings, power = SillyTavern.powerUserSettings;
                const before = [ctx.getChatCompletionModel(oai), oai.openai_max_tokens, oai.stream_openai,
                    power.token_padding, power.click_to_edit, power.instruct.input_sequence, power.auto_continue.target_length,
                    JSON.stringify([oai, power]).includes('private-'), oai.request_image_resolution, oai.request_image_aspect_ratio];
                power.instruct.input_sequence = 'draft';
                oai.openai_model = 'draft';
                return JSON.stringify([...before, SillyTavern.chatCompletionSettings.openai_model, ctx.powerUserSettings.instruct.input_sequence]);
            });
        ` }];
        writeSettings(directories, config);
        const { instanceId } = await activate();
        const probe = async () => {
            const commandId = randomUUID();
            expect((await request(slashPath, 'POST', { instanceId, commandId, command: '/preferences' })).status).toBe(202);
            return settled(instanceId, commandId);
        };
        expect((await probe()).result.pipe).toBe('["first",123,true,32,true,"First",321,false,"2K","16:9","first","First"]');
        const current = readSettings(directories);
        expect(current.oai_settings.openai_model).toBe('first');
        expect(current.power_user.instruct.input_sequence).toBe('First');
        Object.assign(current.oai_settings, { chat_completion_source: 'openrouter', openrouter_model: 'OR_Website', stream_openai: false, request_image_resolution: '', request_image_aspect_ratio: '' });
        Object.assign(current.power_user, { token_padding: 0, click_to_edit: false });
        writeSettings(directories, current);
        expect((await probe()).result.pipe).toBe('[null,123,false,0,false,"First",321,false,"","","first","First"]');
        for (const value of [{ nested: 'private-value' }, 'x'.repeat(8193)]) {
            current.oai_settings.custom_model = value;
            writeSettings(directories, current);
            const receipt = await probe();
            expect(receipt.status).toBe('error');
            expect(JSON.stringify(receipt)).not.toContain('private-');
        }
        delete current.oai_settings.custom_model;
        current.power_user.instruct.input_sequence = '界'.repeat(21846);
        writeSettings(directories, current);
        expect((await probe()).status).toBe('error');
    });
    test('public Text Completion settings enforce array, UTF-8, aggregate, depth and node limits', () => {
        expect(publicTextCompletionSettings(undefined)).toEqual({});
        expect(publicTextCompletionSettings(null)).toEqual({});
        const accepted = { grammar_string: 'x'.repeat(65536), stopping_strings: Array(512).fill('END'),
            sampler_order: [0, 1], logit_bias: [{ id: 'row', text: 'word', value: 0 }], json_schema: null };
        expect(publicTextCompletionSettings(accepted)).toEqual(accepted);
        const depth32 = Array.from({ length: 32 }).reduce(value => ({ child: value }), null);
        expect(publicTextCompletionSettings({ json_schema: depth32 }).json_schema).toEqual(depth32);
        const nodes20000 = { ...Object.fromEntries(Array.from({ length: 39 }, (_, i) => [i, Array(500).fill(null)])), tail: Array(459).fill(null) };
        expect(publicTextCompletionSettings({ json_schema: nodes20000 }).json_schema).toEqual(nodes20000);
        for (const value of [[], 'invalid', { temp: NaN }, { temp: Infinity }, { streaming: 1 },
            { sampler_order: ['1'] }, { stopping_strings: Array(513).fill('') }, { logit_bias: [{ id: 'x', text: '', value: '0' }] },
            { grammar_string: '界'.repeat(21846) }, { json_schema: { ['x'.repeat(65537)]: '' } },
            { json_schema: { a: 'x'.repeat(65536), b: Array(16).fill('x'.repeat(65536)) } },
            { json_schema: { child: depth32 } }, { json_schema: { ...nodes20000, tail: Array(460).fill(null) } }]) {
            expect(() => publicTextCompletionSettings(value)).toThrow('Invalid or oversized public Text Completion settings.');
        }
        const unsafe = JSON.parse('{"__proto__":{"polluted":true},"constructor":{"prototype":{"polluted":true}},"api_key":"private","type":"object"}');
        expect(publicTextCompletionSettings({ json_schema: unsafe }).json_schema).toEqual({ type: 'object' });
        expect({}.polluted).toBeUndefined();
    });

    test('native Text Completion settings expose fresh isolated sampling data without transport or private fields', async () => {
        const configuration = settings();
        const visible = { type: 'llamacpp', temp: 0.6, streaming: true, include_reasoning: true,
            grammar_string: 'root ::= "界"', sampler_order: [6, 0, 1], sampler_priority: ['temperature', 'top_p'],
            stopping_strings: ['END'], openrouter_providers: ['Provider'], json_schema: { type: 'object', properties: { answer: { type: 'string' } } },
            logit_bias: [{ id: 'bias', text: 'word', value: -1 }] };
        configuration.textgenerationwebui_settings = { ...visible, server_urls: { llamacpp: 'https://private-endpoint/' },
            api_key: 'private-key', extensions: { data: 'private-extension' }, unlisted: 'private-value',
            logit_bias: [{ ...visible.logit_bias[0], authorization: 'private-bias' }],
            json_schema: { ...visible.json_schema, api_key: 'private-schema' } };
        configuration.extension_settings.tavern_helper.script.scripts = [{ ...script, content: `
            const ctx = SillyTavern.getContext();
            ctx.registerSlashCommand('text-preferences', () => {
                const draft = ctx.textCompletionSettings;
                draft.sampler_order.reverse(); draft.json_schema.properties.answer.type = 'draft'; draft.logit_bias[0].text = 'draft';
                return JSON.stringify(SillyTavern.textCompletionSettings);
            });
        ` }];
        writeSettings(directories, configuration);
        const { instanceId } = await activate();
        const run = async () => {
            const commandId = randomUUID();
            expect((await request(slashPath, 'POST', { instanceId, commandId, command: '/text-preferences' })).status).toBe(202);
            return settled(instanceId, commandId);
        };
        const first = await run();
        expect(first.status).toBe('done');
        expect(JSON.parse(first.result.pipe)).toEqual(visible);
        const updated = readSettings(directories);
        updated.main_api = 'novel'; updated.textgenerationwebui_settings.temp = 1.3;
        writeSettings(directories, updated);
        expect(JSON.parse((await run()).result.pipe)).toEqual({ ...visible, temp: 1.3 });
        for (const patch of [{ temp: 'private-invalid' }, { sampler_order: ['private-invalid'] },
            { stopping_strings: new Array(513).fill('') }, { grammar_string: '界'.repeat(21846) },
            { json_schema: { child: Array.from({ length: 33 }).reduce(value => ({ child: value }), {}) } }]) {
            writeSettings(directories, { ...updated, textgenerationwebui_settings: { ...updated.textgenerationwebui_settings, ...patch } });
            const failed = await run();
            expect(failed.status).toBe('error');
            expect(JSON.stringify(failed)).not.toContain('private-');
        }
        writeSettings(directories, updated);
        expect((await run()).status).toBe('done');
        expect(readSettings(directories)).toEqual(updated);
    });

    test('native tag snapshots preserve assignments across scripts and follow saved tag edits without sharing drafts', async () => {
        const config = settings();
        const tag = { id: 'a', name: 'Alpha', color: 'blue', sort_order: 0, create_date: 123, is_hidden_on_character_card: false };
        const tags = [tag, { id: 'a', name: 'Repeated' }, { id: 'b', name: 'Beta' }];
        config.tags = [{ ...tag, extensions: { private: 'not public' }, color2: { nested: true } }, ...tags.slice(1)];
        config.tag_map = { 'Aria.png': ['a', 'a'], 'group-1': ['missing', 'b'] };
        config.extension_settings.tavern_helper.script.scripts = [{ ...script, content: `
            const ctx = SillyTavern.getContext();
            SillyTavern.registerSlashCommand('edit-tag-copy', () => {
                ctx.tags[0].name = 'Changed';
                SillyTavern.tagMap['Aria.png'].pop();
                return JSON.stringify([ctx.tags, ctx.tagMap]);
            });
        ` }, { ...script, id: 'tag-reader', content: `
            const ctx = SillyTavern.getContext();
            SillyTavern.registerSlashCommand('read-tag-copy', () => JSON.stringify([SillyTavern.tags, ctx.tagMap]));
        ` }];
        writeSettings(directories, config);
        await saveCharacter({ handle: 'slash-owner', directories, settings: config, extensionSettings: config.extension_settings, userName: 'Reader', characterAvatar: '' }, { characterId: 'Aria', card: { name: 'Aria' } });
        const { instanceId } = await activate({ characterId: 'Aria' });
        const readerPath = '/tavern-helper/runtime/scripts/' + encodeURIComponent('global:global:tag-reader') + '/slash';
        const reader = (await request(readerPath)).body;
        const run = async command => {
            const commandId = randomUUID();
            const reading = command === '/read-tag-copy';
            const endpoint = reading ? readerPath : slashPath;
            const owner = reading ? reader.instanceId : instanceId;
            expect((await request(endpoint, 'POST', { instanceId: owner, commandId, command })).status).toBe(202);
            const response = await eventually(() => request(endpoint + '/' + commandId + '?instanceId=' + encodeURIComponent(owner)), value => value.body.finishedAt !== undefined);
            return response.body;
        };
        for (const command of ['/edit-tag-copy', '/read-tag-copy']) {
            const result = await run(command);
            expect(result).toMatchObject({ status: 'done' });
            expect(JSON.parse(result.result.pipe)).toEqual([tags, config.tag_map]);
        }
        expect((await run('/tag-add name=Aria Beta')).result.pipe).toBe('true');
        expect(JSON.parse((await run('/read-tag-copy')).result.pipe)).toEqual([tags, { ...config.tag_map, 'Aria.png': ['a', 'b'] }]);
        const saved = readSettings(directories);
        expect(saved.tags).toEqual(config.tags);
        for (const invalid of [{ tag_map: { invalid: [null] } }, { tags: [{ name: 'no id' }] }, { tags: Array(4097).fill(tag) }]) {
            writeSettings(directories, { ...saved, ...invalid });
            expect((await run('/read-tag-copy')).status).toBe('error');
        }
    });
    test('native response extraction follows saved API changes and preserves empty and multipart replies', async () => {
        const config = settings();
        config.extension_settings.tavern_helper.script.scripts = [{ ...script, content: `
            const { extractMessageFromData: extract } = SillyTavern.getContext();
            const reply = { choices: [{ text: 'text', message: { content: [{ text: 'a' }, {}, { text: 'b' }] } }] };
            eventOn('extract-reply', () => console.info('reply:' + JSON.stringify([
                extract(reply), extract(reply, null), extract(reply, 'openai'), extract(reply, 'textgenerationwebui'),
                extract({ content: [{ type: 'text', text: 'one' }, { type: 'thinking', text: 'hidden' }, { type: 'text', text: 'two' }] }, 'openai'),
                extract({ content: [], text: 'fallback' }, 'openai'), extract({ message: { tool_plan: 'plan' } }, 'openai'),
                extract({ output: 'novel' }, 'novel'), extract({ results: [{ text: 'k' }] }, 'kobold'),
                extract({ text: 'h' }, 'koboldhorde'), extract(reply, 'unknown'), SillyTavern.extractMessageFromData('raw', 'unknown'),
            ])));
        ` }];
        writeSettings(directories, config);
        await activate();
        const probe = async expected => {
            expect((await request('/tavern-helper/runtime/events', 'POST', { event: 'extract-reply' })).status).toBe(200);
            const logs = (await request('/tavern-helper/runtime/scripts/' + encodeURIComponent(scriptKey) + '/logs')).body.logs;
            expect(logs.map(entry => entry.message)).toContain('reply:' + JSON.stringify([
                expected, expected, 'ab', 'text', 'one\n\ntwo', '', 'plan', 'novel', 'k', 'h', '', 'raw',
            ]));
        };
        await probe('ab');
        writeSettings(directories, { ...readSettings(directories), main_api: 'textgenerationwebui' });
        await probe('text');
    });

    test('cached native source context follows saved connection selectors without changing explicit model lookups', async () => {
        const configuration = settings();
        configuration.oai_settings.function_calling = true;
        configuration.extension_settings.tavern_helper.script.scripts = [{ ...script, content: `
            const context = SillyTavern.getContext();
            const model = context.getChatCompletionModel;
            eventOn('connection-probe', async () => console.info('selection:' + JSON.stringify([
                context.mainApi, model(null), await triggerSlash('/api'), await triggerSlash('/model'), context.isToolCallingSupported(),
                model({ chat_completion_source: 'makersuite', google_model: 'google-choice' }),
                model({ chat_completion_source: 'azure_openai', azure_openai_model: 'azure-choice' }),
                model({ chat_completion_source: 'unknown', unknown_model: 'ignored' }), 'oai_settings' in context,
            ])));
        ` }];
        writeSettings(directories, configuration);
        const { instanceId } = await activate();
        const probe = async (...values) => {
            expect((await request('/tavern-helper/runtime/events', 'POST', { event: 'connection-probe' })).status).toBe(200);
            const logs = await request(`/tavern-helper/runtime/scripts/${encodeURIComponent(scriptKey)}/logs`);
            expect(logs.body.logs.map(entry => entry.message)).toContain('selection:' + JSON.stringify([...values, 'google-choice', 'azure-choice', '', false]));
        };
        await probe('openai', 'test', 'openai', 'test', true);
        const expectedActiveRevision = (await request('/preset-settings/chat-completion')).body.revision;
        const commandId = randomUUID();
        const target = 'gpt-6-astra-example';
        await request(slashPath, 'POST', { instanceId, commandId, command: '/model ' + target, connectionApproval: { selector: 'model', target, expectedActiveRevision, confirm: true } });
        expect(await settled(instanceId, commandId)).toMatchObject({ status: 'done' });
        await probe('openai', target, 'openai', target, false);
        const next = readSettings(directories);
        next.oai_settings.chat_completion_source = 'openrouter';
        next.oai_settings.openrouter_model = 'OR_Website';
        writeSettings(directories, next);
        await probe('openai', null, 'openrouter', 'OR_Website', true);
        next.main_api = 'kobold';
        writeSettings(directories, next);
        await probe('kobold', null, 'kobold', '', false);
    });

    test('native /api-url approval binds the provider, option, active revision and original receipt', async () => {
        const config = settings();
        Object.assign(config.oai_settings, { minimax_endpoint: 'global', siliconflow_endpoint: 'global' });
        writeSettings(directories, config);
        const { instanceId } = await activate();
        const expectedActiveRevision = (await request('/preset-settings/chat-completion')).body.revision;
        const approve = (target, command = '/pass cn | /server api=minimax connect=false') => ({
            instanceId, commandId: randomUUID(), command, connectionApproval: { selector: 'endpoint', target, expectedActiveRevision, confirm: true },
        });
        const run = async input => {
            expect((await request(slashPath, 'POST', input)).body.admitted).toBe(true);
            return await settled(instanceId, input.commandId);
        };
        for (const target of ['cn', 'custom:cn', 'zai:cn', 'minimax:cn:extra']) {
            expect((await request(slashPath, 'POST', approve(target))).status).toBe(400);
        }
        expect(await run(approve('siliconflow:cn'))).toMatchObject({ status: 'error' });
        expect(await run(approve('minimax:global'))).toMatchObject({ status: 'error' });
        const admitted = approve('minimax:cn');
        expect(await run(admitted)).toMatchObject({ status: 'done', result: { pipe: 'cn' } });
        expect((await request(slashPath, 'POST', admitted)).body.admitted).toBe(false);
        expect(await run(approve('siliconflow:cn', '/api-url api=siliconflow connect=false cn'))).toMatchObject({ status: 'error', error: { message: expect.stringMatching(/settings changed/) } });
        expect(readSettings(directories).oai_settings).toMatchObject({ chat_completion_source: 'openai', minimax_endpoint: 'cn', siliconflow_endpoint: 'global' });
    });

    test('native connection approval binds one exact API or model change to its revision and receipt', async () => {
        const { instanceId } = await activate();
        const revision = async () => (await request('/preset-settings/chat-completion')).body.revision;
        const approve = async (selector, target, command) => ({ instanceId, commandId: randomUUID(), command,
            connectionApproval: { selector, target, expectedActiveRevision: await revision(), confirm: true } });
        const run = async input => {
            expect((await request(slashPath, 'POST', input)).body.admitted).toBe(true);
            return await settled(instanceId, input.commandId);
        };
        const api = await approve('api', 'Google', '/api quiet=true Google');
        expect(await run(api)).toMatchObject({ status: 'done', result: { pipe: 'Google' } });
        expect(await run({ instanceId, commandId: randomUUID(), command: '/api' })).toMatchObject({ status: 'done', result: { pipe: 'google' } });
        expect(readSettings(directories).oai_settings).toMatchObject({ chat_completion_source: 'makersuite', openai_model: 'test' });
        const model = await approve('model', 'gemini', '/pass gemini | /model');
        expect(await run(model)).toMatchObject({ status: 'done', result: { pipe: 'gemini' } });
        expect(readSettings(directories).oai_settings.google_model).toBe('gemini');
        expect((await request(slashPath, 'POST', model)).body.admitted).toBe(false);
        expect((await request(slashPath, 'POST', { ...model, connectionApproval: undefined })).status).toBe(409);
        expect((await request(slashPath, 'POST', { ...model, connectionApproval: { ...model.connectionApproval, target: 'different' } })).status).toBe(409);
        expect(await run(await approve('api', 'oai', '/api oai | /model forbidden'))).toMatchObject({ status: 'error' });
        expect(readSettings(directories).oai_settings).toMatchObject({ chat_completion_source: 'openai', google_model: 'gemini', openai_model: 'test' });
        expect(readSettings(directories).future).toEqual({ keep: true });
    });

    test('native connection approval rejects malformed, mismatched, stale and concurrent selector changes', async () => {
        const { instanceId } = await activate();
        const expectedActiveRevision = (await request('/preset-settings/chat-completion')).body.revision;
        const approval = { selector: 'model', target: 'reviewed', expectedActiveRevision, confirm: true };
        const admit = (connectionApproval, extra = {}) => request(slashPath, 'POST', { instanceId, command: '/model reviewed', commandId: randomUUID(), connectionApproval, ...extra });
        for (const patch of [{ confirm: false }, { target: '' }, { target: ' reviewed' }, { target: 'x'.repeat(8193) }, { selector: 'url' }, { expectedActiveRevision: '' }, { allowAny: true }]) {
            expect((await admit({ ...approval, ...patch })).status).toBe(400);
        }
        const paused = await admit(approval, { debug: true });
        const { commandId } = paused.body;
        const state = await eventually(() => observe(instanceId, commandId), value => value.body.debug?.status === 'paused');
        for (const consent of [undefined, { ...approval, target: 'different' }, { ...approval, selector: 'api' }]) {
            const other = await admit(consent);
            expect(await settled(instanceId, other.body.commandId)).toMatchObject({ status: 'error', error: { message: expect.stringMatching(/connection approval/) } });
        }
        const next = readSettings(directories);
        next.oai_settings.openai_model = 'newer';
        writeSettings(directories, next);
        await request(`${slashPath}/${commandId}/debug`, 'POST', { instanceId, action: 'resume', pauseId: state.body.debug.pauseId });
        expect(await settled(instanceId, commandId)).toMatchObject({ status: 'error', error: { message: expect.stringMatching(/settings changed/) } });
        expect(readSettings(directories).oai_settings.openai_model).toBe('newer');
    });

    test.each(['character', 'group', 'headerless group'])('Author\'s Note commands run through actual Helper exports and HTTP without replay or cancelled %s writes', async target => {
        const session = { handle: 'slash-owner', directories, settings: {}, extensionSettings: {}, userName: 'Reader', characterAvatar: '' };
        let file, selection;
        if (target === 'character') {
            await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria' } });
            createChat(session, 'Aria', 'author-note', 'Preserved greeting', 'Aria');
            file = resolveChatPath(session, 'Aria', 'author-note');
            selection = { characterId: 'Aria', chatId: 'author-note' };
        } else {
            fs.writeFileSync(path.join(directories.groups, 'Readers.json'), JSON.stringify({ name: 'Readers', members: [], chats: ['author-note'], chat_id: 'author-note' }));
            file = path.join(directories.groupChats, 'author-note.jsonl');
            writeChat(file, [...(target === 'headerless group' ? [] : [{ chat_metadata: { opaque: { keep: true } }, vendor: 'retained' }]), { name: 'Historical', mes: 'Preserved group row', extra: { opaque: true } }]);
            selection = { groupId: 'Readers', chatId: 'author-note' };
        }
        const original = fs.readFileSync(file, 'utf8');
        const body = target === 'headerless group' ? original : original.slice(original.indexOf('\n') + 1);
        const configuration = settings();
        configuration.oai_settings.custom_include_headers = 'Authorization: Bearer note-private-provider';
        configuration.extension_settings.tavern_helper.script.scripts = [{ ...script, content: `
            const text = await triggerSlash('/note Helper note');
            const depth = await triggerSlashWithResult('/depth -2');
            const frequency = await triggerSlash('/note-freq 1');
            const position = await triggerSlash('/note-pos before');
            const role = await triggerSlash('/note-role assistant');
            console.info('author-note:' + JSON.stringify({ text, depth, frequency, position, role }));
        ` }];
        writeSettings(directories, configuration);
        const { instanceId, commands } = await activate(selection);
        const expected = 'author-note:' + JSON.stringify({ text: 'Helper note', depth: '2', frequency: '1', position: 'before_scenario', role: 'assistant' });
        await eventually(() => request(`/tavern-helper/runtime/scripts/${encodeURIComponent(scriptKey)}/logs`), value => value.body.logs?.some(entry => entry.message === expected));
        expect(commands.find(command => command.name === 'note-depth')).toMatchObject({ aliases: ['depth'] });
        expect(commands.find(command => command.name === 'note-position')?.unnamedArguments[0]).toMatchObject({ enumValues: ['before', 'after', 'chat'] });
        const read = () => JSON.parse(fs.readFileSync(file, 'utf8').split('\n')[0]).chat_metadata;
        expect(read()).toMatchObject({ note_prompt: 'Helper note', note_depth: 2, note_interval: 1, note_position: 2, note_role: 2 });
        const input = { instanceId, commandId: 'author-note-once', command: '/incglobalvar note-write-count | /note HTTP note' };
        expect((await request(slashPath, 'POST', input)).body.admitted).toBe(true);
        expect(await settled(instanceId, input.commandId)).toMatchObject({ status: 'done', result: { pipe: 'HTTP note' } });
        const newer = fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
        newer[0].chat_metadata.note_prompt = 'Newer external note';
        writeChat(file, newer);
        const committed = fs.readFileSync(file), settingsCommitted = fs.readFileSync(path.join(directories.root, 'settings.json'));
        expect((await request(slashPath, 'POST', input)).body).toMatchObject({ admitted: false, status: 'done', result: { pipe: 'HTTP note' } });
        expect((await observe(instanceId, input.commandId)).body).toMatchObject({ status: 'done', result: { pipe: 'HTTP note' } });
        expect(fs.readFileSync(file)).toEqual(committed);
        expect(fs.readFileSync(path.join(directories.root, 'settings.json'))).toEqual(settingsCommitted);
        expect(readSettings(directories).extension_settings.variables.global['note-write-count']).toBe(1);
        const cancelled = { instanceId, commandId: 'author-note-cancel', command: '/delay 5000 | /note cancelled | /freq 0 | /setglobalvar key=note-after forbidden' };
        expect((await request(slashPath, 'POST', cancelled)).body.admitted).toBe(true);
        expect((await request(`${slashPath}/${cancelled.commandId}/cancel`, 'POST', { instanceId })).status).toBe(200);
        expect(await settled(instanceId, cancelled.commandId)).toMatchObject({ status: 'cancelled' });
        expect((await request(slashPath, 'POST', cancelled)).body).toMatchObject({ admitted: false, status: 'cancelled' });
        expect(fs.readFileSync(file)).toEqual(committed);
        expect(readSettings(directories).extension_settings.variables.global).not.toHaveProperty('note-after');
        expect(readSettings(directories).oai_settings.custom_include_headers).toBe('Authorization: Bearer note-private-provider');
        expect(fs.readFileSync(file, 'utf8').slice(fs.readFileSync(file, 'utf8').indexOf('\n') + 1)).toBe(body);
    });
    test('native script locale keeps first translation, reorders placeholders, rejects partial dictionaries and resets on reload', async () => {
        const config = settings();
        config.extension_settings.tavern_helper.script.scripts = [{ ...script, content: `
            const { t, translate, addLocaleData } = SillyTavern.getContext();
            SillyTavern.registerSlashCommand('load-language', () => {
                addLocaleData('zh-CN', { key: 'wrong case' });
                addLocaleData('en', { key: 'wrong locale' });
                addLocaleData('zh-cn', { key: '中文', empty: '', 'From \${0} to \${1}': '到 \${1}，从 \${0}' });
                SillyTavern.addLocaleData('zh-cn', { key: 'not replaced', second: '二' });
                return 'ok';
            });
            SillyTavern.registerSlashCommand('read-language', () => JSON.stringify([
                translate('fallback', 'key'), SillyTavern.translate('second'), translate('original', 'empty'),
                t\`From \${'A'} to \${'B'}\`, translate('partial'), translate('constructor'),
            ]));
            SillyTavern.registerSlashCommand('bad-language', (_, mode) => {
                const data = { partial: 'leaked' };
                if (mode === 'size') data.large = '界'.repeat(349526);
                else if (mode === 'count') for (let i = 0; i < 4096; i++) data[i] = 'entry';
                else data.invalid = true;
                addLocaleData('zh-cn', data);
                return 'accepted';
            });
        ` }];
        writeSettings(directories, config);
        const options = { nativeContext: { locale: 'zh-CN' } };
        let { instanceId } = await activate(options);
        const run = async command => {
            const commandId = randomUUID();
            expect((await request(slashPath, 'POST', { instanceId, commandId, command })).status).toBe(202);
            return settled(instanceId, commandId);
        };
        expect((await run('/load-language')).status).toBe('done');
        for (const mode of ['size', 'count', 'type']) expect((await run('/bad-language ' + mode)).status).toBe('error');
        expect(JSON.parse((await run('/read-language')).result.pipe)).toEqual(['中文', '二', 'original', '到 B，从 A', 'partial', 'constructor']);
        expect((await request('/tavern-helper/runtime/reload', 'POST', options)).status).toBe(200);
        instanceId = (await request(slashPath)).body.instanceId;
        expect(JSON.parse((await run('/read-language')).result.pipe)).toEqual(['fallback', 'second', 'original', 'From A to B', 'partial', 'constructor']);
    });
    test('send on enter respects live explicit preferences without inferring a missing mobile fact', async () => {
        const config = settings();
        config.extension_settings.tavern_helper.script.scripts = [{ ...script, content: `
            const { isMobile, shouldSendOnEnter } = SillyTavern.getContext();
            SillyTavern.registerSlashCommand('send-preference', () => String(shouldSendOnEnter()));
            SillyTavern.registerSlashCommand('direct-mobile', () => String(isMobile()));
        ` }];
        writeSettings(directories, config);
        const { instanceId } = await activate();
        const probe = async (command = '/send-preference') => {
            const commandId = randomUUID();
            expect((await request(slashPath, 'POST', { instanceId, commandId, command })).status).toBe(202);
            return settled(instanceId, commandId);
        };
        const current = readSettings(directories);
        for (const mode of [1, -1, 0]) {
            current.power_user.send_on_enter = mode;
            writeSettings(directories, current);
            expect(await probe()).toMatchObject(mode ? { status: 'done', result: { pipe: String(mode === 1) } } : { status: 'error' });
        }
        expect((await probe('/direct-mobile')).status).toBe('error');
    });
    test.each([false, true].flatMap(isMobile => [false, true].map(newEngine => [isMobile, newEngine])))('native admission shares device facts with macros and retains them only within its owner (mobile=%s, newEngine=%s)', async (isMobile, newEngine) => {
        const configuration = settings();
        const lastGenerationType = isMobile ? '' : 'continue';
        configuration.power_user = { experimental_macro_engine: newEngine };
        configuration.extension_settings.tavern_helper.script.scripts = [{ ...script, content: `
            eventOn('device-fact-probe', async () => console.info('device-fact:' + JSON.stringify({
                device: await triggerSlash('/is-mobile'), macro: substitudeMacros('{{isMobile}}'), draft: substitudeMacros('{{input}}'), last: substitudeMacros('{{lastGenerationType}}'),
                mobile: SillyTavern.isMobile(), send: SillyTavern.getContext().shouldSendOnEnter(), locale: SillyTavern.getCurrentLocale(),
            })));
            eventOn('last-generation-probe', () => console.info('last-fact:' + substitudeMacros('{{lastGenerationType}}')));
        ` }];
        writeSettings(directories, configuration);
        let catalog = await activate({ nativeContext: { isMobile, input: 'Admitted draft', locale: 'en-US', timeZone: 'UTC', firstDisplayedMessageId: 0, lastGenerationType } });
        const probe = async (expected, locale = 'en-us') => {
            expect((await request('/tavern-helper/runtime/events', 'POST', { event: 'device-fact-probe' })).status).toBe(200);
            const logs = await request(`/tavern-helper/runtime/scripts/${encodeURIComponent(scriptKey)}/logs`);
            expect(logs.body.logs.some(entry => entry.message === 'device-fact:' + JSON.stringify({ device: String(expected), macro: String(expected), draft: 'Admitted draft', last: lastGenerationType, mobile: expected, send: !expected, locale }))).toBe(true);
        };
        await probe(isMobile);
        const owner = (await request('/tavern-helper/runtime')).body;
        const saved = fs.readFileSync(path.join(directories.root, 'settings.json'));
        for (const nativeContext of [{ isMobile: 'false' }, { now: 0 }, { locale: 'invalid_locale!' }, { timeZone: 'Invalid/Zone' }, { firstDisplayedMessageId: -1 }, { lastGenerationType: 'unknown' }]) {
            for (const [endpoint, method, extra] of [['mode', 'PUT', { mode: 'legacy', expectedRevision: owner.revision }], ['start', 'POST', {}], ['reload', 'POST', {}]]) {
                expect((await request('/tavern-helper/runtime/' + endpoint, method, { ...extra, nativeContext })).status).toBe(400);
            }
        }
        expect((await request('/tavern-helper/runtime')).body.executionId).toBe(owner.executionId);
        expect(fs.readFileSync(path.join(directories.root, 'settings.json'))).toEqual(saved);
        expect((await request(`/tavern-helper/runtime/scripts/${encodeURIComponent(scriptKey)}/reload`, 'POST')).status).toBe(200);
        await probe(isMobile);
        expect((await request('/tavern-helper/runtime/reload', 'POST', { nativeContext: { isMobile: !isMobile, input: 'Admitted draft', lastGenerationType } })).status).toBe(200);
        await probe(!isMobile, 'en');
        expect((await request('/tavern-helper/runtime/start', 'POST')).status).toBe(200);
        expect((await request('/tavern-helper/runtime/events', 'POST', { event: 'last-generation-probe' })).status).toBe(200);
        expect((await request(`/tavern-helper/runtime/scripts/${encodeURIComponent(scriptKey)}/logs`)).body.logs.some(entry => entry.message === 'last-fact:normal')).toBe(true);
        catalog = (await request(slashPath)).body;
        const command = { instanceId: catalog.instanceId, commandId: 'missing-device', command: '/is-mobile' };
        expect((await request(slashPath, 'POST', command)).status).toBe(202);
        expect(await settled(catalog.instanceId, command.commandId)).toMatchObject({ status: 'error', error: { message: expect.stringContaining('nativeContext.isMobile') } });
        expect((await request('/tavern-helper/runtime')).body).not.toHaveProperty('nativeContext');
        expect(readSettings(directories)).not.toHaveProperty('nativeContext');
    });
    test.each([false, true])('native maxContext tracks the slider independently of backend budget macros (experimental=%s)', async experimental => {
        const configuration = settings();
        configuration.power_user = { experimental_macro_engine: experimental };
        configuration.max_context = '16384';
        configuration.amount_gen = 100;
        Object.assign(configuration.oai_settings, { openai_max_context: 4096, openai_max_tokens: 512 });
        configuration.extension_settings.tavern_helper.script.scripts = [{ ...script, content: `
            const ctx = SillyTavern.getContext();
            ctx.registerSlashCommand('budget', () => JSON.stringify([ctx.maxContext, SillyTavern.maxContext,
                ctx.substituteParams('{{maxContextTokens}}/{{maxResponse}}/{{maxPromptTokens}}')]));
        ` }];
        writeSettings(directories, configuration);
        const { instanceId } = await activate();
        const budget = async () => {
            const commandId = randomUUID();
            expect((await request(slashPath, 'POST', { instanceId, commandId, command: '/budget' })).status).toBe(202);
            return (await settled(instanceId, commandId)).result.pipe;
        };
        expect(await budget()).toBe('[16384,16384,"4096/512/3584"]');
        const next = readSettings(directories);
        Object.assign(next, { main_api: 'textgenerationwebui', max_context: 12288 });
        writeSettings(directories, next);
        expect(await budget()).toBe('[12288,12288,"12288/100/12188"]');
        next.main_api = 'novel'; next.max_context = 16384;
        for (const [model, limit] of [['clio-v1', 8192], ['kayra-v1', 8192], ['erato-v1', 8182]]) {
            next.nai_settings = { model_novel: model }; writeSettings(directories, next);
            expect(await budget()).toBe(JSON.stringify([16384, 16384, [limit, 100, limit - 100].join('/')]));
        }
        delete next.max_context;
        next.main_api = 'koboldhorde';
        writeSettings(directories, next);
        const restored = readSettings(directories).max_context;
        expect(await budget()).toBe(JSON.stringify([restored, restored, [restored, 100, restored - 100].join('/')]));
    });
    test('native getContext counts with the live model, respects shadow padding and rejects invalid inputs', async () => {
        const configuration = settings();
        configuration.oai_settings.openai_model = 'gpt-4';
        configuration.power_user = { token_padding: 12 };
        configuration.extension_settings.tavern_helper.script.scripts = [{ ...script, content: `
            const { getTokenCountAsync: count, registerSlashCommand, tokenizers } = window.SillyTavern;
            registerSlashCommand('count-live', async () => JSON.stringify(await Promise.all([
                count('Hello world'), count('Hello world', 12), count('Hello world', 0), count('', 12), count(null),
                tokenizers.OPENAI, tokenizers.API_KOBOLD, tokenizers.BEST_MATCH,
            ])));
            registerSlashCommand('count-invalid', async (_, value) => String(await (value === 'padding'
                ? count('Hello world', NaN) : count('界'.repeat(349526)))));
        ` }];
        writeSettings(directories, configuration);
        const { instanceId } = await activate();
        const run = async command => {
            const commandId = randomUUID();
            expect((await request(slashPath, 'POST', { instanceId, commandId, command })).status).toBe(202);
            return settled(instanceId, commandId);
        };
        expect(await run('/count-live')).toMatchObject({ status: 'done', result: { pipe: '[8,16,8,0,0,2,10,99]' } });
        const updated = readSettings(directories);
        updated.oai_settings.openai_model = 'gpt-3.5-turbo-0301';
        writeSettings(directories, updated);
        expect(await run('/count-live')).toMatchObject({ status: 'done', result: { pipe: '[18,16,18,0,0,2,10,99]' } });
        expect(await run('/count-invalid padding')).toMatchObject({ status: 'error', error: { message: expect.stringMatching(/finite number/) } });
        expect(await run('/count-invalid text')).toMatchObject({ status: 'error', error: { message: expect.stringMatching(/1 MiB/) } });
        expect(readSettings(directories)).toEqual(updated);
    });
    test('native synchronous tokenization distinguishes raw IDs, non-enumerable chunks, model counts and saved padding', async () => {
        const configuration = settings();
        configuration.oai_settings.openai_model = 'gpt-4';
        configuration.power_user = { token_padding: 12 };
        configuration.extension_settings.tavern_helper.script.scripts = [{ ...script, content: `
            const { getTextTokens, getTokenCount, tokenizers: t, registerSlashCommand } = SillyTavern.getContext();
            registerSlashCommand('sync-count', () => {
                const ids = getTextTokens(t.OPENAI, 'Hello world');
                return JSON.stringify([ids, ids.chunks, Object.keys(ids), getTokenCount('Hello world'), getTokenCount('界', 12),
                    getTokenCount('Hello world', 0), getTokenCount('', 12), getTokenCount(null), SillyTavern.getTextTokens(t.API_CURRENT, 'x')]);
            });
            registerSlashCommand('sync-tokens', () => JSON.stringify([t.GPT2, t.LLAMA, t.LLAMA3].map(type => {
                const ids = getTextTokens(type, 'Hello world');
                return [ids, ids.chunks];
            })));
            registerSlashCommand('sync-bounds', () => {
                const rejected = [];
                for (const probe of [() => getTokenCount('x', Infinity), () => getTextTokens(t.GPT2, '界'.repeat(349526)),
                    () => getTextTokens(t.OPENAI, ' a'.repeat(65537))]) {
                    try { probe(); } catch (e) { rejected.push(e.message); }
                }
                return JSON.stringify(rejected);
            });
        ` }];
        writeSettings(directories, configuration);
        const { instanceId } = await activate();
        const run = async command => {
            const commandId = randomUUID();
            await request(slashPath, 'POST', { instanceId, commandId, command });
            const receipt = await settled(instanceId, commandId);
            expect(receipt).toMatchObject({ status: 'done' });
            return JSON.parse(receipt.result.pipe);
        };
        const counts = [[9906, 1917], ['Hello', ' world'], ['0', '1'], 8, 13, 8, 0, 0, []];
        expect(await run('/sync-count')).toEqual(counts);
        expect(await run('/sync-tokens')).toEqual([[[15496, 995], ['Hello', ' world']], [[15043, 3186], ['▁Hello', '▁world']], [[9906, 1917], ['Hello', ' world']]]);
        const updated = readSettings(directories);
        updated.oai_settings.openai_model = 'gpt-4o';
        writeSettings(directories, updated);
        expect(await run('/sync-count')).toEqual([[13225, 2375], ...counts.slice(1)]);
        expect(await run('/sync-bounds')).toEqual([expect.stringMatching(/finite/), expect.stringMatching(/1 MiB/), expect.stringMatching(/limit/)]);
        expect(readSettings(directories)).toEqual(updated);
    });
    test.each([['NERD', 'nerdstash'], ['NERD2', 'nerdstash_v2']])('native synchronous %s encoding returns the bundled family IDs and chunks independent of the chat model', async (family, model) => {
        const configuration = settings();
        configuration.oai_settings.openai_model = 'gpt-4';
        configuration.extension_settings.tavern_helper.script.scripts = [{ ...script, content: `
            const { getTextTokens, tokenizers, registerSlashCommand } = SillyTavern.getContext();
            registerSlashCommand('sync-novel-encode', () => JSON.stringify(['Hello world', '世界🙂 café', ''].map(text => {
                const ids = getTextTokens(tokenizers.${family}, text);
                return { ids, chunks: ids.chunks, enumerableChunks: Object.keys(ids).includes('chunks') };
            })));
            registerSlashCommand('sync-novel-limit', () => {
                try { getTextTokens(tokenizers.${family}, '界'.repeat(349526)); }
                catch (error) { return error.message; }
                return 'accepted oversized text';
            });
        ` }];
        const { SentencePieceProcessor } = await import('@agnai/sentencepiece-js');
        const encoder = new SentencePieceProcessor();
        let expected;
        try {
            await encoder.load(path.join(serverDirectory, 'default/content/tokenizers', model + '.model'));
            expected = ['Hello world', '世界🙂 café', ''].map(text => ({
                ids: Array.from(encoder.encodeIds(text)), chunks: encoder.encodePieces(text), enumerableChunks: false,
            }));
        } finally { encoder.processor?.delete(); }
        writeSettings(directories, configuration);
        const { instanceId } = await activate();
        const run = async command => {
            const commandId = randomUUID();
            expect((await request(slashPath, 'POST', { instanceId, commandId, command })).status).toBe(202);
            const receipt = await settled(instanceId, commandId);
            expect(receipt.status).toBe('done');
            return receipt.result.pipe;
        };
        expect(JSON.parse(await run('/sync-novel-encode'))).toEqual(expected);
        const updated = readSettings(directories);
        updated.oai_settings.openai_model = 'gpt-4o';
        writeSettings(directories, updated);
        expect(JSON.parse(await run('/sync-novel-encode'))).toEqual(expected);
        expect(await run('/sync-novel-limit')).toMatch(/1 MiB/);
        expect(readSettings(directories)).toEqual(updated);
    });

    test('native synchronous text counts follow live offline selectors without Chat Completion overhead or network dispatch', async () => {
        const configuration = settings();
        configuration.power_user = { token_padding: 12, tokenizer: 1 };
        configuration.extension_settings.tavern_helper.script.scripts = [{ ...script, content: `
            const { getTokenCount: count, registerSlashCommand } = SillyTavern.getContext();
            registerSlashCommand('sync-text-count', () => JSON.stringify([
                count('Hello world'), count('Hello world', 12), count('Hello world', 0.5),
                count('Hello world', -1), count('', 12), count(null),
            ]));
            registerSlashCommand('sync-text-bounds', () => {
                const rejected = [];
                for (const probe of [() => count('x', Infinity), () => count('界'.repeat(349526))]) {
                    try { probe(); } catch (e) { rejected.push(e.message); }
                }
                return JSON.stringify([count('a'.repeat(1048576)), ...rejected]);
            });
        ` }];
        writeSettings(directories, configuration);
        const { instanceId } = await activate();
        const run = async command => {
            const commandId = randomUUID();
            expect((await request(slashPath, 'POST', { instanceId, commandId, command })).status).toBe(202);
            return settled(instanceId, commandId);
        };
        for (const main_api of ['kobold', 'koboldhorde', 'novel', 'textgenerationwebui']) {
            const updated = readSettings(directories);
            updated.main_api = main_api;
            writeSettings(directories, updated);
            expect(await run('/sync-text-count')).toMatchObject({ status: 'done', result: { pipe: '[2,14,2.5,1,0,0]' } });
        }
        const updated = readSettings(directories);
        updated.main_api = 'novel'; updated.nai_settings = { model_novel: 'unmatched-legacy-model' };
        updated.power_user.tokenizer = 99;
        writeSettings(directories, updated);
        expect(await run('/sync-text-count')).toMatchObject({ status: 'done', result: { pipe: '[4,16,4.5,3,0,0]' } });
        const boundary = await run('/sync-text-bounds');
        expect(boundary.status).toBe('done');
        expect(JSON.parse(boundary.result.pipe)).toEqual([Math.ceil(1048576 / 3.35), expect.stringMatching(/finite/), expect.stringMatching(/1 MiB/)]);
        updated.power_user.tokenizer = 6;
        writeSettings(directories, updated);
        expect(await run('/sync-text-count')).toMatchObject({ status: 'error', error: { message: expect.stringMatching(/getTokenCountAsync/) } });
        expect(readSettings(directories)).toEqual(updated);
    });

    test('native layout commands preserve inferred click editing and do not replay a previous layout on observation', async () => {
        const configuration = settings();
        configuration.power_user = { chat_display: 2, other: 'kept' };
        configuration.extension_settings.tavern_helper.script.scripts = [{ ...script,
            content: `await triggerSlash('/bubbles'); console.info('layout saved');`,
        }];
        writeSettings(directories, configuration);
        const { instanceId, commands } = await activate();
        await eventually(() => request(`/tavern-helper/runtime/scripts/${encodeURIComponent(scriptKey)}/logs`),
            value => value.body.logs?.some(entry => entry.message === 'layout saved'));
        const layout = mode => expect(readSettings(directories).power_user).toMatchObject({ chat_display: mode, click_to_edit: true, other: 'kept' });
        layout(1);
        const submit = async input => {
            expect((await request(slashPath, 'POST', input)).status).toBe(202);
            return settled(instanceId, input.commandId);
        };
        const first = { instanceId, commandId: randomUUID(), command: '/pass ignored | /flat' };
        expect(await submit(first)).toMatchObject({ status: 'done', result: { pipe: '' } });
        layout(0);
        for (const [name, alias, mode] of [['single', 'story', 2], ['bubble', 'bubbles', 1], ['flat', 'default', 0]]) {
            expect(commands.find(command => command.name === name).aliases).toEqual([alias]);
            for (const command of [name, alias]) {
                expect(await submit({ instanceId, commandId: randomUUID(), command: `/${command}` })).toMatchObject({ status: 'done', result: { pipe: '' } });
                layout(mode);
                if (mode !== 0) {
                    expect((await observe(instanceId, first.commandId)).body.status).toBe('done');
                    layout(mode);
                }
            }
        }
        const invalid = readSettings(directories);
        invalid.power_user.chat_display = 'invalid';
        writeSettings(directories, invalid);
        expect(await submit({ instanceId, commandId: randomUUID(), command: '/story' })).toMatchObject({
            status: 'error', error: { message: expect.stringMatching(/display mode is invalid/) },
        });
        expect(readSettings(directories)).toEqual(invalid);
    });
    test('executes the actual Helper triggerSlash export and exposes native command metadata', async () => {
        const catalog = await activate();
        expect((await request('/capabilities')).body.resources.tavernHelperSlash).toBe(true);
        expect(catalog.commands.some(command => command.name === 'pass')).toBe(true);
        expect(catalog.commands.some(command => command.name === 'input')).toBe(true);
        const parser = catalog.commands.find(command => command.name === 'reasoning-parse');
        expect(parser).toBeDefined();
        const returnArgument = parser?.namedArguments.find(argument => argument.name === 'return');
        expect(returnArgument).toMatchObject({ defaultValue: 'reasoning', enumValues: ['reasoning', 'content'], enumValuesComplete: true, hasEnumProvider: false });
        expect(parser).not.toHaveProperty('callback');
        const logs = await eventually(() => request(`/tavern-helper/runtime/scripts/${encodeURIComponent(scriptKey)}/logs`), value => value.body.logs?.some(entry => entry.message === 'helper result'));
        expect(logs.body.logId).toBe(catalog.instanceId);
        expect(logs.headers.get('cache-control')).toBe('no-store');
    });
    test('Helper triggerSlash returns undefined for handled parser errors without executing the pipeline and still rejects runtime failures', async () => {
        const config = settings();
        config.extension_settings.tavern_helper.script.scripts = [{ ...script, content: `
            const ctx = SillyTavern.getContext();
            ctx.registerSlashCommand('helper-consumer-fail', () => { throw Error('consumer callback failure'); });
            const handled = [];
            for (const trigger of [triggerSlash, triggerSlashWithResult]) {
                handled.push(await trigger('/setglobalvar key=parser_forbidden forbidden | /helper-consumer-missing') === undefined);
            }
            const strict = [];
            for (const execute of [
                () => ctx.executeSlashCommandsWithOptions('/helper-consumer-missing', { handleParserErrors: false }),
                () => ctx.executeSlashCommands('/helper-consumer-missing', false),
            ]) {
                try { await execute(); strict.push(false); } catch (error) { strict.push(error.message.includes('Unknown command')); }
            }
            let runtimeRejected = false;
            try {
                await triggerSlash('/setglobalvar key=before_failure retained | /helper-consumer-fail | /setglobalvar key=after_failure forbidden');
            } catch (error) { runtimeRejected = error.message.includes('consumer callback failure'); }
            console.info('helper-errors:' + JSON.stringify({ handled, strict, runtimeRejected, recovered: await triggerSlash('/pass recovered') }));
        ` }];
        writeSettings(directories, config);
        await activate();
        const logs = await eventually(() => request(`/tavern-helper/runtime/scripts/${encodeURIComponent(scriptKey)}/logs`),
            value => value.body.logs?.some(entry => entry.message.startsWith('helper-errors:') || entry.level === 'error'));
        const result = logs.body.logs.find(entry => entry.message.startsWith('helper-errors:'));
        if (!result) throw Error(JSON.stringify(logs.body.logs));
        expect(JSON.parse(result.message.slice('helper-errors:'.length))).toEqual({ handled: [true, true], strict: [true, true], runtimeRejected: true, recovered: 'recovered' });
        expect((await request('/macro-variables/global')).body.variables).toEqual({ before_failure: 'retained' });
    });

    test('saved scripts inspect live command metadata and execute parsed closures with private debugging and fresh scopes', async () => {
        const config = settings();
        config.power_user = { stscript: { parser: { flags: { 1: true, 2: false } } } };
        config.extension_settings.tavern_helper.script.scripts = [{ ...script, content: `
            const ctx = SillyTavern.getContext(), parser = new ctx.SlashCommandParser(), table = parser.commands;
            ctx.SlashCommandParser.addCommand('inspect-owned', (_, value) => 'owned:' + value, ['inspect-alias']);
            const debug = new ctx.SlashCommandDebugController(), hits = [];
            debug.onBreakPoint = async (frame, executor) => {
                hits.push([executor.name, frame.scope.getVariable('local'), debug.unnamedArguments, typeof executor.command.callback]);
                let busy = false;
                try { await ctx.executeSlashCommandsWithOptions('/pass concurrent', { debugController: debug }); } catch { busy = true; }
                if (!busy) throw Error('Debugger reused while paused');
                return false;
            };
            const closure = parser.parse('/let local first | /breakpoint | /inspect-alias {{var::local}}', true, null, null, debug);
            const first = await closure.execute();
            const second = await closure.getCopy().execute();
            const separate = await ctx.executeSlashCommandsWithOptions('/let local second | /breakpoint | /pass {{var::local}}', { debugController: debug });
            const flags = parser.flags, partial = parser.parse('/missing-command "unfinished', false, { 1: false });
            let denied = false, unknown = false;
            try { await partial.execute(); } catch { denied = true; }
            try { parser.parse('/missing-command'); } catch { unknown = true; }
            console.info('parsed:' + JSON.stringify({ flags, override: parser.flags[1], denied, unknown,
                partial: partial.executorList[0].unnamedArgumentList[0].value, empty: debug.stack.length,
                metadata: table['inspect-owned'] === table['inspect-alias'] && table.pass === ctx.SlashCommandParser.commands.pass,
                private: !table.pass.callback && !closure.budget, names: closure.scope.variableNames,
                alias: getFrontendVersion === getTavernHelperVersion,
                versions: [getTavernHelperVersion(), getFrontendVersion(), getTavernVersion()],
                pipes: [first.pipe, second.pipe, separate.pipe], hits }));
        ` }];
        writeSettings(directories, config);
        await activate();
        const logs = await eventually(() => request(`/tavern-helper/runtime/scripts/${encodeURIComponent(scriptKey)}/logs`), value => value.body.logs?.some(item => item.message.startsWith('parsed:') || item.level === 'error'));
        const line = logs.body.logs.find(item => item.message.startsWith('parsed:'));
        if (!line) throw Error(JSON.stringify(logs.body.logs));
        expect(JSON.parse(line.message.slice(7))).toEqual({ flags: { 1: true, 2: false }, override: false, denied: true, unknown: true, partial: 'unfinished', empty: 0,
            metadata: true, private: true, alias: true, versions: ['4.12.2-native', '4.12.2-native', 'headless'],
            names: ['local'], pipes: ['owned:first', 'owned:first', 'second'],
            hits: [['inspect-alias', 'first', 'first', 'undefined'], ['inspect-alias', 'first', 'first', 'undefined'], ['pass', 'second', 'second', 'undefined']] });
    });

    test('world resolves case, repeated toggles and empty selection in catalog order and notifies after publication', async () => {
        const config = settings();
        config.world_info_settings = { world_info: { globalSelect: ['Zoo'], vendor: 42 } };
        for (const name of ['Zoo', 'Alpha']) fs.writeFileSync(path.join(directories.worlds, name + '.json'), '{"entries":{}}');
        config.extension_settings.tavern_helper.script.scripts = [{ ...script, content: `
            const changes = [];
            eventOn('worldinfo_settings_updated', () => { changes.push(getGlobalWorldbookNames()); });
            await triggerSlash('/world silent=true ALPHA,missing,zoo');
            await triggerSlash('/world silent=true state=toggle zoo,zoo,alpha');
            await triggerSlash('/world silent=true state=off Alpha');
            await triggerSlash('/world');
            console.info('worlds:' + JSON.stringify(changes));
        ` }];
        writeSettings(directories, config);
        await activate();
        const logs = await eventually(() => request(`/tavern-helper/runtime/scripts/${encodeURIComponent(scriptKey)}/logs`), value => value.body.logs?.some(item => item.message.startsWith('worlds:') || item.level === 'error'));
        expect(logs.body.logs.map(item => item.message)).toContain('worlds:[["Alpha","Zoo"],["Zoo"],["Zoo"],[]]');
        expect(readSettings(directories).world_info_settings.world_info).toEqual({ globalSelect: [], vendor: 42 });
    });

    test('native getContext binds Slash execution and command registration to one script owner', async () => {
        const configuration = settings();
        configuration.extension_settings.tavern_helper.script.scripts = [
            { ...script, content: `const ctx = SillyTavern.getContext();
ctx.SlashCommandParser.addCommandObject(ctx.SlashCommand.fromProps({ name: 'context-owned', callback: (_args, value) => 'private:' + String(value) }));
ctx.SlashCommandParser.addCommand('positional-context', (_args, value) => 'positional:' + String(value), ['positional-alias'], 'legacy help');
ctx.registerSlashCommand('registered-context', (_args, value) => 'registered:' + String(value), [], 'registered help');
ctx.registerSlashCommand(ctx.SlashCommand.fromProps({ name: 'context-error', callback: () => { throw new Error('source callback failure'); } }));
const scope = new ctx.SlashCommandScope();
scope.letVariable('sourceKey', 'before');
const options = await ctx.executeSlashCommandsWithOptions('/var sourceKey after', { scope });
const legacy = await ctx.executeSlashCommands('/pass positional');
const custom = await ctx.executeSlashCommandsWithOptions('/context-owned value');
const positional = await ctx.executeSlashCommandsWithOptions('/positional-alias value');
const registered = await ctx.executeSlashCommandsWithOptions('/registered-context value');
const enumValue = new ctx.SlashCommandEnumValue('choice', 'A choice');
const argument = ctx.SlashCommandArgument.fromProps({ enumList: ['raw', enumValue] });
const booleanArgument = ctx.SlashCommandArgument.fromProps({ typeList: [ctx.ARGUMENT_TYPE.BOOLEAN] });
ctx.SlashCommandParser.addCommandObject(ctx.SlashCommand.fromProps({ name: 'metadata-context', aliases: null,
    unnamedArgumentList: [argument, booleanArgument], callback: (_args, value) => value }));
let progress = false;
await ctx.executeSlashCommandsWithOptions('/pass progress', { onProgress: () => { progress = true; } });
const parserError = await ctx.executeSlashCommandsWithOptions('/missing-context-command');
let strictParserRejected = false;
try { await ctx.executeSlashCommandsWithOptions('/missing-context-command', { handleParserErrors: false }); } catch { strictParserRejected = true; }
const executionError = await ctx.executeSlashCommandsWithOptions('/context-error', { handleExecutionErrors: true });
const abortController = new ctx.SlashCommandAbortController();
abortController.abort('source cancellation');
const aborted = await ctx.executeSlashCommandsWithOptions('/pass never', { abortController });
let approvalDenied = false;
try { await ctx.executeSlashCommandsWithOptions('/pass no', { connectionApproval: {} }); } catch { approvalDenied = true; }
console.info('context-slash:' + JSON.stringify({ optionPipe: options.pipe, scopeValue: scope.getVariable('sourceKey'), legacyPipe: legacy.pipe, customPipe: custom.pipe, positionalPipe: positional.pipe, registeredPipe: registered.pipe, enumValue: enumValue.toString(), enums: argument.enumList.map(item => item.value), booleanEnums: booleanArgument.enumList.map(item => item.value), progress, parserError: parserError.isError, strictParserRejected, executionError: executionError.isError, aborted: aborted.isAborted, approvalDenied }));` },
            { ...script, id: 'other-script', name: 'Other owner', content: `let unavailable = false;
try { await SillyTavern.executeSlashCommandsWithOptions('/context-owned outsider', { handleParserErrors: false }); } catch (error) { unavailable = error.message.includes('Unknown command'); }
console.info('other-context-slash:' + JSON.stringify({ unavailable }));` },
        ];
        writeSettings(directories, configuration);
        const catalog = await activate();
        const first = await eventually(() => request(`/tavern-helper/runtime/scripts/${encodeURIComponent(scriptKey)}/logs`), value => value.body.logs?.some(entry => entry.message?.startsWith('context-slash:')));
        const secondKey = 'global:global:other-script';
        const second = await eventually(() => request(`/tavern-helper/runtime/scripts/${encodeURIComponent(secondKey)}/logs`), value => value.body.logs?.some(entry => entry.message?.startsWith('other-context-slash:')));
        expect(JSON.parse(first.body.logs.find(entry => entry.message.startsWith('context-slash:')).message.slice('context-slash:'.length))).toEqual({ optionPipe: 'after', scopeValue: 'after', legacyPipe: 'positional', customPipe: 'private:value', positionalPipe: 'positional:value', registeredPipe: 'registered:value', enumValue: 'choice', enums: ['raw', 'choice'], booleanEnums: ['true', 'false'], progress: true, parserError: false, strictParserRejected: true, executionError: true, aborted: true, approvalDenied: true });
        expect(JSON.parse(second.body.logs.find(entry => entry.message.startsWith('other-context-slash:')).message.slice('other-context-slash:'.length))).toEqual({ unavailable: true });
        const { commands } = (await request(slashPath)).body;
        expect(commands.find(command => command.name === 'positional-context')).toMatchObject({ aliases: ['positional-alias'], helpString: 'legacy help' });
        expect(commands.find(command => command.name === 'metadata-context')).toMatchObject({ aliases: [], unnamedArguments: [
            { enumValues: ['raw', 'choice'], enumValuesComplete: true }, { enumValues: ['true', 'false'], enumValuesComplete: true },
        ] });
        expect(catalog.instanceId).toBeTruthy();
    });

    test('native getContext preserves one source abort, quiet state and legacy null slots across deferred commands', async () => {
        const configuration = settings();
        configuration.extension_settings.tavern_helper.script.scripts = [{ ...script, content: `
            const ctx = SillyTavern.getContext(), reports = [];
            for (const mode of ['prior', 'command', 'progress', 'waiting']) {
                const ac = new ctx.SlashCommandAbortController(), events = [];
                ac.addEventListener('abort', () => events.push([ac.signal.reason, ac.signal.isQuiet]));
                if (mode === 'prior') ac.abort(mode, true);
                const suffix = ' | /setglobalvar key=after_abort forbidden';
                const run = mode === 'command'
                    ? ctx.executeSlashCommands('/swipe direction=left | /abort quiet=true command' + suffix, true, null, false, null, ac, null)
                    : ctx.executeSlashCommandsWithOptions((mode === 'waiting' ? '/delay 5000' : '/pass start') + suffix, {
                        abortController: ac, debugController: null, parserFlags: null,
                        onProgress: done => {
                            if (mode === 'progress' && done === 1) ac.abort(mode, false);
                            if (mode === 'waiting' && done === 0) setTimeout(() => ac.abort(mode, true), 0);
                        },
                    });
                const result = await run;
                reports.push([events, result.isAborted, result.isQuietlyAborted, result.abortReason, ac.signal.isQuiet]);
            }
            const ac = new ctx.SlashCommandAbortController(), order = [];
            ac.pause();
            const resumed = ctx.executeSlashCommands('/pass resumed', true, null, false, null, ac, done => order.push(done));
            setTimeout(() => { order.push('continue'); ac.continue(); }, 0);
            console.info('source-abort:' + JSON.stringify([reports, (await resumed).pipe, order]));
        ` }];
        writeSettings(directories, configuration);
        await activate();
        const logs = await eventually(() => request(`/tavern-helper/runtime/scripts/${encodeURIComponent(scriptKey)}/logs`), value => value.body.logs?.some(entry => entry.message.startsWith('source-abort:')));
        const report = logs.body.logs.find(entry => entry.message.startsWith('source-abort:')).message.slice('source-abort:'.length);
        expect(JSON.parse(report)).toEqual([['prior', 'command', 'progress', 'waiting'].map(reason => {
            const quiet = reason !== 'progress';
            return [[[reason, quiet]], true, quiet, reason, true];
        }), 'resumed', ['continue', 0, 1]]);
        expect((await request('/macro-variables/global')).body.variables).not.toHaveProperty('after_abort');
    });

    test.each([false, true])('native card fields expand registered macros but not outer dynamic overrides (experimental=%s)', async experimental => {
        const config = settings();
        config.power_user = { experimental_macro_engine: experimental, persona_description: 'I am {{badge}}' };
        config.extension_settings.tavern_helper.script.scripts = [{ ...script, content: `
            const ctx = SillyTavern.getContext();
            ctx.registerMacro('badge', 'saved');
            ctx.macros.register('shout', { unnamedArgs: 1, handler: ({ unnamedArgs }) => unnamedArgs[0].toUpperCase() });
            const card = ctx.getCharacterCardFields();
            const expanded = ctx.substituteParamsExtended('{{description}}/{{outerOnly}}', { outerOnly: 'once' });
            ctx.unregisterMacro('badge');
            console.info('registered:' + JSON.stringify([card.description, card.firstMessage, card.persona, expanded, ctx.getCharacterCardFields().persona]));
        ` }];
        writeSettings(directories, config);
        const session = { handle: 'slash-owner', directories, settings: config, extensionSettings: config.extension_settings, userName: 'Reader', characterAvatar: '' };
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria', description: '{{badge}} {{outerOnly}}', first_mes: '{{badge}} {{shout::hi}}' } });
        await activate({ characterId: 'Aria' });
        const response = await eventually(() => request('/tavern-helper/runtime/scripts/' + encodeURIComponent(scriptKey) + '/logs'),
            r => r.body.logs?.some(entry => entry.message.startsWith('registered:') || entry.level === 'error'));
        expect(response.body.logs.map(entry => entry.message)).toContain('registered:' + JSON.stringify([
            'saved {{outerOnly}}', experimental ? 'saved HI' : 'saved {{shout::hi}}', 'I am saved',
            experimental ? 'saved {{outerOnly}}/once' : 'saved once/once', 'I am {{badge}}',
        ]));
    });

    test('native card fields resolve chat overrides, eager alternate macros and WI scan input in source order', async () => {
        const config = settings();
        config.username = 'Reader';
        config.power_user = { persona_description: 'I am {{user}}', prefer_character_jailbreak: false };
        config.world_info_settings = { world_info: { globalSelect: ['Fields'] }, world_info_depth: 1 };
        const entry = { uid: 1, key: ['library'], keysecondary: [], content: 'Matched', position: 0, order: 10, matchScenario: true };
        fs.writeFileSync(path.join(directories.worlds, 'Fields.json'), JSON.stringify({ entries: { 1: entry } }));
        config.extension_settings.tavern_helper.script.scripts = [{ ...script, content: `
            const ctx = SillyTavern.getContext();
            eventOn('card-fields', async () => {
                const fields = ctx.getCharacterCardFields();
                const wi = await ctx.getWorldInfoPrompt(['other'], 4096, true, { scenario: fields.scenario });
                console.info('fields:' + JSON.stringify([fields, wi.worldInfoString, getVariables({ type: 'chat' }).greeting]));
            });
        ` }];
        writeSettings(directories, config);
        const session = { handle: 'slash-owner', directories, settings: config, extensionSettings: config.extension_settings, userName: 'Reader', characterAvatar: '' };
        await saveCharacter(session, { characterId: 'Aria', card: { spec: 'chara_card_v2', spec_version: '2.0', data: {
            name: 'Aria', description: ' {{char}} greets {{user}} ', scenario: 'card', personality: 'calm', mes_example: 'original',
            system_prompt: 'system', post_history_instructions: 'hidden', first_mes: 'Hi {{user}}', character_version: 'one',
            alternate_greetings: ['{{setvar::greeting::yes}}Hello'], creator_notes: 'notes', extensions: { depth_prompt: { prompt: 'depth {{char}}' } },
        } } });
        createChat(session, 'Aria', 'Fields', 'Saved', 'Aria');
        const file = resolveChatPath(session, 'Aria', 'Fields');
        writeChat(file, [{ chat_metadata: { scenario: 'library', system_prompt: 'chat {{user}}', mes_example: 'sample' } }, { mes: 'Saved' }]);
        await activate({ characterId: 'Aria', chatId: 'Fields' });
        await request('/tavern-helper/runtime/events', 'POST', { event: 'card-fields' });
        const logs = (await request('/tavern-helper/runtime/scripts/' + encodeURIComponent(scriptKey) + '/logs')).body.logs;
        const line = logs.find(entry => entry.message.startsWith('fields:'));
        expect(line ?? logs).toHaveProperty('message');
        expect(JSON.parse(line.message.slice(7))).toEqual([{
            description: 'Aria greets Reader', personality: 'calm', system: 'chat Reader', jailbreak: '', scenario: 'library',
            persona: 'I am Reader', mesExamples: 'sample', version: 'one', creatorNotes: 'notes', charDepthPrompt: 'depth Aria',
            firstMessage: 'Hi Reader', alternateGreetings: ['Hello'],
        }, 'Matched', 'yes']);
    });

    test('native modern macros filter aliases after merging overrides and detach registry metadata', async () => {
        const { run } = await reloadFixture('character', undefined, `
            const { registry } = ctx.macros;
            ctx.registerSlashCommand('macro-directory', () => {
                registry.registerMacro('CatalogEntry', { handler: () => 'first', aliases: [
                    { alias: 'CatalogPublic' }, { alias: 'CatalogHidden', visible: false },
                ] });
                const list = options => registry.getAllMacros(options).filter(x => /^Catalog/.test(x.name));
                const all = list();
                all[0].aliases[0].alias = 'detached';
                const result = [all.map(x => x.name), list({ excludeAliases: true }).map(x => x.name),
                    list({ excludeHiddenAliases: true }).map(x => x.name), registry.getPrimaryMacro('cataloghidden').aliases[0].alias,
                    registry.getAllMacros().every(x => !('handler' in x))];
                registry.registerMacro('CatalogHidden', { handler: () => 'replaced' });
                result.push(list({ excludeAliases: true }).map(x => x.name));
                registry.unregisterMacro('catalogentry');
                result.push(registry.hasMacro('CatalogPublic'), registry.getPrimaryMacro('CatalogPublic') === undefined);
                return JSON.stringify(result);
            });
        `);
        const receipt = await run('/macro-directory');
        expect(receipt).toMatchObject({ status: 'done', result: { pipe: JSON.stringify([
            ['CatalogEntry', 'CatalogPublic', 'CatalogHidden'], ['CatalogEntry'], ['CatalogEntry', 'CatalogPublic'],
            'CatalogPublic', true, ['CatalogEntry', 'CatalogHidden'], true, true,
        ]) } });
    });

    test('native modern macros keep registered handlers out of dynamic options and resolve live names in order', async () => {
        const { run } = await reloadFixture('character', undefined, `
            ctx.registerSlashCommand('nested-names', () => {
                ctx.macros.register('keepSecond', { delayArgResolution: true, unnamedArgs: 2,
                    aliases: [{ alias: 'chooseSecond' }], handler: ({ name, args, resolve }) => name + ':' + resolve(args[1]) });
                ctx.registerMacro('labelTag', 'previous');
                return ctx.substituteParamsExtended('{{checkEnv}}/{{CHOOSESECOND::{{setglobalvar::skipThis::bad}}::yes}}/{{labelTag}}', {
                    checkEnv: ({ env }) => {
                        ctx.registerMacro('labelTag', 'current');
                        return Object.keys(env.dynamicMacros).sort().join(',');
                    },
                    chooseSecond: {},
                });
            });
        `);
        expect((await run('/nested-names')).result.pipe).toBe('checkenv,choosesecond/chooseSecond:yes/current');
        expect((await request('/macro-variables/global')).body.variables).not.toHaveProperty('skipThis');
    });

    test('native modern macros defer nested effects until resolve and discard captured resolvers', async () => {
        const config = settings();
        config.power_user = { experimental_macro_engine: true };
        config.extension_settings.tavern_helper.script.scripts = [{ ...script, content: `
            const ctx = SillyTavern.getContext();
            let retained;
            ctx.macros.register('choosePart', {
                delayArgResolution: true, unnamedArgs: 2, aliases: [{ alias: 'chooseLazy' }],
                handler({ args, resolve }) { retained = resolve; return resolve(args[1]); },
            });
            const output = substitudeMacros('{{CHOOSELAZY::{{setglobalvar::skipped::bad}}::{{setglobalvar::selected::yes}}chosen}}');
            let expired = false;
            try { retained('{{setglobalvar::late::bad}}'); } catch { expired = true; }
            const eager = ctx.substituteParamsExtended('{{choosePart::{{user}}}}', {
                choosePart: { unnamedArgs: 1, handler: ({ args }) => args[0] },
            });
            console.info('lazy:' + JSON.stringify([output, expired, eager]));
        ` }];
        config.username = 'Reader';
        writeSettings(directories, config);
        await activate();
        const data = await eventually(() => request('/tavern-helper/runtime/scripts/' + encodeURIComponent(scriptKey) + '/logs'),
            response => response.body.logs?.some(entry => entry.message.startsWith('lazy:') || entry.level === 'error'));
        expect(data.body.logs.map(entry => entry.message)).toContain('lazy:["chosen",true,"Reader"]');
        const { variables } = (await request('/macro-variables/global')).body;
        expect(variables.selected).toBe('yes');
        expect(variables).not.toHaveProperty('skipped');
        expect(variables).not.toHaveProperty('late');
    });

    test.each([false, true])('native modern macros validate arguments and isolate aliases from other engines (experimental=%s)', async experimental => {
        const config = settings();
        config.power_user = { experimental_macro_engine: experimental };
        config.extension_settings.tavern_helper.script.scripts = [{ ...script, content: `
            const { macros, substituteParamsExtended } = SillyTavern.getContext();
            const { registry } = macros;
            const definition = macros.register('doubleIt', {
                unnamedArgs: [{ name: 'n', type: macros.valueType.INTEGER }],
                category: macros.category.UTILITY, aliases: [{ alias: 'twice' }],
                handler: ({ unnamedArgs }) => Number(unnamedArgs[0]) * 2,
            });
            const alias = macros.registerAlias('twice', 'pair', { visible: false });
            const info = registry.getMacro('PAIR');
            info.unnamedArgDefs[0].name = 'changed';
            const invalid = registry.registerMacro('doubleIt', { unnamedArgs: -1, handler: () => 'invalid' });
            const text = substitudeMacros('{{doubleIt::9}}/{{twice::3}}/{{PAIR::4}}/{{pair::bad}}');
            const override = substituteParamsExtended('{{pair}}', { pair: 'local' });
            const removed = registry.unregisterMacro('TWICE');
            console.info('custom:' + JSON.stringify([definition.name, definition.category, alias, info.aliasOf, info.aliasVisible,
                registry.getMacro('pair').unnamedArgDefs[0].name, invalid, text, override, removed, registry.hasMacro('twice'),
                registry.unregisterMacro('user'), registry.hasMacro('user'), substitudeMacros('{{twice::1}}/{{pair::2}}')]));
        ` }];
        writeSettings(directories, config);
        await activate();
        const response = await eventually(() => request('/tavern-helper/runtime/scripts/' + encodeURIComponent(scriptKey) + '/logs'),
            r => r.body.logs?.some(entry => entry.message.startsWith('custom:') || entry.level === 'error'));
        expect(response.body.logs.map(entry => entry.message)).toContain('custom:' + JSON.stringify(['doubleIt', 'utility', true, 'doubleIt', false, 'n', null,
            experimental ? '18/6/8/{{pair::bad}}' : '{{doubleIt::9}}/{{twice::3}}/{{PAIR::4}}/{{pair::bad}}',
            'local', true, false, false, true, experimental ? '{{twice::1}}/4' : '{{twice::1}}/{{pair::2}}']));
    });

    test.each([false, true])('native named macros share a case-insensitive registry only with the new engine (experimental=%s)', async experimental => {
        const config = settings();
        config.power_user = { experimental_macro_engine: experimental };
        config.extension_settings.tavern_helper.script.scripts = [{ ...script, content: `
            const { registerMacro, unregisterMacro, macros } = SillyTavern.getContext();
            registerMacro('FirstTag', 'first', 'script label');
            const info = macros.registry.getMacro('firsttag');
            const removed = macros.registry.unregisterMacro('FIRSTTAG');
            macros.register('otherTag', { handler: () => 'second' });
            unregisterMacro('OTHERTAG');
            registerMacro('Mixed', 'first');
            macros.register('mixed', { handler: () => 'replaced' });
            registerMacro('MIXED', 'last');
            console.info('bridge:' + JSON.stringify([info?.category, info?.description, removed,
                macros.registry.hasMacro('otherTag'), substitudeMacros('{{FirstTag}}/{{otherTag}}/{{mixed}}')]));
        ` }];
        writeSettings(directories, config);
        await activate();
        const response = await eventually(() => request('/tavern-helper/runtime/scripts/' + encodeURIComponent(scriptKey) + '/logs'),
            r => r.body.logs?.some(entry => entry.message.startsWith('bridge:') || entry.level === 'error'));
        expect(response.body.logs.map(entry => entry.message)).toContain('bridge:' + JSON.stringify(experimental
            ? ['legacy', 'script label', true, false, '{{FirstTag}}/{{otherTag}}/last']
            : [null, null, false, true, 'first/{{otherTag}}/first']));
    });

    test.each([false, true])('native named macros use source nonce and precedence without surviving a restart (experimental=%s)', async experimental => {
        const config = settings();
        config.power_user = { experimental_macro_engine: experimental };
        config.extension_settings.tavern_helper.script.scripts = [{ ...script, content: `
            const ctx = SillyTavern.getContext();
            const { registerMacro, unregisterMacro, substituteParamsExtended } = ctx;
            registerMacro('  badge  ', 'old');
            registerMacro('badge', 'saved');
            registerMacro('ticket', nonce => typeof nonce === 'string' && nonce.length === 36 ? 'nonce' : 'wrong');
            registerMacro('rating', 7);
            const local = { badge: 'inline' };
            const value = substituteParamsExtended('{{badge}}', local);
            const expanded = substitudeMacros('{{BADGE}}/{{ticket}}/{{rating}}');
            const slash = await triggerSlash('/pass {{badge}}');
            unregisterMacro(' badge ');
            console.info('expanded:' + JSON.stringify([value, expanded, slash, local.badge, ctx.substituteParams('{{badge}}')]));
        ` }];
        writeSettings(directories, config);
        await activate();
        const read = async () => (await request('/tavern-helper/runtime/scripts/' + encodeURIComponent(scriptKey) + '/logs')).body.logs.map(entry => entry.message);
        const lines = await eventually(read, entries => entries.some(line => line.startsWith('expanded:')));
        expect(lines).toContain('expanded:' + JSON.stringify([experimental ? 'inline' : 'saved', 'saved/nonce/7', 'saved', 'inline', '{{badge}}']));
        expect((await request('/tavern-helper/runtime/stop', 'POST')).status).toBe(200);
        config.extension_settings.tavern_helper.script.scripts[0].content = `console.info('after:' + substitudeMacros('{{ticket}}/{{rating}}'));`;
        writeSettings(directories, config);
        await activate();
        expect(await eventually(read, entries => entries.some(line => line.startsWith('after:')))).toContain('after:{{ticket}}/{{rating}}');
    });
    test('native named macros share live registrations without allowing another script to unregister them', async () => {
        const config = settings();
        config.extension_settings.tavern_helper.script.scripts = [
            { ...script, content: `SillyTavern.registerMacro('liveLabel', () => 'shared'); console.info('ready');` },
            { ...script, id: 'observer', name: 'Observer', content: `
                SillyTavern.registerSlashCommand('read-shared', () => {
                    SillyTavern.unregisterMacro('liveLabel');
                    return substitudeMacros('{{liveLabel}}');
                });
                console.info('ready');
            ` },
        ];
        writeSettings(directories, config);
        await activate();
        const observer = 'global:global:observer';
        for (const key of [scriptKey, observer]) {
            await eventually(() => request('/tavern-helper/runtime/scripts/' + encodeURIComponent(key) + '/logs'), response => response.body.logs?.some(log => log.message === 'ready'));
        }
        const base = '/tavern-helper/runtime/scripts/' + encodeURIComponent(observer) + '/slash';
        const { instanceId } = (await request(base)).body, commandId = randomUUID();
        expect((await request(base, 'POST', { instanceId, commandId, command: '/read-shared' })).body.admitted).toBe(true);
        const result = await eventually(() => request(base + '/' + commandId + '?instanceId=' + instanceId), response => response.body.finishedAt !== undefined);
        expect(result.body).toMatchObject({ status: 'done', result: { pipe: 'shared' } });
    });

    test.each([false, true])('native getContext expands per-call source macro overrides without leaking them (experimental=%s)', async experimental => {
        const configuration = settings();
        configuration.username = 'Reader';
        configuration.power_user = { experimental_macro_engine: experimental };
        configuration.extension_settings.tavern_helper.script.scripts = [{ ...script, content: `
            const { substituteParams, substituteParamsExtended } = SillyTavern.getContext();
            const format = '{{user}}/{{char}}/{{original}}/{{original}}/{{localLabel}}';
            const options = { name1Override: 'Alice', name2Override: 'Bob', original: 'once', dynamicMacros: { localLabel: () => 'local' } };
            const modern = substituteParams(format, options);
            const legacy = substituteParams(format, 'Alice', 'Bob', 'once', null, true, options.dynamicMacros);
            const extended = substituteParamsExtended('before {{label}} after', { label: 'inline' }, value => '[' + value + ']');
            substituteParams('{{setglobalvar::native_macro::stored}}');
            console.info('source-macros:' + JSON.stringify([modern, legacy, extended, substituteParams('{{user}}/{{localLabel}}/{{getglobalvar::native_macro}}'), substituteParams(null)]));
        ` }];
        writeSettings(directories, configuration);
        await activate();
        const logs = await eventually(() => request(`/tavern-helper/runtime/scripts/${encodeURIComponent(scriptKey)}/logs`), value => value.body.logs?.some(entry => entry.message.startsWith('source-macros:')));
        const report = logs.body.logs.find(entry => entry.message.startsWith('source-macros:')).message.slice('source-macros:'.length);
        expect(JSON.parse(report)).toEqual(['Alice/Bob/once//local', 'Alice/Bob/once//local', 'before [inline] after', 'Reader/{{localLabel}}/stored', '']);
        expect((await request('/macro-variables/global')).body.variables.native_macro).toBe('stored');
    });

    test('actual Helper triggerSlash reads the checkpoint parent and selected message link independently', async () => {
        const configuration = settings();
        configuration.extension_settings.tavern_helper.script.scripts = [{ ...script, content: `console.info('checkpoint-get:' + await triggerSlash('/checkpoint-get') + ';parent:' + await triggerSlash('/checkpoint-parent'));` }];
        writeSettings(directories, configuration);
        const session = { handle: 'slash-owner', directories, settings: configuration, extensionSettings: configuration.extension_settings, userName: 'Reader', characterAvatar: '' };
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria' } });
        createChat(session, 'Aria', 'checkpoint-get', 'Greeting', 'Aria', { metadata: { main_chat: 'Parent chat' } });
        const transcript = resolveChatPath(session, 'Aria', 'checkpoint-get');
        const rows = fs.readFileSync(transcript, 'utf8').trim().split('\n').map(JSON.parse);
        rows[1].extra = { bookmark_link: 'Helper link' };
        writeChat(transcript, rows);
        const before = fs.readFileSync(transcript);
        const catalog = await activate({ characterId: 'Aria', chatId: 'checkpoint-get' });
        expect(catalog.commands.some(command => command.name === 'checkpoint-get')).toBe(true);
        expect(catalog.commands.some(command => command.name === 'checkpoint-parent')).toBe(true);
        const expected = 'checkpoint-get:Helper link;parent:Parent chat';
        const logs = await eventually(() => request(`/tavern-helper/runtime/scripts/${encodeURIComponent(scriptKey)}/logs`), value => value.body.logs?.some(entry => entry.message === expected));
        expect(logs.body.logs.some(entry => entry.message === expected)).toBe(true);
        expect(fs.readFileSync(transcript)).toEqual(before);
    });
    test.each(['character', 'group'])('branch-create opens a %s prefix and appends history only on the parent', async kind => {
        const configuration = settings();
        configuration.extension_settings.tavern_helper.script.scripts = [{ ...script, content: `
            const { eventSource, eventTypes, getCurrentChatId } = SillyTavern.getContext();
            eventSource.on(eventTypes.CHAT_CHANGED, () => console.info('branch:' + getCurrentChatId()));
        ` }];
        writeSettings(directories, configuration);
        const session = { handle: 'slash-owner', directories, settings: configuration, extensionSettings: configuration.extension_settings, userName: 'Reader', characterAvatar: '' };
        const main = 'Branch #8 - Story', existing = 'Story - Branch #1';
        const selected = kind === 'group' ? { groupId: 'Readers', chatId: main } : { characterId: 'Aria', chatId: main };
        const file = id => kind === 'group' ? path.join(directories.groupChats, id + '.jsonl') : resolveChatPath(session, 'Aria', id);
        const read = id => fs.readFileSync(file(id), 'utf8').trim().split('\n').map(JSON.parse);
        if (kind === 'group') saveGroup(session, { groupId: 'Readers', group: { name: 'Readers', members: [], chats: [main, existing], chat_id: main } });
        else {
            await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria' } });
            createChat(session, 'Aria', main, 'Greeting', 'Aria');
        }
        const meta = { chat_metadata: { variables: { x: 5 }, integrity: 'original' } };
        const first = { mes: 'Opening' };
        const anchor = { mes: 'Choice', extra: { bookmark_link: 'Keep', branches: [existing] }, swipe_id: 1, swipes: ['Other', 'Choice'] };
        writeChat(file(main), [meta, first, anchor, { mes: 'Tail' }]);
        writeChat(file(existing), [meta, first]);
        const { instanceId } = await activate(selected);
        const run = async command => {
            const input = { instanceId, commandId: randomUUID(), command };
            expect((await request(slashPath, 'POST', input)).status).toBe(202);
            const result = await settled(instanceId, input.commandId);
            expect(result).toMatchObject({ status: 'done' });
            expect((await request(slashPath, 'POST', input)).body.admitted).toBe(false);
            return result.result.pipe;
        };
        expect(await run('/branch-create invalid')).toBe('');
        const child = await run('/pass 1 | /branch-create');
        expect(child).toBe('Story - Branch #2');
        expect((await request('/tavern-helper/runtime')).body.selection).toEqual({ ...selected, chatId: child });
        expect(read(child)).toEqual([expect.objectContaining({ chat_metadata: { variables: { x: 5 }, main_chat: main, integrity: expect.stringMatching(/^[a-f0-9-]{36}$/) } }), first, anchor]);
        expect(read(main)).toEqual([meta, first, { ...anchor, extra: { bookmark_link: 'Keep', branches: [existing, child] } }, { mes: 'Tail' }]);
        expect(read(existing)).toEqual([meta, first]);
        expect(await run('/branch-create mesId=0 9 | /getchatname')).toBe('Story - Branch #3');
        expect(read('Story - Branch #3').slice(1)).toEqual([first]);
        expect(await run('/checkpoint-exit')).toBe(child);
        expect(await run('/checkpoint-exit')).toBe(main);
        const logs = await request(`/tavern-helper/runtime/scripts/${encodeURIComponent(scriptKey)}/logs`);
        expect(logs.body.logs.map(entry => entry.message).filter(text => text.startsWith('branch:'))).toEqual([child, 'Story - Branch #3', child, main].map(id => 'branch:' + id));
    });
    test.each(['character', 'group'])('native gallery listing uses selected %s, avatar overrides and media modification dates', async kind => {
        const { run } = await reloadFixture(kind, [{ mes: 'body' }]);
        const settings = readSettings(directories);
        settings.extension_settings.gallery = { folders: { 'Aria.png': 'My: Album' } };
        writeSettings(directories, settings);
        const folder = kind === 'group' ? 'Readers' : 'My Album';
        const root = path.join(directories.userImages, folder);
        fs.mkdirSync(root);
        fs.mkdirSync(path.join(root, 'nested.png'));
        for (const [name, time] of [['A.PNG', 4000], ['Z.mp4', 2000], ['skip.mp3', 3000], ['skip.txt', 3000]]) {
            const file = path.join(root, name);
            fs.writeFileSync(file, '');
            fs.utimesSync(file, time, time);
        }
        const urls = ['Z.mp4', 'A.PNG'].map(name => 'user/images/' + folder + '/' + name);
        expect(JSON.parse((await run('/list-gallery')).result.pipe)).toEqual(urls);
        settings.extension_settings.gallery.sort = 'dateDesc';
        writeSettings(directories, settings);
        expect(JSON.parse((await run('/lg')).result.pipe)).toEqual(urls.reverse());
    });

    async function reloadFixture(kind, rows, extra = '') {
        const configuration = settings();
        configuration.username = 'Reader';
        configuration.extension_settings.tavern_helper.script.scripts = [{ ...script, content: `
            const ctx = SillyTavern.getContext();
            const on = (name, fn) => ctx.eventSource.on(ctx.eventTypes[name], fn);
            on('CHAT_CHANGED', async id => {
                await Promise.resolve();
                console.info('changed:' + id + ':' + ctx.chat.map(row => row.mes).join(','));
            });
            on('CHAT_CREATED', () => console.info('created'));
            on('GROUP_CHAT_CREATED', () => console.info('group-created'));
            on('MESSAGE_RECEIVED', async (id, type) => {
                await Promise.resolve();
                console.info('received:' + id + ':' + type + ':' + ctx.chat[id].mes);
            });
            on('CHARACTER_MESSAGE_RENDERED', (id, type) => console.info('rendered:' + id + ':' + type));
            on('MESSAGE_SENT', (id, type) => console.info('sent:' + id + ':' + type));
            on('USER_MESSAGE_RENDERED', id => console.info('user-rendered:' + id));
            on('CHAT_LOADED', ({ detail }) => console.info('loaded:' + detail.id + ':' + detail.character.name + ':' + detail.character.chat));
            ctx.registerSlashCommand('reload-direct', async () => { await SillyTavern.reloadCurrentChat(); return ''; });
            ${extra}
            console.info('ready');
        ` }];
        writeSettings(directories, configuration);
        const session = { handle: 'slash-owner', directories, settings: configuration, extensionSettings: configuration.extension_settings, userName: 'Reader', characterAvatar: '' };
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria', first_mes: 'Hello {{user}}' } });
        const group = kind === 'group';
        if (group) await saveGroup(session, { groupId: 'Readers', group: { name: 'Readers', members: ['Aria.png'], chats: ['Other', 'Main'], chat_id: 'Other' } });
        else createChat(session, 'Aria', 'Main', 'Saved', 'Aria');
        const file = group ? path.join(directories.groupChats, 'Main.jsonl') : resolveChatPath(session, 'Aria', 'Main');
        if (rows) writeChat(file, rows);
        const { instanceId } = await activate({ ...(group ? { groupId: 'Readers' } : { characterId: 'Aria' }), chatId: 'Main' });
        const logs = async () => (await request(`/tavern-helper/runtime/scripts/${encodeURIComponent(scriptKey)}/logs`)).body.logs.map(entry => entry.message);
        await eventually(logs, messages => messages.includes('ready'));
        const run = async (command = '/chat-reload') => {
            const input = { instanceId, commandId: randomUUID(), command };
            expect((await request(slashPath, 'POST', input)).body.admitted).toBe(true);
            const receipt = await settled(instanceId, input.commandId, 400);
            expect((await request(slashPath, 'POST', input)).body.admitted).toBe(false);
            return receipt;
        };
        return { file, logs, run, instanceId };
    }
    test('native saveReply keeps alternatives and selected metadata across continue, final replacement and swipe', async () => {
        const { file, run, logs } = await reloadFixture('character', [{ chat_metadata: { marker: true } }, { is_user: true, mes: 'question' }], `
            ctx.registerSlashCommand('save-replies', async () => {
                const { saveReply } = ctx;
                const first = await saveReply({ type: 'swipe', getMessage: 'Hello {{user}}', reasoning: 'initial', swipes: ['alt'] });
                const more = await SillyTavern.saveReply('continue', '!', false, 'long', [], 'continued');
                await saveReply({ type: 'appendFinal', getMessage: 'final', reasoning: '+done', fromStreaming: true });
                const next = await saveReply({ type: 'swipe', getMessage: 'new', title: 'last' });
                return JSON.stringify([first, more, next]);
            });
        `);
        expect((await run('/save-replies')).result.pipe).toBe(JSON.stringify([
            { type: 'normal', getMessage: 'Hello {{user}}' }, { type: 'continue', getMessage: '!' }, { type: 'swipe', getMessage: 'new' },
        ]));
        const rows = fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
        expect(rows).toMatchObject([{ chat_metadata: { marker: true } }, { is_user: true, mes: 'question' }, {
            name: 'Aria', mes: 'new', title: 'last', swipe_id: 2, swipes: ['final', 'alt', 'new'],
            extra: { api: 'openai', model: 'test', reasoning: '' },
            swipe_info: [{ extra: { reasoning: 'continued+done' } }, { extra: { model: 'test' } }, { extra: { reasoning: '' } }],
        }]);
        expect(rows[2].swipe_info[1].extra).not.toHaveProperty('reasoning');
        expect(await logs()).toEqual(['ready', 'received:1:normal:Hello {{user}}', 'received:1:continue:Hello {{user}}!', 'received:1:swipe:new']);
    });

    test('native saveReply extends a legacy group branch and keys each new alternative by its text index', async () => {
        const variables = { 0: { value: 'first' }, 1: { value: 'selected' } };
        const first = { send_date: 'original', extra: { reasoning: 'kept' } };
        const { file, run, logs } = await reloadFixture('group', [{ name: 'Aria', mes: 'two', swipe_id: '1',
            swipes: ['one', 'two', 'three'], swipe_info: { 0: first, vendor: 'opaque' }, variables }], `
            ctx.registerSlashCommand('legacy-reply', async () => {
                await ctx.saveReply({ type: 'continue', getMessage: '!', reasoning: 'continued', swipes: ['four'] });
                const selected = getVariables({ type: 'message', message_id: 0 }).value;
                await ctx.saveReply({ type: 'swipe', getMessage: 'five', reasoning: 'new', swipes: ['six'] });
                return selected;
            });
        `);
        expect((await run('/legacy-reply')).result.pipe).toBe('selected');
        const row = JSON.parse(fs.readFileSync(file, 'utf8'));
        expect(row).toMatchObject({ mes: 'five', swipe_id: 4, swipes: ['one', 'two!', 'three', 'four', 'five', 'six'], variables,
            swipe_info: { 0: first, 1: { extra: { reasoning: 'continued' } }, 3: { extra: { model: 'test' } },
                4: { extra: { reasoning: 'new' } }, 5: { extra: { model: 'test' } }, vendor: 'opaque' } });
        expect(row.swipe_info[2]).toBeUndefined();
        expect(row.swipe_info[3].extra).not.toHaveProperty('reasoning');
        expect(await logs()).toEqual(['ready', 'received:0:continue:two!', 'received:0:swipe:five']);
    });

    test.each(['01', '2'])('native saveReply refuses legacy selection %s before writing or notifying', async swipe_id => {
        const { file, run, logs } = await reloadFixture('group', [{ mes: 'two', swipe_id, swipes: ['one', 'two'], swipe_info: {} }], `
            ctx.registerSlashCommand('invalid-reply', async () => {
                try { await ctx.saveReply('continue', '!'); } catch { return 'rejected'; }
                return 'saved';
            });
        `);
        const before = fs.readFileSync(file);
        expect((await run('/invalid-reply')).result.pipe).toBe('rejected');
        expect(fs.readFileSync(file)).toEqual(before);
        expect(await logs()).toEqual(['ready']);
    });

    test('native saveReply parses the completed primary before alternative regex and received listeners', async () => {
        const { file, run, logs } = await reloadFixture('character', [{ chat_metadata: {} }], `
            ctx.registerSlashCommand('primary', async () => {
                await ctx.saveReply({ getMessage: '<why> step', fromStreaming: true });
                const reply = await ctx.saveReply({ type: 'continue', getMessage: ' </why> step', swipes: ['<why>step</why>step'] });
                await ctx.saveReply({ getMessage: '<why>step</why>body', reasoning: 'explicit' });
                await ctx.saveReply({ getMessage: 'prefix<why>step</why>body' });
                await ctx.saveReply({ getMessage: '<why></why> after' });
                await ctx.saveReply({ getMessage: '<why>step</why>partial', fromStreaming: true });
                return reply.getMessage;
            });
        `);
        const config = readSettings(directories);
        config.power_user = { trim_spaces: true, reasoning: { auto_parse: true, prefix: '<why>', suffix: '</why>' } };
        config.extension_settings.regex = [
            { id: 'thought', scriptName: 'Thought', findRegex: '/step/g', replaceString: '{{incvar::parsed}}:{{lastMessageId}}', placement: [6] },
            { id: 'output', scriptName: 'Output', findRegex: '/step/g', replaceString: 'duplicated', placement: [2] },
        ];
        writeSettings(directories, config);
        expect((await run('/primary')).result.pipe).toBe(' </why> step');
        const rows = fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
        expect(rows).toMatchObject([
            { chat_metadata: { variables: { parsed: 2 } } },
            { mes: 'step', extra: { reasoning: '1:0', reasoning_type: 'parsed' }, swipes: ['step', '2:0'],
                swipe_info: [{ extra: { reasoning: '1:0', reasoning_type: 'parsed' } }, { extra: { reasoning: 'step' } }] },
            { mes: '<why>step</why>body', extra: { reasoning: 'explicit' } },
            { mes: 'prefix<why>step</why>body', extra: { reasoning: '' } },
            { mes: 'after', swipes: ['after'], extra: { reasoning: '' } },
            { mes: '<why>step</why>partial', extra: { reasoning: '' } },
        ]);
        expect(await logs()).toEqual(['ready', 'received:0:continue:step', 'received:1:normal:<why>step</why>body',
            'received:2:normal:prefix<why>step</why>body', 'received:3:normal:after']);
    });

    test('native saveReply rejects repeated text and metadata exceeding the publication bound without writing', async () => {
        const { file, run, logs } = await reloadFixture('character', [{ chat_metadata: {} },
            { mes: 'existing', extra: { opaque: 'x'.repeat(70000) } }], `
            ctx.registerSlashCommand('large-replies', async () => {
                for (const [type, value] of [['normal', 'y'.repeat(70000)], ['continue', 'small']]) {
                    try { await ctx.saveReply({ type, getMessage: 'new', swipes: Array(128).fill(value) }); }
                    catch (error) { if (error.message.includes('8 MiB')) continue; throw error; }
                    return 'unexpected write';
                }
                return ctx.chat[0].mes;
            });
        `);
        const before = fs.readFileSync(file);
        expect((await run('/large-replies')).result.pipe).toBe('existing');
        expect(fs.readFileSync(file)).toEqual(before);
        expect(await logs()).toEqual(['ready']);
    });

    test.each([true, false])('native saveReply parses only alternatives with saved reasoning settings (enabled=%s)', async enabled => {
        const { file, run } = await reloadFixture('character', undefined, `
            ctx.registerSlashCommand('alternatives', async () => {
                const swipes = ['<why> step </why> step', '<why> other </why> step'];
                await ctx.saveReply({ type: 'normal', getMessage: 'step', swipes, reasoning: 'primary' });
                return swipes.join('/');
            });
        `);
        const config = readSettings(directories);
        config.power_user = { trim_spaces: true, reasoning: { auto_parse: enabled, prefix: '<why>', suffix: '</why>' } };
        config.extension_settings.regex = [{ id: 'swap', scriptName: 'Swap', findRegex: '/step/g',
            replaceString: '{{incvar::parsed}}:{{char}}', placement: [6] }];
        writeSettings(directories, config);
        const original = ['<why> step </why> step', '<why> other </why> step'];
        expect((await run('/alternatives')).result.pipe).toBe(original.join('/'));
        const rows = fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
        const last = rows.at(-1);
        expect(last.swipes).toEqual(['step', ...(enabled ? ['1:Aria', '2:Aria'] : original)]);
        expect(last.swipe_info.map(info => info.extra.reasoning)).toEqual(enabled ? ['primary', 'step', 'other'] : ['primary', undefined, undefined]);
        expect(rows[0].chat_metadata.variables?.parsed).toBe(enabled ? 2 : undefined);
    });

    test('native saveReply cannot publish delayed alternatives after Slash cancellation', async () => {
        const { file, instanceId, logs } = await reloadFixture('character', undefined, `
            ctx.registerSlashCommand('delayed-reply', async () => {
                console.info('waiting');
                await new Promise(resolve => setTimeout(resolve, 350));
                try { await ctx.saveReply({ getMessage: 'late', swipes: ['second'] }); } catch { console.info('blocked'); }
                return '';
            });
        `);
        const before = fs.readFileSync(file), commandId = randomUUID();
        expect((await request(slashPath, 'POST', { instanceId, commandId, command: '/delayed-reply' })).body.admitted).toBe(true);
        await eventually(logs, lines => lines.includes('waiting'));
        await request(slashPath + '/' + commandId + '/cancel', 'POST', { instanceId });
        expect(await settled(instanceId, commandId)).toMatchObject({ status: 'cancelled' });
        await eventually(logs, lines => lines.includes('blocked'), 200);
        expect(fs.readFileSync(file)).toEqual(before);
    });

    test('native saveReply preserves a headerless group speaker and refuses new idle speakers or provider attachments', async () => {
        const { file, run, logs } = await reloadFixture('group', [{ mes: 'saved', name: 'Aria', original_avatar: 'Aria.png', extra: { gen_id: 42 } }], `
            ctx.registerSlashCommand('extend-reply', async () => {
                const rejected = [];
                for (const options of [{ type: 'normal' }, { type: 'append', imageUrls: ['image'] }, { type: 'continue', reasoningSignature: 'sig' }]) {
                    try { await ctx.saveReply({ ...options, getMessage: 'not saved' }); } catch { rejected.push(options.type); }
                }
                await ctx.saveReply({ type: 'append', getMessage: ' + more' });
                return rejected.join(',');
            });
        `);
        expect((await run('/extend-reply')).result.pipe).toBe('normal,append,continue');
        expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toMatchObject({ mes: 'saved + more', original_avatar: 'Aria.png',
            extra: { gen_id: 42 }, swipes: ['saved + more'], swipe_id: 0 });
        expect(await logs()).toEqual(['ready', 'received:0:append:saved + more']);
    });

    test('native saveReply isolates temporary replies and cannot continue a system row', async () => {
        const { file, run } = await reloadFixture('character', undefined, `
            ctx.registerSlashCommand('temporary-reply', async () => {
                try { await ctx.saveReply('continue', 'wrong'); return 'overwrote note'; } catch {}
                await ctx.saveReply({ getMessage: 'temporary' });
                return ctx.chat.map(row => row.name + ':' + row.mes).slice(-1)[0];
            });
        `);
        const before = fs.readFileSync(file);
        expect((await run('/tempchat | /temporary-reply')).result.pipe).toBe('Assistant:temporary');
        expect(fs.readFileSync(file)).toEqual(before);
    });

    test('native help resolves source topics and live script metadata without executing catalog callbacks or help markup', async () => {
        const { run, logs, file } = await reloadFixture('character', undefined, `
            ctx.registerSlashCommand('topic-test', () => console.info('unexpected'), ['topic-alias'], '<b>Local help</b> {{setvar::unexpected::1}}');
            ctx.macros.register('visibleTopic', { handler: () => { console.info('unexpected'); return 'not a help value'; } });
            ctx.registerSlashCommand('direct-help', () => {
                ctx.sendSystemMessage('slash_commands', 'ignored');
                return String(ctx.chat.at(-1).mes === new ctx.SlashCommandParser().getHelpString());
            });
        `);
        for (const command of ['/?', '/help SLASH COMMANDS', '/? 2', '/help hotkey', '/? macro']) expect((await run(command)).result.pipe).toBe('');
        expect((await run('/direct-help')).result.pipe).toBe('true');
        const notes = fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse).slice(-6);
        expect(notes.map(row => row.extra.type)).toEqual(['help', 'slash_commands', 'formatting', 'hotkeys', 'macros', 'slash_commands']);
        expect(notes.every(row => row.is_system && !row.is_user && !row.extra.swipeable)).toBe(true);
        expect(notes[1].mes).toContain('/topic-alias'); expect(notes[1].mes).toContain('Local help');
        expect(notes[1].mes).not.toMatch(/<b>|\{\{setvar/); expect(notes[1].mes).toContain('/ask');
        expect(notes[4].mes).toContain('visibleTopic'); expect(notes[4].mes).not.toContain('not a help value');
        expect(notes[5].mes).toEqual(notes[1].mes);
        expect(await logs()).toEqual(['ready']);
    });

    test.each(['character', 'group'])('native system messages append literal text to a %s without send or render events', async kind => {
        const original = { mes: 'original' };
        const { run, logs, file } = await reloadFixture(kind, kind === 'group' ? [original] : [{ chat_metadata: {} }, original], `
            const { sendSystemMessage } = ctx;
            ctx.registerSlashCommand('post-note', () => {
                const extra = { swipeable: true, type: 'comment', isSmallSys: true, bias: 'quiet' };
                const sent = sendSystemMessage('generic', 'Hello {{user}}', extra);
                extra.bias = 'changed';
                SillyTavern.sendSystemMessage('empty', '');
                return JSON.stringify([sent === undefined, ctx.chat.map(row => row.mes)]);
            });
        `);
        const empty = 'No one hears you. <b>Hint&#58;</b> add more members to the group!';
        expect((await run('/post-note')).result.pipe).toBe(JSON.stringify([true, ['original', 'Hello {{user}}', empty]]));
        const rows = fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
        if (kind === 'character') expect(rows.shift()).toHaveProperty('chat_metadata');
        expect(rows).toEqual([original, expect.objectContaining({ name: 'SillyTavern System', is_system: true, is_user: false,
            force_avatar: 'img/five.png', mes: 'Hello {{user}}', extra: { type: 'generic', swipeable: true, isSmallSys: true, bias: 'quiet' } }),
        expect.objectContaining({ mes: empty, extra: { type: 'empty', swipeable: false } })]);
        expect(await logs()).toEqual(['ready']);
    });

    test('native system messages reject template rendering and tool rows and block writes after cancellation', async () => {
        const { file, instanceId, logs } = await reloadFixture('character', undefined, `
            ctx.registerSlashCommand('late-note', async () => {
                try { ctx.sendSystemMessage('welcome', 'template'); } catch { console.info('no-template'); }
                try { ctx.sendSystemMessage('generic', 'tool', { tool_invocations: [] }); } catch { console.info('no-tools'); }
                await new Promise(resolve => setTimeout(resolve, 350));
                try { ctx.sendSystemMessage('generic', 'late'); } catch { console.info('blocked'); }
                return '';
            });
        `);
        const before = fs.readFileSync(file), commandId = randomUUID();
        expect((await request(slashPath, 'POST', { instanceId, commandId, command: '/late-note' })).body.admitted).toBe(true);
        await eventually(logs, messages => messages.includes('no-tools'));
        await request(slashPath + '/' + commandId + '/cancel', 'POST', { instanceId });
        expect(await settled(instanceId, commandId)).toMatchObject({ status: 'cancelled' });
        expect(await eventually(logs, messages => messages.includes('blocked'), 200)).toContain('no-template');
        expect(fs.readFileSync(file)).toEqual(before);
    });

    test('native account storage isolates host preferences and keeps reentrant changes across chat switches', async () => {
        const { run } = await reloadFixture('character', undefined, `
            const storage = ctx.accountStorage;
            ctx.registerSlashCommand('store-preference', () => {
                const previous = storage.getItem('SelectedNavTab');
                storage.setItem('SelectedNavTab', { toString() { storage.setItem('nested', false); return 'helper'; } });
                const state = storage.getState();
                state.nested = 'mutated';
                return JSON.stringify([previous, SillyTavern.accountStorage.getState()]);
            });
            ctx.registerSlashCommand('drop-preference', () => {
                storage.removeItem('SelectedNavTab');
                storage.removeItem('SelectedNavTab');
                return JSON.stringify([storage.getItem('SelectedNavTab'), storage.getItem('nested')]);
            });
        `);
        const current = readSettings(directories);
        current.accountStorage = { SelectedNavTab: 'host', __migrated: '1' };
        writeSettings(directories, current);
        const result = await run('/store-preference');
        expect(JSON.parse(result.result.pipe)).toEqual([null, { SelectedNavTab: 'helper', nested: 'false' }]);
        expect(await run('/tempchat | /drop-preference')).toMatchObject({ status: 'done', result: { pipe: '[null,"false"]' } });
        expect(readSettings(directories).accountStorage).toEqual({ ...current.accountStorage, 'TavernHelper:nested': 'false' });
    });
    test('native account storage rejects malformed containers and invalid writes without replacing settings', async () => {
        const { run } = await reloadFixture('group', undefined, `
            ctx.registerSlashCommand('invalid-storage', () => {
                const store = ctx.accountStorage, failures = [];
                for (const key of ['__proto__', 'constructor', 'token', 'long']) {
                    try { store.setItem(key, key === 'long' ? 'x'.repeat(65537) : 1); } catch { failures.push(key); }
                }
                return JSON.stringify(failures);
            });
            ctx.registerSlashCommand('write-storage', () => { ctx.accountStorage.setItem('color', 'blue'); return 'written'; });
        `);
        expect(await run('/invalid-storage')).toMatchObject({ result: { pipe: '["__proto__","constructor","token","long"]' } });
        for (const accountStorage of [[], null, { 'TavernHelper:other': 2 }, { 'TavernHelper:other': 'x'.repeat(65537) }]) {
            writeSettings(directories, { ...readSettings(directories), accountStorage });
            expect(await run('/write-storage')).toMatchObject({ status: 'error' });
            expect(readSettings(directories).accountStorage).toEqual(accountStorage);
        }
    });
    test('native account storage blocks delayed writes after Slash cancellation', async () => {
        const { instanceId, logs } = await reloadFixture('character', undefined, `
            ctx.registerSlashCommand('store-late', async () => {
                const storage = ctx.accountStorage;
                console.info('waiting');
                await new Promise(resolve => setTimeout(resolve, 350));
                try { storage.setItem('late', 1); } catch { console.info('blocked'); }
                return '';
            });
        `);
        const commandId = randomUUID();
        expect((await request(slashPath, 'POST', { instanceId, commandId, command: '/store-late' })).body.admitted).toBe(true);
        await eventually(logs, messages => messages.includes('waiting'));
        await request(slashPath + '/' + commandId + '/cancel', 'POST', { instanceId });
        expect(await settled(instanceId, commandId)).toMatchObject({ status: 'cancelled' });
        await eventually(logs, messages => messages.includes('blocked'), 200);
        expect(readSettings(directories).accountStorage?.['TavernHelper:late']).toBeUndefined();
    });

    test.each(['character', 'group'])('context variables use the selected %s, shared macro state and isolated temporary documents', async kind => {
        const { run, file } = await reloadFixture(kind, [{ chat_metadata: { note: 'keep', variables: { score: '02' } } }, { mes: 'Original' }], `
            const { local, global } = ctx.variables;
            ctx.registerSlashCommand('ctx-vars', () => {
                const result = [local.inc('score'), local.add('score', '2'), local.dec('score')];
                result.push(local.set('items', '7', { index: 0, as: 'number' }), local.add('items', '8'), local.get('items', { index: 0 }));
                global.set('map', '  ', { index: 'entry' });
                const obj = { x: 1 };
                result.push(global.set('literal.key', obj) === obj);
                obj.x = 2;
                global.get('literal.key').x = 3;
                result.push(SillyTavern.variables.global.get('ignored', { key: 'literal.key' }), global.get('map', { index: 'entry' }));
                result.push(global.has('literal.key'), global.del('literal.key'), global.has('literal.key'), local.has('map'));
                result.push(getVariables().score, ctx.chatMetadata.variables.items, ctx.substituteParams('{{getvar::score}}'));
                return JSON.stringify(result);
            });
            ctx.registerSlashCommand('ctx-temp', () => JSON.stringify([local.get('score'), local.inc('score'), getVariables().score, global.has('map')]));
        `);
        expect(await run('/ctx-vars')).toMatchObject({ status: 'done', result: { pipe: JSON.stringify([3, 5, 4, '7', [7, '8'], 7, true, { x: 1 }, '  ', true, '', false, false, 4, '[7,"8"]', '4']) } });
        expect(await run('/getvar score')).toMatchObject({ result: { pipe: '4' } });
        expect((await request('/macro-variables/global')).body.variables).toEqual({ map: '{"entry":"  "}' });
        const saved = fs.readFileSync(file, 'utf8');
        expect(JSON.parse(saved.split('\n')[0]).chat_metadata).toMatchObject({ note: 'keep', variables: { score: 4, items: '[7,"8"]' } });
        for (let i = 0; i < 2; ++i) expect(await run('/tempchat | /ctx-temp')).toMatchObject({ result: { pipe: JSON.stringify(['', 1, 1, true]) } });
        expect(fs.readFileSync(file, 'utf8')).toBe(saved);
    });

    test('context variables reject unsafe and oversized indexed writes before publishing and preserve intervening changes', async () => {
        const { run, file } = await reloadFixture('character', undefined, `
            const { local } = ctx.variables;
            ctx.registerSlashCommand('ctx-bounds', async () => {
                const rejected = [];
                let read = false;
                for (const index of [10001, 'length', '__proto__']) {
                    try { local.set('list', 10002, { index }); } catch { rejected.push(index); }
                }
                try { local.set('bad', { get value() { read = true; return 1; } }); } catch { rejected.push('getter'); }
                const pending = updateVariablesWith(async vars => { await Promise.resolve(); return { ...vars, stale: true }; });
                local.set('winner', 'new');
                try { await pending; } catch (error) { rejected.push(error.message.includes('Variables changed')); }
                return JSON.stringify([rejected, read, getVariables()]);
            });
        `);
        expect(await run('/setvar key=list [] | /ctx-bounds')).toMatchObject({ status: 'done', result: { pipe: JSON.stringify([[10001, 'length', '__proto__', 'getter', true], false, { list: '[]', winner: 'new' }]) } });
        expect(JSON.parse(fs.readFileSync(file, 'utf8').split('\n')[0]).chat_metadata.variables).toEqual({ list: '[]', winner: 'new' });
    });

    test.each(['character', 'group'])('native ignore symbols are transient across %s save, deletion and reload', async kind => {
        const rows = [{ chat_metadata: {} }, { name: 'Aria', mes: 'Retained', extra: { vendor: true } }];
        const { file, run } = await reloadFixture(kind, rows, `
            const ignore = ctx.symbols.ignore;
            ctx.registerSlashCommand('ignore-mark', (_, value) => {
                const row = ctx.chat[0];
                if (value === 'delete') delete row.extra[ignore];
                else row.extra[ignore] = value === 'false' ? false : 'truthy';
                return JSON.stringify([typeof ignore, ignore === SillyTavern.symbols.ignore, ctx.chat.length, row.extra[ignore]]);
            });
            ctx.registerSlashCommand('ignore-save', async () => { await ctx.saveChat(); return String(ctx.chat[0].extra[ignore]); });
            ctx.registerSlashCommand('ignore-read', () => String(ctx.chat[0].extra[ignore]));
        `);
        const session = { handle: 'slash-owner', directories }, selected = { ...(kind === 'group' ? { groupId: 'Readers' } : { characterId: 'Aria' }), chatId: 'Main' };
        const read = captureTavernHelperIgnoredMessages(session, selected), before = fs.readFileSync(file);
        expect(read()).toEqual([]);
        expect(await run('/ignore-mark true')).toMatchObject({ result: { pipe: JSON.stringify(['symbol', true, 1, 'truthy']) } });
        expect(read()).toEqual([0]);
        expect(await run('/ignore-save')).toMatchObject({ result: { pipe: 'truthy' } });
        expect(fs.readFileSync(file)).toEqual(before);
        expect(await run('/ignore-mark false')).toMatchObject({ status: 'done' });
        expect(read()).toEqual([]);
        await run('/ignore-mark true');
        expect(read()).toEqual([0]);
        await run('/ignore-mark delete');
        expect(read()).toEqual([]);
        await run('/ignore-mark true');
        expect(read()).toEqual([0]);
        expect(await run('/reload-direct')).toMatchObject({ status: 'done' });
        expect(read()).toEqual([]);
        expect(await run('/ignore-read')).toMatchObject({ result: { pipe: 'undefined' } });
        expect(fs.readFileSync(file)).toEqual(before);
        expect(captureTavernHelperIgnoredMessages(session, { ...selected, chatId: 'Other' })).toBeUndefined();
        await stopAllTavernHelperRuntimes();
        expect(() => read()).toThrow(/ownership changed/);
    });

    const draftCommands = `
        let rows, meta;
        ctx.registerSlashCommand('draft-edit', (_, value) => {
            rows = ctx.chat; meta = ctx.chatMetadata;
            rows[0].mes = value;
            return SillyTavern.chat[0].mes;
        });
        ctx.registerSlashCommand('draft-save', async () => typeof await SillyTavern.saveChat());
        ctx.registerSlashCommand('draft-more', async () => {
            rows.push({ mes: 'Added', is_user: true, extra: { nested: [3] } });
            meta.variables = { test: 'persisted' };
            await ctx.saveMetadata();
            return [ctx.chat.length, SillyTavern.chatMetadata.variables.test].join(':');
        });
        ctx.registerSlashCommand('draft-delay', (_, value) => {
            ctx.saveMetadataDebounced();
            ctx.chat[0].mes = value;
            ctx.saveChatDebounced();
            ctx.cancelDebouncedChatSave();
            ctx.saveMetadataDebounced();
            return '';
        });
        ctx.registerSlashCommand('draft-bad', async (_, kind) => {
            const row = ctx.chat[0];
            if (kind === 'header') row.chat_metadata = {};
            if (kind === 'credential') row.api_key = 'not-for-storage';
            if (kind === 'cycle') row.extra = row;
            if (kind === 'getter') Object.defineProperty(row, 'extra', { enumerable: true, get() { console.info('getter ran'); return {}; } });
            await ctx.saveChatConditional();
            return 'published';
        });
    `;
    test.each(['character', 'group'])('native chat draft shares edits across aliases and retains the saved %s revision', async kind => {
        const header = { vendor: 'keep', chat_metadata: { integrity: 'kept' } };
        const initial = [...(kind === 'group' ? [] : [header]), { mes: 'Before', vendor: [2] }];
        const { file, run } = await reloadFixture(kind, initial, draftCommands);
        const rows = () => fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
        expect(await run('/draft-edit First')).toMatchObject({ status: 'done', result: { pipe: 'First' } });
        expect(rows()).toEqual(initial);
        expect(await run('/draft-save')).toMatchObject({ status: 'done', result: { pipe: 'undefined' } });
        const edited = { mes: 'First', vendor: [2] };
        expect(rows()).toEqual([...(kind === 'group' ? [] : [header]), edited]);
        expect(await run('/draft-more')).toMatchObject({ status: 'done', result: { pipe: '2:persisted' } });
        const saved = kind === 'group' ? { chat_metadata: {} } : header;
        saved.chat_metadata.variables = { test: 'persisted' };
        expect(rows()).toEqual([saved, edited, { mes: 'Added', is_user: true, extra: { nested: [3] } }]);
    });
    test.each(['character', 'group'])('native updateChatMetadata replaces the %s draft root without publishing or deep merging', async kind => {
        const rows = [{ chat_metadata: { keep: 1, nested: { old: true } }, vendor: 'retained' }, { mes: 'Stored' }];
        const { file, run } = await reloadFixture(kind, rows, `
            ctx.registerSlashCommand('merge-meta', () => {
                const original = ctx.chatMetadata;
                const nested = { replacement: 2 };
                SillyTavern.updateChatMetadata({ nested });
                nested.replacement = 3;
                return JSON.stringify([original.nested, ctx.chatMetadata.keep, SillyTavern.chatMetadata.nested]);
            });
            ctx.registerSlashCommand('reset-meta', async () => {
                const previous = ctx.chatMetadata;
                ctx.updateChatMetadata({ fresh: true }, true);
                await SillyTavern.saveMetadata();
                return JSON.stringify([previous.keep, ctx.chatMetadata]);
            });
        `);
        const stored = fs.readFileSync(file);
        expect(await run('/merge-meta')).toMatchObject({ status: 'done', result: { pipe: JSON.stringify([{ old: true }, 1, { replacement: 3 }]) } });
        expect(fs.readFileSync(file)).toEqual(stored);
        expect(await run('/reset-meta')).toMatchObject({ status: 'done', result: { pipe: JSON.stringify([1, { fresh: true }]) } });
        expect(fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse)).toEqual([{ chat_metadata: { fresh: true }, vendor: 'retained' }, rows[1]]);
    });

    test('native media context migrates the draft in place, saves only arrays and keeps legacy reads live', async () => {
        const rows = [{ chat_metadata: {} }, { mes: 'body', extra: { media: [{ type: 'video', url: 'same' }],
            file: { name: 'old' }, image_swipes: ['same', '', 'chosen'], image: 'chosen', video: 'movie', vendor: true } }];
        const { file, run } = await reloadFixture('character', rows, `
            const row = ctx.chat[0], extra = row.extra;
            ctx.registerSlashCommand('media-convert', () => {
                ctx.ensureMessageMediaIsArray(row);
                SillyTavern.ensureMessageMediaIsArray(row);
                extra.image = 'ignored';
                return JSON.stringify([row.extra === extra, extra.file.name, extra.video, extra.image, ctx.getMediaDisplay(row),
                    SillyTavern.getMediaIndex(row), extra.media.map(item => item.url)]);
            });
            ctx.registerSlashCommand('media-save', async () => {
                extra.files[0].name = 'edited';
                extra.media[1].url = 'new';
                await ctx.saveChat();
                return [extra.file.name, extra.image, ctx.chat[0] === row].join(':');
            });
        `);
        const before = fs.readFileSync(file);
        expect(await run('/media-convert')).toMatchObject({ result: { pipe: JSON.stringify([true, 'old', 'same', 'chosen', 'gallery', 2, ['same', 'chosen', 'movie']]) } });
        expect(fs.readFileSync(file)).toEqual(before);
        expect(await run('/media-save')).toMatchObject({ result: { pipe: 'edited:new:true' } });
        expect(JSON.parse(fs.readFileSync(file, 'utf8').trim().split('\n')[1]).extra).toEqual({
            files: [{ name: 'edited' }], vendor: true, media_display: 'gallery', media_index: 2,
            media: [{ type: 'video', url: 'same' }, { type: 'image', url: 'new' }, { type: 'video', url: 'movie' }],
        });
    });
    test('native media context preserves source coercion, empty migrations and live display preferences', async () => {
        const { run } = await reloadFixture('group', [{ mes: 'body' }], `
            ctx.registerSlashCommand('media-probe', () => {
                const extra = { file: null, image_swipes: [] };
                ctx.ensureMessageMediaIsArray({ extra });
                const probe = media_index => ctx.getMediaIndex({ extra: { media: [{}, {}], media_index } });
                return JSON.stringify([extra, ctx.getMediaIndex({ extra }), ['1', null, 0.5, -1, 2, 'x'].map(probe),
                    SillyTavern.getMediaDisplay(), ctx.getMediaDisplay({ extra: { media_display: 'invalid' } })]);
            });
        `);
        for (const mode of ['gallery', 'list']) {
            const settings = readSettings(directories);
            settings.power_user = { ...settings.power_user, media_display: mode };
            writeSettings(directories, settings);
            expect(JSON.parse((await run('/media-probe')).result.pipe)).toEqual([{ files: [], media: [] }, 0, ['1', null, 0.5, 0, 0, 0], mode, 'list']);
        }
    });
    test('native media context never invokes or approves a caller getter during draft save', async () => {
        const { file, run, logs } = await reloadFixture('character', [{ chat_metadata: {} }, { mes: 'body', extra: { image: 'existing' } }], `
            ctx.registerSlashCommand('media-private', async () => {
                const row = ctx.chat[0];
                Object.defineProperty(row.extra, 'video', { get() { console.info('getter ran'); return 'custom'; } });
                ctx.ensureMessageMediaIsArray(row);
                await ctx.saveMetadata();
                return 'saved';
            });
        `);
        const before = fs.readFileSync(file);
        expect((await run('/media-private')).status).toBe('error');
        expect(await logs()).not.toContain('getter ran');
        expect(fs.readFileSync(file)).toEqual(before);
    });

    test.each(['bytes', 'group', 'persona', 'generation'])('native chat draft rejects %s drift before publication', async mode => {
        const { file, run } = await reloadFixture(mode === 'group' ? 'group' : 'character', [{ chat_metadata: {} }, { mes: 'Before' }], draftCommands);
        expect((await run('/draft-edit Lost')).status).toBe('done');
        if (mode === 'bytes') fs.appendFileSync(file, '\n');
        if (mode === 'group') fs.appendFileSync(path.join(directories.groups, 'Readers.json'), ' ');
        if (mode === 'persona') writeSettings(directories, { ...readSettings(directories), username: 'New' });
        const before = fs.readFileSync(file);
        const active = mode === 'generation' && createGeneration({ handle: 'slash-owner', directories, characterId: 'Aria', chatId: 'Main', type: 'normal', clientRequestId: randomUUID() });
        try {
            expect((await run('/draft-save')).status).toBe('error');
            expect(fs.readFileSync(file)).toEqual(before);
        } finally { if (active) fail(active.record, 'validation', 'Fixture finished before dispatch.'); }
    });
    test.each(['header', 'credential', 'cycle', 'getter', 'redacted'])('native chat draft refuses %s replacement without changing bytes', async kind => {
        const { file, run, logs } = await reloadFixture('character', [{ chat_metadata: {} }, { mes: 'Before', ...(kind === 'redacted' ? { extra: { api_key: 'private-fixture' } } : {}) }], draftCommands + `
            ctx.registerSlashCommand('draft-private', () => ctx.chat[0].extra.api_key);
        `);
        const before = fs.readFileSync(file);
        if (kind === 'redacted') expect(await run('/draft-private')).toMatchObject({ result: { pipe: '[redacted]' } });
        expect((await run('/draft-bad ' + kind)).status).toBe('error');
        expect(fs.readFileSync(file)).toEqual(before);
        expect(await logs()).not.toContain('getter ran');
    });
    test('native chat draft debounces the latest metadata and message edits, then drops pending writes on navigation', async () => {
        const { file, run } = await reloadFixture('group', [{ mes: 'Before' }], draftCommands + `
            ctx.registerSlashCommand('draft-leave', async () => {
                ctx.chat[0].mes = 'Discard';
                ctx.saveMetadataDebounced();
                await ctx.openGroupChat('Readers', 'Other');
                ctx.chat[0].mes = 'New unsaved';
                return ctx.chatId;
            });
        `);
        const target = path.join(directories.groupChats, 'Other.jsonl');
        writeChat(target, [{ mes: 'Other' }]);
        const other = fs.readFileSync(target);
        expect((await run('/draft-delay After')).status).toBe('done');
        const first = () => JSON.parse(fs.readFileSync(file, 'utf8')).mes;
        expect(first()).toBe('Before');
        await eventually(first, value => value === 'After', 500);
        expect(await run('/draft-leave')).toMatchObject({ status: 'done', result: { pipe: 'Other' } });
        await new Promise(resolve => setTimeout(resolve, 1100));
        expect(first()).toBe('After');
        expect(fs.readFileSync(target)).toEqual(other);
    });
    test.each(['cancel', 'stop', 'reload', 'direct', 'stale'])('native chat draft retires a pending save on %s', async mode => {
        const { file, run, logs } = await reloadFixture('character', [{ chat_metadata: {} }, { mes: 'Before' }], draftCommands + `
            ctx.registerSlashCommand('draft-retire', async (_, mode) => {
                ctx.chat[0].mes = 'Edited';
                ctx.saveChatDebounced();
                if (mode === 'cancel') ctx.cancelDebouncedChatSave();
                if (mode === 'direct') { await ctx.saveChat(); ctx.chat[0].mes = 'Later'; }
                if (mode === 'reload') await ctx.reloadCurrentChat();
                return ctx.chat[0].mes;
            });
        `);
        const receipt = await run('/draft-retire ' + mode);
        expect(receipt).toMatchObject({ status: 'done', result: { pipe: mode === 'direct' ? 'Later' : mode === 'reload' ? 'Before' : 'Edited' } });
        if (mode === 'stop') expect((await request('/tavern-helper/runtime/stop', 'POST')).status).toBe(200);
        if (mode === 'stale') fs.appendFileSync(file, '\n');
        const before = fs.readFileSync(file);
        if (mode === 'stale') await eventually(logs, entries => entries.some(entry => entry.includes('chat draft is stale')), 400);
        else await new Promise(resolve => setTimeout(resolve, 1100));
        expect(fs.readFileSync(file)).toEqual(before);
    });
    async function directNavigation(kind) {
        const group = kind === 'group';
        const fixture = await reloadFixture(kind, [{ chat_metadata: {} }, { mes: 'Original' }], `
            ctx.registerSlashCommand('open-direct', async (_, target) => {
                const value = ctx.groupId ? await SillyTavern.openGroupChat(ctx.groupId, target) : await ctx.openCharacterChat(target);
                return [typeof value, ctx.getCurrentChatId(), SillyTavern.chat[0].mes].join(':');
            });
            ctx.registerSlashCommand('wrong-group', async () => { await ctx.openGroupChat('Different', 'Other'); return ctx.chatId; });
        `);
        const session = { handle: 'slash-owner', directories, settings: {}, extensionSettings: {}, userName: 'Reader', characterAvatar: '' };
        const pointer = group ? path.join(directories.groups, 'Readers.json') : path.join(directories.characters, 'Aria.png');
        const target = group ? path.join(directories.groupChats, 'Other.jsonl') : resolveChatPath(session, 'Aria', 'Other');
        return { ...fixture, session, pointer, target };
    }
    test.each(['character', 'group'])('native delchat opens the correct %s successor before reporting the deleted ID', async kind => {
        const group = kind === 'group';
        const { file, run, logs } = await reloadFixture(kind, [{ chat_metadata: {} }, { mes: 'Original' }], `
            on('CHAT_DELETED', id => console.info('deleted:' + id + ':' + ctx.chatId));
            on('GROUP_CHAT_DELETED', id => console.info('group-deleted:' + id + ':' + ctx.chatId));
        `);
        const session = { handle: 'slash-owner', directories };
        const pointer = path.join(directories.groups, 'Readers.json');
        if (group) {
            const descriptor = JSON.parse(fs.readFileSync(pointer));
            fs.writeFileSync(pointer, JSON.stringify({ ...descriptor, chats: ['Other', 'Chosen', 'Main'] }));
        }
        const chosen = path.join(path.dirname(file), 'Chosen.jsonl');
        writeChat(chosen, [{ chat_metadata: {} }, { name: 'Aria', mes: 'Successor', send_date: '2025-01-02T00:00:00Z' }]);
        writeChat(path.join(path.dirname(file), 'Other.jsonl'), [{ chat_metadata: {} }, { name: 'Aria', mes: 'Older', send_date: '2020-02-02T00:00:00Z' }]);
        const before = fs.readFileSync(chosen);
        expect(await run('/delchat')).toMatchObject({ status: 'done', result: { pipe: '' } });
        expect(await run('/getchatname')).toMatchObject({ result: { pipe: 'Chosen' } });
        expect(fs.existsSync(file)).toBe(false);
        expect(fs.readFileSync(chosen)).toEqual(before);
        if (group) expect(JSON.parse(fs.readFileSync(pointer))).toMatchObject({ chats: ['Other', 'Chosen'], chat_id: 'Chosen' });
        else expect((await readCharacter(session, 'Aria')).raw.chat).toBe('Chosen');
        expect(await logs()).toEqual(['ready', 'changed:Chosen:Successor', ...(group ? [] : ['received:0:first_message:Successor', 'rendered:0:first_message', 'loaded:0:Aria:Chosen']),
            (group ? 'group-' : '') + 'deleted:Main:Chosen']);
    });
    test.each(['character', 'group'])('native delchat replaces the only %s chat with a fresh greeting', async kind => {
        const { file, run, pointer } = await directNavigation(kind);
        if (kind === 'group') fs.writeFileSync(pointer, JSON.stringify({ ...JSON.parse(fs.readFileSync(pointer)), chats: ['Main'], chat_id: 'Main' }));
        expect(await run('/delchat')).toMatchObject({ status: 'done', result: { pipe: '' } });
        const next = (await run('/getchatname')).result.pipe;
        expect(fs.existsSync(file)).toBe(false);
        expect(fs.readFileSync(path.join(path.dirname(file), next + '.jsonl'), 'utf8')).toContain('Hello Reader');
    });
    test.each(['shared', 'active', 'connected', 'broken'])('native delchat preserves both selection and bytes for a %s handoff', async mode => {
        const { file, run, session, pointer, target, logs } = await directNavigation('group');
        if (mode === 'shared') await saveGroup(session, { groupId: 'Others', group: { name: 'Others', members: ['Aria.png'], chats: ['Main'], chat_id: 'Main' } });
        if (mode === 'connected') await connectEditDisplay('group');
        if (mode === 'broken') fs.writeFileSync(target, '{');
        const before = fs.readFileSync(file), owner = fs.readFileSync(pointer);
        const pending = mode === 'active' && createGeneration({ handle: 'slash-owner', directories, characterId: 'Readers', targetKind: 'group', chatId: 'Other', type: 'normal', clientRequestId: randomUUID() });
        try { expect(await run('/delchat')).toMatchObject({ status: 'error' }); }
        finally { if (pending) fail(pending.record, 'validation', 'Fixture finished before dispatch.'); }
        expect(await run('/getchatname')).toMatchObject({ result: { pipe: 'Main' } });
        expect(fs.readFileSync(file)).toEqual(before);
        expect(fs.readFileSync(pointer)).toEqual(owner);
        expect(await logs()).toEqual(['ready']);
    });

    test.each(['character', 'group'])('native background selection respects the %s lock without replacing unrelated settings or messages', async kind => {
        const { run, file } = await reloadFixture(kind, [{ chat_metadata: { keep: 42, chat_backgrounds: ['/user/images/Forest path.jpg', 'https://invalid.example/zzzzzzzzzzzz.png'] } }, { mes: 'Original' }]);
        const config = readSettings(directories);
        config.background = { name: 'Old.png', url: 'url("backgrounds/Old.png")', fitting: 'cover', keep: 12 };
        writeSettings(directories, config);
        for (const name of ['Night Sky.jpg', 'Morning.png', 'NotAnImage.txt']) fs.writeFileSync(path.join(directories.backgrounds, name), '');
        const rows = () => fs.readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line));
        const global = () => readSettings(directories).background;
        const before = fs.readFileSync(file);
        expect(await run('/background')).toMatchObject({ result: { pipe: 'Old.png' } });
        expect(await run('/bg Night Sky')).toMatchObject({ status: 'done', result: { pipe: '' } });
        expect(global()).toEqual({ ...config.background, name: 'Night Sky.jpg', url: 'url("backgrounds/Night%20Sky.jpg")' });
        expect(fs.readFileSync(file)).toEqual(before);
        expect(await run('/bglock')).toMatchObject({ status: 'done' });
        expect(rows()[0].chat_metadata.custom_background).toBe(global().url);
        expect(await run('/bg Morning | /bg')).toMatchObject({ result: { pipe: 'Night Sky.jpg' } });
        expect(rows()[0].chat_metadata).toMatchObject({ custom_background: 'url("backgrounds/Morning.png")', keep: 42 });
        expect(await run('/unlockbg')).toMatchObject({ status: 'done' });
        expect(rows()[0].chat_metadata).not.toHaveProperty('custom_background');
        expect(await run('/bg Forest')).toMatchObject({ status: 'done' });
        expect(rows()[0].chat_metadata.custom_background).toBe('url("/user/images/Forest%20path.jpg")');
        // Fuse can match a short miss like remote.png to Morning.png by extension alone.
        expect(await run('/bgunlock | /bg NotAnImage.txt | /bg zzzzzzzzzzzz.png')).toMatchObject({ status: 'done' });
        expect(rows()[0].chat_metadata).not.toHaveProperty('custom_background');
        expect(rows()[1]).toEqual({ mes: 'Original' });
        expect(global().name).toBe('Night Sky.jpg');
    });

    test('native background locks require a chat ID and never attach to the previous chat', async () => {
        const { run, file } = await reloadFixture('character');
        const before = fs.readFileSync(file);
        fs.writeFileSync(path.join(directories.backgrounds, 'Day.png'), '');
        expect(await run('/tempchat | /lockbg | /bg Day | /bg')).toMatchObject({ status: 'done', result: { pipe: 'Day.png' } });
        expect(await run('/closechat | /lockbg | /unlockbg | /bg')).toMatchObject({ result: { pipe: 'Day.png' } });
        expect(fs.readFileSync(file)).toEqual(before);
    });

    test.each(['character', 'group'])('native tempchat leaves the %s transcript untouched and discards Assistant state on exit', async kind => {
        const { file, run, logs } = await reloadFixture(kind, [{ chat_metadata: { variables: { secretRow: 1 } } }, { mes: 'Original' }], `
            ctx.registerSlashCommand('helper-character', () => JSON.stringify([getCurrentCharacterName(), getCurrentCharacterId()]));
            ctx.registerSlashCommand('inspect-assistant', () => JSON.stringify([ctx.name2, ctx.getCurrentChatId(), ctx.characterId, ctx.groupId,
                ctx.chat[0]?.extra?.type, getLastMessageId(), getChatMessages(0)[0]?.is_hidden, getVariables(), ctx.substituteParams('{{char}}')]));
            ctx.registerSlashCommand('edit-assistant', async () => {
                await createChatMessages([{ role: 'assistant', message: 'First' }]);
                await setChatMessages([{ message_id: 1, message: 'Second' }]);
                await setChatMessage('Third {{user}}', 1);
                replaceVariables({ label: 'local' });
                replaceVariables({ key: 'message' }, { type: 'message', message_id: 1 });
                ctx.chatMetadata.fromDraft = true;
                await ctx.saveChat();
                await ctx.reloadCurrentChat();
                return JSON.stringify([ctx.chat[1].name, ctx.chat[1].mes, ctx.chatMetadata.fromDraft, getVariables({ type: 'message' }).key, ctx.substituteParams('{{getvar::label}}')]);
            });
        `);
        const owner = kind === 'group' ? path.join(directories.groups, 'Readers.json') : path.join(directories.characters, 'Aria.png');
        const before = fs.readFileSync(file), descriptor = fs.readFileSync(owner), files = fs.readdirSync(path.dirname(file));
        const initial = JSON.stringify(['Assistant', null, null, null, 'assistant_note', 0, true, {}, 'Assistant']);
        expect(await run('/helper-character')).toMatchObject({ result: { pipe: JSON.stringify(kind === 'group' ? [null, null] : ['Aria', 'Aria.png']) } });
        expect(await run('/tempchat | /inspect-assistant')).toMatchObject({ status: 'done', result: { pipe: initial } });
        expect(await run('/helper-character')).toMatchObject({ result: { pipe: JSON.stringify(['Assistant', null]) } });
        expect(await logs()).toEqual(['ready', 'changed:undefined:']);
        expect(await run('/edit-assistant')).toMatchObject({ status: 'done', result: { pipe: JSON.stringify(['Assistant', 'Third Reader', true, 'message', 'local']) } });
        expect(await run('/send Hello {{char}} | /sendas name=Assistant Reply | /messages names=on 2-3')).toMatchObject({ status: 'done', result: { pipe: 'Reader: Hello Assistant\n\nAssistant: Reply' } });
        expect(await run('/cut 2-3 | /messages names=off 1')).toMatchObject({ result: { pipe: 'Third Reader' } });
        expect(await run('/tempchat')).toMatchObject({ status: 'done', result: { pipe: '' } });
        expect(await run('/inspect-assistant')).toMatchObject({ result: { pipe: initial } });
        expect(await run('/delchat | /inspect-assistant')).toMatchObject({ status: 'done', result: { pipe: initial } });
        expect(fs.readFileSync(file)).toEqual(before);
        expect(fs.readFileSync(owner)).toEqual(descriptor);
        expect(fs.readdirSync(path.dirname(file))).toEqual(files);
        expect(await run('/go Aria')).toMatchObject({ result: { pipe: 'Aria' } });
        expect((await logs()).at(-1)).not.toContain('this chat is temporary');
    });

    test('native tempchat keeps notes and book bindings across reload without enabling a chat Quick Reply configuration', async () => {
        const { file, run } = await reloadFixture('character', [{ chat_metadata: { note_prompt: 'Saved' } }, { mes: 'Original' }], `
            ctx.registerSlashCommand('read-temporary', () => JSON.stringify([ctx.chatMetadata.note_prompt, ctx.chatMetadata.note_depth,
                ctx.chatMetadata.quickReply, ctx.chatMetadata.world_info, ctx.chat.map(row => row.extra?.type)]));
            ctx.registerSlashCommand('bind-temporary', async () => { await rebindChatWorldbook('current', 'LocalOnly'); return ctx.chatMetadata.world_info; });
            ctx.registerSlashCommand('unbind-temporary', async () => { await setChatLorebook(null); return ''; });
            ctx.registerSlashCommand('keep-draft', () => { ctx.chatMetadata.note_prompt = 'stale'; return ''; });
            ctx.registerSlashCommand('save-old', async () => { await ctx.saveMetadata(); return ''; });
        `);
        fs.writeFileSync(path.join(directories.worlds, 'LocalOnly.json'), '{"entries":{}}');
        const before = fs.readFileSync(file);
        expect(await run('/tempchat | /sys Text | /note Scratch | /note-depth 2 | /qr-chat-set-on Missing | /chat-reload | /read-temporary')).toMatchObject({
            status: 'done', result: { pipe: JSON.stringify(['Scratch', 2, null, null, ['assistant_note', 'narrator']]) },
        });
        expect(await run('/bind-temporary')).toMatchObject({ status: 'done', result: { pipe: 'LocalOnly' } });
        expect(await run('/unbind-temporary | /read-temporary')).toMatchObject({ result: { pipe: JSON.stringify(['Scratch', 2, null, null, ['assistant_note', 'narrator']]) } });
        expect(await run('/keep-draft | /note Fresh | /save-old')).toMatchObject({ status: 'error' });
        expect(await run('/note')).toMatchObject({ result: { pipe: 'Fresh' } });
        expect(await run('/setglobalvar key=priority 10 | /setvar key=priority 3 | /add priority 2')).toMatchObject({ result: { pipe: '5' } });
        expect(await run('/let priority 6 | /add priority 2')).toMatchObject({ result: { pipe: '8' } });
        expect(await run('/tempchat | /add priority 2')).toMatchObject({ result: { pipe: '12' } });
        expect(await run('/read-temporary')).toMatchObject({ result: { pipe: JSON.stringify([null, null, null, null, ['assistant_note']]) } });
        expect(fs.readFileSync(file)).toEqual(before);
    });

    test('native tempchat World Info scans a bound book, discards preview effects and rejects stale activation writes', async () => {
        const { file, run } = await reloadFixture('character', undefined, `
            const scan = async dry => (await ctx.getWorldInfoPrompt(['needle'], 4096, dry)).worldInfoString;
            const read = () => getVariables({ type: 'chat' }).effect;
            ctx.registerSlashCommand('scan-temporary', async () => {
                await rebindChatWorldbook('current', 'Scratch');
                const dry = await scan(true), before = read(), live = await scan(false);
                return JSON.stringify([dry, before, live, read()]);
            });
            ctx.registerSlashCommand('race-scan', async () => {
                eventOn('world_info_activated', () => replaceVariables({ effect: 'listener' }, { type: 'chat' }));
                return scan(false);
            });
        `);
        const before = fs.readFileSync(file);
        const entry = { uid: 0, key: ['needle'], keysecondary: [], position: 0, order: 10,
            content: '{{setvar::effect::live}}{{char}}:{{getvar::topic}}:{{lastMessage}}' };
        fs.writeFileSync(path.join(directories.worlds, 'Scratch.json'), JSON.stringify({ entries: { 0: entry } }));
        expect(await run('/tempchat | /send Hello | /setvar key=topic test | /scan-temporary')).toMatchObject({ status: 'done',
            result: { pipe: JSON.stringify(['Assistant:test:Hello', null, 'Assistant:test:Hello', 'live']) } });
        expect(await run('/setvar key=effect old | /race-scan')).toMatchObject({ status: 'error' });
        expect(await run('/getvar effect')).toMatchObject({ result: { pipe: 'listener' } });
        expect(fs.readFileSync(file)).toEqual(before);
    });

    test('native /regex-preset publishes before reload and a duplicate admission cannot repeat it', async () => {
        const { logs, run } = await reloadFixture('character', undefined, `
            on('CHAT_CHANGED', async () => console.info('preset:' + await triggerSlash('/regex-state Count')));
        `);
        const config = readSettings(directories);
        config.extension_settings.regex_presets = [{ name: 'Hide', id: 'off', global: [] }, { name: 'Show', id: 'on', isSelected: true, global: [{ id: 'x' }] }];
        config.extension_settings.regex = [{ id: 'x', scriptName: 'Count', findRegex: '/step/g', replaceString: 'hidden', placement: [6] }];
        writeSettings(directories, config);
        expect(await run('/regex-preset Hide')).toMatchObject({ status: 'done', result: { pipe: 'off' } });
        expect(await run('/regex-preset')).toMatchObject({ status: 'done', result: { pipe: 'off' } });
        expect((await logs()).filter(line => line.startsWith('preset:'))).toEqual(['preset:false']);
    });

    test('native tempchat shares local regex and reasoning effects without publishing display macros', async () => {
        const { file, run } = await reloadFixture('character', undefined, `
            ctx.registerSlashCommand('format-temporary', () => formatAsTavernRegexedString(
                '{{setvar::ignored::yes}}{{char}}:{{lastMessage}}:{{getvar::count}}', 'ai_output', 'display'));
        `);
        const before = fs.readFileSync(file), config = readSettings(directories);
        config.power_user = { experimental_macro_engine: true, reasoning: { prefix: '<think>', suffix: '</think>' } };
        config.extension_settings.regex = [{ id: 'temp-count', scriptName: 'Count', findRegex: '/step/g',
            replaceString: '{{incvar::count}}:{{char}}', placement: [6] }];
        writeSettings(directories, config);
        expect(await run('/tempchat | /send Hello | /note Keep | /regex-state Count')).toMatchObject({ status: 'done', result: { pipe: 'true' } });
        expect(await run('/regex name=Count step')).toMatchObject({ status: 'done', result: { pipe: '1:Assistant' } });
        expect(await run('/reasoning-parse return=reasoning <think>step</think>')).toMatchObject({ result: { pipe: '2:Assistant' } });
        expect(await run('/format-temporary')).toMatchObject({ result: { pipe: 'Assistant:Hello:2' } });
        expect(await run('/getvar ignored')).toMatchObject({ result: { pipe: '' } });
        expect(await run('/note')).toMatchObject({ result: { pipe: 'Keep' } });
        expect(await run('/reasoning-set Manual')).toMatchObject({ result: { pipe: 'Manual' } });
        expect(await run('/reasoning-get')).toMatchObject({ result: { pipe: 'Manual' } });
        expect(await run('/reasoning-get 0')).toMatchObject({ result: { pipe: '' } });
        expect(fs.readFileSync(file)).toEqual(before);
    });

    test('native tempchat rejects a pending variable update from an identical former chat', async () => {
        const { run } = await reloadFixture('character', undefined, `
            let release, pending;
            ctx.registerSlashCommand('hold-update', () => {
                pending = updateVariablesWith(async () => {
                    await new Promise(resolve => { release = resolve; });
                    return { stale: true };
                }).then(() => 'overwritten', error => error.message);
                return '';
            });
            ctx.registerSlashCommand('finish-update', async () => {
                release();
                return await pending + ':' + JSON.stringify(getVariables());
            });
        `);
        expect(await run('/tempchat | /hold-update | /tempchat | /finish-update')).toMatchObject({ status: 'done',
            result: { pipe: expect.stringMatching(/^Conversation changed.*:[{][}]$/) } });
    });

    test('cancelling native tempchat during close prevents a late Assistant from replacing the cleared view', async () => {
        const { instanceId, logs, run } = await reloadFixture('character', undefined, `
            on('CHAT_CHANGED', async () => {
                console.info('closing');
                await new Promise(resolve => setTimeout(resolve, 350));
                console.info('finished');
            });
            ctx.registerSlashCommand('inspect-closed', () => JSON.stringify([ctx.name2, getCurrentCharacterName(), getCurrentCharacterId(), ctx.chat]));
        `);
        const commandId = randomUUID();
        expect((await request(slashPath, 'POST', { instanceId, commandId, command: '/tempchat | /sys Forbidden' })).body.admitted).toBe(true);
        await eventually(logs, messages => messages.includes('closing'));
        await request(slashPath + '/' + commandId + '/cancel', 'POST', { instanceId });
        expect(await settled(instanceId, commandId)).toMatchObject({ status: 'cancelled' });
        await eventually(logs, messages => messages.includes('finished'), 200);
        expect(await run('/inspect-closed')).toMatchObject({ result: { pipe: JSON.stringify(['SillyTavern System', 'SillyTavern System', null, []]) } });
    });

    test.each(['character', 'group'])('native closechat clears %s context before callbacks without editing saved chat or owner', async kind => {
        const { run, logs, file } = await reloadFixture(kind, [{ chat_metadata: { opaque: 1 } }, { mes: 'Original' }], `
            on('CHAT_CHANGED', id => {
                if (id === undefined) console.info('closed:' + JSON.stringify([ctx.characterId, ctx.groupId, ctx.getCurrentChatId(), ctx.chatMetadata, ctx.chat]));
            });
        `);
        const pointer = kind === 'group' ? path.join(directories.groups, 'Readers.json') : path.join(directories.characters, 'Aria.png');
        const before = fs.readFileSync(file), original = fs.readFileSync(pointer);
        expect(await run('/closechat')).toMatchObject({ status: 'done', result: { pipe: '' } });
        expect(await run('/getchatname')).toMatchObject({ result: { pipe: '' } });
        expect(await logs()).toEqual(['ready', 'changed:undefined:', 'closed:[null,null,null,{},[]]']);
        expect(fs.readFileSync(file)).toEqual(before);
        expect(fs.readFileSync(pointer)).toEqual(original);
        expect(await run('/go Aria')).toMatchObject({ status: 'done', result: { pipe: 'Aria' } });
        expect((await logs()).filter(entry => entry.startsWith('changed:'))).toEqual(['changed:undefined:', expect.stringMatching(/^changed:.+:.+/)]);
    });
    test.each(['connected', 'generating'])('native closechat leaves a %s selection and its listeners intact', async mode => {
        const { run, logs } = await directNavigation('character');
        if (mode === 'connected') await connectEditDisplay('character');
        const pending = mode === 'generating' && createGeneration({ handle: 'slash-owner', directories, characterId: 'Aria', chatId: 'Main', type: 'normal', clientRequestId: randomUUID() });
        try {
            expect(await run('/closechat')).toMatchObject({ status: 'error' });
            expect(await run('/tempchat')).toMatchObject({ status: 'error' });
        }
        finally { if (pending) fail(pending.record, 'validation', 'Fixture finished before dispatch.'); }
        expect(await run('/getchatname')).toMatchObject({ result: { pipe: 'Main' } });
        expect(await logs()).toEqual(['ready']);
    });

    test.each([false, true])('native rename-char preserves settings and updates matched group speakers independently of chats=%s', async chats => {
        const rows = [{ chat_metadata: { opaque: 1 } }, { name: 'Aria', mes: 'Original' }, { is_user: true, name: 'Reader', mes: 'User' },
            { name: 'Narrator', extra: { type: 'narrator' }, mes: 'Aside' }, { name: 'System', is_system: true, mes: 'Notice' }];
        const { file, run, logs } = await reloadFixture('character', rows, `
            on('CHARACTER_RENAMED', (old, next) => console.info('renamed:' + old + ':' + next));
            on('CHARACTER_RENAMED_IN_PAST_CHAT', async (rows, old, next) => {
                await Promise.resolve();
                const row = rows.find(r => r.name === 'Bea');
                console.info('past:' + old + ':' + next + ':' + row.mes);
                row.listener = true;
            });
        `);
        const config = readSettings(directories);
        config.active_character = 'Aria.png';
        config.tag_map = { 'Aria.png': ['tag'] };
        config.world_info_settings = { world_info: { charLore: [{ name: 'Aria', extraBooks: ['Book'] }] } };
        config.extension_settings.note = { chara: [{ name: 'Aria', prompt: 'note' }] };
        config.extension_settings.character_attachments = { 'Aria.png': [] };
        config.extension_settings.character_allowed_regex = ['Aria.png'];
        writeSettings(directories, config);
        const session = { handle: 'slash-owner', directories };
        await saveCharacter(session, { characterId: 'Bea', card: { name: 'Occupied' } });
        await saveGroup(session, { groupId: 'Team', group: { name: 'Team', members: ['Aria.png'], chat_id: 'Shared', chats: ['Shared'] } });
        const groupFile = path.join(directories.groupChats, 'Shared.jsonl');
        const groupRows = [{ name: 'Aria', mes: 'Group', force_avatar: '/thumbnail?file=Aria.png' }, { name: 'Other', mes: 'Other', force_avatar: '/thumbnail?file=Other.png' }];
        writeChat(groupFile, groupRows);
        const before = fs.readFileSync(file);
        expect(await run('/rename-char Aria')).toMatchObject({ result: { pipe: 'false' } });
        expect(await run('/rename-char chats=' + chats + ' Bea')).toMatchObject({ status: 'done', result: { pipe: 'true' } });
        expect(await run('/getchatname')).toMatchObject({ result: { pipe: 'Main' } });
        expect(fs.existsSync(file)).toBe(false);
        expect(fs.existsSync(path.join(directories.characters, 'Aria.png'))).toBe(false);
        expect((await readCharacter(session, 'Bea1')).raw).toMatchObject({ name: 'Bea', chat: 'Main', first_mes: 'Hello {{user}}' });
        expect((await readCharacter(session, 'Bea')).name).toBe('Occupied');
        const saved = readSettings(directories);
        expect(saved).toMatchObject({ active_character: 'Bea1.png', future: { keep: true }, tag_map: { 'Bea1.png': ['tag'] },
            world_info_settings: { world_info: { charLore: [{ name: 'Bea1', extraBooks: ['Book'] }] } },
            extension_settings: { note: { chara: [{ name: 'Bea1', prompt: 'note' }] }, character_attachments: { 'Bea1.png': [] }, character_allowed_regex: ['Aria.png'] } });
        expect(saved.tag_map).not.toHaveProperty(['Aria.png']);
        expect(JSON.parse(fs.readFileSync(path.join(directories.groups, 'Team.json'), 'utf8')).members).toEqual(['Bea1.png']);
        const readRows = file => fs.readFileSync(file, 'utf8').trim().split('\n').map(row => JSON.parse(row));
        expect(readRows(groupFile)).toEqual([{ name: 'Bea', mes: 'Group', force_avatar: '/thumbnail?file=Bea1.png', original_avatar: 'Bea1.png', listener: true }, groupRows[1]]);
        const moved = resolveChatPath(session, 'Bea1', 'Main');
        if (chats) expect(readRows(moved)).toEqual([rows[0], { ...rows[1], name: 'Bea', listener: true }, ...rows.slice(2)]);
        else expect(fs.readFileSync(moved)).toEqual(before);
        expect((await logs()).filter(line => /^(renamed|past|changed):/.test(line))).toEqual(['renamed:Aria.png:Bea1.png', 'changed:Main:Original,User,Aside,Notice',
            'past:Aria.png:Bea1.png:Group', ...(chats ? ['past:Aria.png:Bea1.png:Original', 'changed:Main:Original,User,Aside,Notice'] : [])]);
    });

    test.each(['occupied', 'generation', 'shared group', 'script collision', 'display'])('native rename-char rejects %s before moving any file', async mode => {
        const { run, file } = await reloadFixture('character');
        const session = { handle: 'slash-owner', directories };
        if (mode === 'occupied') createChat(session, 'Bea', 'Elsewhere');
        if (mode === 'display') await connectEditDisplay('character');
        if (mode === 'script collision') {
            const config = readSettings(directories);
            config.extension_settings.tavern_helper.script.enabled.characters = ['Bea.png'];
            writeSettings(directories, config);
        }
        if (mode === 'shared group') {
            for (const id of ['One', 'Two']) await saveGroup(session, { groupId: id, group: { name: id, members: ['Aria.png'], chat_id: 'Shared', chats: ['Shared'] } });
            writeChat(path.join(directories.groupChats, 'Shared.jsonl'), [{ name: 'Aria', mes: 'Original', force_avatar: 'Aria.png' }]);
        }
        const card = path.join(directories.characters, 'Aria.png'), before = [fs.readFileSync(file), fs.readFileSync(card), readSettings(directories)];
        const pending = mode === 'generation' && createGeneration({ handle: 'slash-owner', directories, characterId: 'Aria', targetKind: 'character', chatId: 'Other', type: 'normal', clientRequestId: randomUUID() });
        try { expect(await run('/rename-char Bea')).toMatchObject({ status: 'error' }); }
        finally { if (pending) fail(pending.record, 'validation', 'Fixture finished before dispatch.'); }
        expect([fs.readFileSync(file), fs.readFileSync(card), readSettings(directories)]).toEqual(before);
        expect(fs.existsSync(path.join(directories.characters, 'Bea.png'))).toBe(false);
    });

    test('native rename-char rebinds enabled character scripts and retires the old owner', async () => {
        const config = settings();
        const helper = config.extension_settings.tavern_helper;
        helper.script.enabled.characters = ['Aria.png'];
        helper.script.popuped = { characters: ['Aria.png'] };
        writeSettings(directories, config);
        const session = { handle: 'slash-owner', directories };
        const peer = { ...script, id: 'rename-peer', content: `console.info('started:' + SillyTavern.getContext().name2);` };
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria', spec: 'chara_card_v2', data: { name: 'Aria', extensions: { tavern_helper: { scripts: [peer] }, opaque: 12 } } } });
        createChat(session, 'Aria', 'Main', 'Greeting', 'Aria');
        const { instanceId } = await activate({ characterId: 'Aria', chatId: 'Main' });
        const logs = async id => (await request('/tavern-helper/runtime/scripts/' + encodeURIComponent('character:' + id + ':rename-peer') + '/logs')).body.logs?.map(row => row.message);
        await eventually(() => logs('Aria'), result => result?.includes('started:Aria'));
        const commandId = randomUUID();
        await request(slashPath, 'POST', { commandId, instanceId, command: '/rename-char Bea' });
        expect(await settled(instanceId, commandId)).toMatchObject({ status: 'done', result: { pipe: 'true' } });
        await eventually(() => logs('Bea'), result => result?.includes('started:Bea'));
        expect(await logs('Aria')).toBeUndefined();
        expect(readSettings(directories).extension_settings.tavern_helper.script).toMatchObject({ enabled: { characters: ['Bea.png'] }, popuped: { characters: ['Bea.png'] } });
        expect((await readCharacter(session, 'Bea')).raw).toMatchObject({ name: 'Bea', data: { name: 'Bea', extensions: { opaque: 12 } } });
    });

    test.each(['character', 'group'])('native renamechat preserves %s bytes, reloads and then notifies with filenames', async kind => {
        const group = kind === 'group';
        const { file, run, logs } = await reloadFixture(kind, [{ chat_metadata: { opaque: 1 } }, { mes: 'Original' }], `
            on('CHAT_RENAMED', data => console.info('renamed:' + [data.avatarId || data.groupId, data.oldFileName, data.newFileName, ctx.chatId].join(':')));
        `);
        const before = fs.readFileSync(file);
        expect(await run('/renamechat main')).toMatchObject({ status: 'done', result: { pipe: '' } });
        expect(await logs()).toEqual(['ready']);
        expect(await run('/renamechat Moved chat')).toMatchObject({ status: 'done', result: { pipe: '' } });
        expect(await run('/getchatname')).toMatchObject({ result: { pipe: 'Moved chat' } });
        expect(fs.existsSync(file)).toBe(false);
        expect(fs.readFileSync(path.join(path.dirname(file), 'Moved chat.jsonl'))).toEqual(before);
        if (group) expect(JSON.parse(fs.readFileSync(path.join(directories.groups, 'Readers.json'), 'utf8'))).toMatchObject({ chats: ['Other', 'Moved chat'], chat_id: 'Other' });
        else expect((await readCharacter({ directories }, 'Aria')).raw.chat).toBe('Moved chat');
        expect(await logs()).toEqual(['ready', 'changed:Moved chat:Original', ...(group ? [] : ['received:0:first_message:Original', 'rendered:0:first_message', 'loaded:0:Aria:Moved chat']),
            'renamed:' + (group ? 'Readers' : 'Aria.png') + ':Main.jsonl:Moved chat.jsonl:Moved chat']);
    });
    test.each(['character', 'group'].flatMap(kind => [false, true].flatMap(other => [false, true].map(alias => [kind, other, alias]))))('native context renameChat preserves %s selection for other=%s through alias=%s', async (kind, other, alias) => {
        const { file, run, logs } = await reloadFixture(kind, [{ chat_metadata: { opaque: 1 } }, { mes: 'Original' }], `
            ctx.registerSlashCommand('rename-direct', async (args, name) => {
                const result = await (args.alias === 'true' ? SillyTavern.renameChat : ctx.renameChat)(args.old, name);
                return typeof result + ':' + ctx.chatId;
            });
            on('CHAT_RENAMED', data => console.info('renamed:' + [data.avatarId || data.groupId, data.oldFileName, data.newFileName, ctx.chatId].join(':')));
        `);
        if (kind === 'character') {
            const session = { handle: 'slash-owner', directories }, card = await readCharacter(session, 'Aria');
            await saveCharacter(session, { characterId: 'Aria', create: false, expectedRevision: card.revision, card: { ...card.raw, chat: 'Main' } });
        }
        const old = other ? 'Other' : 'Main', selected = other ? 'Main' : 'Moved chat';
        const source = path.join(path.dirname(file), old + '.jsonl');
        if (other) writeChat(source, [{ chat_metadata: { other: true } }, { mes: 'Elsewhere' }]);
        const before = fs.readFileSync(source), active = fs.readFileSync(file);
        expect(await run('/rename-direct old=' + old + ' alias=' + alias + ' ' + old.toLowerCase())).toMatchObject({ status: 'done', result: { pipe: 'undefined:Main' } });
        expect(await logs()).toEqual(['ready']);
        expect(await run('/rename-direct old=' + old + ' alias=' + alias + '   Moved chat  ')).toMatchObject({ status: 'done', result: { pipe: 'undefined:' + selected } });
        expect(fs.existsSync(source)).toBe(false);
        expect(fs.readFileSync(path.join(path.dirname(file), 'Moved chat.jsonl'))).toEqual(before);
        if (other) expect(fs.readFileSync(file)).toEqual(active);
        if (kind === 'group') expect(JSON.parse(fs.readFileSync(path.join(directories.groups, 'Readers.json'), 'utf8'))).toMatchObject({ chats: other ? ['Main', 'Moved chat'] : ['Other', 'Moved chat'], chat_id: other ? 'Moved chat' : 'Other' });
        else expect((await readCharacter({ directories }, 'Aria')).raw.chat).toBe(selected);
        expect(await logs()).toEqual(['ready', 'changed:' + selected + ':Original', ...(kind === 'group' ? [] : ['received:0:first_message:Original', 'rendered:0:first_message', 'loaded:0:Aria:' + selected]),
            'renamed:' + (kind === 'group' ? 'Readers' : 'Aria.png') + ':' + old + '.jsonl:Moved chat.jsonl:' + selected]);
    });
    test.each(['character', 'group'])('native context renameChat rejects unsafe, occupied, missing and generating %s source chats', async kind => {
        const { file, run, logs } = await reloadFixture(kind, [{ chat_metadata: {} }, { mes: 'Original' }], `
            ctx.registerSlashCommand('rename-direct', async (args, name) => { await ctx.renameChat(args.old, name); return ''; });
        `);
        const source = path.join(path.dirname(file), 'Other.jsonl');
        writeChat(source, [{ chat_metadata: {} }, { mes: 'Elsewhere' }]);
        const before = fs.readFileSync(source), active = fs.readFileSync(file);
        for (const command of ['/rename-direct old=Other Main', '/rename-direct old=Other ../outside', '/rename-direct old=../outside Next', '/rename-direct old=Missing Next', '/rename-direct Next']) {
            expect(await run(command)).toMatchObject({ status: 'error' });
        }
        const { record } = createGeneration({ handle: 'slash-owner', directories, characterId: kind === 'group' ? 'Readers' : 'Aria', targetKind: kind, chatId: 'Other', type: 'normal', clientRequestId: randomUUID() });
        try { expect(await run('/rename-direct old=Other Next')).toMatchObject({ status: 'error' }); }
        finally { fail(record, 'validation', 'Fixture finished before dispatch.'); }
        expect(fs.readFileSync(source)).toEqual(before);
        expect(fs.readFileSync(file)).toEqual(active);
        expect(fs.existsSync(path.join(path.dirname(file), 'Next.jsonl'))).toBe(false);
        expect(await logs()).toEqual(['ready']);
    });
    test.each(['character', 'group'])('native renamechat rejects occupied names, invalid paths and active %s chats before moving bytes', async kind => {
        const { run, file, pointer, target, logs } = await directNavigation(kind);
        const group = kind === 'group';
        writeChat(target, [{ chat_metadata: {} }, { mes: 'Other' }]);
        const old = fs.readFileSync(file), destination = fs.readFileSync(target), original = fs.readFileSync(pointer);
        for (const name of ['Other', '../outside']) expect(await run('/renamechat ' + name)).toMatchObject({ status: 'error' });
        const { record } = createGeneration({ handle: 'slash-owner', directories, characterId: group ? 'Readers' : 'Aria', targetKind: kind, chatId: 'Main', type: 'normal', clientRequestId: randomUUID() });
        try { expect(await run('/renamechat Blocked')).toMatchObject({ status: 'error' }); }
        finally { fail(record, 'validation', 'Fixture finished before dispatch.'); }
        expect(fs.readFileSync(file)).toEqual(old);
        expect(fs.readFileSync(target)).toEqual(destination);
        expect(fs.readFileSync(pointer)).toEqual(original);
        expect(await logs()).toEqual(['ready']);
    });
    test.each(['Main', 'Next'])('native renamechat refuses shared source or reserved destination %s', async shared => {
        const { run, file, session, pointer } = await directNavigation('group');
        await saveGroup(session, { groupId: 'Second', group: { name: 'Second', members: ['Aria.png'], chats: [shared], chat_id: shared } });
        const original = fs.readFileSync(pointer);
        expect(await run('/renamechat Next')).toMatchObject({ status: 'error' });
        expect(fs.readFileSync(pointer)).toEqual(original);
        expect(fs.existsSync(file)).toBe(true);
    });
    test.each(['character', 'group'])('native newchat opens a fresh %s exactly once and leaves its predecessor intact', async kind => {
        const { run, logs, file, session, pointer } = await directNavigation(kind);
        const before = fs.readFileSync(file);
        const group = kind === 'group';
        expect(await run('/newchat')).toMatchObject({ status: 'done', result: { pipe: '' } });
        const id = (await run('/getchatname')).result.pipe;
        expect(id).toMatch(group ? /^\d{4}-.*@.*ms$/ : /^Aria - \d{4}-.*@.*ms$/);
        if (group) expect(JSON.parse(fs.readFileSync(pointer, 'utf8'))).toMatchObject({ chat_id: id, chats: ['Other', 'Main', id] });
        else expect((await readCharacter(session, 'Aria')).raw.chat).toBe(id);
        const first = ['received:0:first_message:Hello Reader', 'rendered:0:first_message'];
        const changed = 'changed:' + id + ':Hello Reader';
        expect(await logs()).toEqual(group ? ['ready', ...first, changed, 'group-created'] : ['ready', changed, 'created', ...first, 'loaded:0:Aria:' + id]);
        expect(await run('/open-direct Main')).toMatchObject({ result: { pipe: 'undefined:Main:Original' } });
        expect(fs.readFileSync(file)).toEqual(before);
    });
    test.each(['new', 'reload'])('native %s character chat promotes the first alternate, saves every swipe and never replays its macros', async mode => {
        const { session, file, run, logs } = await directNavigation('character');
        const { revision } = await readCharacter(session, 'Aria');
        await saveCharacter(session, { characterId: 'Aria', create: false, expectedRevision: revision,
            card: { name: 'Aria', first_mes: '', alternate_greetings: ['Hi {{user}} {{incvar::seen}}', 'Bye {{user}} {{incvar::seen}}'] } });
        if (mode === 'reload') writeChat(file, [{ chat_metadata: {} }]);
        const opened = await run((mode === 'reload' ? '/chat-reload' : '/newchat') + ' | /getchatname');
        expect(opened.status).toBe('done');
        const id = opened.result.pipe;
        const rows = () => fs.readFileSync(resolveChatPath(session, 'Aria', id), 'utf8').split('\n').map(JSON.parse);
        const [header, greeting] = rows();
        expect(header.chat_metadata).toMatchObject({ integrity: expect.any(String), variables: { seen: 2 } });
        expect(greeting).toMatchObject({ mes: 'Hi Reader 1', swipe_id: 0, swipes: ['Hi Reader 1', 'Bye Reader 2'] });
        expect(greeting.swipe_info).toEqual(greeting.swipes.map(() => ({ send_date: greeting.send_date, extra: {} })));
        expect(await logs()).toEqual(['ready', 'changed:' + id + ':Hi Reader 1', 'created', 'received:0:first_message:Hi Reader 1', 'rendered:0:first_message', 'loaded:0:Aria:' + id]);
        expect(await run('/swipe await=true | /chat-reload')).toMatchObject({ status: 'done' });
        expect(rows()[1]).toMatchObject({ mes: 'Bye Reader 2', swipe_id: 1, swipes: greeting.swipes });
        expect(rows()[0].chat_metadata.variables.seen).toBe(2);
    });
    test('native newchat saves an empty transcript without publishing a phantom greeting or creation event', async () => {
        const { session, run, logs } = await directNavigation('character');
        const { revision } = await readCharacter(session, 'Aria');
        await saveCharacter(session, { characterId: 'Aria', create: false, expectedRevision: revision,
            card: { name: 'Aria', first_mes: '', alternate_greetings: ['', 'Not selected'] } });
        const opened = await run('/newchat | /getchatname');
        expect(opened.status).toBe('done');
        const id = opened.result.pipe;
        expect(JSON.parse(fs.readFileSync(resolveChatPath(session, 'Aria', id), 'utf8')).chat_metadata.integrity).toEqual(expect.any(String));
        expect(await logs()).toEqual(['ready', 'changed:' + id + ':', 'loaded:0:Aria:' + id]);
    });
    test.each(['character', 'group'])('native newchat delete=true removes only the previous selected %s chat after reload', async kind => {
        const { run, file, pointer } = await directNavigation(kind);
        const result = await run('/newchat delete=true | /getchatname');
        expect(result.status).toBe('done');
        const id = result.result.pipe;
        expect(fs.existsSync(file)).toBe(false);
        expect(fs.readFileSync(path.join(path.dirname(file), id + '.jsonl'), 'utf8')).toContain('Hello Reader');
        if (kind === 'group') expect(JSON.parse(fs.readFileSync(pointer, 'utf8'))).toMatchObject({ chat_id: id, chats: ['Other', id] });
    });
    test('native newchat refuses to unlink a shared transcript even after opening a fresh group chat', async () => {
        const { session, run, file, pointer } = await directNavigation('group');
        await saveGroup(session, { groupId: 'Others', group: { name: 'Others', members: ['Aria.png'], chats: ['Main'], chat_id: 'Main' } });
        const before = fs.readFileSync(file);
        expect(await run('/newchat delete=true')).toMatchObject({ status: 'error' });
        expect(JSON.parse(fs.readFileSync(pointer, 'utf8')).chats).toContain('Main');
        expect(fs.readFileSync(file)).toEqual(before);
    });
    test.each(['character', 'group'])('native newchat rejects connected %s navigation before creating or deleting anything', async kind => {
        const { run, file, pointer } = await directNavigation(kind);
        const before = fs.readFileSync(pointer), files = fs.readdirSync(path.dirname(file));
        await connectEditDisplay(kind);
        expect(await run('/newchat delete=true')).toMatchObject({ status: 'error' });
        expect(fs.readFileSync(pointer)).toEqual(before);
        expect(fs.readdirSync(path.dirname(file))).toEqual(files);
    });
    test.each(['/newchat delete=true', '/delchat'].flatMap(command => ['cancel', 'edit'].map(mode => [command, mode])))('native %s retains previous bytes on %s during lifecycle callbacks', async (command, mode) => {
        const { instanceId, logs, file } = await reloadFixture('character', undefined, `
            on('CHAT_CHANGED', async () => {
                console.info('waiting');
                await new Promise(resolve => setTimeout(resolve, 350));
                console.info('released');
            });
        `);
        const commandId = randomUUID();
        expect((await request(slashPath, 'POST', { instanceId, commandId, command })).body.admitted).toBe(true);
        await eventually(logs, entries => entries.includes('waiting'), 400);
        if (mode === 'cancel') await request(slashPath + '/' + commandId + '/cancel', 'POST', { instanceId });
        else writeChat(file, [{ chat_metadata: {} }, { mes: 'New edit' }]);
        const before = fs.readFileSync(file);
        await eventually(logs, entries => entries.includes('released'), 400);
        expect(await settled(instanceId, commandId)).toMatchObject({ status: mode === 'cancel' ? 'cancelled' : 'error' });
        expect(fs.readFileSync(file)).toEqual(before);
    });
    test.each(['character', 'group'])('direct chat navigation persists %s pointer, runs the reload lifecycle once and supports return', async kind => {
        const { file, session, logs, run, target, pointer } = await directNavigation(kind);
        const group = kind === 'group', before = fs.readFileSync(file);
        writeChat(target, [...(group ? [] : [{ chat_metadata: {} }]), { name: 'Aria', mes: 'Destination' }]);
        const other = fs.readFileSync(target);
        expect(await run('/open-direct Other')).toMatchObject({ status: 'done', result: { pipe: 'undefined:Other:Destination' } });
        if (group) expect(JSON.parse(fs.readFileSync(pointer, 'utf8'))).toMatchObject({ chat_id: 'Other', date_last_chat: expect.any(Number) });
        else expect((await readCharacter(session, 'Aria')).raw).toMatchObject({ chat: 'Other', first_mes: 'Hello {{user}}' });
        expect(await logs()).toEqual(['ready', 'changed:Other:Destination', ...(group ? [] : [
            'received:0:first_message:Destination', 'rendered:0:first_message', 'loaded:0:Aria:Other',
        ])]);
        expect(await run('/open-direct Main | /getchatname')).toMatchObject({ status: 'done', result: { pipe: 'Main' } });
        if (group) expect(JSON.parse(fs.readFileSync(pointer, 'utf8')).chat_id).toBe('Main');
        else expect((await readCharacter(session, 'Aria')).raw.chat).toBe('Main');
        expect(fs.readFileSync(file)).toEqual(before);
        expect(fs.readFileSync(target)).toEqual(other);
    });
    test('direct chat navigation seeds an attached fresh group only, never another group or an unattached file', async () => {
        const { target, logs, run, pointer } = await directNavigation('group');
        const before = fs.readFileSync(pointer);
        expect(await run('/wrong-group')).toMatchObject({ status: 'done', result: { pipe: 'Main' } });
        expect(await run('/open-direct Detached')).toMatchObject({ status: 'done', result: { pipe: 'undefined:Main:Original' } });
        expect(fs.readFileSync(pointer)).toEqual(before);
        expect(await run('/open-direct Other')).toMatchObject({ status: 'done', result: { pipe: 'undefined:Other:Hello Reader' } });
        expect(fs.existsSync(target)).toBe(true);
        expect(await logs()).toEqual(['ready', 'received:0:first_message:Hello Reader', 'rendered:0:first_message', 'changed:Other:Hello Reader', 'group-created']);
    });
    test.each(['character', 'group'])('direct chat navigation rejects malformed %s and connected switches before publication', async kind => {
        const { target, run, logs, pointer } = await directNavigation(kind);
        const before = fs.readFileSync(pointer);
        fs.writeFileSync(target, '{invalid');
        expect(await run('/open-direct Other')).toMatchObject({ status: 'error' });
        writeChat(target, [{ chat_metadata: {} }, { mes: 'Destination' }]);
        await connectEditDisplay(kind);
        expect(await run('/open-direct Other')).toMatchObject({ status: 'error' });
        expect(await run('/getchatname')).toMatchObject({ status: 'done', result: { pipe: 'Main' } });
        expect(await logs()).toEqual(['ready']);
        expect(fs.readFileSync(pointer)).toEqual(before);
    });
    test('direct chat navigation cannot borrow a paused execution from a script event', async () => {
        const { instanceId, run, logs } = await reloadFixture('character', [{ chat_metadata: {} }, { mes: 'Saved' }], `
            eventOn('open-from-event', async () => {
                try { await ctx.openCharacterChat('Other'); console.info('opened:' + ctx.chatId); }
                catch { console.info('blocked:' + ctx.chatId); }
            });
        `);
        writeChat(path.join(directories.chats, 'Aria', 'Other.jsonl'), [{ chat_metadata: {} }, { mes: 'First' }, { mes: 'Second' }]);
        const fire = () => request('/tavern-helper/runtime/events', 'POST', { event: 'open-from-event' });
        const commandId = randomUUID();
        await request(slashPath, 'POST', { instanceId, commandId, command: '/getchatname', debug: true });
        const paused = await eventually(() => observe(instanceId, commandId), response => response.body.debug?.status === 'paused');
        await fire();
        await eventually(logs, entries => entries.includes('blocked:Main'));
        await request(`${slashPath}/${commandId}/debug`, 'POST', { instanceId, action: 'resume', pauseId: paused.body.debug.pauseId });
        expect(await settled(instanceId, commandId)).toMatchObject({ status: 'done', result: { pipe: 'Main' } });
        await fire();
        await eventually(logs, entries => entries.includes('opened:Other'));
        expect(await run('/getchatname')).toMatchObject({ status: 'done', result: { pipe: 'Other' } });
    });
    test.each(['character', 'group'])('native card fields resolve explicit global indexes without changing the %s speaker', async kind => {
        const { run } = await reloadFixture(kind, [{ chat_metadata: {} }, { mes: 'Saved' }], `
            ctx.registerSlashCommand('card-fields', () => {
                const fields = SillyTavern.getCharacterCardFields;
                const index = ctx.characters.findIndex(card => card.avatar === 'Other.png');
                return JSON.stringify([fields({ chid: String(index) }).firstMessage, fields({ chid: '01' }).firstMessage,
                    fields({ chid: 999 }).alternateGreetings, fields().firstMessage]);
            });
        `);
        const session = { handle: 'slash-owner', directories, settings: {}, extensionSettings: {}, userName: 'Reader', characterAvatar: '' };
        await saveCharacter(session, { characterId: 'Other', card: { name: 'Other', first_mes: 'Other greets {{user}}' } });
        const receipt = await run('/card-fields');
        expect(receipt).toMatchObject({ status: 'done', result: { pipe: JSON.stringify(['Other greets Reader', '', [], kind === 'group' ? '' : 'Hello Reader']) } });
    });

    const selectCard = `
        ctx.registerSlashCommand('pick-card', async (_, index) => {
            const result = await SillyTavern.selectCharacterById(index, { switchMenu: false });
            return [typeof result, ctx.groupId || ctx.characters[ctx.characterId].avatar, ctx.chatId, ctx.chat[0]?.mes].join(':');
        });
        ctx.registerSlashCommand('pick-again', async () => {
            await ctx.selectCharacterById(ctx.characterId);
            return ctx.chatId;
        });
    `;
    test.each(['character', 'group'])('native char-create and dupe select the published avatar rather than its same-name %s source', async kind => {
        const { run, logs, file } = await reloadFixture(kind, [{ chat_metadata: {} }, { mes: 'Original' }], `
            eventOn('character_duplicated', ({ oldAvatar, newAvatar }) => console.info('copy:' + ctx.characters[ctx.characterId].avatar + ':' + oldAvatar + ':' + newAvatar));
            ctx.registerSlashCommand('selected-card', () => [ctx.characters[ctx.characterId].avatar, ctx.groupId || '', ctx.chat[0]?.mes].join(':'));
        `);
        const original = fs.readFileSync(file);
        expect(await run('/char-create name=Aria firstMessage="Welcome {{user}}"')).toMatchObject({ status: 'done', result: { pipe: 'Aria1.png' } });
        expect(await run('/selected-card')).toMatchObject({ result: { pipe: 'Aria1.png::Welcome Reader' } });
        expect(await run('/dupe select=true')).toMatchObject({ status: 'done', result: { pipe: 'Aria1_1.png' } });
        expect(await run('/selected-card')).toMatchObject({ result: { pipe: 'Aria1_1.png::Welcome Reader' } });
        const events = await logs();
        expect(events.filter(line => line.startsWith('copy:'))).toEqual(['copy:Aria1.png:Aria1.png:Aria1_1.png']);
        expect(events.filter(line => line === 'created')).toHaveLength(2);
        expect(fs.readFileSync(file)).toEqual(original);
    });
    test('native char-duplicate cannot activate a replacement published by its event listener', async () => {
        const { run, logs } = await reloadFixture('character', [{ chat_metadata: {} }, { mes: 'Original' }], `
            eventOn('character_duplicated', async ({ newAvatar }) => {
                await replaceCharacter(newAvatar, { description: 'Listener edit' }, { render: 'none' });
            });
        `);
        expect(await run('/char-duplicate select=true | /char-create name=Unexpected select=false')).toMatchObject({ status: 'error' });
        expect((await readCharacter({ handle: 'slash-owner', directories }, 'Aria_1')).data.description).toBe('Listener edit');
        expect(await run('/getchatname')).toMatchObject({ result: { pipe: 'Main' } });
        expect(fs.existsSync(path.join(directories.characters, 'Unexpected.png'))).toBe(false);
        expect(await logs()).toEqual(['ready']);
    });
    test('native go and char switch between same-ID character and group chats, reloading only a repeated character', async () => {
        const { session, run, logs, file } = await directNavigation('character');
        const before = fs.readFileSync(file);
        await saveGroup(session, { groupId: 'Readers', group: { name: 'Café', members: ['Aria.png'], chats: ['Main'], chat_id: 'Main' } });
        writeChat(path.join(directories.groupChats, 'Main.jsonl'), [{ mes: 'Group' }]);
        expect(await run('/go CAFE')).toMatchObject({ status: 'done', result: { pipe: 'Café' } });
        expect(await run('/char Café')).toMatchObject({ status: 'done', result: { pipe: 'Café' } });
        expect(await run('/go Unknown')).toMatchObject({ status: 'done', result: { pipe: '' } });
        expect(await logs()).toEqual(['ready', 'changed:Main:Group']);
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria', chat: 'Main' }, create: false, expectedRevision: (await readCharacter(session, 'Aria')).revision });
        expect(await run('/char Aria.png')).toMatchObject({ status: 'done', result: { pipe: 'Aria' } });
        expect(await run('/go aria')).toMatchObject({ status: 'done', result: { pipe: 'Aria' } });
        expect((await logs()).filter(entry => entry.startsWith('changed:'))).toEqual(['changed:Main:Group', 'changed:Main:Original', 'changed:Main:Original']);
        expect(fs.readFileSync(file)).toEqual(before);
    });
    test('native go prefers characters over a same-name group and seeds a different fresh group once', async () => {
        const { session, run, logs } = await directNavigation('character');
        await saveGroup(session, { groupId: 'Shadow', group: { name: 'Aria', members: ['Aria.png'], chats: ['Shadow'], chat_id: 'Shadow' } });
        await saveGroup(session, { groupId: 'Fresh', group: { name: 'New group', members: ['Aria.png'], chats: ['Fresh'], chat_id: 'Fresh' } });
        expect(await run('/go Aria | /getchatname')).toMatchObject({ result: { pipe: 'Main' } });
        expect(await run('/char New group | /getchatname')).toMatchObject({ status: 'done', result: { pipe: 'Fresh' } });
        expect((await logs()).slice(-4)).toEqual(['received:0:first_message:Hello Reader', 'rendered:0:first_message', 'changed:Fresh:Hello Reader', 'group-created']);
        expect(fs.existsSync(path.join(directories.groupChats, 'Shadow.jsonl'))).toBe(false);
    });
    test.each(['connected', 'corrupt', 'unattached'])('native go preserves the original selection for a %s group target', async mode => {
        const { session, run, logs } = await directNavigation('character');
        await saveGroup(session, { groupId: 'Party', group: { name: 'Party', members: ['Aria.png'], chats: mode === 'unattached' ? [] : ['Next'], chat_id: 'Next' } });
        if (mode === 'connected') await connectEditDisplay();
        if (mode === 'corrupt') fs.writeFileSync(path.join(directories.groupChats, 'Next.jsonl'), '{invalid');
        expect(await run('/go Party')).toMatchObject({ status: 'error' });
        expect(await run('/getchatname')).toMatchObject({ result: { pipe: 'Main' } });
        expect(await logs()).toEqual(['ready']);
    });
    test.each([['/go Aria', 'Saved'], ['/random', 'Missing'], ['/char Aria', '']])('native character-only selection opens %s without needing a prior chat', async (command, pointer) => {
        const configuration = settings();
        configuration.extension_settings.tavern_helper.script.scripts = [{ ...script, content: `
            const ctx = SillyTavern.getContext();
            ctx.registerSlashCommand('inspect-current', () => JSON.stringify([ctx.chatId, ctx.chat[0]?.swipes]));
        ` }];
        writeSettings(directories, configuration);
        const session = { handle: 'slash-owner', directories, settings: configuration, extensionSettings: configuration.extension_settings, userName: 'Reader', characterAvatar: '' };
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria', chat: pointer, first_mes: 'Greeting', alternate_greetings: ['Second {{char}}'] } });
        if (pointer === 'Saved') createChat(session, 'Aria', pointer, 'Existing', 'Aria');
        const { instanceId } = await activate({ characterId: 'Aria' });
        const commandId = randomUUID();
        expect((await request(slashPath, 'POST', { instanceId, commandId, command: command + ' | /inspect-current' })).status).toBe(202);
        const receipt = await settled(instanceId, commandId, 400);
        const chat = (await readCharacter(session, 'Aria')).raw.chat;
        expect(chat).toEqual(pointer || expect.stringMatching(/^Aria - .+/));
        expect(receipt).toMatchObject({ status: 'done', result: { pipe: JSON.stringify([chat, pointer === 'Saved' ? ['Existing'] : ['Greeting', 'Second Aria']]) } });
    });
    test('native random chat reloads a repeat selection and returns the character name', async () => {
        const { run, logs } = await reloadFixture('character');
        expect(await run('/random')).toMatchObject({ status: 'done', result: { pipe: 'Aria' } });
        expect(await logs()).toEqual(['ready', 'changed:Main:Saved', 'received:0:first_message:Saved', 'rendered:0:first_message', 'loaded:0:Aria:Main']);
    });
    test('native random chat uses assigned tags in exact, prefix and substring order and excludes groups and stale avatars', async () => {
        const { run, logs } = await reloadFixture('group', [{ mes: 'Original' }]);
        const config = readSettings(directories);
        config.tags = ['Moonlight', 'Light blue', 'Light', 'Blue', 'Missing'].map((name, i) => ({ id: String(i), name }));
        config.tag_map = { 'Aria.png': ['0', '2'], 'Bea.png': ['1', '1'], Readers: ['0', '1', '2', '4'], 'Removed.png': ['4'] };
        writeSettings(directories, config);
        const session = { handle: 'slash-owner', directories, settings: config, extensionSettings: config.extension_settings, userName: 'Reader', characterAvatar: '' };
        await saveCharacter(session, { characterId: 'Bea', card: { name: 'Beatrice', chat: 'Main' } });
        createChat(session, 'Bea', 'Main', 'Selected', 'Beatrice');
        for (const tag of ['Missing', 'Unknown']) expect(await run('/random ' + tag)).toMatchObject({ status: 'done', result: { pipe: '' } });
        expect(await logs()).toEqual(['ready']);
        for (const [tag, name] of [['LIGHT', 'Aria'], ['Ligh', 'Beatrice'], ['oNli', 'Aria'], ['blue', 'Beatrice']]) {
            expect(await run('/random ' + tag)).toMatchObject({ status: 'done', result: { pipe: name } });
        }
        expect(await logs()).toContain('changed:Main:Selected');
    });
    test('native random chat cannot move a connected group to a different character', async () => {
        const { run, logs } = await reloadFixture('group', [{ mes: 'Original' }]);
        await connectEditDisplay('group');
        expect(await run('/random')).toMatchObject({ status: 'error' });
        expect(await logs()).toEqual(['ready']);
    });
    test.each(['character', 'group'])('native character selection leaves %s for a saved same-name chat and repeated clicks do not reload', async kind => {
        const { run, file, logs } = await reloadFixture(kind, [{ chat_metadata: {} }, { mes: 'Original' }], selectCard);
        const session = { handle: 'slash-owner', directories, settings: {}, extensionSettings: {}, userName: 'Reader', characterAvatar: '' };
        const original = fs.readFileSync(file);
        await saveCharacter(session, { characterId: 'Bea', card: { name: 'Bea', chat: 'Main', first_mes: 'Not this' } });
        createChat(session, 'Bea', 'Main', 'Saved', 'Bea');
        for (const bad of ['01', 'Bea.png', '-1', '8']) {
            expect(await run('/pick-card ' + bad)).toMatchObject({ status: 'done', result: { pipe: 'undefined:' + (kind === 'group' ? 'Readers' : 'Aria.png') + ':Main:Original' } });
        }
        expect(await run('/pick-card 1')).toMatchObject({ status: 'done', result: { pipe: 'undefined:Bea.png:Main:Saved' } });
        expect(await run('/pick-again')).toMatchObject({ status: 'done', result: { pipe: 'Main' } });
        expect(await logs()).toEqual(['ready', 'changed:Main:Saved', 'received:0:first_message:Saved', 'rendered:0:first_message', 'loaded:1:Bea:Main']);
        expect(fs.readFileSync(file)).toEqual(original);
    });
    test('native character selection creates the greeting once, saves its pointer and never executes an unapproved script', async () => {
        const { run, logs } = await reloadFixture('character', [{ chat_metadata: {} }, { mes: 'Original' }], selectCard);
        const session = { handle: 'slash-owner', directories, settings: {}, extensionSettings: {}, userName: 'Reader', characterAvatar: '' };
        await saveCharacter(session, { characterId: 'Bea', card: { name: 'Bea', first_mes: 'Welcome {{user}}',
            extensions: { tavern_helper: { scripts: [{ ...script, content: 'throw Error("unapproved")' }] } } } });
        const result = await run('/pick-card 1');
        const chatId = (await readCharacter(session, 'Bea')).raw.chat;
        expect(result).toMatchObject({ status: 'done', result: { pipe: 'undefined:Bea.png:' + chatId + ':Welcome Reader' } });
        const file = resolveChatPath(session, 'Bea', chatId), before = fs.readFileSync(file);
        expect(await run('/pick-again')).toMatchObject({ status: 'done', result: { pipe: chatId } });
        expect((await logs()).filter(line => line === 'created')).toEqual(['created']);
        expect(fs.readFileSync(file)).toEqual(before);
    });
    test('native character selection rejects a corrupt destination or connected display without moving the owner', async () => {
        const { run, logs } = await reloadFixture('character', [{ chat_metadata: {} }, { mes: 'Original' }], selectCard);
        const session = { handle: 'slash-owner', directories, settings: {}, extensionSettings: {}, userName: 'Reader', characterAvatar: '' };
        await saveCharacter(session, { characterId: 'Bea', card: { name: 'Bea', chat: 'Other' } });
        createChat(session, 'Bea', 'Other');
        const file = resolveChatPath(session, 'Bea', 'Other');
        fs.writeFileSync(file, '{bad');
        expect(await run('/pick-card 1')).toMatchObject({ status: 'error' });
        fs.unlinkSync(file);
        await connectEditDisplay('character');
        expect(await run('/pick-card 1')).toMatchObject({ status: 'error' });
        expect(await run('/char-create name=Blocked')).toMatchObject({ status: 'error' });
        expect(await run('/dupe select=true')).toMatchObject({ status: 'error' });
        expect(fs.readdirSync(directories.characters).sort()).toEqual(['Aria.png', 'Bea.png']);
        expect(await run('/pick-again')).toMatchObject({ status: 'done', result: { pipe: 'Main' } });
        expect(fs.existsSync(file)).toBe(false);
        expect(await logs()).toEqual(['ready']);
    });

    test('native source refresh follows avatar identity after insertion and never retargets a missing active card', async () => {
        const { run, file } = await reloadFixture('character', [{ chat_metadata: {} }, { mes: 'Saved' }], `
            ctx.registerSlashCommand('refresh-cards', async () => {
                await ctx.getCharacters();
                return ctx.characters[ctx.characterId].avatar + ':' + ctx.chatId;
            });
            ctx.registerSlashCommand('refresh-one', async (_, avatar) => {
                await SillyTavern.getOneCharacter(avatar);
                return ctx.chatId;
            });
        `);
        const before = fs.readFileSync(file, 'utf8');
        const session = { handle: 'slash-owner', directories, settings: {}, extensionSettings: {}, userName: 'Reader', characterAvatar: '' };
        await saveCharacter(session, { characterId: 'Ada', card: { name: 'Ada' } });
        expect(await run('/refresh-cards')).toMatchObject({ status: 'done', result: { pipe: 'Aria.png:Main' } });
        const broken = path.join(directories.characters, 'Bad.png');
        fs.writeFileSync(broken, 'damaged');
        expect(await run('/refresh-one Aria.png')).toMatchObject({ status: 'done', result: { pipe: 'Main' } });
        expect(await run('/refresh-one Bad.png')).toMatchObject({ status: 'error' });
        expect(await run('/refresh-cards')).toMatchObject({ status: 'error' });
        fs.unlinkSync(broken);
        fs.unlinkSync(path.join(directories.characters, 'Aria.png'));
        expect(await run('/refresh-cards')).toMatchObject({ status: 'error' });
        expect(fs.readFileSync(file, 'utf8')).toBe(before);
    });

    test.each(['character', 'group'])('native source catalogs are detached and follow the selected %s, not saved chat pointers', async kind => {
        const group = kind === 'group';
        const { run } = await reloadFixture(kind, [{ chat_metadata: {} }, { mes: 'Saved' }], `
            ctx.registerSlashCommand('catalog-read', async () => {
                await SillyTavern.getCharacters();
                await ctx.getOneCharacter('Zed.png');
                await ctx.unshallowCharacter(ctx.characterId);
                await SillyTavern.unshallowGroupMembers('Readers');
                const cards = SillyTavern.characters, groups = ctx.groups;
                cards[0].data.first_mes = 'local edit';
                groups[0].members.length = 0;
                const current = ctx.characters, team = SillyTavern.groups[0];
                const aria = current.find(card => card.avatar === 'Aria.png');
                const z = current.find(card => card.avatar === 'Zed.png');
                return JSON.stringify([current.map(c => c.avatar), getCharacterIds(), current[ctx.characterId]?.name,
                    aria.data.first_mes, aria.chat, z.name, z.data.extensions.secret, z.data.extensions.keep,
                    team.id, team.members, team.chat_id, team.password]);
            });
        `);
        const session = { handle: 'slash-owner', directories, settings: {}, extensionSettings: {}, userName: 'Reader', characterAvatar: '' };
        await saveCharacter(session, { characterId: 'Zed', card: { spec: 'chara_card_v2', spec_version: '2.0',
            data: { name: 'Zeta', extensions: { secret: 'hidden', keep: 'opaque' } } } });
        await saveCharacter({ ...session, directories: otherDirectories }, { characterId: 'Private', card: { name: 'Private' } });
        const descriptor = path.join(directories.groups, 'Readers.json');
        const saved = JSON.stringify({ name: 'Readers', members: ['Aria.png'], chats: ['Other', 'Main'], chat_id: 'Other', password: 'hidden' });
        fs.writeFileSync(descriptor, saved);
        const receipt = await run('/catalog-read');
        expect(receipt.status).toBe('done');
        const [avatars, ids, name, greeting, chat, ...rest] = JSON.parse(receipt.result.pipe);
        expect(avatars).toEqual(ids);
        expect(avatars.sort()).toEqual(['Aria.png', 'Zed.png']);
        expect(name).toEqual(group ? null : 'Aria');
        expect(greeting).toBe('Hello {{user}}');
        if (!group) expect(chat).toBe('Main');
        expect(rest).toEqual(['Zeta', '[redacted]', 'opaque', 'Readers', ['Aria.png'], group ? 'Main' : 'Other', '[redacted]']);
        expect(fs.readFileSync(descriptor, 'utf8')).toBe(saved);
    });
    test('native source hydration matches the first numeric group ID but keeps string IDs exact', async () => {
        const { run } = await reloadFixture('group', [{ mes: 'Saved' }], `
            ctx.registerSlashCommand('hydrate-team', async (_, id) => {
                await ctx.unshallowGroupMembers(id === 'numeric' ? 42 : id);
                return ctx.groupId;
            });
        `);
        fs.writeFileSync(path.join(directories.characters, 'Broken.png'), 'invalid');
        const group = (id, avatar) => fs.writeFileSync(path.join(directories.groups, id + '.json'), JSON.stringify({ name: id, members: [avatar], chats: ['Team'], chat_id: 'Team' }));
        group('042', 'Broken.png');
        expect(await run('/hydrate-team numeric')).toMatchObject({ status: 'error' });
        expect(await run('/hydrate-team 42')).toMatchObject({ result: { pipe: 'Readers' } });
        group('042', 'Aria.png');
        group('42', 'Broken.png');
        expect(await run('/hydrate-team numeric')).toMatchObject({ result: { pipe: 'Readers' } });
        expect(await run('/hydrate-team 42')).toMatchObject({ status: 'error' });
    });
    test('native source hydration skips missing members and unrelated broken cards but rejects damaged targets', async () => {
        const { run } = await reloadFixture('group', [{ mes: 'Saved' }], `
            ctx.registerSlashCommand('load-team', async () => {
                await ctx.unshallowGroupMembers(42);
                return 'loaded';
            });
            ctx.registerSlashCommand('load-card', async (_, index) => {
                await SillyTavern.unshallowCharacter(index);
                return 'decoded';
            });
        `);
        const file = path.join(directories.groups, '42.json');
        const save = members => fs.writeFileSync(file, JSON.stringify({ name: 'Team', members, chats: ['Team'], chat_id: 'Team' }));
        fs.writeFileSync(path.join(directories.characters, 'Broken.png'), 'invalid');
        save(['Aria.png', 'Missing.png']);
        expect(await run('/load-team')).toMatchObject({ status: 'done' });
        const index = fs.readdirSync(directories.characters).filter(name => name.endsWith('.png')).indexOf('Broken.png');
        expect(await run('/load-card ' + index)).toMatchObject({ status: 'error' });
        save(['Aria.png', 'Broken.png']);
        expect(await run('/load-team')).toMatchObject({ status: 'error' });
        fs.unlinkSync(path.join(directories.characters, 'Broken.png'));
        expect(await run('/load-team')).toMatchObject({ status: 'done', result: { pipe: 'loaded' } });
    });
    test.each(['characters', 'groups'])('native source %s catalog rejects malformed entries instead of shifting indexes', async key => {
        const { run } = await reloadFixture('group', [{ mes: 'Saved' }], `
            ctx.registerSlashCommand('catalog-check', () => String(ctx.${key}.length));
        `);
        const file = path.join(directories[key], key === 'groups' ? 'A.json' : 'A.png');
        fs.writeFileSync(file, 'broken');
        expect(await run('/catalog-check')).toMatchObject({ status: 'error' });
        fs.unlinkSync(file);
        expect(await run('/catalog-check')).toMatchObject({ status: 'done', result: { pipe: '1' } });
    });
    test.each(['character', 'group'])('chat-reload seeds the selected %s once and reopens saved rows without rewriting', async kind => {
        const group = kind === 'group';
        const { file, logs, run } = await reloadFixture(kind, group ? [] : [{ chat_metadata: { tainted: true, opaque: 42 } }]);
        const first = ['received:0:first_message:Hello Reader', 'rendered:0:first_message'];
        const changed = 'changed:Main:Hello Reader';
        const loaded = 'loaded:0:Aria:Main';
        expect(await run()).toMatchObject({ status: 'done', result: { pipe: '' } });
        const bytes = fs.readFileSync(file);
        expect(bytes.toString().split('\n').map(JSON.parse)).toEqual([expect.objectContaining({ chat_metadata: group ? expect.any(Object) : expect.objectContaining({ opaque: 42 }) }), expect.objectContaining({ mes: 'Hello Reader' })]);
        expect(await run('/reload-direct')).toMatchObject({ status: 'done', result: { pipe: '' } });
        expect(fs.readFileSync(file)).toEqual(bytes);
        expect(await logs()).toEqual(group ? ['ready', ...first, changed, 'group-created', changed] : ['ready', changed, 'created', ...first, loaded, changed, ...first, loaded]);
    });
    test.each([[{ chat_metadata: {} }], [{ mes: 'Saved' }]].map(rows => [rows]))('chat-reload leaves existing group rows %j untouched', async rows => {
        const { file, logs, run } = await reloadFixture('group', rows);
        const before = fs.readFileSync(file);
        expect(await run()).toMatchObject({ status: 'done' });
        expect(await logs()).toEqual(['ready', 'changed:Main:' + (rows[0].mes ?? '')]);
        expect(fs.readFileSync(file)).toEqual(before);
    });
    test('refresh all awaits each saved state, suppresses extension events and rejects nested writes before publication', async () => {
        const { logs, run } = await reloadFixture('character', undefined, `
            const all = { refresh: 'all' };
            // Source once() drops callback promises. Use an awaited, self-removing listener.
            const nestedEdit = async () => {
                ctx.eventSource.removeListener(ctx.eventTypes.CHAT_CHANGED, nestedEdit);
                try { await setChatMessages([{ message_id: 0, message: 'forbidden' }], all); }
                catch { console.info('nested rejected'); }
            };
            on('CHAT_CHANGED', nestedEdit);
            ctx.registerSlashCommand('edit-all', async () => {
                await createChatMessages([{ role: 'assistant', message: 'Second' }], all);
                await setChatMessages([{ message_id: 0, message: 'Edited' }], all);
                await setChatMessage('Legacy', 0, all);
                await rotateChatMessages(0, 1, 2, all);
                await deleteChatMessages([999], all);
                await deleteChatMessages([1], all);
                return ctx.chat[0].mes;
            });
        `);
        expect(await run('/edit-all')).toMatchObject({ status: 'done', result: { pipe: 'Second' } });
        const loaded = 'loaded:0:Aria:Main';
        expect(await logs()).toEqual(['ready', 'changed:Main:Saved,Second', 'nested rejected', loaded, 'received:1:extension:Second',
            'changed:Main:Edited,Second', loaded, 'changed:Main:Legacy,Second', loaded, 'changed:Main:Second,Legacy', loaded,
            'changed:Main:Second', 'received:0:first_message:Second', 'rendered:0:first_message', loaded]);
    });
    test('chat-reload rejects active admissions and malformed JSONL without dispatching events or rewriting', async () => {
        const { file, logs, run } = await reloadFixture('character');
        const { record } = createGeneration({ handle: 'slash-owner', directories, characterId: 'Aria', chatId: 'Main', type: 'normal', clientRequestId: randomUUID() });
        try { expect(await run()).toMatchObject({ status: 'error' }); }
        finally { fail(record, 'validation', 'Fixture finished before dispatch.'); }
        fs.appendFileSync(file, '\n{broken');
        const before = fs.readFileSync(file);
        expect(await run()).toMatchObject({ status: 'error' });
        expect(fs.readFileSync(file)).toEqual(before);
        expect(await logs()).toEqual(['ready']);
    });
    async function connectEditDisplay(kind = 'character') {
        const selection = { kind, id: kind === 'group' ? 'Readers' : 'Aria', chatId: 'Main' };
        const endpoint = '/tavern-helper/display/surface';
        const readView = async (first = 0) => {
            const rendered = kind === 'group' ? await request('/groups/Readers/chats/Main/render', 'POST', {})
                : await request('/chats/Main/render', 'POST', { characterId: 'Aria' });
            expect(rendered.status).toBe(200);
            const { revision, headerPresent, messages } = rendered.body;
            const offset = headerPresent ? 1 : 0;
            return { epoch: randomUUID(), revision, headerPresent,
                nodes: messages.filter(row => typeof row.mes === 'string' && row.index >= first + offset)
                    .map(row => ({ nodeId: randomUUID(), index: row.index, messageId: row.index - offset })) };
        };
        const surface = { view: await readView() };
        const connected = await request(endpoint, 'POST', { selection, ...surface });
        expect(connected.status).toBe(200);
        surface.surfaceId = connected.body.surfaceId;
        return {
            async dialog(action = 'showDialog') {
                const command = (await eventually(() => request(endpoint + '/poll', 'POST', surface), v => v.body.commands?.length === 1, 400)).body.commands[0];
                expect(command.action).toBe(action);
                return { command, reply: result => request(endpoint + '/ack', 'POST', { ...surface, commandId: command.id, ok: true, result: ['showToast', 'togglePanels', 'showChatManager', 'renderPromptManager', 'previewPromptManager', 'setReasoningVisibility'].includes(action) ? result : { closed: true, ...result } }) };
            },
            async next(print) {
                const refresh = (await eventually(() => request(endpoint + '/poll', 'POST', surface), v => v.body.commands?.length === 1, 400)).body.commands[0];
                expect(refresh.action).toBe('refresh');
                if (print) expect(refresh.print).toEqual(print);
                return async (first = 0) => {
                    surface.view = await readView(first);
                    expect((await request(endpoint + '/ack', 'POST', { surfaceId: surface.surfaceId, commandId: refresh.id, ok: true, view: surface.view, result: { refreshed: true } })).status).toBe(200);
                };
            },
        };
    }
    test('native error wrappers notify without blocking on display receipts and retire with their owner', async () => {
        const { logs } = await reloadFixture('character', undefined, `
            eventOn('wrapped-error', async kind => {
                const failure = new TypeError('<b>' + kind + '</b>');
                const wrap = kind === 'public' ? TavernHelper.errorCatched : errorCatched;
                try { await wrap(() => { if (kind === 'public') throw failure; return Promise.reject(failure); })(); }
                catch (caught) { console.info('caught:' + kind + ':' + (caught === failure)); }
            });
        `);
        const display = await connectEditDisplay();
        for (const kind of ['public', 'bound']) {
            expect((await request('/tavern-helper/runtime/events', 'POST', { event: 'wrapped-error', args: [kind] })).body.emitted).toBe(true);
            const toast = await display.dialog('showToast');
            expect(toast.command).toMatchObject({ severity: 'error', format: 'text', title: kind === 'public' ? 'TypeError' : '[TH-script--Slash owner--slash-script] TypeError', text: expect.stringContaining('TypeError: <b>' + kind + '</b>') });
            const messages = await logs();
            expect(messages).toContain('caught:' + kind + ':true');
            expect(messages.some(message => message.includes('<b>' + kind + '</b>'))).toBe(kind === 'bound');
            if (kind === 'bound') expect((await request('/tavern-helper/runtime/stop', 'POST')).status).toBe(200);
            expect((await toast.reply({ shown: true })).status).toBe(kind === 'bound' ? 409 : 200);
        }
    });
    test('native preset Save As requires a display, rejects stale confirmation and saves only after a live reply', async () => {
        const { instanceId, run } = await reloadFixture('character', undefined, `
            const manager = ctx.getPresetManager('openai');
            ctx.registerSlashCommand('save-as', async () => { await manager.savePresetAs(); return manager.getSelectedPresetName(); });
        `);
        const file = path.join(directories.openAI_Settings, 'Saved as.json');
        expect((await run('/save-as')).status).toBe('error');
        const display = await connectEditDisplay();
        for (const mode of ['cancel', 'empty', 'abort', 'stale', 'save']) {
            const commandId = randomUUID();
            expect((await request(slashPath, 'POST', { instanceId, commandId, command: '/save-as' })).body.admitted).toBe(true);
            const prompt = await display.dialog('showInput');
            expect(prompt.command.text).toContain('Preset name:');
            expect(prompt.command.input.rows).toBe(1);
            if (mode === 'stale') fs.writeFileSync(file, '{"temperature":0.6}');
            if (mode === 'abort') await request(slashPath + '/' + commandId + '/cancel', 'POST', { instanceId });
            const reply = await prompt.reply({ value: mode === 'cancel' ? null : mode === 'empty' ? '' : 'Saved as' });
            if (mode !== 'abort') expect(reply.status).toBe(200);
            if (mode === 'save') {
                const toast = await display.dialog('showToast');
                expect(toast.command).toMatchObject({ text: 'Preset saved', severity: 'success' });
                expect((await toast.reply({ shown: true })).status).toBe(200);
            }
            const result = await settled(instanceId, commandId);
            if (mode === 'save') {
                expect(result).toMatchObject({ status: 'done', result: { pipe: 'Saved as' } });
                expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({});
                expect(readSettings(directories).oai_settings.preset_settings_openai).toBe('Saved as');
            } else if (mode === 'stale') {
                expect(result.status).toBe('error');
                expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ temperature: 0.6 });
            } else {
                expect(result.status).toBe(mode === 'abort' ? 'cancelled' : 'done');
                expect(fs.existsSync(file)).toBe(false);
            }
        }
    });

    const renderCommands = `
        ctx.registerSlashCommand('edit-card', async (_, render) => {
            await replaceCharacter('current', { first_messages: ['Welcome {{user}}', 'Second'] }, { render });
            return ctx.chat[0]?.mes ?? '';
        });
        ctx.registerSlashCommand('upsert-card', async () => String(await createOrReplaceCharacter('Aria.png', { first_messages: ['', 'Alternative {{user}}'] }, { render: 'immediate' })));
        ctx.registerSlashCommand('update-card', async () => {
            const patch = await updateCharacterWith('current', () => ({ first_messages: ['Updated {{user}}'] }));
            return patch.first_messages[0];
        });
    `;
    test('native card render publishes before received and waits for the confirmed view before rendered', async () => {
        const { run, logs, file } = await reloadFixture('character', undefined, renderCommands);
        const display = await connectEditDisplay();
        const pending = run('/edit-card immediate');
        const confirm = await display.next();
        expect(JSON.parse(fs.readFileSync(file, 'utf8').trim().split('\n')[1])).toMatchObject({ mes: 'Welcome Reader', swipes: ['Welcome Reader', 'Second'] });
        expect(await logs()).toEqual(['ready', 'received:0:first_message:Welcome Reader']);
        await confirm();
        expect(await pending).toMatchObject({ status: 'done', result: { pipe: 'Welcome Reader' } });
        expect(await logs()).toEqual(['ready', 'received:0:first_message:Welcome Reader', 'rendered:0:first_message']);
    });
    test('native card render uses the first alternate on upsert without creating a second character', async () => {
        const { run, logs } = await reloadFixture('character', [{ chat_metadata: {} }], renderCommands);
        expect(await run('/upsert-card')).toMatchObject({ status: 'done', result: { pipe: 'false' } });
        expect(await logs()).toEqual(['ready', 'received:0:first_message:Alternative Reader', 'rendered:0:first_message']);
    });
    test.each([
        [{ chat_metadata: { tainted: true } }, { mes: 'Modified' }],
        [{ chat_metadata: {} }, { mes: 'User', is_user: true }],
        [{ chat_metadata: {} }, { mes: 'System', is_system: true }],
        [{ chat_metadata: {} }, { mes: 'Greeting' }, { mes: 'Reply' }],
    ].map(rows => [rows]))('native card render preserves ineligible rows %j', async rows => {
        const { run, logs, file } = await reloadFixture('character', rows, renderCommands);
        const bytes = fs.readFileSync(file);
        expect(await run('/edit-card immediate')).toMatchObject({ status: 'done', result: { pipe: rows[1].mes } });
        expect(fs.readFileSync(file)).toEqual(bytes);
        expect(await logs()).toEqual(['ready']);
    });
    test('native card render coalesces replacements and asynchronous updaters into the last greeting', async () => {
        const { run, logs } = await reloadFixture('character', undefined, renderCommands);
        expect(await run('/edit-card debounced')).toMatchObject({ result: { pipe: 'Saved' } });
        expect(await run('/update-card')).toMatchObject({ result: { pipe: 'Updated {{user}}' } });
        expect(await eventually(logs, entries => entries.includes('rendered:0:first_message'), 500)).toEqual(['ready', 'received:0:first_message:Updated Reader', 'rendered:0:first_message']);
    });
    test.each(['replace', 'upsert', 'update', 'immediate', 'none', 'failed', 'aborted'])('native card render respects cross-card debounce and command ownership (%s)', async mode => {
        const { run, file, logs } = await reloadFixture('character', undefined, renderCommands + `
            ctx.registerSlashCommand('edit-other', async (_, mode) => {
                await createCharacter('Bea');
                await replaceCharacter('current', { first_messages: ['Queued'] });
                const patch = { first_messages: ['Other'] };
                if (mode === 'upsert') await createOrReplaceCharacter('Bea', patch);
                else if (mode === 'update') await updateCharacterWith('Bea', () => patch);
                else if (mode === 'aborted') await updateCharacterWith('Bea', () => null);
                else if (mode === 'failed') {
                    try { await updateCharacterWith('Bea', () => null); }
                    catch { return 'caught'; }
                }
                else await replaceCharacter('Bea', patch, { render: mode === 'replace' ? 'debounced' : mode });
                return (await getCharacter('Bea')).first_messages[0];
            });
        `);
        const before = fs.readFileSync(file);
        const result = await run('/edit-other ' + mode);
        if (mode === 'aborted') expect(result.status).toBe('error');
        else if (mode === 'failed') expect(result).toMatchObject({ status: 'done', result: { pipe: 'caught' } });
        else expect(result).toMatchObject({ status: 'done', result: { pipe: 'Other' } });
        if (['replace', 'upsert', 'update', 'aborted'].includes(mode)) {
            await new Promise(resolve => setTimeout(resolve, 1200));
            expect(fs.readFileSync(file)).toEqual(before);
            expect((await logs()).filter(message => /^(received|rendered):/.test(message))).toEqual([]);
        } else {
            const events = await eventually(logs, entries => entries.includes('rendered:0:first_message'), 500);
            expect(events).toContain('received:0:first_message:Queued');
        }
    });
    test.each(['none', 'concurrent edit'])('native card render drops a queued greeting after %s', async reason => {
        const { run, logs, file } = await reloadFixture('character', undefined, renderCommands);
        expect(await run('/update-card')).toMatchObject({ status: 'done' });
        if (reason === 'none') expect(await run('/edit-card none')).toMatchObject({ result: { pipe: 'Saved' } });
        else writeChat(file, [{ chat_metadata: {} }, { mes: 'Changed' }]);
        const bytes = fs.readFileSync(file);
        await new Promise(resolve => setTimeout(resolve, 1200));
        expect(fs.readFileSync(file)).toEqual(bytes);
        expect((await logs()).filter(message => /^(received|rendered):/.test(message))).toEqual([]);
    });
    test('native card render cancellation retains published bytes without confirming display', async () => {
        const { instanceId, logs, file } = await reloadFixture('character', undefined, renderCommands);
        const display = await connectEditDisplay();
        const commandId = randomUUID();
        expect((await request(slashPath, 'POST', { instanceId, commandId, command: '/edit-card immediate' })).body.admitted).toBe(true);
        await display.next();
        await request(`${slashPath}/${commandId}/cancel`, 'POST', { instanceId });
        expect(await settled(instanceId, commandId)).toMatchObject({ status: 'cancelled' });
        expect(fs.readFileSync(file, 'utf8')).toContain('Welcome Reader');
        expect(await logs()).toEqual(['ready', 'received:0:first_message:Welcome Reader']);
    });
    test.each(['/chat-reload', '/reload-direct'])('%s waits for display acknowledgement and cancellation prevents lifecycle delivery', async command => {
        const { logs, instanceId } = await reloadFixture('character');
        const display = await connectEditDisplay();
        for (const cancel of [true, false]) {
            const commandId = randomUUID();
            expect((await request(slashPath, 'POST', { instanceId, commandId, command })).body.admitted).toBe(true);
            const confirm = await display.next();
            expect(await logs()).toEqual(['ready']);
            if (cancel) await request(`${slashPath}/${commandId}/cancel`, 'POST', { instanceId });
            else await confirm();
            expect(await settled(instanceId, commandId)).toMatchObject({ status: cancel ? 'cancelled' : 'done' });
        }
        expect(await logs()).toEqual(['ready', 'changed:Main:Saved', 'received:0:first_message:Saved', 'rendered:0:first_message', 'loaded:0:Aria:Main']);
    });
    test('affected edits only render confirmed rows, with saved insertion IDs and legacy refresh modes', async () => {
        const { run, logs } = await reloadFixture('character', undefined, `
            ctx.registerSlashCommand('edit-view', async () => {
                await createChatMessages([{ role: 'user', message: 'Silent' }], { refresh: 'none' });
                await createChatMessages([{ role: 'user', message: 'One' }, { role: 'assistant', message: 'Two' }], { insert_at: 1 });
                await setChatMessages([{ message_id: -1, message: 'Edit' }, { message_id: 3, data: {} }, { message_id: 0, message: 'Off-page' }]);
                await setChatMessage('Only redraw', 2, { refresh: 'display_current' });
                await setChatMessage('Render too', -2);
                await rotateChatMessages(2, 3, 4);
                await deleteChatMessages([1, 1]);
                return ctx.chat.map(row => row.mes).join(',');
            });
        `);
        const display = await connectEditDisplay();
        const result = run('/edit-view');
        const expected = ['ready'];
        const assistant = id => 'rendered:' + id + ':undefined';
        for (const events of [
            ['sent:1:extension', 'received:2:extension:Two', 'user-rendered:1', assistant(2), 'user-rendered:3'],
            ['user-rendered:3'], [], [assistant(2)], ['user-rendered:2', assistant(3)], ['user-rendered:1', assistant(2)],
        ]) {
            const confirm = await display.next();
            expect(await logs()).toEqual(expected);
            await confirm(1);
            expected.push(...events);
        }
        expect(await result).toMatchObject({ status: 'done', result: { pipe: 'Off-page,Edit,Render too' } });
        expect(await logs()).toEqual(expected);
    });
    test('affected edits reject a competing displayed revision without repeating the saved edit', async () => {
        const { run, logs, file } = await reloadFixture('character', undefined, `
            ctx.registerSlashCommand('edit-stale', async () => { await createChatMessages([{ role: 'user', message: 'Once' }]); return ''; });
        `);
        const display = await connectEditDisplay();
        const result = run('/edit-stale');
        const confirm = await display.next();
        fs.appendFileSync(file, '\n' + JSON.stringify({ mes: 'External', name: 'Aria' }));
        await confirm();
        expect(await result).toMatchObject({ status: 'error', error: { message: expect.stringContaining('differs from the requested revision') } });
        expect(await logs()).toEqual(['ready']);
        expect(fs.readFileSync(file, 'utf8').split('\n').map(JSON.parse).slice(1).map(row => row.mes)).toEqual(['Saved', 'Once', 'External']);
    });
    test.each(['character', 'group'])('source messageFormatting isolates supplied roles, reasoning and saved depth in %s', async kind => {
        const rows = [{ name: 'Aria', mes: 'First' }, { name: 'Aria', mes: 'Note', is_system: true }, { name: 'Aria', mes: 'Last', extra: { type: 'narrator' } }];
        if (kind === 'character') rows.unshift({ chat_metadata: {} });
        const { file, run, logs } = await reloadFixture(kind, rows, `
            ctx.registerSlashCommand('format-preview', async () => JSON.stringify([
                await ctx.messageFormatting('BIAS **{{char}}** raw{{incvar::counter}}', 'Guest', false, false, 0),
                await SillyTavern.messageFormatting('raw', 'Guest', false, true, 2),
                await ctx.messageFormatting('raw', 'Guest', false, false, 2),
                await ctx.messageFormatting('raw', '', false, true, 2, {}, true),
                await ctx.messageFormatting('raw', 'Note', true, false, 1),
                await ctx.messageFormatting('<b id="unsafe">**raw**</b><script>bad()</script>', 'SillyTavern System', true, false, 1),
                await ctx.messageFormatting('raw', 'Guest', false, false, -1),
            ]));
            ctx.registerSlashCommand('unsafe-preview', () => ctx.messageFormatting('test', '', false, false, 0, { ADD_TAGS: ['script'] }));
            ctx.registerSlashCommand('missing-preview', () => ctx.messageFormatting('test', '', false, false, 3));
        `);
        const config = readSettings(directories);
        Object.assign(config.power_user ??= {}, { user_prompt_bias: 'BIAS ', show_user_prompt_bias: false });
        config.extension_settings.regex = [[1, 'user'], [2, 'actor'], [3, 'narrator'], [6, 'thought']].map(([placement, replaceString]) => ({
            placement: [placement], findRegex: '/raw/g', replaceString, markdownOnly: true, trimStrings: [],
            ...(placement === 2 ? { minDepth: 1, maxDepth: 1 } : {}),
        }));
        writeSettings(directories, config);
        const before = fs.readFileSync(file);
        const receipt = await run('/format-preview');
        expect(receipt.status).toBe('done');
        expect(JSON.parse(receipt.result.pipe)).toEqual(['<p><strong>Guest</strong> actor1</p>', '<p>user</p>', '<p>narrator</p>', '<p>thought</p>',
            '<p>actor</p>', '<b>**raw**</b>', '<p>actor</p>']);
        expect((await run('/unsafe-preview')).status).toBe('error');
        expect((await run('/missing-preview')).status).toBe('error');
        expect(fs.readFileSync(file)).toEqual(before);
        expect(await logs()).not.toContain('rendered:0:undefined');
    });

    test('formatAsDisplayedMessage uses greeting macros, bias and sanitized system HTML for saved roles', async () => {
        const { file, run } = await reloadFixture('character', [
            { chat_metadata: {} }, { name: 'Speaker', mes: 'original' }, { name: 'Reader', is_user: true, mes: 'question' },
            { name: 'SillyTavern System', is_system: true, mes: 'notice' },
        ], `
            ctx.registerSlashCommand('format-roles', async () => JSON.stringify([
                await formatAsDisplayedMessage('BIAS **{{char}}**', { message_id: 'last_char' }),
                await formatAsDisplayedMessage('BIAS **{{char}}**', { message_id: 'last_user' }),
                await formatAsDisplayedMessage('<b id="bad">**notice**</b><script>bad()</script>'),
                await formatAsDisplayedMessage('', { message_id: 0 }),
            ]));
        `);
        const config = readSettings(directories);
        Object.assign(config.power_user ??= {}, { user_prompt_bias: 'BIAS ', show_user_prompt_bias: false });
        writeSettings(directories, config);
        const before = fs.readFileSync(file);
        expect(JSON.parse((await run('/format-roles')).result.pipe)).toEqual([
            '<p><strong>Speaker</strong></p>', '<p>BIAS <strong>{{char}}</strong></p>', '<b>**notice**</b>', '',
        ]);
        expect(fs.readFileSync(file)).toEqual(before);
    });

    test('formatAsDisplayedMessage returns native safe HTML to a saved script without a surface or publication', async () => {
        const { file, run, logs } = await reloadFixture('character', undefined, `
            ctx.registerSlashCommand('format-row', async () => await TavernHelper.formatAsDisplayedMessage(
                '**Preview** <script>untrusted()</script><img src="https://private.invalid/image">', { message_id: -1 }));
        `);
        const before = fs.readFileSync(file);
        const receipt = await run('/format-row');
        expect(receipt).toMatchObject({ status: 'done', result: { pipe: expect.stringContaining('<strong>Preview</strong>') } });
        expect(receipt.result.pipe).not.toMatch(/script|untrusted|private\.invalid|<img/);
        expect(fs.readFileSync(file)).toEqual(before);
        expect(await logs()).toEqual(['ready']);
    });
    test.each(['sys', 'comment', 'send', 'sendas'])('manual /%s awaits only its mounted row before continuing the pipeline', async command => {
        const kind = command === 'sendas' || command === 'sys' ? 'group' : 'character';
        const { logs, run } = await reloadFixture(kind, kind === 'group' ? [{ mes: 'Saved' }] : undefined, `
            ctx.registerSlashCommand('after-render', () => { console.info('continued'); return 'finished'; });
        `);
        const display = await connectEditDisplay(kind);
        const pending = run(`/${command} Answer | /after-render`);
        const confirm = await display.next();
        const events = ['ready', command === 'sendas' ? 'received:1:command:Answer' : 'sent:1:undefined'];
        expect(await logs()).toEqual(events);
        await confirm();
        expect(await pending).toMatchObject({ status: 'done', result: { pipe: 'finished' } });
        events.push(command === 'sendas' ? 'rendered:1:command' : 'user-rendered:1', 'continued');
        expect(await logs()).toEqual(events);
        const insert = run(`/${command} at=0 Off-page`);
        await (await display.next())(1);
        expect(await insert).toMatchObject({ status: 'done' });
        expect(await logs()).toEqual([...events, command === 'sendas' ? 'received:0:command:Off-page' : 'sent:0:undefined']);
    });
    test('manual redraw rejects a competing revision and does not replay the saved row', async () => {
        const { logs, run, file } = await reloadFixture('character');
        const display = await connectEditDisplay();
        const pending = run('/sys Saved once | /sys Forbidden');
        const confirm = await display.next();
        fs.appendFileSync(file, '\n' + JSON.stringify({ mes: 'External' }));
        await confirm();
        expect(await pending).toMatchObject({ status: 'error' });
        expect(await logs()).toEqual(['ready', 'sent:1:undefined']);
        expect(fs.readFileSync(file, 'utf8').split('\n').map(JSON.parse).slice(1).map(row => row.mes)).toEqual(['Saved', 'Saved once', 'External']);
    });
    const deletionScript = `
        on('MESSAGE_DELETED', count => console.info('deleted:' + count));
        on('MESSAGE_SWIPE_DELETED', e => console.info('removed:' + [e.messageId, e.swipeId, e.newSwipeId].join(':')));
        on('MESSAGE_SWIPED', id => console.info('selected:' + id));
        ctx.registerSlashCommand('remove-last', async () => { await SillyTavern.deleteLastMessage(); return 'done'; });
        ctx.registerSlashCommand('remove-row', async () => { await ctx.deleteMessage(1); return 'done'; });
        ctx.registerSlashCommand('ask-row', async () => { await ctx.deleteMessage(1, null, true, false); return 'done'; });
        ctx.registerSlashCommand('ask-swipe', async () => { await SillyTavern.deleteMessage(0, 0, true); return 'done'; });
        ctx.registerSlashCommand('invalid-swipe', async () => { await ctx.deleteMessage(0, 99); return 'done'; });
    `;
    const toolRow = { mes: 'Tool', is_system: true, extra: { tool_invocations: [] } };
    test('direct source deletion distinguishes last-only from tool cleanup in an offline group', async () => {
        const { file, logs, run } = await reloadFixture('group', [toolRow, { mes: 'Assistant' }, toolRow, { mes: 'Last' }], deletionScript);
        const rows = () => fs.readFileSync(file, 'utf8').split('\n').map(JSON.parse);
        expect(await run('/remove-last')).toMatchObject({ status: 'done', result: { pipe: 'done' } });
        expect(rows()).toEqual([toolRow, { mes: 'Assistant' }, toolRow]);
        expect(await run('/remove-row')).toMatchObject({ status: 'done' });
        expect(rows()).toEqual([{ chat_metadata: { tainted: true } }, toolRow]);
        expect(await run('/remove-last')).toMatchObject({ status: 'done' });
        expect(await run('/remove-last')).toMatchObject({ status: 'error' });
        expect(await logs()).toEqual(['ready', 'deleted:3', 'deleted:1', 'deleted:0']);
    });
    test('direct source deletion requires confirmation, retains tool rows when requested and skips unmounted rows', async () => {
        const { file, run, logs } = await reloadFixture('character', [{ chat_metadata: { opaque: 1 } }, toolRow, { mes: 'Assistant' }, { mes: 'End' }], deletionScript);
        const initial = fs.readFileSync(file);
        expect(await run('/ask-row')).toMatchObject({ status: 'error' });
        const display = await connectEditDisplay();
        const cancelled = run('/ask-row');
        expect((await (await display.dialog()).reply({ choice: 0 })).status).toBe(200);
        expect(await cancelled).toMatchObject({ status: 'done' });
        expect(fs.readFileSync(file)).toEqual(initial);
        const pending = run('/ask-row');
        expect((await (await display.dialog()).reply({ choice: 1 })).status).toBe(200);
        const confirm = await display.next();
        expect(await logs()).toEqual(['ready']);
        await confirm(2);
        expect(await pending).toMatchObject({ status: 'done' });
        expect(await run('/remove-row')).toMatchObject({ status: 'done' });
        expect(fs.readFileSync(file, 'utf8').split('\n').map(JSON.parse)).toEqual([{ chat_metadata: { opaque: 1, tainted: true } }, toolRow, { mes: 'End' }]);
        expect(await logs()).toEqual(['ready', 'deleted:2']);
    });
    test.each([[0, false], [0, true], [1, false], [2, false]])('direct source deletion handles non-final row swipe choice %s without touching later rows (legacy=%s)', async (choice, legacy) => {
        const variables = [{ n: 1 }, { n: 2 }];
        const row = { mes: 'One', swipes: ['One', 'Two'], swipe_id: 0, variables: legacy ? { ...variables } : variables };
        const { file, run, logs } = await reloadFixture('group', [row, { mes: 'Later' }], deletionScript);
        const display = await connectEditDisplay('group');
        const initial = fs.readFileSync(file);
        expect(await run('/invalid-swipe')).toMatchObject({ status: 'error' });
        const pending = run('/ask-swipe');
        const { command, reply } = await display.dialog('showButtons');
        expect(command.buttons.labels.map(item => item.text)).toEqual(['Delete Swipe', 'Delete Message', 'Cancel']);
        expect((await reply({ selection: [choice] })).status).toBe(200);
        if (choice !== 2) {
            const confirm = await display.next();
            expect(await logs()).toEqual(choice === 0 ? ['ready', 'removed:0:0:0'] : ['ready']);
            await confirm();
        }
        expect(await pending).toMatchObject({ status: 'done' });
        const rows = fs.readFileSync(file, 'utf8').split('\n').map(JSON.parse);
        expect(rows.at(-1)).toEqual({ mes: 'Later' });
        if (choice === 0) {
            expect(rows[1]).toMatchObject({ mes: 'Two', swipes: ['Two'] });
            expect(rows[1].variables).toEqual(legacy ? { 0: { n: 2 } } : [{ n: 2 }]);
            expect(await logs()).toEqual(['ready', 'removed:0:0:0', 'selected:0']);
        } else if (choice === 1) {
            expect(rows).toEqual([{ chat_metadata: { tainted: true } }, { mes: 'Later' }]);
            expect(await logs()).toEqual(['ready', 'deleted:1']);
        } else {
            expect(fs.readFileSync(file)).toEqual(initial);
            expect(await logs()).toEqual(['ready']);
        }
    });
    test.each(['http', 'source'])('direct source deletion revokes pending approval on %s cancellation without disposing the display', async mode => {
        const { run, file, instanceId, logs } = await reloadFixture('character', [{ chat_metadata: {} }, { mes: 'A' }, { mes: 'B' }], deletionScript + `
            const controller = new ctx.SlashCommandAbortController();
            eventOn('cancel-remove', () => controller.abort('Do not delete', true));
            ctx.registerSlashCommand('cancel-test', async () => {
                const result = await ctx.executeSlashCommandsWithOptions('/ask-row', { abortController: controller });
                return result.isAborted ? 'aborted' : 'completed';
            });
        `);
        const display = await connectEditDisplay(), before = fs.readFileSync(file);
        const commandId = randomUUID();
        expect((await request(slashPath, 'POST', { instanceId, commandId, command: mode === 'http' ? '/ask-row' : '/cancel-test' })).status).toBe(202);
        const { reply } = await display.dialog();
        if (mode === 'http') await request(`${slashPath}/${commandId}/cancel`, 'POST', { instanceId });
        else await request('/tavern-helper/runtime/events', 'POST', { event: 'cancel-remove' });
        expect(await settled(instanceId, commandId)).toMatchObject(mode === 'http' ? { status: 'cancelled' } : { status: 'done', result: { pipe: 'aborted' } });
        expect((await reply({ choice: 1 })).status).toBe(409);
        expect(fs.readFileSync(file)).toEqual(before);
        expect(await logs()).toEqual(['ready']);
        const retry = run('/ask-row');
        expect((await (await display.dialog()).reply({ choice: 1 })).status).toBe(200);
        await (await display.next())();
        expect(await retry).toMatchObject({ status: 'done' });
        expect(await logs()).toEqual(['ready', 'deleted:1']);
    });
    test.each(['owner', 'transcript'])('direct source deletion refuses stale confirmation after %s changes', async change => {
        const { instanceId, file } = await reloadFixture('character', [{ chat_metadata: {} }, toolRow, { mes: 'Assistant' }], deletionScript);
        const display = await connectEditDisplay();
        const input = { instanceId, commandId: randomUUID(), command: '/ask-row' };
        expect((await request(slashPath, 'POST', input)).body.admitted).toBe(true);
        const { reply } = await display.dialog();
        if (change === 'owner') expect((await request('/tavern-helper/runtime/stop', 'POST')).status).toBe(200);
        else fs.appendFileSync(file, '\n' + JSON.stringify({ mes: 'External' }));
        const before = fs.readFileSync(file);
        const ack = await reply({ choice: 1 });
        if (change === 'transcript') {
            expect(ack.status).toBe(409);
            expect(await settled(instanceId, input.commandId)).toMatchObject({ status: 'error' });
            expect(fs.readFileSync(file)).toEqual(before);
            const restored = before.subarray(0, before.length - Buffer.byteLength('\n' + JSON.stringify({ mes: 'External' })));
            fs.writeFileSync(file, restored);
            expect((await reply({ choice: 1 })).status).toBe(409);
            expect(fs.readFileSync(file)).toEqual(restored);
            return;
        } else expect([404, 409]).toContain(ack.status);
        expect(fs.readFileSync(file)).toEqual(before);
    });
    test('hide, unhide and reasoning-set each redraw a headerless group before the pipeline continues without extra events', async () => {
        const { run, logs, file } = await reloadFixture('group', [{ name: 'Aria', mes: 'One' }, { name: 'Bob', mes: 'Two' }], `
            ctx.registerSlashCommand('after-view', () => { console.info('finished'); return 'done'; });
        `);
        const display = await connectEditDisplay('group');
        const pending = run('/hide name=Bob 0-1 | /set-reasoning at=0 Note | /unhide 1 | /after-view');
        for (const [hidden, reasoning] of [[true, undefined], [true, 'Note'], [false, 'Note']]) {
            const confirm = await display.next();
            const [first, second] = fs.readFileSync(file, 'utf8').split('\n').map(JSON.parse);
            expect(first.is_system).toBeUndefined();
            expect(first.extra?.reasoning).toBe(reasoning);
            expect(second.is_system).toBe(hidden);
            expect(await logs()).toEqual(['ready']);
            await confirm();
        }
        expect(await pending).toMatchObject({ status: 'done', result: { pipe: 'done' } });
        expect(await logs()).toEqual(['ready', 'finished']);
    });
    const cutListeners = `
        on('MESSAGE_DELETED', count => console.info('deleted:' + count + ':' + ctx.chat.map(row => row.mes).join(',')));
    `;
    test.each(['/cut 2-3', '/delete 2'])('%s waits for each saved deletion before emitting and deleting again', async command => {
        const { run, logs } = await reloadFixture('group', [{ mes: 'Keep' }, { is_system: true, mes: 'Tool', extra: { tool_invocations: [] } }, { mes: 'Reply' }, { mes: 'End' }], cutListeners);
        const display = await connectEditDisplay('group');
        const pending = run(command);
        const first = await display.next();
        expect(await logs()).toEqual(['ready']);
        await first();
        const second = await display.next();
        expect(await logs()).toEqual(['ready', 'deleted:2:Keep,End']);
        await second();
        expect(await pending).toMatchObject({ status: 'done', result: { pipe: 'Reply\nEnd\n' } });
        expect(await logs()).toEqual(['ready', 'deleted:2:Keep,End', 'deleted:1:Keep']);
    });
    test.each(['cancel', 'edit'])('cut retains only the published deletion on %s during redraw', async mode => {
        const { file, instanceId, logs } = await reloadFixture('character', [{ chat_metadata: {} }, { mes: 'First' }, { mes: 'Second' }], cutListeners);
        const display = await connectEditDisplay();
        const input = { instanceId, commandId: randomUUID(), command: '/del 2' };
        expect((await request(slashPath, 'POST', input)).body.admitted).toBe(true);
        const confirm = await display.next();
        if (mode === 'cancel') await request(slashPath + '/' + input.commandId + '/cancel', 'POST', { instanceId });
        else {
            fs.appendFileSync(file, '\n' + JSON.stringify({ mes: 'External' }));
            await confirm();
        }
        expect(await settled(instanceId, input.commandId)).toMatchObject({ status: mode === 'cancel' ? 'cancelled' : 'error' });
        expect((await request(slashPath, 'POST', input)).body.admitted).toBe(false);
        expect(await logs()).toEqual(['ready']);
        expect(fs.readFileSync(file, 'utf8').split('\n').map(JSON.parse).slice(1).map(row => row.mes)).toEqual(mode === 'cancel' ? ['Second'] : ['Second', 'External']);
    });
    test('persona-sync reloads even with no matching user rows', async () => {
        const { run, logs } = await reloadFixture('character');
        const display = await connectEditDisplay();
        const pending = run('/persona-sync from=Missing');
        const confirm = await display.next();
        expect(await logs()).toEqual(['ready']);
        await confirm();
        expect(await pending).toMatchObject({ status: 'done' });
        expect(await logs()).toEqual(['ready', 'changed:Main:Saved', 'received:0:first_message:Saved', 'rendered:0:first_message', 'loaded:0:Aria:Main']);
    });
    const editListeners = `
        on('MESSAGE_EDITED', id => console.info('edited:' + id));
        on('MESSAGE_UPDATED', id => console.info('updated:' + id));
    `;
    test.each(['character', 'group'])('message-name and message-role await %s redraw even with an unmounted row', async kind => {
        const { run, logs } = await reloadFixture(kind, kind === 'group' ? [{ name: 'Aria', mes: 'Saved' }] : undefined, editListeners);
        const display = await connectEditDisplay(kind);
        const expected = ['ready'];
        for (const [command, value] of [['message-name', 'Reader'], ['message-role', 'user']]) {
            const pending = run('/' + command + ' ' + value);
            const confirm = await display.next();
            expected.push('edited:0');
            expect(await logs()).toEqual(expected);
            await confirm(command === 'message-role' ? 1 : 0);
            expect(await pending).toMatchObject({ status: 'done', result: { pipe: value } });
            expect(await run('/' + command)).toMatchObject({ status: 'done', result: { pipe: value } });
            expected.push('updated:0');
            expect(await logs()).toEqual(expected);
        }
    });
    test('message-role skips message_updated when the display confirms a competing revision', async () => {
        const { file, run, logs } = await reloadFixture('character', undefined, editListeners);
        const display = await connectEditDisplay();
        const pending = run('/message-role user');
        const confirm = await display.next();
        fs.appendFileSync(file, '\n' + JSON.stringify({ mes: 'External' }));
        await confirm();
        expect(await pending).toMatchObject({ status: 'error', error: { message: expect.stringContaining('differs from the requested revision') } });
        expect(await logs()).toEqual(['ready', 'edited:0']);
        expect(fs.readFileSync(file, 'utf8').split('\n').map(JSON.parse).slice(1)).toEqual([
            expect.objectContaining({ is_user: true, mes: 'Saved' }), { mes: 'External' },
        ]);
    });
    test.each(['character', 'group'])('delname reloads the selected %s once after matching and not for a miss', async kind => {
        const group = kind === 'group';
        const { file, run, logs } = await reloadFixture(kind, group ? [{ name: 'Aria', mes: 'Saved' }, { name: 'Bob', mes: 'Other' }] : undefined);
        const display = await connectEditDisplay(kind);
        const before = fs.readFileSync(file);
        expect(await run('/delname Missing')).toMatchObject({ status: 'done', result: { pipe: '' } });
        expect(fs.readFileSync(file)).toEqual(before);
        const pending = run('/cancel Aria');
        const confirm = await display.next();
        expect(await logs()).toEqual(['ready']);
        await confirm();
        expect(await pending).toMatchObject({ status: 'done', result: { pipe: '' } });
        expect(await logs()).toEqual(group ? ['ready', 'changed:Main:Other'] : [
            'ready', 'changed:Main:Hello Reader', 'created', 'received:0:first_message:Hello Reader', 'rendered:0:first_message', 'loaded:0:Aria:Main',
        ]);
    });
    test('delname cancellation during redraw keeps deletion and suppresses reload events', async () => {
        const { file, logs, instanceId } = await reloadFixture('group', [{ name: 'Aria', mes: 'Saved' }, { name: 'Bob', mes: 'Other' }]);
        const display = await connectEditDisplay('group');
        const input = { instanceId, commandId: randomUUID(), command: '/delname Aria' };
        expect((await request(slashPath, 'POST', input)).body.admitted).toBe(true);
        await display.next();
        await request(slashPath + '/' + input.commandId + '/cancel', 'POST', { instanceId });
        expect(await settled(instanceId, input.commandId)).toMatchObject({ status: 'cancelled' });
        expect((await request(slashPath, 'POST', input)).body.admitted).toBe(false);
        expect(await logs()).toEqual(['ready']);
        expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ name: 'Bob', mes: 'Other' });
    });
    const directSwipeCommands = `
        const swipe = ctx.swipe;
        const state = () => swipe.state() + ':' + swipe.isAllowed();
        let retained;
        on('MESSAGE_SWIPED', async id => {
            console.info('selected:' + id + ':' + ctx.chat[id].mes + ':' + state());
            await SillyTavern.swipe.left();
        });
        ctx.registerSlashCommand('branch-state', state);
        ctx.registerSlashCommand('branch', async (_, mode) => {
            if (mode === 'hold') retained = ctx.chat[0];
            else if (mode === 'held') await swipe.right(null, { message: retained, source: 'swipe_picker' });
            else if (mode === 'pick') {
                ctx.chat[0].mes = 'Edited';
                ctx.chat[0].extra = { edited: true };
                ctx.saveChatDebounced();
                await SillyTavern.swipe.to(null, 'right', { source: 'swipe_picker', forceMesId: 0, forceSwipeId: 2 });
            } else if (mode === 'repeat') await swipe.left(null, { source: 'keyboard', repeated: true });
            else if (mode === 'conflict') {
                ctx.chatMetadata.unrelated = true;
                await swipe.right();
            } else if (mode === 'first') await swipe.right(null, { message: ctx.chat[0] });
            else if (mode === 'left') await swipe.left(null, { message: ctx.chat.at(-1) });
            else await swipe.right();
            return state();
        });
    `;
    const branchRow = { name: 'Aria', mes: 'One', swipes: ['One', 'Two', 'Three'], swipe_id: 0, variables: [{ a: 1 }, {}, { a: 3 }] };
    test.each(['character', 'group'])('direct swipe picker publishes only the requested %s row before display and rejects reentry', async kind => {
        const header = kind === 'character' ? [{ chat_metadata: { keep: 1 } }] : [];
        const { file, logs, run } = await reloadFixture(kind, [...header, branchRow], directSwipeCommands);
        const suffix = '\r\n{ "mes": "Later", "opaque": [1] }\r\n';
        fs.appendFileSync(file, suffix);
        const display = await connectEditDisplay(kind);
        const initial = fs.readFileSync(file);
        expect((await run('/branch first')).result.pipe).toBe('none:true');
        expect(fs.readFileSync(file)).toEqual(initial);
        const pending = run('/branch pick');
        const confirm = await display.next();
        const raw = fs.readFileSync(file, 'utf8');
        expect(raw.endsWith(suffix)).toBe(true);
        const rows = raw.trim().split('\n').map(JSON.parse);
        expect(rows.slice(0, -2)).toEqual(header);
        expect(rows.at(-2)).toMatchObject({ mes: 'Three', swipe_id: 2, swipes: ['Edited', 'Two', 'Three'], variables: branchRow.variables,
            swipe_info: [{ extra: { edited: true } }, { extra: {} }, { extra: {} }] });
        expect(await logs()).toEqual(['ready']);
        await confirm(1);
        expect(await pending).toMatchObject({ status: 'done', result: { pipe: 'none:true' } });
        expect(await logs()).toEqual(['ready', 'selected:0:Three:swiping:false']);
        expect((await run('/branch hold | /branch held')).status).toBe('done');
        expect(fs.readFileSync(file, 'utf8')).toBe(raw);
    });
    test('direct swipe respects keyboard edges, draft identity, settings and generation, and releases state on failure', async () => {
        const { file, logs, run } = await reloadFixture('character', [{ chat_metadata: { tainted: true } }, branchRow], directSwipeCommands);
        const initial = fs.readFileSync(file);
        expect((await run('/branch repeat | /branch hold')).result.pipe).toBe('none:true');
        expect(fs.readFileSync(file)).toEqual(initial);
        fs.appendFileSync(file, '\n');
        const newer = fs.readFileSync(file);
        expect((await run('/branch held')).status).toBe('done');
        writeSettings(directories, { ...readSettings(directories), swipes: false });
        expect((await run('/branch right')).result.pipe).toBe('none:false');
        writeSettings(directories, { ...readSettings(directories), swipes: true });
        const { record } = createGeneration({ handle: 'slash-owner', directories, characterId: 'Aria', chatId: 'Main', type: 'normal', clientRequestId: randomUUID() });
        try { expect((await run('/branch right')).result.pipe).toBe('none:false'); }
        finally { fail(record, 'validation', 'Fixture finished before dispatch.'); }
        expect(fs.readFileSync(file)).toEqual(newer);
        expect((await run('/branch left')).result.pipe).toBe('none:true');
        const selected = fs.readFileSync(file);
        expect(JSON.parse(selected.toString().trim().split('\n')[1])).toMatchObject({ mes: 'Three', swipe_id: 2 });
        expect((await run('/branch right')).status).toBe('error');
        expect((await run('/branch-state')).result.pipe).toBe('none:true');
        expect((await run('/branch conflict')).status).toBe('error');
        expect(fs.readFileSync(file)).toEqual(selected);
        expect(await logs()).toEqual(['ready', 'selected:0:Three:swiping:false']);
    });
    test('direct swipe shares the Slash navigation lock and releases it after cancellation without replay', async () => {
        const { file, instanceId, logs, run } = await reloadFixture('character', [{ chat_metadata: {} }, branchRow], directSwipeCommands);
        const display = await connectEditDisplay();
        const input = { instanceId, commandId: randomUUID(), command: '/branch right' };
        expect((await request(slashPath, 'POST', input)).body.admitted).toBe(true);
        await display.next();
        expect((await run('/swipe await=true | /branch-state')).result.pipe).toBe('swiping:false');
        await request(`${slashPath}/${input.commandId}/cancel`, 'POST', { instanceId });
        expect(await settled(instanceId, input.commandId)).toMatchObject({ status: 'cancelled' });
        expect((await request(slashPath, 'POST', input)).body.admitted).toBe(false);
        expect((await run('/branch-state')).result.pipe).toBe('none:true');
        expect(await logs()).toEqual(['ready']);
        expect(JSON.parse(fs.readFileSync(file, 'utf8').split('\n')[1])).toMatchObject({ mes: 'Two', swipe_id: 1 });
    });
    const swipeHooks = `
        eventOn('message_swipe_deleted', data => console.info('deleted:' + data.messageId + ':' + data.swipeId + ':' + data.newSwipeId));
        eventOn('message_swiped', id => console.info('selected:' + id + ':' + ctx.chat[id].mes));
    `;
    test.each(['character', 'group'])('saved slash swipes refresh counters and await one %s view before selection events', async kind => {
        const row = { name: 'Aria', original_avatar: 'Aria.png', mes: 'One', swipe_id: 0, swipes: ['One', 'Two'] };
        const { logs, run } = await reloadFixture(kind, kind === 'group' ? [row] : [{ chat_metadata: {} }, row], swipeHooks);
        const display = await connectEditDisplay(kind);
        const expected = ['ready'];
        for (const [command, deletion, selection] of [
            ['/swipeadd Three'],
            ['/swipedel 2', 'deleted:0:1:0'],
            ['/addswipe switch=true Four', null, 'selected:0:Four'],
            ['/swipe await=true direction=left', null, 'selected:0:Three'],
            ['/delswipe', 'deleted:0:1:1', 'selected:0:Four'],
        ]) {
            const pending = run(command);
            const confirm = await display.next();
            if (deletion) expected.push(deletion);
            expect(await logs()).toEqual(expected);
            await confirm();
            expect(await pending).toMatchObject({ status: 'done' });
            if (selection) expected.push(selection);
            expect(await logs()).toEqual(expected);
        }
    });
    test.each(['cancel', 'competing edit'])('saved slash swipes never replay or deliver stale selection after %s during refresh', async mode => {
        const { instanceId, logs, file } = await reloadFixture('character', undefined, swipeHooks);
        const display = await connectEditDisplay();
        const input = { instanceId, commandId: randomUUID(), command: '/addswipe switch=true SavedOnce | /send Forbidden' };
        expect((await request(slashPath, 'POST', input)).body.admitted).toBe(true);
        const confirm = await display.next();
        if (mode === 'cancel') await request(`${slashPath}/${input.commandId}/cancel`, 'POST', { instanceId });
        else {
            fs.appendFileSync(file, '\n' + JSON.stringify({ mes: 'External' }));
            await confirm();
        }
        expect(await settled(instanceId, input.commandId)).toMatchObject({ status: mode === 'cancel' ? 'cancelled' : 'error' });
        expect((await request(slashPath, 'POST', input)).body.admitted).toBe(false);
        expect(await logs()).toEqual(['ready']);
        const rows = fs.readFileSync(file, 'utf8').split('\n').map(JSON.parse).slice(1);
        expect(rows[0].swipes).toEqual(['Saved', 'SavedOnce']);
        expect(rows.map(row => row.mes)).toEqual(mode === 'cancel' ? ['SavedOnce'] : ['SavedOnce', 'External']);
    });
    test('debounced regex redraw notifies only confirmed rows before chat change', async () => {
        const { file, logs, run } = await reloadFixture('group', [{ mes: 'Off-page' }, { mes: 'User', is_user: true }, { mes: 'Reply' }], `
            ctx.registerSlashCommand('update-display-rule', async () => {
                await replaceTavernRegexes([], { type: 'global' });
                await updateTavernRegexesWith(() => [{ id: 'reply', script_name: 'Reply', enabled: true,
                    find_regex: 'Reply', replace_string: 'Rendered', source: { ai_output: true }, destination: { display: true } }], { type: 'global' });
                return 'saved';
            });
        `);
        const before = fs.readFileSync(file);
        const display = await connectEditDisplay('group');
        expect(await run('/update-display-rule')).toMatchObject({ status: 'done', result: { pipe: 'saved' } });
        const confirm = await display.next();
        expect(await logs()).toEqual(['ready']);
        await confirm(1);
        expect(await eventually(logs, entries => entries.some(text => text.startsWith('changed:'))))
            .toEqual(['ready', 'user-rendered:1', 'rendered:2:undefined', 'changed:Main:Off-page,User,Reply']);
        expect(fs.readFileSync(file)).toEqual(before);
    });
    test.each(['character', 'group'])('printMessages confirms the saved %s page without changing the draft, transcript or lifecycle', async kind => {
        const rows = [{ mes: 'One' }, { mes: 'Two' }];
        if (kind === 'character') rows.unshift({ chat_metadata: {} });
        const { run, file, logs } = await reloadFixture(kind, rows, `
            ctx.registerSlashCommand('print-current', async () => {
                ctx.chat[0].mes = 'Unpublished';
                await SillyTavern.printMessages();
                return ctx.chat[0].mes;
            });
            ctx.registerSlashCommand('scroll-current', async () => typeof await ctx.scrollChatToBottom());
        `);
        const before = fs.readFileSync(file);
        expect(await run('/print-current')).toMatchObject({ status: 'error' });
        expect(await run('/scroll-current')).toMatchObject({ status: 'error' });
        const settings = readSettings(directories);
        settings.power_user = { ...settings.power_user, auto_scroll_chat_to_bottom: false, chat_truncation: 1 };
        writeSettings(directories, settings);
        expect(await run('/scroll-current')).toMatchObject({ result: { pipe: 'undefined' } });
        const display = await connectEditDisplay(kind);
        const done = run('/print-current');
        await (await display.next({ limit: 1, scroll: 'none' }))(1);
        expect(await done).toMatchObject({ status: 'done', result: { pipe: 'Unpublished' } });
        expect(await logs()).toEqual(['ready']);
        expect(fs.readFileSync(file)).toEqual(before);
    });
    test('cancelled Slash continuations cannot format, redraw or publish delayed Helper edits', async () => {
        const { file, instanceId, logs } = await reloadFixture('character', [{ chat_metadata: {} }, { mes: 'First' }, { mes: 'Last' }], `
            ctx.registerSlashCommand('delayed-row', async () => {
                const resume = new Promise(resolve => eventOnce('release-row', resolve));
                console.info('paused');
                await resume;
                const calls = [
                    () => formatAsDisplayedMessage('late'), () => ctx.messageFormatting('late', 'Aria', false, false, 0),
                    () => refreshOneMessage(0), () => setChatMessages([{ message_id: 0, message: 'Bulk' }]),
                    () => setChatMessage('Legacy', 0), () => createChatMessages([{ role: 'user', message: 'New' }]),
                    () => rotateChatMessages(0, 1, 2), () => deleteChatMessages([0]),
                ];
                for (const call of calls) {
                    try { await call(); console.info('unexpected success'); } catch { /* cancelled */ }
                }
                console.info('released');
                return '';
            });
        `);
        const before = fs.readFileSync(file), commandId = randomUUID();
        expect((await request(slashPath, 'POST', { instanceId, commandId, command: '/delayed-row' })).body.admitted).toBe(true);
        await eventually(logs, lines => lines.includes('paused'));
        expect((await request(slashPath + '/' + commandId + '/cancel', 'POST', { instanceId })).status).toBe(200);
        expect(await settled(instanceId, commandId)).toMatchObject({ status: 'cancelled' });
        await request('/tavern-helper/runtime/events', 'POST', { event: 'release-row' });
        await eventually(logs, lines => lines.includes('released'));
        expect(await logs()).toEqual(['ready', 'paused', 'released']);
        expect(fs.readFileSync(file)).toEqual(before);
    });

    test.each(['character', 'group'])('refreshOneMessage awaits a confirmed %s view without writing or emitting for other rows', async kind => {
        const rows = [{ mes: 'First', name: 'Aria' }, { mes: 'Second', name: 'Reader', is_user: true }];
        if (kind === 'character') rows.unshift({ chat_metadata: {} });
        const { file, logs, run } = await reloadFixture(kind, rows, `
            ctx.registerSlashCommand('redraw', async (_, value) => {
                await TavernHelper.refreshOneMessage(Number(value));
                return 'confirmed';
            });
            ctx.registerSlashCommand('dom-redraw', async () => { await refreshOneMessage(0, { length: 1 }); return ''; });
        `);
        const before = fs.readFileSync(file);
        expect(await run('/redraw 0')).toMatchObject({ status: 'error', error: { message: expect.stringContaining('without a renderer') } });
        const display = await connectEditDisplay(kind);
        for (const command of ['/dom-redraw', '/redraw -1', '/redraw 0.5', '/redraw 2']) {
            expect(await run(command)).toMatchObject({ status: 'error' });
        }
        const expected = ['ready'];
        for (const [id, first, event] of [[0, 1, null], [1, 0, 'user-rendered:1'], [0, 0, 'rendered:0:undefined']]) {
            const result = run('/redraw ' + id);
            const confirm = await display.next();
            expect(await logs()).toEqual(expected);
            await confirm(first);
            expect(await result).toMatchObject({ status: 'done', result: { pipe: 'confirmed' } });
            if (event) expected.push(event);
            expect(await logs()).toEqual(expected);
        }
        expect(fs.readFileSync(file)).toEqual(before);
    });
    test('affected edits in a detached headerless group notify creation without inventing rendered rows', async () => {
        const { run, logs, file } = await reloadFixture('group', [{ mes: 'Tail' }], `
            ctx.registerSlashCommand('edit-detached', async () => {
                await createChatMessages([{ role: 'user', message: 'Silent' }], { refresh: 'none' });
                await createChatMessages([{ role: 'assistant', name: 'Aria', message: 'First' }], { insert_before: 0 });
                return ctx.chat.map(row => row.mes).join(',');
            });
        `);
        expect(await run('/edit-detached')).toMatchObject({ status: 'done', result: { pipe: 'First,Tail,Silent' } });
        expect(await logs()).toEqual(['ready', 'received:0:extension:First']);
        expect(JSON.parse(fs.readFileSync(file, 'utf8').split('\n')[0])).toMatchObject({ mes: 'First' });
    });
    test.each(['character', 'group'])('checkpoint-go and checkpoint-exit switch the live %s runtime without restarting or replaying', async kind => {
        const configuration = settings();
        configuration.username = 'Reader';
        configuration.extension_settings.tavern_helper.script.scripts = [
            { ...script, content: `
                const ctx = SillyTavern.getContext();
                const direct = window.SillyTavern;
                ctx.eventSource.on(ctx.eventTypes.CHAT_CHANGED, id => console.info('opened:' + JSON.stringify({
                    id, chat: ctx.chatId, group: ctx.groupId, character: ctx.characterId, user: ctx.name1, speaker: ctx.name2,
                    direct: direct.chatId, message: direct.chat[0].mes, parent: direct.chatMetadata.main_chat,
                })));
                console.info('ready');
            ` },
            { ...script, id: 'observer', name: 'Observer', content: `eventOn(tavern_events.CHAT_CHANGED, async id => console.info(id + ':' + await triggerSlash('/getchatname'))); console.info('ready');` },
        ];
        writeSettings(directories, configuration);
        const session = { handle: 'slash-owner', directories, settings: configuration, extensionSettings: configuration.extension_settings, userName: 'Reader', characterAvatar: '' };
        const selected = kind === 'group' ? { groupId: 'Readers', chatId: 'Main' } : { characterId: 'Aria', chatId: 'Main' };
        if (kind === 'group') {
            saveGroup(session, { groupId: 'Readers', group: { name: 'Readers', members: [], chats: ['Main'], chat_id: 'Main' } });
            writeChat(path.join(directories.groupChats, 'Main.jsonl'), [{ mes: 'Greeting' }]);
        } else {
            await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria' } });
            createChat(session, 'Aria', 'Main', 'Greeting', 'Aria');
        }
        const { instanceId } = await activate(selected);
        const logs = key => request(`/tavern-helper/runtime/scripts/${encodeURIComponent(key)}/logs`);
        const observer = 'global:global:observer';
        for (const key of [scriptKey, observer]) await eventually(() => logs(key), response => response.body.logs?.some(log => log.message === 'ready'));
        const run = async command => {
            const input = { instanceId, commandId: randomUUID(), command };
            expect((await request(slashPath, 'POST', input)).body.admitted).toBe(true);
            const result = await settled(instanceId, input.commandId);
            expect(result).toMatchObject({ status: 'done' });
            expect((await request(slashPath, 'POST', input)).body.admitted).toBe(false);
            return result.result.pipe;
        };
        expect(await run('/checkpoint-create')).toBe('Main - Checkpoint #1');
        expect(await run('/checkpoint-go mesId=0 99')).toBe('Main - Checkpoint #1');
        expect((await request('/tavern-helper/runtime')).body.selection).toEqual({ ...selected, chatId: 'Main - Checkpoint #1' });
        expect(await run('/checkpoint-parent')).toBe('Main');
        expect(await run('/checkpoint-exit')).toBe('Main');
        expect(await run('/checkpoint-exit')).toBe('');
        expect(await run('/pass 0 | /checkpoint-go | /checkpoint-parent | /checkpoint-exit | /getchatname')).toBe('Main');
        expect((await request('/tavern-helper/runtime')).body.selection).toEqual(selected);
        expect((await logs(observer)).body.logs.map(entry => entry.message).filter(message => message !== 'ready')).toEqual(['Main - Checkpoint #1:Main - Checkpoint #1', 'Main:Main', 'Main - Checkpoint #1:Main - Checkpoint #1', 'Main:Main']);
        const opened = (await logs(scriptKey)).body.logs.map(entry => entry.message).filter(text => text.startsWith('opened:'));
        const identity = kind === 'group' ? { group: 'Readers', speaker: '' } : { character: 0, speaker: 'Aria' };
        expect(opened.map(text => JSON.parse(text.slice(7)))).toEqual(['Main - Checkpoint #1', 'Main', 'Main - Checkpoint #1', 'Main'].map(id => ({
            id, chat: id, user: 'Reader', ...identity, direct: id, message: 'Greeting', ...(id === 'Main' ? {} : { parent: 'Main' }),
        })));
    });
    test('checkpoint-go cannot redirect a suspended Slash pipeline or open a detached group transcript', async () => {
        const session = { handle: 'slash-owner', directories, settings: {}, extensionSettings: {}, userName: 'Reader', characterAvatar: '' };
        const selected = { groupId: 'Readers', chatId: 'Main' };
        saveGroup(session, { groupId: 'Readers', group: { name: 'Readers', members: [], chats: ['Main', 'Child'], chat_id: 'Main' } });
        const file = name => path.join(directories.groupChats, name + '.jsonl');
        writeChat(file('Main'), ['Other', 'Child', '../unsafe'].map(bookmark_link => ({ mes: 'Greeting', extra: { bookmark_link } })));
        writeChat(file('Child'), [{ mes: 'attached' }]);
        writeChat(file('Other'), [{ mes: 'detached' }]);
        const { instanceId } = await activate(selected);
        const input = { instanceId, commandId: 'pending', command: '/getchatname', debug: true };
        await request(slashPath, 'POST', input);
        const paused = await eventually(() => observe(instanceId, input.commandId), response => response.body.debug?.status === 'paused');
        const run = async command => {
            const commandId = randomUUID();
            await request(slashPath, 'POST', { instanceId, commandId, command });
            return settled(instanceId, commandId);
        };
        expect(await run('/checkpoint-go 1')).toMatchObject({ status: 'error' });
        const before = fs.readFileSync(file('Main'));
        expect(await run('/branch-create 1')).toMatchObject({ status: 'error' });
        expect(fs.existsSync(file('Main - Branch #1'))).toBe(false);
        expect(fs.readFileSync(file('Main'))).toEqual(before);
        await request(`${slashPath}/pending/debug`, 'POST', { instanceId, action: 'resume', pauseId: paused.body.debug.pauseId });
        expect(await settled(instanceId, 'pending')).toMatchObject({ status: 'done', result: { pipe: 'Main' } });
        expect(await run('/checkpoint-go')).toMatchObject({ status: 'done', result: { pipe: '' } });
        expect(await run('/checkpoint-go 2')).toMatchObject({ status: 'error' });
        expect(await run('/checkpoint-go invalid')).toMatchObject({ status: 'done', result: { pipe: '' } });
        fs.appendFileSync(file('Child'), '\n{');
        expect(await run('/checkpoint-go 1')).toMatchObject({ status: 'error' });
        expect((await request('/tavern-helper/runtime')).body.selection).toEqual(selected);
    });
    test('actual Helper checkpoint-create returns the new chat ID while retaining the current chat', async () => {
        const configuration = settings();
        configuration.extension_settings.tavern_helper.script.scripts = [{ ...script, content: `console.info('checkpoint-created:' + await triggerSlash('/checkpoint-create mesId=0 Named') + ':' + await triggerSlash('/checkpoint-get'));` }];
        writeSettings(directories, configuration);
        const session = { handle: 'slash-owner', directories, settings: configuration, extensionSettings: configuration.extension_settings, userName: 'Reader', characterAvatar: '' };
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria' } });
        createChat(session, 'Aria', 'Original', 'Greeting', 'Aria');
        await activate({ characterId: 'Aria', chatId: 'Original' });
        const expected = 'checkpoint-created:Named:Named';
        const logs = await eventually(() => request(`/tavern-helper/runtime/scripts/${encodeURIComponent(scriptKey)}/logs`), value => value.body.logs?.some(entry => entry.message === expected));
        expect(logs.body.logs.some(entry => entry.message === expected)).toBe(true);
        const rows = fs.readFileSync(resolveChatPath(session, 'Aria', 'Named'), 'utf8').trim().split('\n').map(JSON.parse);
        expect(rows[0].chat_metadata.main_chat).toBe('Original');
        expect(rows[1].mes).toBe('Greeting');
        expect(rows[1].extra?.bookmark_link).toBeUndefined();
    });
    test('native source prompts retire pending predicates on overwrite, cancellation, deletion and chat change', async () => {
        const { run, logs } = await reloadFixture('character', [{ chat_metadata: {} }, { mes: 'Original' }], `
            const registry = ctx.extensionPrompts;
            let count = 0;
            ctx.registerSlashCommand('wait-prompt', () => {
                ctx.setExtensionPrompt('pending', 'stale', 1, 0, false, 0, () => {
                    console.info('waiting:' + ++count);
                    return new Promise(() => {});
                });
                return '';
            });
            ctx.registerSlashCommand('replace-prompt', () => {
                SillyTavern.setExtensionPrompt('pending', 42, '2', '3', 1, '2');
                return JSON.stringify(registry.pending);
            });
            ctx.registerSlashCommand('delete-prompt', () => String(delete registry.pending));
            ctx.registerSlashCommand('switch-prompts', async () => {
                await ctx.openCharacterChat('Other');
                ctx.setExtensionPrompt('new', 'destination', 1, 0);
                return Object.keys(ctx.extensionPrompts).join();
            });
        `);
        const session = { handle: 'slash-owner', directories, settings: readSettings(directories), extensionSettings: {}, userName: 'Reader', characterAvatar: '' };
        createChat(session, 'Aria', 'Other', 'Destination', 'Aria');
        const collect = (chatId = 'Main', signal) => collectNativeHelperExtensionPrompts(session, { characterId: 'Aria', chatId }, signal);
        for (const [index, action] of ['cancel', 'replace', 'delete', 'switch'].entries()) {
            if (action !== 'replace') expect((await run('/wait-prompt')).status).toBe('done');
            const controller = new AbortController();
            const waiting = collect('Main', controller.signal);
            await eventually(logs, messages => messages.includes('waiting:' + (index + 1)));
            if (action === 'cancel') controller.abort();
            else expect((await run('/' + action + (action === 'switch' ? '-prompts' : '-prompt'))).status).toBe('done');
            expect(await waiting).toEqual({});
            if (action === 'replace') expect(await collect()).toEqual({ pending: { value: '42', position: 2, depth: 3, scan: true, role: 2 } });
        }
        expect(await collect()).toEqual({});
        expect(await collect('Other')).toMatchObject({ new: { value: 'destination' } });
        expect((await run('/delete-prompt')).status).toBe('error');
        expect((await request('/tavern-helper/runtime/stop', 'POST')).status).toBe(200);
        expect(await collect('Other')).toEqual({});
    });

    test('inject and flushinject persist prompts and expire ephemeral entries on known completion', async () => {
        const configuration = settings();
        configuration.extension_settings.tavern_helper.script.scripts = [{ ...script, content: `
eventOn('inject-probe', async () => {
    console.info('inject-result:' + await triggerSlash('/inject id=compat position=before depth=2 scan=true role=assistant Persistent prompt'));
    console.info('ephemeral-result:' + await triggerSlash('/inject id=one-shot ephemeral=true Temporary prompt'));
});
eventOn('flush-probe', async () => {
    await triggerSlash('/flushinjects compat');
    console.info('flush-result:done');
});` }];
        writeSettings(directories, configuration);
        const session = { handle: 'slash-owner', directories, settings: configuration, extensionSettings: configuration.extension_settings, userName: 'Reader', characterAvatar: '' };
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria' } });
        createChat(session, 'Aria', 'script-injections', 'Greeting', 'Aria');
        const catalog = await activate({ characterId: 'Aria', chatId: 'script-injections' });
        expect(catalog.commands.some(command => command.name === 'inject')).toBe(true);
        expect(catalog.commands.find(command => command.name === 'flushinject').aliases).toContain('flushinjects');
        expect((await request('/tavern-helper/runtime/events', 'POST', { event: 'inject-probe' })).status).toBe(200);
        const logs = await eventually(() => request(`/tavern-helper/runtime/scripts/${encodeURIComponent(scriptKey)}/logs`), value => value.body.logs?.some(entry => entry.message === 'ephemeral-result:one-shot'));
        expect(logs.body.logs.some(entry => entry.message === 'inject-result:compat')).toBe(true);
        const selected = { characterId: 'Aria', chatId: 'script-injections' };
        const liveSettings = readSettings(directories);
        const liveSession = { ...session, settings: liveSettings, extensionSettings: liveSettings.extension_settings };
        expect(await collectNativeHelperExtensionPrompts(liveSession, selected)).toMatchObject({
            script_inject_compat: { value: 'Persistent prompt', position: 2, depth: 2, scan: true, role: 2 },
            'script_inject_one-shot': { value: 'Temporary prompt', position: 0, depth: 4, scan: false, role: 0 },
        });
        finishNativeHelperPromptGeneration(liveSession, selected, false);
        expect(await collectNativeHelperExtensionPrompts(liveSession, selected)).toHaveProperty('script_inject_one-shot');
        finishNativeHelperPromptGeneration(liveSession, selected, true);
        expect(await collectNativeHelperExtensionPrompts(liveSession, selected)).toMatchObject({ script_inject_compat: { value: 'Persistent prompt' } });
        expect(await collectNativeHelperExtensionPrompts(liveSession, selected)).not.toHaveProperty('script_inject_one-shot');
        expect((await request('/tavern-helper/runtime/events', 'POST', { event: 'flush-probe' })).status).toBe(200);
        await eventually(() => request(`/tavern-helper/runtime/scripts/${encodeURIComponent(scriptKey)}/logs`), value => value.body.logs?.some(entry => entry.message === 'flush-result:done'));
        expect(await collectNativeHelperExtensionPrompts(liveSession, selected)).toEqual({});
        saveNativeScriptInjection(liveSession, selected, 'filtered', { value: 'Filtered', position: 0, depth: 4, scan: false, role: 0, filter: 'return true;' }, false);
        await expect(collectNativeHelperExtensionPrompts(liveSession, selected)).rejects.toMatchObject({ code: 'unsupported' });
        removeNativeScriptInjections(liveSession, selected);
        expect(await collectNativeHelperExtensionPrompts(liveSession, selected)).toEqual({});
        const rows = fs.readFileSync(resolveChatPath(session, 'Aria', 'script-injections'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
        expect(rows[0].chat_metadata.script_injects).toEqual({});
    });
    test.each(['flushinject', 'flushinjects'])('%s matches quoted injection IDs exactly and clears all only for an empty ID', async command => {
        const owner = await injectionFilterOwner();
        await owner.run('/inject id=" scene " Padded | /inject id=scene Plain | /inject id=" " Whitespace | /inject id=keep Retained');
        expect(await owner.collect()).toMatchObject({
            'script_inject_ scene ': { value: 'Padded' }, script_inject_scene: { value: 'Plain' },
            'script_inject_ ': { value: 'Whitespace' }, script_inject_keep: { value: 'Retained' },
        });
        expect(await owner.run(`/${command} " scene "`)).toBe('');
        expect(await owner.collect()).toMatchObject({ script_inject_scene: { value: 'Plain' }, 'script_inject_ ': { value: 'Whitespace' }, script_inject_keep: { value: 'Retained' } });
        expect(await owner.collect()).not.toHaveProperty('script_inject_ scene ');
        await owner.run(`/${command} " "`);
        expect(await owner.collect()).toMatchObject({ script_inject_scene: { value: 'Plain' }, script_inject_keep: { value: 'Retained' } });
        expect(await owner.collect()).not.toHaveProperty('script_inject_ ');
        await owner.run(`/${command} missing`);
        expect(Object.keys(await owner.collect()).sort()).toEqual(['script_inject_keep', 'script_inject_scene']);
        await owner.run(`/${command} ""`);
        expect(await owner.collect()).toEqual({});
        await owner.run('/inject id=keep Restored');
        await owner.run(`/${command}`);
        expect(await owner.collect()).toEqual({});
        const rows = fs.readFileSync(resolveChatPath(owner.session, 'Aria', 'owned-filter'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
        expect(rows[0].chat_metadata.script_injects).toEqual({});
        expect(rows.slice(1).map(row => row.mes)).toEqual(['Greeting']);
    });
    test.each([['true', true], ['ON', true], ['1', true], ['false', false], ['0', false], ['yes', false], ['text', false]])('saved Slash injection filters preserve captured scopes and source boolean results (%s)', async (value, included) => {
        const owner = await injectionFilterOwner();
        expect(await owner.run(`/let captured ${value} | /inject id=owned position=chat depth=2 scan=true role=assistant filter={: /incglobalvar filter_runs | /pass {{var::captured}} :} Owned prompt`)).toBe('owned');
        for (let iteration = 0; iteration < 2; iteration++) {
            const prompts = await owner.collect();
            if (included) expect(prompts.script_inject_owned).toEqual({ value: 'Owned prompt', position: 1, depth: 2, scan: true, role: 2 });
            else expect(prompts).not.toHaveProperty('script_inject_owned');
        }
        expect(readSettings(directories).extension_settings.variables.global.filter_runs).toBe(2);
        const rows = fs.readFileSync(resolveChatPath(owner.session, 'Aria', 'owned-filter'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
        expect(rows[0].chat_metadata.script_injects.owned.filter).toContain('/pass {{var::captured}}');
        expect(rows.slice(1).map(row => row.mes)).toEqual(['Greeting']);
    });
    test('a saved Slash filter gets a fresh deadline after its installing admission expires', async () => {
        const owner = await injectionFilterOwner();
        await owner.run('/let captured true | /inject id=owned filter={: /pass {{var::captured}} :} Fresh prompt');
        const later = Date.now() + 60_000;
        const clock = jest.spyOn(Date, 'now').mockReturnValue(later);
        try { expect((await owner.collect()).script_inject_owned.value).toBe('Fresh prompt'); }
        finally { clock.mockRestore(); }
    });
    test('failed saved filters are excluded, replacements and ephemeral cleanup never keep an old callback', async () => {
        const owner = await injectionFilterOwner();
        await owner.run('/inject id=owned filter="" Unfiltered prompt');
        expect((await owner.collect()).script_inject_owned.value).toBe('Unfiltered prompt');
        await owner.run('/inject id=owned filter={: /run missing_filter_function :} Hidden prompt');
        expect(await owner.collect()).toEqual({});
        expect((await request('/tavern-helper/runtime')).body.diagnostics.some(entry => entry.message.includes('Injection filter failed:'))).toBe(true);
        await owner.run('/inject id=owned filter={: /pass true :} Visible prompt');
        expect((await owner.collect()).script_inject_owned.value).toBe('Visible prompt');
        await owner.run('/inject id=owned filter={: /pass false :} Hidden replacement');
        expect(await owner.collect()).toEqual({});
        await owner.run('/inject id=owned ephemeral=true filter={: /pass true :} Temporary prompt');
        finishNativeHelperPromptGeneration(owner.session, owner.selection, false);
        expect(await owner.collect()).toHaveProperty('script_inject_owned');
        finishNativeHelperPromptGeneration(owner.session, owner.selection, true);
        expect(await owner.collect()).toEqual({});
        await owner.run('/inject id=owned filter={: /pass true :} New prompt');
        await owner.run('/flushinject owned');
        expect(await owner.collect()).toEqual({});
    });
    test('saved filters never run after external metadata drift or owning script retirement', async () => {
        const owner = await injectionFilterOwner();
        const install = '/inject id=owned filter={: /incglobalvar owned_runs | /pass true :} Owned prompt';
        await owner.run(install);
        expect(await owner.collect()).toHaveProperty('script_inject_owned');
        const file = resolveChatPath(owner.session, 'Aria', 'owned-filter');
        const rows = fs.readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line));
        rows[0].chat_metadata.script_injects.owned.value = 'Externally changed';
        writeChat(file, rows);
        await expect(owner.collect()).rejects.toMatchObject({ code: 'unsupported' });
        expect(readSettings(directories).extension_settings.variables.global.owned_runs).toBe(1);
        await owner.run(install);
        expect(await owner.collect()).toHaveProperty('script_inject_owned');
        expect((await request('/tavern-helper/runtime/stop', 'POST')).status).toBe(200);
        await expect(owner.collect()).rejects.toMatchObject({ code: 'unsupported' });
        expect(readSettings(directories).extension_settings.variables.global.owned_runs).toBe(2);
    });
    test('cancelling or replacing a pending saved filter prevents late variable effects', async () => {
        const owner = await injectionFilterOwner();
        const install = '/inject id=owned filter={: /setglobalvar key=filter_started yes | /delay 80 | /setglobalvar key=filter_late forbidden | /pass true :} Delayed prompt';
        for (const replace of [false, true]) {
            await owner.run(install);
            const cancellation = new AbortController();
            const collecting = owner.collect(cancellation.signal);
            await eventually(async () => readSettings(directories), value => value.extension_settings.variables?.global?.filter_started === 'yes');
            if (replace) await owner.run('/inject id=owned filter={: /pass true :} Replacement');
            else cancellation.abort();
            expect(await collecting).toEqual({});
            await new Promise(resolve => setTimeout(resolve, 100));
            expect(readSettings(directories).extension_settings.variables.global).not.toHaveProperty('filter_late');
            if (replace) expect((await owner.collect()).script_inject_owned.value).toBe('Replacement');
            await owner.run('/flushinject | /flushglobalvar filter_started');
        }
    });
    test('saving a group injection adds metadata without reordering a headerless transcript', async () => {
        const session = { handle: 'slash-owner', directories, settings: {}, extensionSettings: {}, userName: 'Reader', characterAvatar: '' };
        fs.writeFileSync(path.join(directories.groups, 'Readers.json'), JSON.stringify({ name: 'Readers', members: ['Aria.png'], chats: ['injection-headerless'], chat_id: 'injection-headerless' }));
        const file = path.join(directories.groupChats, 'injection-headerless.jsonl');
        const original = { name: 'Aria', is_user: false, mes: 'Original row', extra: { retained: true } };
        writeChat(file, [original]);
        const originalBytes = fs.readFileSync(file);
        saveNativeScriptInjection(session, { groupId: 'Readers', chatId: 'injection-headerless' }, 'probe', { value: '', position: 0, depth: 4, scan: false, role: 0, filter: null }, false);
        expect(fs.readFileSync(file)).toEqual(originalBytes);
        saveNativeScriptInjection(session, { groupId: 'Readers', chatId: 'injection-headerless' }, 'probe', { value: 'Prompt', position: 0, depth: 4, scan: false, role: 0, filter: null }, false);
        const rows = fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
        expect(rows[0].chat_metadata.script_injects.probe.value).toBe('Prompt');
        expect(rows.slice(1)).toEqual([original]);
    });
    test('actual Helper triggerSlash exposes bounded names-only profile listing', async () => {
        const configuration = settings();
        configuration.extension_settings.connectionManager = { profiles: [
            { name: 'Z', api_key: 'private-secret', url: 'https://private.invalid' },
            { name: 'A' }, { name: '{{incvar::notRun}}' }, { name: 'A' },
        ] };
        configuration.extension_settings.tavern_helper.script.scripts = [{
            ...script,
            content: `console.info('profile-list:' + await triggerSlash('/profile-list'));`,
        }];
        writeSettings(directories, configuration);
        const catalog = await activate();
        const before = readSettings(directories);
        expect(catalog.commands.some(command => command.name === 'profile-list')).toBe(true);
        const expected = 'profile-list:["Z","A","{{incvar::notRun}}","A"]';
        const logs = await eventually(() => request(`/tavern-helper/runtime/scripts/${encodeURIComponent(scriptKey)}/logs`), value => value.body.logs?.some(entry => entry.message === expected));
        expect(logs.body.logs.some(entry => entry.message === expected)).toBe(true);
        expect(readSettings(directories)).toEqual(before);
    });

    test('actual Helper empty and whitespace-only Slash calls return empty pipes without settings writes', async () => {
        const configuration = settings();
        configuration.extension_settings.tavern_helper.script.scripts = [{ ...script, content: `
            (async () => {
                const results = [];
                for (const execute of [triggerSlash, triggerSlashWithResult]) {
                    results.push(await execute(''));
                    results.push(await execute('  \\n  '));
                }
                console.info('helper-empty:' + JSON.stringify(results));
            })();
        ` }];
        writeSettings(directories, configuration);
        await activate();
        const before = readSettings(directories);
        await eventually(() => request(`/tavern-helper/runtime/scripts/${encodeURIComponent(scriptKey)}/logs`), value => value.body.logs?.some(entry => entry.message === 'helper-empty:["","","",""]'));
        expect(readSettings(directories)).toEqual(before);
    });

    test('native /echo raw uses the actual Helper export and preserves immutable HTTP results without settings writes', async () => {
        const configuration = settings();
        configuration.extension_settings.tavern_helper.script.scripts = [{ ...script, content: `
            eventOn('echo-raw-probe', async (label, command) => console.info('echo-raw:' + label + ':' + await triggerSlashWithResult(command)));
            console.info('echo-raw-ready');
        ` }];
        writeSettings(directories, configuration);
        const session = { handle: 'slash-owner', directories, settings: configuration, extensionSettings: configuration.extension_settings, userName: 'Reader', characterAvatar: '' };
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria' } });
        createChat(session, 'Aria', 'echo', 'Preserved', 'Aria');
        const transcript = fs.readFileSync(resolveChatPath(session, 'Aria', 'echo'));
        const { instanceId } = await activate({ characterId: 'Aria', chatId: 'echo' });
        const logsPath = `/tavern-helper/runtime/scripts/${encodeURIComponent(scriptKey)}/logs`;
        await eventually(() => request(logsPath), value => value.body.logs?.some(entry => entry.message === 'echo-raw-ready'));
        const before = readSettings(directories);
        const rendered = await request('/chats/echo/render', 'POST', { characterId: 'Aria' });
        const view = { epoch: randomUUID(), revision: rendered.body.revision, headerPresent: rendered.body.headerPresent, nodes: [] };
        const surfacePath = '/tavern-helper/display/surface';
        const connected = await request(surfacePath, 'POST', { selection: { kind: 'character', id: 'Aria', chatId: 'echo' }, view });
        expect(connected.status).toBe(200);
        const surface = { surfaceId: connected.body.surfaceId, view };
        const nextToast = async () => (await eventually(() => request(surfacePath + '/poll', 'POST', surface), value => value.body.commands?.length === 1)).body.commands[0];
        const acknowledge = toast => request(surfacePath + '/ack', 'POST', { ...surface, commandId: toast.id, ok: true, result: { shown: true } });
        for (const [label, option, expected] of [['default', '', '"quoted words"'], ['true', 'raw=true ', '"quoted words"'], ['false', 'raw=false ', 'quoted words'], ['invalid', 'severity=invalid raw=false ', 'quoted words']]) {
            const pending = request('/tavern-helper/runtime/events', 'POST', { event: 'echo-raw-probe', args: [label, `/echo ${option}"quoted words"`] });
            let toast = await nextToast();
            if (label === 'invalid') {
                expect(toast).toMatchObject({ action: 'showToast', format: 'text', severity: 'warning', text: 'Invalid severity provided for /echo command: invalid' });
                expect((await request(surfacePath + '/poll', 'POST', surface)).body.commands).toEqual([]);
                expect((await acknowledge(toast)).status).toBe(200);
                toast = await nextToast();
            }
            expect(toast).toMatchObject({ action: 'showToast', format: 'text', severity: 'info', text: expected });
            expect((await request(logsPath)).body.logs.some(entry => entry.message === `echo-raw:${label}:${expected}`)).toBe(false);
            expect((await acknowledge(toast)).status).toBe(200);
            expect((await pending).status).toBe(200);
            expect((await request(logsPath)).body.logs.some(entry => entry.message === `echo-raw:${label}:${expected}`)).toBe(true);
        }
        const input = { instanceId, commandId: 'echo-raw-once', command: '/echo raw=false "HTTP quoted words"' };
        expect((await request(slashPath, 'POST', input)).body.admitted).toBe(true);
        const toast = await nextToast();
        expect((await observe(instanceId, input.commandId)).body.finishedAt).toBeUndefined();
        expect((await request(slashPath, 'POST', input)).body.admitted).toBe(false);
        expect((await acknowledge(toast)).status).toBe(200);
        expect(await settled(instanceId, input.commandId)).toMatchObject({ status: 'done', result: { pipe: 'HTTP quoted words' } });
        expect((await request(slashPath, 'POST', input)).body).toMatchObject({ admitted: false, status: 'done', result: { pipe: 'HTTP quoted words' } });
        expect((await acknowledge(toast)).status).toBe(200);
        expect((await request(surfacePath + '/poll', 'POST', surface)).body.commands).toEqual([]);
        for (const outcome of ['cancel', 'failure', 'disconnect']) {
            const commandId = `echo-${outcome}`, command = { instanceId, commandId, command: '/echo severity=invalid raw=false "Do not replay" | /setglobalvar key=echo_forbidden yes' };
            expect((await request(slashPath, 'POST', command)).body.admitted).toBe(true);
            const notification = await nextToast();
            expect(notification).toMatchObject({ severity: 'warning', text: 'Invalid severity provided for /echo command: invalid' });
            if (outcome === 'cancel') expect((await request(`${slashPath}/${commandId}/cancel`, 'POST', { instanceId })).status).toBe(200);
            if (outcome === 'failure') expect((await request(surfacePath + '/ack', 'POST', { ...surface, commandId: notification.id, ok: false, error: 'Mount failed' })).status).toBe(200);
            if (outcome === 'disconnect') expect((await request(surfacePath, 'DELETE', { surfaceId: surface.surfaceId })).status).toBe(200);
            const terminal = await settled(instanceId, commandId);
            expect(terminal.status).toBe(outcome === 'cancel' ? 'cancelled' : 'error');
            expect((await request(slashPath, 'POST', command)).body).toMatchObject({ admitted: false, status: terminal.status });
            if (outcome !== 'disconnect') expect((await request(surfacePath + '/poll', 'POST', surface)).body.commands).toEqual([]);
        }
        expect(fs.readFileSync(resolveChatPath(session, 'Aria', 'echo'))).toEqual(transcript);
        expect(readSettings(directories)).toEqual(before);
    });
    test.each(['character', 'group', 'headerless group'])('runs named QuickReply scripts through real Helper and observes HTTP completion and cancellation without replay (%s)', async target => {
        const session = { handle: 'slash-owner', directories, settings: {}, extensionSettings: {}, userName: 'Reader', characterAvatar: '' };
        let file, selection;
        if (target === 'character') {
            await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria', description: '' } });
            createChat(session, 'Aria', 'named-quick-reply', 'Hello', 'Aria');
            file = resolveChatPath(session, 'Aria', 'named-quick-reply');
            selection = { characterId: 'Aria', chatId: 'named-quick-reply' };
        } else {
            fs.writeFileSync(path.join(directories.groups, 'Readers.json'), JSON.stringify({ name: 'Readers', members: [], chats: ['named-quick-reply'], chat_id: 'named-quick-reply' }));
            file = path.join(directories.groupChats, 'named-quick-reply.jsonl');
            const message = { name: 'Historical', is_user: false, mes: 'Preserved message zero', extra: { opaque: true } };
            writeChat(file, target === 'headerless group' ? [message] : [{ chat_metadata: { retained: true } }, message]);
            selection = { groupId: 'Readers', chatId: 'named-quick-reply' };
        }
        const transcript = fs.readFileSync(file);
        const library = {
            version: 2, name: 'Hidden', disableSend: false, injectInput: true,
            qrList: [
                { id: 1, label: 'helper-flow', isHidden: true, message: '/setglobalvar key=qr_helper {{arg::who}} | /pass {{arg::who}}:{{arg::missing}}' },
                { id: 2, label: 'http-flow', message: '/incglobalvar qr_http' },
                { id: 3, label: 'waiting', message: '/setglobalvar key=qr_started yes | /delay 5000 | /setglobalvar key=qr_forbidden yes' },
                { id: 4, label: 'composer', message: 'Requires a real composer, not a simulated send' },
            ],
        };
        const libraryFile = path.join(directories.quickreplies, 'unrelated-file-name.json');
        const libraryBytes = JSON.stringify(library);
        fs.writeFileSync(libraryFile, libraryBytes);
        const configuration = settings();
        configuration.extension_settings.quickReplyV2 = { isEnabled: false, config: { setList: [{ set: 'Hidden', isVisible: false }] }, characterConfigs: {} };
        configuration.extension_settings.variables = { global: { qr_http: 0 } };
        configuration.extension_settings.tavern_helper.script.scripts = [{ ...script, content: `
            console.info('quick-reply-helper:' + await triggerSlashWithResult('/run who=from-source helper-flow'));
        ` }];
        writeSettings(directories, configuration);
        const { instanceId } = await activate(selection);
        const logs = await eventually(() => request(`/tavern-helper/runtime/scripts/${encodeURIComponent(scriptKey)}/logs`), value => value.body.logs?.some(entry => entry.message === 'quick-reply-helper:from-source:'));
        expect(logs.body.logs.some(entry => entry.message === 'quick-reply-helper:from-source:')).toBe(true);
        expect(readSettings(directories).extension_settings.variables.global.qr_helper).toBe('from-source');
        expect(fs.readFileSync(libraryFile, 'utf8')).toBe(libraryBytes);

        const input = { instanceId, commandId: 'quick-reply-once', command: '/call Hidden.http-flow' };
        expect((await request(slashPath, 'POST', input)).body.admitted).toBe(true);
        expect(await settled(instanceId, input.commandId)).toMatchObject({ status: 'done', result: { pipe: '1' } });
        library.qrList[1].message = '/incglobalvar qr_http | /setglobalvar key=qr_replayed yes';
        const changedLibrary = JSON.stringify(library);
        fs.writeFileSync(libraryFile, changedLibrary);
        expect((await request(slashPath, 'POST', input)).body).toMatchObject({ admitted: false, status: 'done', result: { pipe: '1' } });
        expect(readSettings(directories).extension_settings.variables.global).toMatchObject({ qr_http: 1, qr_helper: 'from-source' });
        expect(readSettings(directories).extension_settings.variables.global).not.toHaveProperty('qr_replayed');

        const pending = { instanceId, commandId: 'quick-reply-cancel', command: '/exec Hidden.waiting | /setglobalvar key=qr_pipeline_forbidden yes' };
        expect((await request(slashPath, 'POST', pending)).body.admitted).toBe(true);
        await eventually(() => request('/macro-variables/global'), value => value.body.variables.qr_started === 'yes');
        expect((await request(`${slashPath}/${pending.commandId}/cancel`, 'POST', { instanceId })).status).toBe(200);
        expect(await settled(instanceId, pending.commandId)).toMatchObject({ status: 'cancelled' });
        expect((await request(slashPath, 'POST', pending)).body).toMatchObject({ admitted: false, status: 'cancelled' });
        const composer = { instanceId, commandId: 'quick-reply-composer', command: '/run Hidden.composer | /setglobalvar key=qr_pipeline_forbidden yes' };
        expect((await request(slashPath, 'POST', composer)).body.admitted).toBe(true);
        expect(await settled(instanceId, composer.commandId)).toMatchObject({ status: 'error' });
        const variables = readSettings(directories).extension_settings.variables.global;
        expect(variables.qr_started).toBe('yes');
        for (const key of ['qr_forbidden', 'qr_pipeline_forbidden', 'qr_replayed']) expect(variables).not.toHaveProperty(key);
        expect(fs.readFileSync(file)).toEqual(transcript);
        expect(fs.readFileSync(libraryFile, 'utf8')).toBe(changedLibrary);
    });
    test('indexed QuickReply executes through real Helper and HTTP receipts never execute replacement code', async () => {
        const libraryFile = path.join(directories.quickreplies, 'index.json');
        const library = { version: 2, name: 'Index', qrList: [{ label: 'helper', message: '/pass indexed-source' }, { label: 'once', message: '/incglobalvar indexed_count' }, { label: 'wait', message: '/setglobalvar key=indexed_started yes | /delay 5000 | /setglobalvar key=indexed_forbidden yes' }] };
        fs.writeFileSync(libraryFile, JSON.stringify(library));
        const configuration = settings();
        configuration.extension_settings.quickReplyV2 = { config: { setList: [{ set: 'Index', isVisible: false }] } };
        configuration.extension_settings.variables = { global: { indexed_count: 0 } };
        configuration.extension_settings.tavern_helper.script.scripts = [{ ...script, content: "console.info('indexed-helper:' + await triggerSlashWithResult('/qr 0'));" }];
        writeSettings(directories, configuration);
        const { instanceId } = await activate();
        await eventually(() => request(`/tavern-helper/runtime/scripts/${encodeURIComponent(scriptKey)}/logs`), value => value.body.logs?.some(entry => entry.message === 'indexed-helper:indexed-source'));
        const input = { instanceId, commandId: 'indexed-once', command: '/qr 1' };
        expect((await request(slashPath, 'POST', input)).body.admitted).toBe(true);
        expect(await settled(instanceId, input.commandId)).toMatchObject({ status: 'done', result: { pipe: '1' } });
        library.qrList[1].message = '/setglobalvar key=indexed_count forbidden'; fs.writeFileSync(libraryFile, JSON.stringify(library));
        expect((await request(slashPath, 'POST', input)).body).toMatchObject({ admitted: false, result: { pipe: '1' } });
        expect(readSettings(directories).extension_settings.variables.global.indexed_count).toBe(1);
        const pending = { instanceId, commandId: 'indexed-cancel', command: '/qr 2 | /setglobalvar key=indexed_forbidden yes' };
        expect((await request(slashPath, 'POST', pending)).body.admitted).toBe(true);
        await eventually(() => request('/macro-variables/global'), value => value.body.variables.indexed_started === 'yes');
        expect((await request(`${slashPath}/${pending.commandId}/cancel`, 'POST', { instanceId })).status).toBe(200);
        expect(await settled(instanceId, pending.commandId)).toMatchObject({ status: 'cancelled' });
        expect(readSettings(directories).extension_settings.variables.global).not.toHaveProperty('indexed_forbidden');
    });

    test('QuickReply imports run through real Helper and HTTP without library side effects, replay or post-cancel writes', async () => {
        const file = path.join(directories.quickreplies, 'library.json');
        const library = { version: 2, name: 'Library', disableSend: true, qrList: [{ label: 'functions', message: '/setglobalvar key=qr_import_top forbidden | /let greet {: /qr-arg who Reader | /pass hello:{{arg::who}} :} | /let once {: /incglobalvar qr_import_count :} | /let waiting {: /setglobalvar key=qr_import_started yes | /delay 5000 | /setglobalvar key=qr_import_forbidden yes :}' }] };
        const libraryBytes = JSON.stringify(library);
        fs.writeFileSync(file, libraryBytes);
        const configuration = settings();
        configuration.extension_settings.variables = { global: { qr_import_count: 0 } };
        configuration.extension_settings.tavern_helper.script.scripts = [{ ...script, content: `
            console.info('quick-import-helper:' + await triggerSlash('/import from=Library.functions greet | /run greet'));
            console.info('quick-import-result:' + await triggerSlashWithResult('/import from=Library.functions greet | /qr-arg who Explicit | /run greet'));
            console.info('quick-catalog-helper:' + await triggerSlash('/qr-set-list') + ':' + await triggerSlashWithResult('/qr-list Library'));
        ` }];
        writeSettings(directories, configuration);
        const { instanceId } = await activate();
        await eventually(() => request(`/tavern-helper/runtime/scripts/${encodeURIComponent(scriptKey)}/logs`), value => ['quick-import-helper:hello:Reader', 'quick-import-result:hello:Explicit', 'quick-catalog-helper:["Library"]:["functions"]'].every(expected => value.body.logs?.some(entry => entry.message === expected)));
        expect(readSettings(directories).extension_settings.variables.global).toEqual({ qr_import_count: 0 });
        expect(fs.readFileSync(file, 'utf8')).toBe(libraryBytes);
        const catalogInput = { instanceId, commandId: 'quick-catalog-once', command: '/qr-list Library' };
        expect((await request(slashPath, 'POST', catalogInput)).body.admitted).toBe(true);
        expect(await settled(instanceId, catalogInput.commandId)).toMatchObject({ status: 'done', result: { pipe: '["functions"]' } });
        const input = { instanceId, commandId: 'quick-import-once', command: '/import from=Library.functions once | /run once' };
        expect((await request(slashPath, 'POST', input)).body.admitted).toBe(true);
        expect(await settled(instanceId, input.commandId)).toMatchObject({ status: 'done', result: { pipe: '1' } });
        library.qrList[0].message += ' | /let replacement {: /setglobalvar key=qr_import_replayed yes :}';
        library.qrList.push({ label: 'new-entry', message: '/setglobalvar key=qr_catalog_forbidden yes' });
        const changedLibrary = JSON.stringify(library);
        fs.writeFileSync(file, changedLibrary);
        expect((await request(slashPath, 'POST', input)).body).toMatchObject({ admitted: false, status: 'done', result: { pipe: '1' } });
        expect((await request(slashPath, 'POST', catalogInput)).body).toMatchObject({ admitted: false, status: 'done', result: { pipe: '["functions"]' } });
        const pending = { instanceId, commandId: 'quick-import-cancel', command: '/import from=Library.functions waiting | /run waiting | /setglobalvar key=qr_import_after yes' };
        expect((await request(slashPath, 'POST', pending)).body.admitted).toBe(true);
        await eventually(() => request('/macro-variables/global'), value => value.body.variables.qr_import_started === 'yes');
        expect((await request(`${slashPath}/${pending.commandId}/cancel`, 'POST', { instanceId })).status).toBe(200);
        expect(await settled(instanceId, pending.commandId)).toMatchObject({ status: 'cancelled' });
        expect((await request(slashPath, 'POST', pending)).body).toMatchObject({ admitted: false, status: 'cancelled' });
        expect(readSettings(directories).extension_settings.variables.global).toEqual({ qr_import_count: 1, qr_import_started: 'yes' });
        expect(fs.readFileSync(file, 'utf8')).toBe(changedLibrary);
    });
    test.each(['character', 'group', 'headerless group'])('QuickReply set links persist through real Helper and HTTP without triggers, replay or cancelled writes (%s)', async target => {
        const session = { handle: 'slash-owner', directories, settings: {}, extensionSettings: {}, userName: 'Reader', characterAvatar: '' };
        let file, selection;
        if (target === 'character') {
            await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria' } });
            createChat(session, 'Aria', 'quick-links', 'Preserved greeting', 'Aria');
            file = resolveChatPath(session, 'Aria', 'quick-links');
            selection = { characterId: 'Aria', chatId: 'quick-links' };
        } else {
            fs.writeFileSync(path.join(directories.groups, 'Readers.json'), JSON.stringify({ name: 'Readers', members: [], chats: ['quick-links'], chat_id: 'quick-links' }));
            file = path.join(directories.groupChats, 'quick-links.jsonl');
            writeChat(file, [...(target === 'headerless group' ? [] : [{ chat_metadata: { retained: true } }]), { name: 'Historical', is_user: false, mes: 'Preserved group row', extra: { opaque: true } }]);
            selection = { groupId: 'Readers', chatId: 'quick-links' };
        }
        const original = fs.readFileSync(file, 'utf8');
        const body = target === 'headerless group' ? original : original.slice(original.indexOf('\n') + 1);
        const libraryFile = path.join(directories.quickreplies, 'links.json');
        const library = JSON.stringify({ version: 2, name: 'Links', qrList: [{ label: 'active', message: '/pass active' }, { label: 'automatic', message: '/setglobalvar key=qr_links_automatic forbidden', executeOnStartup: true, executeOnChatChange: true }] });
        fs.writeFileSync(libraryFile, library);
        const configuration = settings();
        configuration.oai_settings.custom_include_headers = 'Authorization: Bearer quick-link-private-provider';
        configuration.extension_settings.tavern_helper.script.scripts = [{ ...script, content: `
            console.info('quick-global-links:' + await triggerSlash('/qr-set-on visible=false Links | /qr-set-list global'));
            console.info('quick-chat-links:' + await triggerSlashWithResult('/qr-chat-set-on visible=false Links | /qr-set-list chat'));
            console.info('quick-active-links:' + await triggerSlash('/run active'));
        ` }];
        writeSettings(directories, configuration);
        const { instanceId } = await activate(selection);
        await eventually(() => request(`/tavern-helper/runtime/scripts/${encodeURIComponent(scriptKey)}/logs`), value => ['quick-global-links:["Links"]', 'quick-chat-links:["Links"]', 'quick-active-links:active'].every(expected => value.body.logs?.some(entry => entry.message === expected)));
        expect(readSettings(directories).extension_settings.quickReplyV2.config.setList).toEqual([{ set: 'Links', isVisible: false }]);
        const metadata = () => JSON.parse(fs.readFileSync(file, 'utf8').split('\n')[0]).chat_metadata;
        expect(metadata().quickReply.setList).toEqual([{ set: 'Links', isVisible: false }]);
        const input = { instanceId, commandId: 'quick-links-once', command: '/qr-set Links | /run active | /qr-chat-set Links | /qr-set-list global' };
        expect((await request(slashPath, 'POST', input)).body.admitted).toBe(true);
        expect(await settled(instanceId, input.commandId)).toMatchObject({ status: 'done', result: { pipe: '[]' } });
        expect((await request(slashPath, 'POST', input)).body).toMatchObject({ admitted: false, status: 'done', result: { pipe: '[]' } });
        expect(readSettings(directories).extension_settings.quickReplyV2.config.setList).toEqual([]);
        expect(metadata().quickReply.setList).toEqual([]);
        const cancelled = { instanceId, commandId: 'quick-links-cancel', command: '/delay 5000 | /qr-set-on Links | /qr-chat-set-on Links | /setglobalvar key=qr_links_after forbidden' };
        expect((await request(slashPath, 'POST', cancelled)).body.admitted).toBe(true);
        expect((await request(`${slashPath}/${cancelled.commandId}/cancel`, 'POST', { instanceId })).status).toBe(200);
        expect(await settled(instanceId, cancelled.commandId)).toMatchObject({ status: 'cancelled' });
        expect((await request(slashPath, 'POST', cancelled)).body).toMatchObject({ admitted: false, status: 'cancelled' });
        expect(readSettings(directories).extension_settings.quickReplyV2.config.setList).toEqual([]);
        expect(metadata().quickReply.setList).toEqual([]);
        const stored = readSettings(directories);
        expect(stored.oai_settings.custom_include_headers).toBe('Authorization: Bearer quick-link-private-provider');
        expect(stored.extension_settings.variables?.global ?? {}).not.toHaveProperty('qr_links_automatic');
        expect(stored.extension_settings.variables?.global ?? {}).not.toHaveProperty('qr_links_after');
        expect(fs.readFileSync(libraryFile, 'utf8')).toBe(library);
        const updated = fs.readFileSync(file, 'utf8');
        expect(updated.slice(updated.indexOf('\n') + 1)).toBe(body);
        if (target === 'group') expect(metadata().retained).toBe(true);
    });
    test('QuickReply property queries run through real Helper exports and HTTP receipts remain immutable after edits', async () => {
        const file = path.join(directories.quickreplies, 'properties.json');
        const library = { version: 2, name: 'Props', qrList: [{ id: 7, label: 'go', message: '/setglobalvar key=qr_get_forbidden yes', title: 'original', isHidden: true, executeOnStartup: true }] };
        fs.writeFileSync(file, JSON.stringify(library));
        const configuration = settings();
        configuration.extension_settings.tavern_helper.script.scripts = [{ ...script, content: `console.info('quick-properties:' + JSON.parse(await triggerSlash('/qr-get set=Props label=go')).title); console.info('quick-properties-result:' + JSON.parse(await triggerSlashWithResult('/qr-get set=Props id=7')).label);` }];
        writeSettings(directories, configuration);
        const { instanceId } = await activate();
        await eventually(() => request(`/tavern-helper/runtime/scripts/${encodeURIComponent(scriptKey)}/logs`), value => ['quick-properties:original', 'quick-properties-result:go'].every(expected => value.body.logs?.some(entry => entry.message === expected)));
        const input = { instanceId, commandId: 'quick-properties-once', command: '/qr-get set=Props id=7' };
        expect((await request(slashPath, 'POST', input)).body.admitted).toBe(true);
        const original = await settled(instanceId, input.commandId);
        expect(original.status).toBe('done'); expect(JSON.parse(original.result.pipe)).toMatchObject({ label: 'go', title: 'original' });
        library.qrList[0].title = 'changed'; fs.writeFileSync(file, JSON.stringify(library));
        expect((await request(slashPath, 'POST', input)).body).toMatchObject({ admitted: false, status: 'done', result: original.result });
        const fresh = { ...input, commandId: 'quick-properties-fresh' };
        expect((await request(slashPath, 'POST', fresh)).body.admitted).toBe(true);
        expect(JSON.parse((await settled(instanceId, fresh.commandId)).result.pipe).title).toBe('changed');
        expect(readSettings(directories).extension_settings.variables?.global ?? {}).not.toHaveProperty('qr_get_forbidden');
    });
    test('QuickReply set management runs real Helper aliases and HTTP duplicate IDs cannot reset or delete replacement sets', async () => {
        const configuration = settings();
        configuration.extension_settings.tavern_helper.script.scripts = [{ ...script, content: `
            await triggerSlash('/qr-presetadd nosend=true Temporary');
            await triggerSlashWithResult('/qr-presetupdate before=true Temporary');
            await triggerSlash('/qr-presetdelete Temporary');
            console.info('quick-sets-ready:' + await triggerSlash('/qr-set-list'));
        ` }];
        writeSettings(directories, configuration);
        const { instanceId } = await activate();
        await eventually(() => request(`/tavern-helper/runtime/scripts/${encodeURIComponent(scriptKey)}/logs`), value => value.body.logs?.some(entry => entry.message === 'quick-sets-ready:[]'));
        const file = path.join(directories.quickreplies, 'Managed.json'), read = () => JSON.parse(fs.readFileSync(file, 'utf8'));
        const invoke = async (commandId, command) => {
            const input = { instanceId, commandId, command };
            expect((await request(slashPath, 'POST', input)).body.admitted).toBe(true);
            expect(await settled(instanceId, commandId)).toMatchObject({ status: 'done', result: { pipe: '' } });
            return input;
        };
        const create = await invoke('set-create', '/qr-set-create nosend=true Managed');
        expect(read()).toMatchObject({ name: 'Managed', qrList: [], disableSend: true });
        const modified = read(); modified.qrList = [{ id: 7, label: 'retained', message: '/setglobalvar forbidden yes' }]; fs.writeFileSync(file, JSON.stringify(modified));
        expect((await request(slashPath, 'POST', create)).body.admitted).toBe(false);
        expect(read().qrList[0].label).toBe('retained');
        const update = await invoke('set-update', '/qr-set-update before=true Managed');
        expect(read()).toMatchObject({ disableSend: false, placeBeforeInput: true, injectInput: false });
        const edited = read(); edited.injectInput = true; fs.writeFileSync(file, JSON.stringify(edited));
        expect((await request(slashPath, 'POST', update)).body.admitted).toBe(false);
        expect(read().injectInput).toBe(true);
        const remove = await invoke('set-delete', '/qr-set-delete Managed');
        expect(fs.existsSync(file)).toBe(false); fs.writeFileSync(file, JSON.stringify(edited));
        expect((await request(slashPath, 'POST', remove)).body.admitted).toBe(false);
        expect(read()).toEqual(edited);
        expect(readSettings(directories).extension_settings.variables?.global ?? {}).not.toHaveProperty('forbidden');
    });
    test('QuickReply management uses real Helper exports and HTTP admissions never repeat create, update or delete', async () => {
        const file = path.join(directories.quickreplies, 'managed.json');
        fs.writeFileSync(file, JSON.stringify({ version: 2, name: 'Managed', idIndex: 0, qrList: [] }));
        const configuration = settings();
        configuration.extension_settings.tavern_helper.script.scripts = [{ ...script, content: `
            await triggerSlash('/qr-create set=Managed label=helper startup=true title=created "/setglobalvar key=qr-management-forbidden yes"');
            await triggerSlashWithResult('/qr-update set=Managed label=helper newlabel=ready title=updated');
            console.info('quick-managed:' + JSON.parse(await triggerSlash('/qr-get set=Managed label=ready')).title);
            await triggerSlash('/qr-contextadd set=Managed label=ready chain=true Managed');
            await triggerSlashWithResult('/qr-contextdel set=Managed label=ready Managed');
            await triggerSlash('/qr-contextadd set=Managed label=ready Managed');
            await triggerSlash('/qr-contextclear set=Managed ready');
            await triggerSlash('/qr-delete set=Managed ready');
            console.info('quick-managed-clean:' + await triggerSlash('/qr-list Managed'));
        ` }];
        writeSettings(directories, configuration);
        const { instanceId } = await activate();
        await eventually(() => request(`/tavern-helper/runtime/scripts/${encodeURIComponent(scriptKey)}/logs`), value => ['quick-managed:updated', 'quick-managed-clean:[]'].every(expected => value.body.logs?.some(entry => entry.message === expected)));
        const read = () => JSON.parse(fs.readFileSync(file, 'utf8'));
        expect(read()).toMatchObject({ idIndex: 2, qrList: [] });
        const invoke = async (commandId, command) => {
            const input = { instanceId, commandId, command };
            expect((await request(slashPath, 'POST', input)).body.admitted).toBe(true);
            const result = await settled(instanceId, commandId);
            expect(result).toMatchObject({ status: 'done', result: { pipe: '' } });
            return { input, result };
        };
        const create = await invoke('managed-create', '/qr-create set=Managed label=same title=original "/pass never-auto-run"');
        expect(read()).toMatchObject({ idIndex: 4, qrList: [{ id: 4, label: 'same' }] });
        expect((await request(slashPath, 'POST', create.input)).body).toMatchObject({ admitted: false, status: 'done', result: create.result.result });
        expect(read().qrList.map(reply => reply.id)).toEqual([4]);
        const contextAdd = await invoke('managed-context-add', '/qr-contextadd set=Managed id=4 chain=true Managed');
        expect(read().qrList[0].contextList).toEqual([{ set: 'Managed', isChained: true }]);
        expect((await request(slashPath, 'POST', contextAdd.input)).body.admitted).toBe(false);
        expect(read().qrList[0].contextList).toEqual([{ set: 'Managed', isChained: true }]);
        const contextDelete = await invoke('managed-context-delete', '/qr-contextdel set=Managed id=4 Managed');
        const relinked = read(); relinked.qrList[0].contextList = [{ set: 'Managed', isChained: false }]; fs.writeFileSync(file, JSON.stringify(relinked));
        expect((await request(slashPath, 'POST', contextDelete.input)).body.admitted).toBe(false);
        expect(read().qrList[0].contextList).toEqual([{ set: 'Managed', isChained: false }]);
        const contextClear = await invoke('managed-context-clear', '/qr-contextclear set=Managed id=4');
        fs.writeFileSync(file, JSON.stringify(relinked));
        expect((await request(slashPath, 'POST', contextClear.input)).body.admitted).toBe(false);
        expect(read().qrList[0].contextList).toEqual([{ set: 'Managed', isChained: false }]);
        const update = await invoke('managed-update', '/qr-update set=Managed id=4 title=first');
        const modified = read(); modified.qrList[0].title = 'external'; fs.writeFileSync(file, JSON.stringify(modified));
        expect((await request(slashPath, 'POST', update.input)).body.admitted).toBe(false);
        expect(read().qrList[0].title).toBe('external');
        const remove = await invoke('managed-delete', '/qr-delete set=Managed id=4');
        const replacement = read(); replacement.qrList.push({ id: 4, label: 'same', title: 'replacement', message: '/pass safe' }); fs.writeFileSync(file, JSON.stringify(replacement));
        expect((await request(slashPath, 'POST', remove.input)).body.admitted).toBe(false);
        expect(read().qrList[0].title).toBe('replacement');
        expect((await request(slashPath, 'POST', create.input, true)).status).toBe(404);
        expect(readSettings(directories).extension_settings.variables?.global ?? {}).not.toHaveProperty('qr-management-forbidden');
    });
    test('reads stored reasoning and formats template macros through real Helper exports without replaying HTTP effects', async () => {
        const session = { handle: 'slash-owner', directories, settings: {}, extensionSettings: {}, userName: 'Reader', characterAvatar: '' };
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria' } });
        createChat(session, 'Aria', 'reasoning', 'Greeting', 'Aria');
        const file = resolveChatPath(session, 'Aria', 'reasoning');
        const rows = fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
        rows[1].extra = { reasoning: 'Stored thought' };
        writeChat(file, rows);
        const transcript = fs.readFileSync(file);
        const configuration = settings();
        configuration.power_user = { experimental_macro_engine: true, reasoning: {
            prefix: '{{char}}[{{setglobalvar::format_order::prefix}}', suffix: ']{{setglobalvar::format_order::suffix}}', separator: '{{getglobalvar::format_order}}:',
        } };
        configuration.extension_settings.tavern_helper.script.scripts = [{ ...script, content: `
            const stored = await triggerSlash('/get-reasoning 0tail');
            const formatted = await triggerSlashWithResult('/format-reasoning reasoning=Thought Reply');
            console.info('reasoning-result:' + JSON.stringify({ stored, formatted }));
        ` }];
        writeSettings(directories, configuration);
        const { instanceId } = await activate({ characterId: 'Aria', chatId: 'reasoning' });
        await eventually(() => request(`/tavern-helper/runtime/scripts/${encodeURIComponent(scriptKey)}/logs`), value => value.body.logs?.some(entry => entry.message === 'reasoning-result:' + JSON.stringify({ stored: 'Stored thought', formatted: 'Aria[Thought]suffix:Reply' })));
        const input = { instanceId, commandId: 'reasoning-format-once', command: '/reasoning-format reasoning=Next Response' };
        expect((await request(slashPath, 'POST', input)).body.admitted).toBe(true);
        expect(await settled(instanceId, input.commandId)).toMatchObject({ status: 'done', result: { pipe: 'Aria[Next]suffix:Response' } });
        const committed = fs.readFileSync(path.join(directories.root, 'settings.json'));
        expect((await request(slashPath, 'POST', input)).body).toMatchObject({ admitted: false, status: 'done', result: { pipe: 'Aria[Next]suffix:Response' } });
        expect(fs.readFileSync(path.join(directories.root, 'settings.json'))).toEqual(committed);
        expect(readSettings(directories).extension_settings.variables.global.format_order).toBe('suffix');
        expect(fs.readFileSync(file)).toEqual(transcript);
    });

    test('sets reasoning through real Helper exports and duplicate HTTP command IDs never rewrite or replay', async () => {
        const session = { handle: 'slash-owner', directories, settings: {}, extensionSettings: {}, userName: 'Reader', characterAvatar: '' };
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria' } });
        createChat(session, 'Aria', 'reasoning-set', 'Greeting', 'Aria');
        const file = resolveChatPath(session, 'Aria', 'reasoning-set');
        const rows = fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
        Object.assign(rows[1], { extra: { opaque: 'keep' }, swipes: ['Greeting'], swipe_info: [{ extra: { reasoning: 'Saved thought' }, opaque: true }] });
        writeChat(file, rows);
        const configuration = settings();
        configuration.extension_settings.tavern_helper.script.scripts = [{ ...script, content: `
            const first = await triggerSlash('/reasoning-set at=0 collapse=true First');
            const second = await triggerSlashWithResult('/set-reasoning collapse=false Second');
            console.info('set-reasoning-result:' + JSON.stringify({ first, second }));
        ` }];
        writeSettings(directories, configuration);
        const { instanceId, commands } = await activate({ characterId: 'Aria', chatId: 'reasoning-set' });
        expect(commands.some(command => command.name === 'reasoning-set')).toBe(true);
        await eventually(() => request(`/tavern-helper/runtime/scripts/${encodeURIComponent(scriptKey)}/logs`), value => value.body.logs?.some(entry => entry.message === 'set-reasoning-result:' + JSON.stringify({ first: 'First', second: 'Second' })));
        const read = () => fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
        expect(read()).toEqual([rows[0], { ...rows[1], extra: { opaque: 'keep', reasoning: 'Second', reasoning_type: 'manual' } }]);
        const input = { instanceId, commandId: 'reasoning-set-once', command: '/incglobalvar reasoning_write_count | /reasoning-set at=0 HTTP thought' };
        expect((await request(slashPath, 'POST', input)).body.admitted).toBe(true);
        expect(await settled(instanceId, input.commandId)).toMatchObject({ status: 'done', result: { pipe: 'HTTP thought' } });
        const newer = read();
        newer[1].extra.reasoning = 'Newer external thought';
        writeChat(file, newer);
        const committed = fs.readFileSync(file), settingsCommitted = fs.readFileSync(path.join(directories.root, 'settings.json'));
        expect((await request(slashPath, 'POST', input)).body).toMatchObject({ admitted: false, status: 'done', result: { pipe: 'HTTP thought' } });
        expect(fs.readFileSync(file)).toEqual(committed);
        expect(fs.readFileSync(path.join(directories.root, 'settings.json'))).toEqual(settingsCommitted);
        expect(readSettings(directories).extension_settings.variables.global.reasoning_write_count).toBe(1);
    });

    test('runs ordered authorized Regex callbacks through Helper and HTTP with staged macro effects and durable toggle receipts', async () => {
        const session = { handle: 'slash-owner', directories, settings: {}, extensionSettings: {}, userName: 'Reader', characterAvatar: '' };
        const configuration = settings();
        configuration.oai_settings.preset_settings_openai = 'Regex preset';
        configuration.oai_settings.extensions = { regex_scripts: [
            { id: 'preset-ordered', scriptName: 'Ordered regex', findRegex: '/needle/g', replaceString: 'preset', placement: [2] },
            { id: 'preset-script', scriptName: 'Preset regex', findRegex: '/needle/g', replaceString: 'preset', placement: [2] },
        ] };
        configuration.extension_settings.regex = [
            { id: 'global-ordered', scriptName: 'Ordered regex', findRegex: '/needle/g', replaceString: 'global', placement: [2] },
            { id: 'global-ordered-shadow', scriptName: 'Ordered regex', findRegex: '/needle/g', replaceString: 'wrong global rule', placement: [2] },
            { id: 'global-macro', scriptName: 'Macro regex', findRegex: '/needle/g', replaceString: '{{incglobalvar::regex_macro_count}}masked', placement: [2] },
        ];
        configuration.extension_settings.character_allowed_regex = ['Aria.png'];
        configuration.extension_settings.preset_allowed_regex = { openai: ['Regex preset'] };
        configuration.extension_settings.tavern_helper.script.scripts = [{ ...script, content: `
            const ordered = await triggerSlashWithResult('/regex name="Ordered regex" needle');
            const presetState = await triggerSlashWithResult('/regex-state "Preset regex"');
            const preset = await triggerSlashWithResult('/regex name="Preset regex" needle');
            const characterState = await triggerSlashWithResult('/regex-state "Character regex"');
            const character = await triggerSlashWithResult('/regex name="Character regex" needle');
            const macro = await triggerSlashWithResult('/regex name="Macro regex" needle');
            const toggle = await triggerSlashWithResult('/regex-toggle state=on quiet=true "Character regex"');
            console.info('regex-helper:' + JSON.stringify({ ordered, presetState, preset, characterState, character, macro, toggle }));
        ` }];
        writeSettings(directories, configuration);
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria', extensions: { regex_scripts: [
            { id: 'character-ordered', scriptName: 'Ordered regex', findRegex: '/needle/g', replaceString: 'character', placement: [2] },
            { id: 'character-script', scriptName: 'Character regex', findRegex: '/needle/g', replaceString: 'character', placement: [2], opaque: { retained: true } },
            { id: 'character-preset-shadow', scriptName: 'Preset regex', findRegex: '/needle/g', replaceString: 'wrong source', placement: [2] },
        ] } } });
        createChat(session, 'Aria', 'regex-slash', 'Greeting', 'Aria');
        fs.writeFileSync(path.join(directories.openAI_Settings, 'Regex preset.json'), JSON.stringify({ prompts: [], prompt_order: [], extensions: { regex_scripts: [
            { id: 'preset-ordered', scriptName: 'Ordered regex', findRegex: '/needle/g', replaceString: 'preset', placement: [2] },
            { id: 'preset-script', scriptName: 'Preset regex', findRegex: '/needle/g', replaceString: 'preset', placement: [2] },
        ] } }));

        const { instanceId } = await activate({ characterId: 'Aria', chatId: 'regex-slash', presetName: 'Regex preset' });
        const logsPath = `/tavern-helper/runtime/scripts/${encodeURIComponent(scriptKey)}/logs`;
        const expectedHelperLog = 'regex-helper:' + JSON.stringify({ ordered: 'global', presetState: 'true', preset: 'preset', characterState: 'true', character: 'character', macro: '1masked', toggle: 'Character regex' });
        await eventually(() => request(logsPath), value => value.body.logs?.some(entry => entry.message === expectedHelperLog));
        expect(readSettings(directories).extension_settings.variables.global.regex_macro_count).toBe(1);

        const macroInput = { instanceId, commandId: 'regex-macro-once', command: '/regex name="Macro regex" needle' };
        expect((await request(slashPath, 'POST', macroInput)).body.admitted).toBe(true);
        expect(await settled(instanceId, macroInput.commandId)).toMatchObject({ status: 'done', result: { pipe: '2masked' } });
        const afterMacro = fs.readFileSync(path.join(directories.root, 'settings.json'));
        expect((await request(slashPath, 'POST', macroInput)).body).toMatchObject({ admitted: false, status: 'done', result: { pipe: '2masked' } });
        expect(readSettings(directories).extension_settings.variables.global.regex_macro_count).toBe(2);
        expect(fs.readFileSync(path.join(directories.root, 'settings.json'))).toEqual(afterMacro);

        const toggle = { instanceId, commandId: 'regex-toggle-character-once', command: '/regex-toggle quiet=true "Character regex"' };
        expect((await request(slashPath, 'POST', toggle)).body.admitted).toBe(true);
        expect(await settled(instanceId, toggle.commandId)).toMatchObject({ status: 'done', result: { pipe: 'Character regex' } });
        const savedCharacter = await readCharacter(session, 'Aria');
        expect(savedCharacter.data.extensions.regex_scripts.find(rule => rule.id === 'character-script').disabled).toBe(true);
        expect(savedCharacter.data.extensions.regex_scripts.find(rule => rule.id === 'character-script').opaque).toEqual({ retained: true });
        expect(readSettings(directories).extension_settings.character_allowed_regex).toEqual(['Aria.png']);
        const characterState = { instanceId, commandId: 'regex-character-state-after-toggle', command: '/regex-state "Character regex"' };
        expect((await request(slashPath, 'POST', characterState)).body.admitted).toBe(true);
        expect(await settled(instanceId, characterState.commandId)).toMatchObject({ status: 'done', result: { pipe: 'false' } });

        const afterToggle = fs.readFileSync(path.join(directories.characters, 'Aria.png'));
        expect((await request(slashPath, 'POST', toggle)).body).toMatchObject({ admitted: false, status: 'done', result: { pipe: 'Character regex' } });
        expect(fs.readFileSync(path.join(directories.characters, 'Aria.png'))).toEqual(afterToggle);
        expect((await readCharacter(session, 'Aria')).data.extensions.regex_scripts.find(rule => rule.id === 'character-script').disabled).toBe(true);
    });

    test('cancelling an active local macro generation fences Regex writes until a fresh invocation', async () => {
        const session = { handle: 'slash-owner', directories, settings: {}, extensionSettings: {}, userName: 'Reader', characterAvatar: '' };
        const configuration = settings();
        configuration.extension_settings.regex = [{ id: 'local-macro-regex', scriptName: 'Local macro regex', findRegex: '/needle/g', replaceString: '{{incvar::regex_local_count}}masked', placement: [2] }];
        writeSettings(directories, configuration);
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria' } });
        createChat(session, 'Aria', 'regex-local-fence', 'Greeting', 'Aria');
        const { instanceId } = await activate({ characterId: 'Aria', chatId: 'regex-local-fence' });
        const file = resolveChatPath(session, 'Aria', 'regex-local-fence');
        const before = fs.readFileSync(file);
        const record = createGeneration({ handle: session.handle, directories, clientRequestId: 'regex-local-fence-generation', characterId: 'Aria', chatId: 'regex-local-fence', type: 'normal' }).record;
        try {
            const blocked = { instanceId, commandId: 'regex-local-fence-blocked', command: '/regex name="Local macro regex" needle' };
            expect((await request(slashPath, 'POST', blocked)).body.admitted).toBe(true);
            expect(await settled(instanceId, blocked.commandId)).toMatchObject({ status: 'error' });
            expect(fs.readFileSync(file)).toEqual(before);

            expect((await request(`/generations/${record.requestId}/cancel`, 'POST', {})).status).toBe(202);
            expect(record.controller.signal.aborted).toBe(true);
            expect((await request(slashPath, 'POST', blocked)).body).toMatchObject({ admitted: false, status: 'error' });
            expect(fs.readFileSync(file)).toEqual(before);
            const fresh = { instanceId, commandId: 'regex-local-fence-fresh', command: '/regex name="Local macro regex" needle' };
            expect((await request(slashPath, 'POST', fresh)).body.admitted).toBe(true);
            expect(await settled(instanceId, fresh.commandId)).toMatchObject({ status: 'done', result: { pipe: '1masked' } });
            const saved = fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
            expect(saved[0].chat_metadata.variables).toMatchObject({ regex_local_count: 1 });
            expect(saved.slice(1)).toEqual(before.toString('utf8').trim().split('\n').map(JSON.parse).slice(1));
        } finally { fail(record, 'test_cleanup', 'Test finished.'); }
    });

    test('rejects scoped Regex execution and toggles without a pre-existing scope grant', async () => {
        const session = { handle: 'slash-owner', directories, settings: {}, extensionSettings: {}, userName: 'Reader', characterAvatar: '' };
        const configuration = settings();
        configuration.extension_settings.character_allowed_regex = [];
        writeSettings(directories, configuration);
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria', extensions: { regex_scripts: [
            { id: 'unapproved-character-regex', scriptName: 'Unapproved scoped regex', findRegex: '/needle/g', replaceString: 'changed', placement: [2] },
        ] } } });
        createChat(session, 'Aria', 'regex-scope-denied', 'Greeting', 'Aria');
        const { instanceId } = await activate({ characterId: 'Aria', chatId: 'regex-scope-denied' });
        const settingsBefore = fs.readFileSync(path.join(directories.root, 'settings.json'));
        const cardPath = path.join(directories.characters, 'Aria.png');
        const cardBefore = fs.readFileSync(cardPath);
        for (const [commandId, command] of [
            ['regex-unapproved-execution', '/regex name="Unapproved scoped regex" needle'],
            ['regex-unapproved-toggle', '/regex-toggle quiet=true "Unapproved scoped regex"'],
        ]) {
            const input = { instanceId, commandId, command };
            expect((await request(slashPath, 'POST', input)).body.admitted).toBe(true);
            expect(await settled(instanceId, commandId)).toMatchObject({ status: 'error' });
            expect(fs.readFileSync(path.join(directories.root, 'settings.json'))).toEqual(settingsBefore);
            expect(fs.readFileSync(cardPath)).toEqual(cardBefore);
        }
        expect(readSettings(directories).extension_settings.character_allowed_regex).toEqual([]);
    });

    test('native reasoning context splits only the first literal block and reads current trim settings without regex effects', async () => {
        const { file, run } = await reloadFixture('character', [{ chat_metadata: {} }, { mes: 'body' }], `
            const parse = ctx.parseReasoningFromString;
            ctx.registerSlashCommand('split-thought', () => JSON.stringify([
                parse('  [.*] step\\ntwo [/+] reply [.*]last[/+] '),
                SillyTavern.parseReasoningFromString('intro [.*] step [/+] reply '),
                parse('intro [.*] step [/+] reply ', { strict: false }),
                parse('  [.*] incomplete '), parse('  [.*][/+] reply '),
                parse('  <x> body </x> text ', {}, { prefix: '<x>', suffix: '</x>' }),
                parse('unmatched', {}, { prefix: '<x>' }), parse(42),
            ]));
        `);
        const before = fs.readFileSync(file);
        const config = readSettings(directories);
        config.extension_settings.regex = [{ id: 'context-effects', scriptName: 'Effects', findRegex: '/step/g', replaceString: 'masked', placement: [6] }];
        for (const trim of [true, false]) {
            config.power_user = { ...config.power_user, trim_spaces: trim, reasoning: { prefix: '[.*]', suffix: '[/+]', auto_parse: false } };
            writeSettings(directories, config);
            const pair = (reasoning, content) => ({ reasoning: trim ? reasoning.trim() : reasoning, content: trim ? content.trim() : content });
            expect(JSON.parse((await run('/split-thought')).result.pipe)).toEqual([
                pair(' step\ntwo ', ' reply [.*]last[/+] '), { reasoning: '', content: 'intro [.*] step [/+] reply ' },
                pair(' step ', 'intro  reply '), { reasoning: '', content: '  [.*] incomplete ' }, pair('', ' reply '),
                pair(' body ', ' text '), null, { reasoning: '', content: '42' },
            ]);
        }
        expect(fs.readFileSync(file)).toEqual(before);
    });

    test('native reasoning context requires an exact template name and returns detached public delimiters without selecting', async () => {
        const { run } = await reloadFixture('character', [{ chat_metadata: {} }, { mes: 'body' }], `
            ctx.registerSlashCommand('named-thought', () => {
                const lookup = ctx.getReasoningTemplateByName;
                const first = lookup('Named thought');
                first.prefix = 'changed';
                const current = SillyTavern.getReasoningTemplateByName('Named thought');
                let mismatch;
                try { lookup('named thought'); } catch (error) { mismatch = error.message; }
                return JSON.stringify([current, ctx.parseReasoningFromString('<r>step</r>text', {}, current), mismatch]);
            });
        `);
        const settings = readSettings(directories), file = path.join(directories.reasoning, 'Named thought.json');
        const template = { name: 'Named thought', prefix: '<r>', suffix: '</r>', separator: '\n' };
        const stored = JSON.stringify({ ...template, opaque: 'not public', auto_parse: true });
        fs.writeFileSync(file, stored);
        expect(JSON.parse((await run('/named-thought')).result.pipe)).toEqual([
            template, { reasoning: 'step', content: 'text' }, 'Unknown reasoning template name: "named thought"',
        ]);
        expect(fs.readFileSync(file, 'utf8')).toBe(stored);
        expect(readSettings(directories).power_user.reasoning).toEqual(settings.power_user.reasoning);
    });

    test('parses reasoning storage regex through actual Helper exports and observes HTTP macro effects without replay', async () => {
        const session = { handle: 'slash-owner', directories, settings: {}, extensionSettings: {}, userName: 'Reader', characterAvatar: '' };
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria' } });
        createChat(session, 'Aria', 'parse', 'Greeting', 'Aria');
        const file = resolveChatPath(session, 'Aria', 'parse'), transcript = fs.readFileSync(file);
        const configuration = settings();
        configuration.power_user = { experimental_macro_engine: true, trim_spaces: true, reasoning: { prefix: '<think>', suffix: '</think>', auto_parse: false } };
        configuration.extension_settings.regex = [{ id: 'parse-effects', scriptName: 'Parse effects', findRegex: '/step/g', replaceString: '{{incglobalvar::parse_count}}masked', placement: [6] }];
        configuration.extension_settings.tavern_helper.script.scripts = [{ ...script, content: `
            const thought = await triggerSlash('/reasoning-parse return=reasoning <think> step </think> Reply');
            const content = await triggerSlashWithResult('/parse-reasoning return=content <think> step </think> Reply');
            console.info('parsed:' + JSON.stringify({ thought, content }));
        ` }];
        writeSettings(directories, configuration);
        const { instanceId } = await activate({ characterId: 'Aria', chatId: 'parse' });
        await eventually(() => request(`/tavern-helper/runtime/scripts/${encodeURIComponent(scriptKey)}/logs`), value => value.body.logs?.some(entry => entry.message === 'parsed:' + JSON.stringify({ thought: '1masked', content: 'Reply' })));
        const input = { instanceId, commandId: 'reasoning-parse-once', command: '/parse-reasoning return=reasoning <think>step</think>' };
        expect((await request(slashPath, 'POST', input)).body.admitted).toBe(true);
        expect(await settled(instanceId, input.commandId)).toMatchObject({ status: 'done', result: { pipe: '2masked' } });
        expect((await request(slashPath, 'POST', input)).body).toMatchObject({ admitted: false, status: 'done', result: { pipe: '2masked' } });
        expect(readSettings(directories).extension_settings.variables.global.parse_count).toBe(2);
        expect(fs.readFileSync(file)).toEqual(transcript);
    });

    test('preserves quoted arithmetic and persistent fuzzy operands through real Helper exports and never replays HTTP writes', async () => {
        const configuration = settings();
        configuration.extension_settings.tavern_helper.script.scripts = [{ ...script, content: `
            const sum = await triggerSlash('/let key="named number" 7 | /add 2 "named number"');
            const product = await triggerSlashWithResult('/setglobalvar key="named number" 7 | /mul 2 "named number"');
            const flags = await triggerSlash('/let flags {} | /var key=flags index=enabled as=boolean yes | /var flags');
            const trimmed = await triggerSlash('/let flags {} | /var key=flags index=enabled as=boolean " ON " | /var flags');
            const items = await triggerSlashWithResult('/let items [1,2,3] | /var key=items index=length as=number 1 | /var items');
            const fuzzy = await triggerSlash('/setglobalvar key=choices ["source"] | /let choices ["scoped"] | /fuzzy mode=best threshold=0 list=choices source');
            const fuzzyAlias = await triggerSlashWithResult('/let choices ["scoped"] | /fuzzy mode=best threshold=0 list=choices source');
            console.info('arithmetic-result:' + JSON.stringify({ sum, product, flags, trimmed, items, fuzzy, fuzzyAlias }));
        ` }];
        writeSettings(directories, configuration);
        const { instanceId } = await activate();
        const logsPath = `/tavern-helper/runtime/scripts/${encodeURIComponent(scriptKey)}/logs`;
        await eventually(() => request(logsPath), value => value.body.logs?.some(entry => entry.message === 'arithmetic-result:' + JSON.stringify({ sum: '9', product: '14', flags: '{"enabled":false}', trimmed: '{"enabled":true}', items: '[1]', fuzzy: 'source', fuzzyAlias: 'source' })));
        const input = { instanceId, commandId: 'quoted-arithmetic-once', command: '/incglobalvar arithmetic-count | /sub 20 "named number" | /setglobalvar key=arithmetic-result {{pipe}} | /let choices ["scoped"] | /fuzzy mode=best threshold=0 list=choices source | /setglobalvar key=fuzzy-result {{pipe}}' };
        expect((await request(slashPath, 'POST', input)).body.admitted).toBe(true);
        expect(await settled(instanceId, input.commandId)).toMatchObject({ status: 'done', result: { pipe: 'source' } });
        expect(readSettings(directories).extension_settings.variables.global).toMatchObject({ 'named number': '7', 'arithmetic-count': 1, 'arithmetic-result': '13', 'fuzzy-result': 'source' });
        const committed = fs.readFileSync(path.join(directories.root, 'settings.json'));
        expect((await request(slashPath, 'POST', input)).body).toMatchObject({ admitted: false, status: 'done', result: { pipe: 'source' } });
        expect(fs.readFileSync(path.join(directories.root, 'settings.json'))).toEqual(committed);
    });

    test('runs quoted control-flow bodies through real Helper exports and duplicate HTTP observations never repeat loop writes', async () => {
        const configuration = settings();
        configuration.extension_settings.tavern_helper.script.scripts = [{ ...script, content: `
            const repeated = await triggerSlash('/times 3 "/incglobalvar helper-loop"');
            const conditional = await triggerSlashWithResult('/if left=1 "/pass alpha" "beta"');
            const whileResult = await triggerSlash('/let n 0 | /while left=n right=0 "/var n alpha" "beta" | /var n');
            console.info('control-flow-result:' + JSON.stringify({ repeated, conditional, whileResult }));
        ` }];
        writeSettings(directories, configuration);
        const { instanceId } = await activate();
        const logsPath = `/tavern-helper/runtime/scripts/${encodeURIComponent(scriptKey)}/logs`;
        await eventually(() => request(logsPath), value => value.body.logs?.some(entry => entry.message === 'control-flow-result:' + JSON.stringify({ repeated: '3', conditional: 'alpha beta', whileResult: 'alpha beta' })));
        const input = { instanceId, commandId: 'quoted-loop-once', command: '/times "2" "/incglobalvar helper-loop"' };
        expect((await request(slashPath, 'POST', input)).body.admitted).toBe(true);
        expect(await settled(instanceId, input.commandId)).toMatchObject({ status: 'done', result: { pipe: '5' } });
        expect(readSettings(directories).extension_settings.variables.global['helper-loop']).toBe(5);
        const committed = fs.readFileSync(path.join(directories.root, 'settings.json'));
        expect((await request(slashPath, 'POST', input)).body).toMatchObject({ admitted: false, status: 'done', result: { pipe: '5' } });
        expect(fs.readFileSync(path.join(directories.root, 'settings.json'))).toEqual(committed);
    });

    test('round-trips stored closures through real Helper exports and never repeats an observed HTTP invocation', async () => {
        const source = ' x=default /incglobalvar closure-count | /pass {{var::x}}:{{var::y}} ';
        const configuration = settings();
        configuration.extension_settings.tavern_helper.script.scripts = [{ ...script, content: `
            const source = await triggerSlash(${JSON.stringify(`/closure-serialize {:${source}:} | /setglobalvar key=helper-closure`)});
            const value = await triggerSlashWithResult('/getglobalvar helper-closure | /closure-deserialize | /let f {{pipe}} | /let y helper | /:f x=actual');
            console.info('closure-result:' + JSON.stringify({ source, value }));
        ` }];
        writeSettings(directories, configuration);
        const catalog = await activate();
        const logsPath = `/tavern-helper/runtime/scripts/${encodeURIComponent(scriptKey)}/logs`;
        await eventually(() => request(logsPath), value => value.body.logs?.some(entry => entry.message === 'closure-result:' + JSON.stringify({ source, value: 'actual:helper' })));
        const input = { instanceId: catalog.instanceId, commandId: 'restored-closure', command: '/getglobalvar helper-closure | /closure-deserialize | /let f {{pipe}} | /let y http | /:f x=second' };
        expect((await request(slashPath, 'POST', input)).body.admitted).toBe(true);
        expect(await settled(catalog.instanceId, input.commandId)).toMatchObject({ status: 'done', result: { pipe: 'second:http' } });
        expect(readSettings(directories).extension_settings.variables.global['closure-count']).toBe(2);
        const committed = fs.readFileSync(path.join(directories.root, 'settings.json'));
        expect((await request(slashPath, 'POST', input)).body).toMatchObject({ admitted: false, status: 'done', result: { pipe: 'second:http' } });
        expect(fs.readFileSync(path.join(directories.root, 'settings.json'))).toEqual(committed);
    });

    test('forcesave drains real Helper script saves and duplicate HTTP commands never repeat earlier writes', async () => {
        const session = { handle: 'slash-owner', directories, settings: {}, extensionSettings: {}, userName: 'Reader', characterAvatar: '' };
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria', description: '' } });
        createChat(session, 'Aria', 'force-save', 'Retained greeting', 'Aria');
        const file = resolveChatPath(session, 'Aria', 'force-save');
        const transcript = fs.readFileSync(file);
        const configuration = settings();
        configuration.extension_settings.tavern_helper.script.scripts = [{ ...script, content: `
            insertOrAssignVariables({ forceMarker: 1 }, { type: 'script' });
            const first = await triggerSlash('/forcesave');
            insertOrAssignVariables({ forceMarker: 2 }, { type: 'script' });
            const second = await triggerSlashWithResult('/forcesave');
            console.info('forcesave-result:' + JSON.stringify({ first, second }));
        ` }];
        writeSettings(directories, configuration);
        const rendered = await request('/chats/force-save/render', 'POST', { characterId: 'Aria' });
        const view = { epoch: randomUUID(), revision: rendered.body.revision, headerPresent: rendered.body.headerPresent, nodes: [] };
        const surfacePath = '/tavern-helper/display/surface';
        const connected = await request(surfacePath, 'POST', { selection: { kind: 'character', id: 'Aria', chatId: 'force-save' }, view });
        expect(connected.status).toBe(200);
        const surface = { surfaceId: connected.body.surfaceId, view };
        const mountSuccess = async () => {
            const toast = (await eventually(() => request(surfacePath + '/poll', 'POST', surface), value => value.body.commands?.length === 1)).body.commands[0];
            expect(toast).toMatchObject({ action: 'showToast', text: 'Chat and settings saved.', severity: 'success', format: 'text' });
            expect((await request(surfacePath + '/ack', 'POST', { ...surface, commandId: toast.id, ok: true, result: { shown: true } })).status).toBe(200);
        };
        const { instanceId, commands } = await activate({ characterId: 'Aria', chatId: 'force-save' });
        expect(commands.some(command => command.name === 'forcesave')).toBe(true);
        const logsPath = `/tavern-helper/runtime/scripts/${encodeURIComponent(scriptKey)}/logs`;
        await mountSuccess();
        await mountSuccess();
        await eventually(() => request(logsPath), value => value.body.logs?.some(entry => entry.message === 'forcesave-result:' + JSON.stringify({ first: '', second: '' })));
        expect(readSettings(directories).extension_settings.tavern_helper.script.scripts[0].data).toMatchObject({ forceMarker: 2 });
        expect(fs.readFileSync(file)).toEqual(transcript);
        const input = { instanceId, commandId: 'force-save-once', command: '/incglobalvar force-save-count | /forcesave' };
        expect((await request(slashPath, 'POST', input)).body.admitted).toBe(true);
        expect((await observe(instanceId, input.commandId)).body.finishedAt).toBeUndefined();
        expect((await request(slashPath, 'POST', input)).body.admitted).toBe(false);
        await mountSuccess();
        expect(await settled(instanceId, input.commandId)).toMatchObject({ status: 'done', result: { pipe: '' } });
        expect(readSettings(directories).extension_settings.variables.global['force-save-count']).toBe(1);
        const saved = fs.readFileSync(path.join(directories.root, 'settings.json'));
        expect((await request(slashPath, 'POST', input)).body).toMatchObject({ admitted: false, status: 'done', result: { pipe: '' } });
        expect(fs.readFileSync(path.join(directories.root, 'settings.json'))).toEqual(saved);
        expect(fs.readFileSync(file)).toEqual(transcript);
        expect((await request(surfacePath + '/poll', 'POST', surface)).body.commands).toEqual([]);
    });

    test('stops non-Helper chat work through real Helper Slash and never replays an old stop against a later admission', async () => {
        const session = { handle: 'slash-owner', directories, settings: {}, extensionSettings: {}, userName: 'Reader', characterAvatar: '' };
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria', description: '' } });
        createChat(session, 'Aria', 'stop-generation', 'Retained greeting', 'Aria');
        const file = resolveChatPath(session, 'Aria', 'stop-generation');
        const transcript = fs.readFileSync(file);
        const configuration = settings();
        configuration.extension_settings.tavern_helper.script.scripts = [{ ...script,
            content: `console.info('source-stop:' + await triggerSlash('/stop'));` }];
        writeSettings(directories, configuration);
        const { instanceId } = await activate({ characterId: 'Aria', chatId: 'stop-generation' });
        await eventually(() => request(`/tavern-helper/runtime/scripts/${encodeURIComponent(scriptKey)}/logs`),
            value => value.body.logs?.some(entry => entry.message === 'source-stop:false'));
        const records = [];
        try {
            const admit = key => {
                const { record } = createGeneration({ handle: session.handle, directories, clientRequestId: key,
                    characterId: 'Aria', chatId: 'stop-generation', type: 'normal' });
                records.push(record);
                return record;
            };
            const first = admit('first-non-helper-generation');
            const input = { instanceId, commandId: 'stop-first-generation', command: '/stop' };
            expect((await request(slashPath, 'POST', input)).body.admitted).toBe(true);
            expect(await settled(instanceId, input.commandId)).toMatchObject({ status: 'done', result: { pipe: 'true' } });
            expect(first.controller.signal.aborted).toBe(true);
            expect(first).toMatchObject({ status: 'cancelled', cancelOutcome: 'cancelled', committed: false });
            const later = admit('later-non-helper-generation');
            expect((await request(slashPath, 'POST', input)).body).toMatchObject({ admitted: false, status: 'done', result: { pipe: 'true' } });
            expect(later).toMatchObject({ status: 'accepted', cancelRequested: false });
            expect(later.controller.signal.aborted).toBe(false);
            const next = { instanceId, commandId: 'stop-later-generation', command: '/generate-stop' };
            expect((await request(slashPath, 'POST', next)).body.admitted).toBe(true);
            expect(await settled(instanceId, next.commandId)).toMatchObject({ status: 'done', result: { pipe: 'true' } });
            expect(later.controller.signal.aborted).toBe(true);
            expect(fs.readFileSync(file)).toEqual(transcript);
        } finally { for (const record of records) fail(record, 'test_cleanup', 'Test finished.'); }
    });

    test('rerolls real Helper pick macros and does not replay duplicate or cancelled seed changes', async () => {
        const session = { handle: 'slash-owner', directories, settings: {}, extensionSettings: {}, userName: 'Reader', characterAvatar: '' };
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria', description: '' } });
        createChat(session, 'Aria', 'pick-reroll', 'Stored greeting', 'Aria');
        const file = resolveChatPath(session, 'Aria', 'pick-reroll');
        const original = fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
        original[0].chat_metadata = { ...original[0].chat_metadata, chat_id_hash: 927, opaque: { retained: true } };
        writeChat(file, original);
        const template = '{{pick::' + Array.from({ length: 64 }, (_, index) => 'choice-' + index).join('::') + '}}';
        const configuration = settings();
        configuration.power_user = { experimental_macro_engine: true };
        configuration.extension_settings.tavern_helper.script.scripts = [{ ...script, content: `
            await triggerSlash('/reroll-pick 19');
            const first = substitudeMacros(${JSON.stringify(template)});
            await triggerSlashWithResult('/reroll-pick 41');
            const second = substitudeMacros(${JSON.stringify(template)});
            await triggerSlash('/reroll-pick 19');
            console.info('pick-result:' + JSON.stringify({ first, second, restored: substitudeMacros(${JSON.stringify(template)}) }));
        ` }];
        writeSettings(directories, configuration);
        const { instanceId } = await activate({ characterId: 'Aria', chatId: 'pick-reroll' });
        const logsPath = `/tavern-helper/runtime/scripts/${encodeURIComponent(scriptKey)}/logs`;
        const logs = await eventually(() => request(logsPath), value => value.body.logs?.some(entry => entry.message.startsWith('pick-result:')));
        const picked = JSON.parse(logs.body.logs.find(entry => entry.message.startsWith('pick-result:')).message.slice('pick-result:'.length));
        expect(picked.first).toMatch(/^choice-\d+$/);
        expect(picked.second).toMatch(/^choice-\d+$/);
        expect(picked.first).not.toBe(picked.second);
        expect(picked.restored).toBe(picked.first);
        const input = { instanceId, commandId: 'reroll-once', command: '/reroll-pick' };
        expect((await request(slashPath, 'POST', input)).body.admitted).toBe(true);
        expect(await settled(instanceId, input.commandId)).toMatchObject({ status: 'done', result: { pipe: '20' } });
        const expected = structuredClone(original); expected[0].chat_metadata.pick_reroll_seed = 20;
        expect(fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse)).toEqual(expected);
        const committed = fs.readFileSync(file);
        expect((await request(slashPath, 'POST', input)).body).toMatchObject({ admitted: false, status: 'done', result: { pipe: '20' } });
        expect(fs.readFileSync(file)).toEqual(committed);
        const pending = { instanceId, commandId: 'cancel-reroll', command: '/setglobalvar key=reroll-started yes | /delay 5000 | /reroll-pick' };
        expect((await request(slashPath, 'POST', pending)).body.admitted).toBe(true);
        await eventually(() => request('/macro-variables/global'), value => value.body.variables['reroll-started'] === 'yes');
        expect((await request(`${slashPath}/${pending.commandId}/cancel`, 'POST', { instanceId })).status).toBe(200);
        expect(await settled(instanceId, pending.commandId)).toMatchObject({ status: 'cancelled' });
        expect((await request(slashPath, 'POST', pending)).body).toMatchObject({ admitted: false, status: 'cancelled' });
        expect(fs.readFileSync(file)).toEqual(committed);
    });

    test('shares source preset creation order across real script instances and uses it for deletion and rename fallback', async () => {
        const initial = 'Source catalog initial', first = 'ZZZ source first', second = 'AAA source second', third = 'MMM source third', renamed = '000 source renamed', activeRenamed = 'ZZZ source active renamed';
        const configuration = settings();
        configuration.oai_settings.preset_settings_openai = initial;
        fs.writeFileSync(path.join(directories.openAI_Settings, `${initial}.json`), JSON.stringify({ prompts: [], prompt_order: [{ character_id: 100001, order: [] }], extensions: { tavern_helper: { scripts: [], variables: {} } } }));
        configuration.extension_settings.tavern_helper.script.scripts = [{ ...script, content: `
            for (const name of getPresetNames()) if (name !== 'in_use' && name !== ${JSON.stringify(initial)}) await deletePreset(name);
            await createPreset(${JSON.stringify(first)});
            await createPreset(${JSON.stringify(second)});
            await createOrReplacePreset(${JSON.stringify(third)});
            await createOrReplacePreset(${JSON.stringify(first)});
            console.info('source-created:' + JSON.stringify(getPresetNames()));
            await setPreset(${JSON.stringify(second)}, { settings: { temperature: 0.24 } });
            await setPreset(${JSON.stringify(third)}, { settings: { temperature: 0.86 } });
            await renamePreset(${JSON.stringify(second)}, ${JSON.stringify(renamed)});
            await deletePreset(${JSON.stringify(initial)});
            console.info('source-delete-fallback:' + getLoadedPresetName());
            await renamePreset(${JSON.stringify(first)}, ${JSON.stringify(activeRenamed)});
            console.info('source-rename-fallback:' + getLoadedPresetName());
            console.info('source-catalog-before-collision:' + JSON.stringify(getPresetNames()));
            const collision = await renamePreset(${JSON.stringify(third)}, ${JSON.stringify(renamed)});
            console.info('source-collision-result:' + JSON.stringify({ result: collision, selected: getLoadedPresetName(), temperature: getPreset(${JSON.stringify(renamed)}).settings.temperature }));
            const sameName = await renamePreset(${JSON.stringify(renamed)}, ${JSON.stringify(renamed)});
            console.info('source-same-name-result:' + JSON.stringify({ result: sameName, selected: getLoadedPresetName() }));
            console.info('source-catalog-complete:' + JSON.stringify(getPresetNames()));
        ` }, { ...script, id: 'catalog-inspector', content: "console.info('source-catalog-view:' + JSON.stringify({ names: getPresetNames(), selected: await triggerSlash('/preset') }));" }];
        writeSettings(directories, configuration);
        await activate({ presetName: initial });
        const logs = await eventually(() => request(`/tavern-helper/runtime/scripts/${encodeURIComponent(scriptKey)}/logs`), value => value.body.logs?.some(entry => entry.message.startsWith('source-catalog-complete:')), 400);
        const messages = logs.body.logs.map(entry => entry.message);
        expect(messages).toContain('source-created:' + JSON.stringify(['in_use', initial, first, second, third]));
        expect(messages).toContain('source-delete-fallback:' + first);
        expect(messages).toContain('source-rename-fallback:' + third);
        expect(messages).toContain('source-catalog-before-collision:' + JSON.stringify(['in_use', third, renamed, activeRenamed]));
        expect(messages).toContain('source-collision-result:' + JSON.stringify({ result: true, selected: renamed, temperature: 0.24 }));
        expect(messages).toContain('source-same-name-result:' + JSON.stringify({ result: true, selected: activeRenamed }));
        const names = ['in_use', activeRenamed];
        expect(messages).toContain('source-catalog-complete:' + JSON.stringify(names));
        const inspectorPath = `/tavern-helper/runtime/scripts/${encodeURIComponent('global:global:catalog-inspector')}`;
        expect((await request(`${inspectorPath}/reload`, 'POST', {})).status).toBe(200);
        const inspected = await eventually(() => request(`${inspectorPath}/logs`), value => value.body.logs?.some(entry => entry.message.startsWith('source-catalog-view:')));
        expect(inspected.body.logs.map(entry => entry.message)).toContain('source-catalog-view:' + JSON.stringify({ names, selected: activeRenamed }));
        expect(readSettings(directories).oai_settings.preset_settings_openai).toBe(activeRenamed);
    });

    test.each(['replacePreset', 'createOrReplacePreset'])('%s drains earlier variable saves and synchronizes in_use without detaching running preset-script data', async method => {
        const name = 'Source live preset scope';
        const presetScript = { ...script, id: 'live-preset-data', data: { retainedScriptData: 1 }, content: `
            eventOn('source-preset-write-script', () => insertOrAssignVariables({ afterInUse: true }, { type: 'script' }));
            console.info('source-preset-listener-ready');
        ` };
        const extensions = { vendor: { retained: true }, tavern_helper: { scripts: [presetScript], variables: { retained: 1 } } };
        const file = path.join(directories.openAI_Settings, `${name}.json`);
        fs.writeFileSync(file, JSON.stringify({ prompts: [], prompt_order: [{ character_id: 100001, order: [] }], extensions }));
        const configuration = settings();
        Object.assign(configuration.oai_settings, { preset_settings_openai: name, extensions, api_key: 'private-live-preset' });
        configuration.extension_settings.tavern_helper.script.enabled.presets = [name];
        configuration.extension_settings.tavern_helper.script.scripts = [{ ...script, content: `
            await setPreset('in_use', { extensions: { tavern_helper: { variables: { savedByPreset: 7 } } } });
            console.info('source-scope-after-preset:' + JSON.stringify(getVariables({ type: 'preset' })));
            replaceVariables({ ...getVariables({ type: 'preset' }), savedByScope: 8 }, { type: 'preset' });
            await ${method}('in_use', getPreset('in_use'));
            console.info('source-live-after-scope:' + JSON.stringify(getPreset('in_use').extensions.tavern_helper.variables));
        ` }];
        writeSettings(directories, configuration);
        await activate({ presetName: name });
        const logs = await eventually(() => request(`/tavern-helper/runtime/scripts/${encodeURIComponent(scriptKey)}/logs`), value => value.body.logs?.some(entry => entry.message.startsWith('source-live-after-scope:')));
        const readLog = prefix => JSON.parse(logs.body.logs.find(entry => entry.message.startsWith(prefix)).message.slice(prefix.length));
        expect(readLog('source-scope-after-preset:')).toEqual({ retained: 1, savedByPreset: 7 });
        expect(readLog('source-live-after-scope:')).toEqual({ retained: 1, savedByPreset: 7, savedByScope: 8 });
        const presetKey = `preset:${name}:live-preset-data`;
        await eventually(() => request(`/tavern-helper/runtime/scripts/${encodeURIComponent(presetKey)}/logs`), value => value.body.logs?.some(entry => entry.message === 'source-preset-listener-ready'));
        expect((await request('/tavern-helper/runtime/events', 'POST', { event: 'source-preset-write-script' })).status).toBe(200);
        await eventually(() => JSON.parse(fs.readFileSync(file, 'utf8')), value => value.extensions.tavern_helper.scripts[0].data.afterInUse === true);
        const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
        expect(saved.extensions.tavern_helper.variables).toEqual({ retained: 1, savedByPreset: 7, savedByScope: 8 });
        expect(saved.extensions.tavern_helper.scripts[0].data).toEqual({ retainedScriptData: 1, afterInUse: true });
        const active = readSettings(directories);
        expect(active.oai_settings.api_key).toBe('private-live-preset');
        expect(active.oai_settings.extensions.vendor).toEqual({ retained: true });
        expect(JSON.stringify(logs.body)).not.toContain('private-live-preset');
    });

    test('rejects an in_use updater after real preset selection leaves and returns to the same public settings', async () => {
        const first = 'Source scope ABA original', second = 'Source scope ABA other';
        const raw = { temperature: 0.7, prompts: [], prompt_order: [{ character_id: 100001, order: [] }], extensions: { tavern_helper: { scripts: [], variables: { retained: 1 } } } };
        for (const name of [first, second]) fs.writeFileSync(path.join(directories.openAI_Settings, `${name}.json`), JSON.stringify(raw));
        const configuration = settings(); configuration.oai_settings.preset_settings_openai = first;
        configuration.extension_settings.tavern_helper.script.scripts = [{ ...script, content: `
            await loadPreset(${JSON.stringify(second)}); await loadPreset(${JSON.stringify(first)});
            let failure = '';
            try {
                await updatePresetWith('in_use', async value => {
                    await loadPreset(${JSON.stringify(second)}); await loadPreset(${JSON.stringify(first)});
                    value.extensions.tavern_helper.variables.late = 'must not publish';
                    return value;
                });
            } catch (error) { failure = String(error); }
            console.info('source-scope-fence:' + JSON.stringify({ failure, variables: getVariables({ type: 'preset' }), active: getLoadedPresetName() }));
        ` }];
        writeSettings(directories, configuration);
        await activate({ presetName: first });
        const logs = await eventually(() => request(`/tavern-helper/runtime/scripts/${encodeURIComponent(scriptKey)}/logs`), value => value.body.logs?.some(entry => entry.message.startsWith('source-scope-fence:')), 400);
        const result = JSON.parse(logs.body.logs.find(entry => entry.message.startsWith('source-scope-fence:')).message.slice('source-scope-fence:'.length));
        expect(result).toEqual({ failure: expect.stringMatching(/Preset scope changed/), variables: { retained: 1 }, active: first });
        expect(readSettings(directories).oai_settings.extensions.tavern_helper.variables).toEqual({ retained: 1 });
        for (const name of [first, second]) expect(JSON.parse(fs.readFileSync(path.join(directories.openAI_Settings, `${name}.json`), 'utf8'))).toEqual(raw);
    });

    test('runs source Instruct switches through real Helper exports and never replays HTTP or cancelled changes', async () => {
        const configuration = settings();
        const instruct = { enabled: false, preset: 'Retained template', input_sequence: 'User:', api_key: 'private-instruct-leaf', opaque: { keep: true } };
        configuration.power_user = { instruct, context: { story_string: 'Retained context' } };
        configuration.extension_settings.tavern_helper.script.scripts = [{ ...script, content: `
            console.info('instruct-initial:' + await triggerSlash('/instruct-state'));
            console.info('instruct-enabled:' + await triggerSlash('/instruct-on'));
            console.info('instruct-current:' + await triggerSlash('/instruct-toggle'));
        ` }];
        writeSettings(directories, configuration);
        const baseline = readSettings(directories);
        const { instanceId } = await activate();
        const logsPath = `/tavern-helper/runtime/scripts/${encodeURIComponent(scriptKey)}/logs`;
        const logs = await eventually(() => request(logsPath), value => value.body.logs?.some(entry => entry.message === 'instruct-current:true'));
        expect(logs.body.logs.map(entry => entry.message).filter(message => message.startsWith('instruct-'))).toEqual(['instruct-initial:false', 'instruct-enabled:', 'instruct-current:true']);
        expect(readSettings(directories).power_user.instruct).toEqual({ ...instruct, enabled: true });
        const input = { instanceId, commandId: 'instruct-off-once', command: '/instruct-toggle false' };
        expect((await request(slashPath, 'POST', input)).body.admitted).toBe(true);
        const completed = await settled(instanceId, input.commandId);
        expect(completed).toMatchObject({ status: 'done', result: { pipe: 'false' } });
        expect(JSON.stringify(completed)).not.toContain('private-instruct-leaf');
        const newer = readSettings(directories); newer.power_user.instruct.enabled = true; writeSettings(directories, newer);
        const before = fs.readFileSync(path.join(directories.root, 'settings.json'));
        expect((await request(slashPath, 'POST', input)).body).toMatchObject({ admitted: false, status: 'done', result: { pipe: 'false' } });
        expect(fs.readFileSync(path.join(directories.root, 'settings.json'))).toEqual(before);
        const pending = { instanceId, commandId: 'cancel-instruct', command: '/setglobalvar key=instruct-started yes | /delay 5000 | /instruct-off' };
        expect((await request(slashPath, 'POST', pending)).body.admitted).toBe(true);
        await eventually(() => request('/macro-variables/global'), value => value.body.variables['instruct-started'] === 'yes');
        expect((await request(`${slashPath}/${pending.commandId}/cancel`, 'POST', { instanceId })).status).toBe(200);
        expect(await settled(instanceId, pending.commandId)).toMatchObject({ status: 'cancelled' });
        expect((await request(slashPath, 'POST', pending)).body).toMatchObject({ admitted: false, status: 'cancelled' });
        const saved = readSettings(directories);
        expect(saved.power_user.instruct).toEqual({ ...instruct, enabled: true });
        expect(saved.power_user.context).toEqual(baseline.power_user.context);
        expect(saved.oai_settings).toEqual(baseline.oai_settings);
    });
    test('selects and enables source Instruct templates through real Helper exports without replaying duplicate or cancelled HTTP commands', async () => {
        const configuration = settings();
        configuration.power_user = { instruct: { enabled: false, preset: 'Retained template', input_sequence: 'Retained input', api_key: 'instruct-private', opaque: { keep: true } },
            context: { name: 'Retained context', preset: 'Retained context', story_string: 'Retained story' } };
        const first = 'Native Instruct 8831', second = 'Other Instruct 7749';
        for (const name of [first, second]) fs.writeFileSync(path.join(directories.instruct, `${name}.json`), JSON.stringify({ input_sequence: name + ' input', bind_to_context: true }));
        fs.writeFileSync(path.join(directories.context, `${first}.json`), JSON.stringify({ story_string: 'Instruct bound context', story_string_position: 0 }));
        configuration.extension_settings.tavern_helper.script.scripts = [{ ...script, content: `
            console.info('template-disabled:' + await triggerSlash('/instruct'));
            console.info('template-forced:' + await triggerSlash('/instruct forceGet=true'));
            console.info('template-selected:' + await triggerSlash('/instruct quiet=true Native Instruct 8831'));
            console.info('template-current:' + await triggerSlash('/instruct'));
        ` }];
        writeSettings(directories, configuration);
        const { instanceId } = await activate();
        const logs = await eventually(() => request(`/tavern-helper/runtime/scripts/${encodeURIComponent(scriptKey)}/logs`), value => value.body.logs?.some(entry => entry.message === `template-current:${first}`));
        expect(logs.body.logs.map(entry => entry.message).filter(message => message.startsWith('template-'))).toEqual([
            'template-disabled:', 'template-forced:Retained template', `template-selected:${first}`, `template-current:${first}`,
        ]);
        expect(readSettings(directories).power_user.instruct).toMatchObject({ enabled: true, preset: first, input_sequence: first + ' input', api_key: 'instruct-private', opaque: { keep: true } });
        expect(readSettings(directories).power_user.context).toMatchObject({ preset: first, story_string: 'Instruct bound context' });
        const input = { instanceId, commandId: 'select-instruct-template-once', command: `/instruct quiet=true ${second}` };
        expect((await request(slashPath, 'POST', input)).body.admitted).toBe(true);
        expect(await settled(instanceId, input.commandId)).toMatchObject({ status: 'done', result: { pipe: second } });
        const newer = readSettings(directories); newer.power_user.instruct.input_sequence = 'Intervening active input'; writeSettings(directories, newer);
        const before = fs.readFileSync(path.join(directories.root, 'settings.json'));
        expect((await request(slashPath, 'POST', input)).body).toMatchObject({ admitted: false, status: 'done', result: { pipe: second } });
        expect(fs.readFileSync(path.join(directories.root, 'settings.json'))).toEqual(before);
        const pending = { instanceId, commandId: 'cancel-instruct-template', command: `/setglobalvar key=instruct-template-started yes | /delay 5000 | /instruct quiet=true ${first}` };
        expect((await request(slashPath, 'POST', pending)).body.admitted).toBe(true);
        await eventually(() => request('/macro-variables/global'), value => value.body.variables['instruct-template-started'] === 'yes');
        expect((await request(`${slashPath}/${pending.commandId}/cancel`, 'POST', { instanceId })).status).toBe(200);
        expect(await settled(instanceId, pending.commandId)).toMatchObject({ status: 'cancelled' });
        expect((await request(slashPath, 'POST', pending)).body).toMatchObject({ admitted: false, status: 'cancelled' });
        expect(readSettings(directories).power_user.instruct).toEqual(newer.power_user.instruct);
        expect(JSON.stringify(logs.body)).not.toContain('instruct-private');
    });
    test('selects source system prompts through real Helper exports without replaying duplicate or cancelled HTTP commands', async () => {
        const configuration = settings();
        configuration.power_user = { sysprompt: { enabled: false, name: 'Retained system', content: 'Retained content', api_key: 'sysprompt-private', opaque: { keep: true } },
            instruct: { enabled: false, preset: 'Retained instruct' }, context: { preset: 'Retained context', story_string: 'Retained story' } };
        const first = 'Native System 8831', second = 'Other System 7749';
        for (const name of [first, second]) fs.writeFileSync(path.join(directories.sysprompt, `${name}.json`), JSON.stringify({ content: name + ' content', post_history: name + ' PHI' }));
        configuration.extension_settings.tavern_helper.script.scripts = [{ ...script, content: `
            console.info('sysprompt-disabled:' + await triggerSlash('/sysprompt'));
            console.info('sysprompt-blocked:' + await triggerSlash('/sysprompt quiet=true Native System 8831'));
            console.info('sysprompt-forced:' + await triggerSlash('/sysprompt forceGet=true'));
            console.info('sysprompt-selected:' + await triggerSlash('/system-prompt forceGet=true quiet=true Native System 8831'));
            console.info('sysprompt-current:' + await triggerSlash('/sysprompt-state'));
        ` }];
        writeSettings(directories, configuration);
        const baseline = readSettings(directories);
        const { instanceId } = await activate();
        const logs = await eventually(() => request(`/tavern-helper/runtime/scripts/${encodeURIComponent(scriptKey)}/logs`), value => value.body.logs?.some(entry => entry.message === 'sysprompt-current:true'));
        expect(logs.body.logs.map(entry => entry.message).filter(message => message.startsWith('sysprompt-'))).toEqual([
            'sysprompt-disabled:', 'sysprompt-blocked:', 'sysprompt-forced:Retained system', `sysprompt-selected:${first}`, 'sysprompt-current:true',
        ]);
        expect(readSettings(directories).power_user.sysprompt).toMatchObject({ enabled: true, name: first, content: first + ' content', api_key: 'sysprompt-private', opaque: { keep: true } });
        const input = { instanceId, commandId: 'select-sysprompt-once', command: `/sysprompt quiet=true ${second}` };
        expect((await request(slashPath, 'POST', input)).body.admitted).toBe(true);
        expect(await settled(instanceId, input.commandId)).toMatchObject({ status: 'done', result: { pipe: second } });
        const newer = readSettings(directories); newer.power_user.sysprompt.content = 'Intervening active system'; writeSettings(directories, newer);
        const before = fs.readFileSync(path.join(directories.root, 'settings.json'));
        expect((await request(slashPath, 'POST', input)).body).toMatchObject({ admitted: false, status: 'done', result: { pipe: second } });
        expect(fs.readFileSync(path.join(directories.root, 'settings.json'))).toEqual(before);
        const pending = { instanceId, commandId: 'cancel-sysprompt-selection', command: `/setglobalvar key=sysprompt-started yes | /delay 5000 | /sysprompt-off | /sysprompt forceGet=true quiet=true ${first}` };
        expect((await request(slashPath, 'POST', pending)).body.admitted).toBe(true);
        await eventually(() => request('/macro-variables/global'), value => value.body.variables['sysprompt-started'] === 'yes');
        expect((await request(`${slashPath}/${pending.commandId}/cancel`, 'POST', { instanceId })).status).toBe(200);
        expect(await settled(instanceId, pending.commandId)).toMatchObject({ status: 'cancelled' });
        expect((await request(slashPath, 'POST', pending)).body).toMatchObject({ admitted: false, status: 'cancelled' });
        const saved = readSettings(directories);
        expect(saved.power_user.sysprompt).toEqual(newer.power_user.sysprompt);
        expect(saved.power_user.instruct).toEqual(baseline.power_user.instruct);
        expect(saved.power_user.context).toEqual(baseline.power_user.context);
        expect(saved.oai_settings).toEqual(baseline.oai_settings);
        expect(JSON.stringify(logs.body)).not.toContain('sysprompt-private');
    });
    test('selects source context templates through real Helper exports and preserves newer state on HTTP retry or cancellation', async () => {
        const configuration = settings();
        configuration.power_user = {
            instruct: { enabled: false, preset: 'Retained instruct', input_sequence: 'Retained input' },
            context: { name: 'Before context', preset: 'Before context', story_string: 'Before body', api_key: 'context-private', future_context: { keep: true } },
        };
        const templates = [['Native Context 8831', 'Native body'], ['Other Context 7749', 'Other body']];
        const files = templates.map(([name, story_string]) => {
            const file = path.join(directories.context, `${name}.json`);
            fs.writeFileSync(file, JSON.stringify({ name: 'Embedded name is not selection authority', story_string }));
            return { file, bytes: fs.readFileSync(file) };
        });
        configuration.extension_settings.tavern_helper.script.scripts = [{ ...script, content: `
            console.info('context-before:' + await triggerSlash('/context'));
            console.info('context-selected:' + await triggerSlash('/context quiet=true Native Context 8831'));
            console.info('context-after:' + await triggerSlash('/context'));
        ` }];
        writeSettings(directories, configuration);
        const baseline = readSettings(directories);
        const { instanceId } = await activate();
        const logs = await eventually(() => request(`/tavern-helper/runtime/scripts/${encodeURIComponent(scriptKey)}/logs`), value => value.body.logs?.some(entry => entry.message === 'context-after:Native Context 8831'));
        expect(logs.body.logs.map(entry => entry.message).filter(message => message.startsWith('context-'))).toEqual([
            'context-before:Before context', 'context-selected:Native Context 8831', 'context-after:Native Context 8831',
        ]);
        expect(readSettings(directories).power_user.context).toMatchObject({ name: 'Native Context 8831', preset: 'Native Context 8831', story_string: '{{#if anchorBefore}}{{anchorBefore}}\n{{/if}}{{#if anchorAfter}}{{anchorAfter}}\n{{/if}}Native body' });
        const input = { instanceId, commandId: 'select-context-once', command: '/context quiet=true Other Context 7749' };
        expect((await request(slashPath, 'POST', input)).body.admitted).toBe(true);
        expect(await settled(instanceId, input.commandId)).toMatchObject({ status: 'done', result: { pipe: 'Other Context 7749' } });
        expect(readSettings(directories).power_user.context).toMatchObject({ name: 'Other Context 7749', preset: 'Other Context 7749', story_string: '{{#if anchorBefore}}{{anchorBefore}}\n{{/if}}{{#if anchorAfter}}{{anchorAfter}}\n{{/if}}Other body' });
        const newer = readSettings(directories);
        Object.assign(newer.power_user.context, { name: 'Native Context 8831', preset: 'Native Context 8831', story_string: 'Intervening context body' });
        writeSettings(directories, newer);
        const before = fs.readFileSync(path.join(directories.root, 'settings.json'));
        expect((await request(slashPath, 'POST', input)).body).toMatchObject({ admitted: false, status: 'done', result: { pipe: 'Other Context 7749' } });
        expect(fs.readFileSync(path.join(directories.root, 'settings.json'))).toEqual(before);
        const pending = { instanceId, commandId: 'cancel-context', command: '/setglobalvar key=context-started yes | /delay 5000 | /context quiet=true Other Context 7749' };
        expect((await request(slashPath, 'POST', pending)).body.admitted).toBe(true);
        await eventually(() => request('/macro-variables/global'), value => value.body.variables['context-started'] === 'yes');
        expect((await request(`${slashPath}/${pending.commandId}/cancel`, 'POST', { instanceId })).status).toBe(200);
        expect(await settled(instanceId, pending.commandId)).toMatchObject({ status: 'cancelled' });
        expect((await request(slashPath, 'POST', pending)).body).toMatchObject({ admitted: false, status: 'cancelled' });
        const saved = readSettings(directories);
        expect(saved.power_user.context).toEqual(newer.power_user.context);
        expect(saved.power_user.instruct).toEqual(baseline.power_user.instruct);
        expect(saved.oai_settings).toEqual(baseline.oai_settings);
        expect(saved.power_user.context.api_key).toBe('context-private');
        expect(JSON.stringify(logs.body)).not.toContain('context-private');
        for (const { file, bytes } of files) expect(fs.readFileSync(file)).toEqual(bytes);
    });
    test('cuts history and associated tool rows through actual Helper exports without replaying HTTP deletes', async () => {
        const session = { handle: 'slash-owner', directories, settings: {}, extensionSettings: {}, userName: 'Reader', characterAvatar: '' };
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria', description: '' } });
        createChat(session, 'Aria', 'history-cut', 'Stored greeting', 'Aria');
        const file = resolveChatPath(session, 'Aria', 'history-cut');
        const original = [
            { user_name: 'Reader', character_name: 'Aria', chat_metadata: { tainted: false, keep: { value: 7 } }, opaque: { retained: true } },
            { name: 'Reader', is_user: true, mes: 'Keep {{user}}' },
            { name: 'Aria', is_system: true, mes: 'Outside tool', extra: { tool_invocations: [] } },
            { name: 'Aria', is_system: true, mes: 'Selected tool', extra: { tool_invocations: [{ id: 'historical-tool' }] } },
            { name: 'Aria', is_user: false, mes: 'Answer' },
            { name: 'Reader', is_user: true, mes: 'Tail user', variables: [{ retained: true }] },
            { name: 'Aria', is_user: false, mes: 'Tail answer', swipes: ['Tail answer', 'Other'], swipe_id: 0 },
        ];
        writeChat(file, original);
        const configuration = settings(); configuration.username = 'Reader';
        configuration.extension_settings.tavern_helper.script.scripts = [{ ...script, content: `
            eventOn(tavern_events.MESSAGE_DELETED, count => console.info('history-cut-event:' + count));
            console.info('history-cut-pipe:' + JSON.stringify(await triggerSlash('/cut 2-3')));
        ` }];
        writeSettings(directories, configuration);
        const { instanceId } = await activate({ characterId: 'Aria', chatId: 'history-cut' });
        const logsPath = `/tavern-helper/runtime/scripts/${encodeURIComponent(scriptKey)}/logs`;
        const logs = await eventually(() => request(logsPath), value => value.body.logs?.some(entry => entry.message.startsWith('history-cut-pipe:')));
        expect(logs.body.logs.map(entry => entry.message).filter(message => message.startsWith('history-cut-'))).toEqual([
            'history-cut-event:5', 'history-cut-event:3', 'history-cut-pipe:' + JSON.stringify('Selected tool\nAnswer\n'),
        ]);
        const readRows = () => fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
        expect(readRows()).toEqual([
            { ...original[0], chat_metadata: { ...original[0].chat_metadata, tainted: true } }, original[1], original[5], original[6],
        ]);
        const input = { instanceId, commandId: 'history-delete-once', command: '/delete toolcalls=false 1' };
        expect((await request(slashPath, 'POST', input)).body.admitted).toBe(true);
        expect(await settled(instanceId, input.commandId)).toMatchObject({ status: 'done', result: { pipe: 'Tail answer\n' } });
        const newer = [...readRows(), { name: 'Aria', is_user: false, mes: 'Intervening answer' }]; writeChat(file, newer);
        const before = fs.readFileSync(file);
        expect((await request(slashPath, 'POST', input)).body).toMatchObject({ admitted: false, status: 'done', result: { pipe: 'Tail answer\n' } });
        expect(fs.readFileSync(file)).toEqual(before);
        const pending = { instanceId, commandId: 'cancel-history-cut', command: '/setglobalvar key=history-cut-started yes | /delay 5000 | /cut 0-1' };
        expect((await request(slashPath, 'POST', pending)).body.admitted).toBe(true);
        await eventually(() => request('/macro-variables/global'), value => value.body.variables['history-cut-started'] === 'yes');
        expect((await request(`${slashPath}/${pending.commandId}/cancel`, 'POST', { instanceId })).status).toBe(200);
        expect(await settled(instanceId, pending.commandId)).toMatchObject({ status: 'cancelled' });
        expect((await request(slashPath, 'POST', pending)).body).toMatchObject({ admitted: false, status: 'cancelled' });
        expect(fs.readFileSync(file)).toEqual(before);
    });
    test('synchronizes Persona history through real Helper exports without replaying duplicate or cancelled HTTP commands', async () => {
        const session = { handle: 'slash-owner', directories, settings: {}, extensionSettings: {}, userName: 'Old Reader', characterAvatar: '' };
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria', description: '' } });
        createChat(session, 'Aria', 'persona-sync', 'Stored greeting', 'Aria');
        const file = resolveChatPath(session, 'Aria', 'persona-sync');
        const original = [
            { user_name: 'Old Reader', character_name: 'Aria', chat_metadata: { tainted: true, keep: { value: 7 } }, opaque: { retained: true } },
            { name: 'Past', is_user: true, mes: 'Raw {{user}}', extra: { variables: { retained: 9 } } },
            { name: 'Past', is_user: false, mes: 'Assistant retained' },
            { name: 'Different', is_user: true, mes: 'Different user retained' },
        ];
        writeChat(file, original);
        const configuration = settings();
        Object.assign(configuration, { username: 'Current Reader', user_avatar: 'current.png', power_user: { personas: { 'current.png': 'Registered Reader' }, persona_descriptions: {} } });
        configuration.oai_settings.api_key = 'persona-sync-private';
        configuration.extension_settings.tavern_helper.script.scripts = [{ ...script, content: `
            eventOn(tavern_events.CHAT_CHANGED, async () => console.info('persona-synced-row:' + (await getChatMessages(0))[0].name));
            console.info('persona-synced-pipe:' + await triggerSlash('/persona-sync from=Past'));
        ` }];
        writeSettings(directories, configuration);
        const { instanceId } = await activate({ characterId: 'Aria', chatId: 'persona-sync' });
        const logsPath = `/tavern-helper/runtime/scripts/${encodeURIComponent(scriptKey)}/logs`;
        const logs = await eventually(() => request(logsPath), value => value.body.logs?.some(entry => entry.message === 'persona-synced-pipe:'));
        expect(logs.body.logs.some(entry => entry.message === 'persona-synced-row:Current Reader')).toBe(true);
        expect(JSON.stringify(logs.body)).not.toContain('persona-sync-private');
        const readRows = () => fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
        const expected = structuredClone(original);
        Object.assign(expected[1], { name: 'Current Reader', force_avatar: '/thumbnail?type=persona&file=current.png' });
        expect(readRows()).toEqual(expected);
        const surfacePath = '/tavern-helper/display/surface';
        const readView = async () => {
            const rendered = await request('/chats/persona-sync/render', 'POST', { characterId: 'Aria' });
            expect(rendered.status).toBe(200);
            const view = { epoch: randomUUID(), revision: rendered.body.revision, headerPresent: rendered.body.headerPresent,
                nodes: rendered.body.messages.filter(row => typeof row.mes === 'string').map(row => ({ nodeId: randomUUID(), index: row.index, messageId: row.index - (rendered.body.headerPresent ? 1 : 0) })) };
            return view;
        };
        const connect = async () => {
            const view = await readView();
            const connected = await request(surfacePath, 'POST', { selection: { kind: 'character', id: 'Aria', chatId: 'persona-sync' }, view });
            expect(connected.status).toBe(200);
            return { surfaceId: connected.body.surfaceId, view };
        };
        const surface = await connect();
        const input = { instanceId, commandId: 'persona-sync-once', command: '/name mode=temp HTTP Alias | /sync quiet=false from="Current Reader"' };
        expect((await request(slashPath, 'POST', input)).body.admitted).toBe(true);
        const delivery = await eventually(() => request(surfacePath + '/poll', 'POST', surface), value => value.body.commands?.[0]?.action === 'showDialog');
        const dialog = delivery.body.commands[0];
        expect(dialog.html).toContain('will be attributed to HTTP Alias.');
        expect(readRows()).toEqual(expected);
        expect((await request(slashPath, 'POST', input)).body.admitted).toBe(false);
        expect((await request(surfacePath + '/poll', 'POST', { ...surface, dialogCommandId: dialog.id })).body).toMatchObject({ commands: [], dialogCommandId: dialog.id });
        const receipt = { ...surface, commandId: dialog.id, ok: true, result: { closed: true, choice: 1 } };
        expect((await request(surfacePath + '/ack', 'POST', receipt)).status).toBe(200);
        const redraw = await eventually(() => request(surfacePath + '/poll', 'POST', surface), value => value.body.commands?.[0]?.action === 'refresh');
        surface.view = await readView();
        expect((await request(surfacePath + '/ack', 'POST', { ...surface, commandId: redraw.body.commands[0].id, ok: true, result: { refreshed: true } })).status).toBe(200);
        expect(await settled(instanceId, input.commandId)).toMatchObject({ status: 'done', result: { pipe: '' } });
        expect((await request(surfacePath + '/ack', 'POST', receipt)).status).toBe(200);
        expect(readRows()[1].name).toBe('HTTP Alias');
        const newerRows = readRows(); Object.assign(newerRows[1], { name: 'Current Reader', mes: 'Intervening edit', force_avatar: 'newer-avatar' });
        writeChat(file, newerRows);
        const newer = readSettings(directories); newer.username = 'Newer alias'; writeSettings(directories, newer);
        const before = fs.readFileSync(file), settingsBefore = fs.readFileSync(path.join(directories.root, 'settings.json'));
        expect((await request(slashPath, 'POST', input)).body).toMatchObject({ admitted: false, status: 'done', result: { pipe: '' } });
        expect(fs.readFileSync(file)).toEqual(before);
        expect(fs.readFileSync(path.join(directories.root, 'settings.json'))).toEqual(settingsBefore);
        expect((await request(surfacePath + '/poll', 'POST', surface)).body.commands).toEqual([]);
        expect((await request(surfacePath, 'DELETE', { surfaceId: surface.surfaceId })).status).toBe(200);
        const current = await connect();
        const pending = { instanceId, commandId: 'cancel-persona-sync', command: '/persona-sync quiet=false | /setglobalvar key=persona-sync-forbidden yes' };
        expect((await request(slashPath, 'POST', pending)).body.admitted).toBe(true);
        const cancelDelivery = await eventually(() => request(surfacePath + '/poll', 'POST', current), value => value.body.commands?.[0]?.action === 'showDialog');
        expect((await request(`${slashPath}/${pending.commandId}/cancel`, 'POST', { instanceId })).status).toBe(200);
        expect(await settled(instanceId, pending.commandId)).toMatchObject({ status: 'cancelled' });
        expect((await request(slashPath, 'POST', pending)).body).toMatchObject({ admitted: false, status: 'cancelled' });
        expect((await request(surfacePath + '/ack', 'POST', { ...current, commandId: cancelDelivery.body.commands[0].id, ok: true, result: { closed: true, choice: 1 } })).status).toBe(409);
        expect((await request('/macro-variables/global')).body.variables).not.toHaveProperty('persona-sync-forbidden');
        expect(fs.readFileSync(file)).toEqual(before);
        expect(readSettings(directories).username).toBe('Newer alias');
    });
    test('runs source Persona selection through real Helper exports and never replays duplicate or cancelled identity changes', async () => {
        const session = { handle: 'slash-owner', directories, settings: {}, extensionSettings: {}, userName: 'Old Reader', characterAvatar: '' };
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria', description: '', first_mes: 'Hello {{user}}' } });
        createChat(session, 'Aria', 'persona-selection', 'Stored greeting', 'Aria');
        const file = resolveChatPath(session, 'Aria', 'persona-selection');
        writeChat(file, [
            { user_name: 'Old Reader', character_name: 'Aria', chat_metadata: { persona: 'old.png', tainted: false, keep: { value: 7 } } },
            { name: 'Aria', is_user: false, is_system: false, mes: 'Stored greeting', extra: {} },
        ]);
        const configuration = settings();
        configuration.username = 'Old Reader'; configuration.user_avatar = 'old.png';
        configuration.power_user = { personas: { 'old.png': 'Old Reader', 'new.png': 'New Reader' }, persona_descriptions: {
            'old.png': { description: 'Old description' }, 'new.png': { description: 'New description' },
        }, persona_auto_lock: true };
        configuration.oai_settings.api_key = 'persona-selection-private';
        for (const id of ['old.png', 'new.png']) fs.copyFileSync(path.join(serverDirectory, 'default/content/companion-user.png'), path.join(directories.avatars, id));
        configuration.extension_settings.tavern_helper.script.scripts = [{ ...script, content: `
            eventOn(tavern_events.PERSONA_CHANGED, async () => console.info('persona-selected-greeting:' + (await getChatMessages(0))[0].message));
            console.info('persona-selected-pipe:' + await triggerSlash('/persona mode=lookup New Reader'));
            console.info('persona-selected-id:' + getCurrentPersonaId());
        ` }];
        writeSettings(directories, configuration);
        const baseline = readSettings(directories);
        const { instanceId } = await activate({ characterId: 'Aria', chatId: 'persona-selection' });
        const logsPath = `/tavern-helper/runtime/scripts/${encodeURIComponent(scriptKey)}/logs`;
        const logs = await eventually(() => request(logsPath), value => value.body.logs?.some(entry => entry.message === 'persona-selected-id:new.png'));
        expect(logs.body.logs.filter(entry => entry.message === 'persona-selected-greeting:Hello New Reader')).toHaveLength(1);
        expect(logs.body.logs.some(entry => entry.message === 'persona-selected-pipe:')).toBe(true);
        expect(JSON.parse(fs.readFileSync(file, 'utf8').split('\n')[0]).chat_metadata).toMatchObject({ persona: 'new.png', keep: { value: 7 } });
        const input = { instanceId, commandId: 'persona-alias-once', command: '/name mode=temp HTTP Alias' };
        expect((await request(slashPath, 'POST', input)).body.admitted).toBe(true);
        expect(await settled(instanceId, input.commandId)).toMatchObject({ status: 'done', result: { pipe: '' } });
        const newer = readSettings(directories); newer.username = 'Newer alias'; writeSettings(directories, newer);
        const before = fs.readFileSync(path.join(directories.root, 'settings.json'));
        expect((await request(slashPath, 'POST', input)).body).toMatchObject({ admitted: false, status: 'done', result: { pipe: '' } });
        expect(fs.readFileSync(path.join(directories.root, 'settings.json'))).toEqual(before);
        const pending = { instanceId, commandId: 'cancel-persona-selection', command: '/setglobalvar key=persona-set-started yes | /delay 5000 | /persona old.png' };
        expect((await request(slashPath, 'POST', pending)).body.admitted).toBe(true);
        await eventually(() => request('/macro-variables/global'), value => value.body.variables['persona-set-started'] === 'yes');
        expect((await request(`${slashPath}/${pending.commandId}/cancel`, 'POST', { instanceId })).status).toBe(200);
        expect(await settled(instanceId, pending.commandId)).toMatchObject({ status: 'cancelled' });
        expect((await request(slashPath, 'POST', pending)).body).toMatchObject({ admitted: false, status: 'cancelled' });
        const saved = readSettings(directories);
        expect(saved).toMatchObject({ username: 'Newer alias', user_avatar: 'new.png' });
        expect(saved.power_user.personas).toEqual(configuration.power_user.personas);
        expect(saved.oai_settings).toEqual(baseline.oai_settings);
        expect(JSON.stringify(logs.body)).not.toContain('persona-selection-private');
    });

    test('reloads only the explicitly attached empty group after /persona-set and publishes native events without replay', async () => {
        const session = { handle: 'slash-owner', directories, settings: {}, extensionSettings: {}, userName: 'Old Reader', characterAvatar: '' };
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria', description: '', first_mes: 'Hello {{user}}' } });
        await saveCharacter(session, { characterId: 'Bea', card: { name: 'Bea', description: '', first_mes: 'Welcome' } });
        fs.writeFileSync(path.join(directories.groups, 'Readers.json'), JSON.stringify({ name: 'Readers', members: ['Aria.png', 'Bea.png'], chats: ['attached', 'decoy'], chat_id: 'decoy' }));
        const file = path.join(directories.groupChats, 'attached.jsonl'), decoy = path.join(directories.groupChats, 'decoy.jsonl');
        fs.writeFileSync(file, '');
        writeChat(decoy, [{ chat_metadata: { retained: true } }, { name: 'Aria', is_user: false, mes: 'Decoy greeting' }]);
        const decoyBytes = fs.readFileSync(decoy), configuration = settings();
        configuration.username = 'Old Reader'; configuration.user_avatar = 'old.png';
        configuration.power_user = { personas: { 'old.png': 'Old Reader', 'new.png': 'New Reader' }, persona_descriptions: {
            'old.png': { description: 'Old description' }, 'new.png': { description: 'New description' },
        }, persona_auto_lock: false };
        for (const id of ['old.png', 'new.png']) fs.copyFileSync(path.join(serverDirectory, 'default/content/companion-user.png'), path.join(directories.avatars, id));
        configuration.extension_settings.tavern_helper.script.scripts = [{ ...script, content: `
            eventOn(tavern_events.CHARACTER_FIRST_MESSAGE_SELECTED, async input => {
                await Promise.resolve();
                input.output = input.character.name === 'Aria' ? 'Hook {{user}}{{setvar::first::A}}' : 'Bea {{getvar::from_hook}} {{getglobalvar::greeted}}';
                console.info('group-persona:hook:' + input.character.name + ':' + substitudeMacros('{{lastMessage}}'));
            });
            eventOn(tavern_events.MESSAGE_RECEIVED, async id => {
                if (getLastMessageId({ filter: row => { row.mes = 'must not persist'; return true; } }) !== id) throw Error('Unexpected Helper filter argument');
                const ctx = SillyTavern.getContext();
                if (id === 0) {
                    ctx.substituteParams('{{setvar::from_hook::B}}');
                    ctx.variables.global.set('greeted', 'yes');
                    ctx.variables.local.set('pending', ctx.variables.local.get('from_hook'));
                }
                if (ctx.variables.local.get('pending') !== 'B' || ctx.variables.global.get('greeted') !== 'yes') throw Error('Lost staged variables');
                const message = window.SillyTavern.chat[id], metadata = ctx.chatMetadata;
                if (message.mes !== ctx.substituteParams('{{lastMessage}}') || metadata.variables.from_hook !== 'B') throw Error('Stale greeting context');
                message.mes = 'detached'; metadata.variables.from_hook = 'detached';
                await ctx.saveMetadata().then(() => { throw Error('Saved a staged greeting'); }, error => {
                    if (!error.message.includes('staged group greeting')) throw error;
                });
                console.info('group-persona:received:' + (await getChatMessages('{{lastMessageId}}'))[0].message + ':' + getLastMessageId()
                    + ':' + ctx.substituteParams('{{lastMessageId}}/{{getvar::first}}/{{getvar::from_hook}}'));
            });
            eventOn(tavern_events.CHARACTER_MESSAGE_RENDERED, async id => console.info('group-persona:rendered:' + id + ':' + await triggerSlash('/messages names=off {{lastMessageId}}')));
            eventOn(tavern_events.CHAT_CHANGED, id => console.info('group-persona:chat:' + id));
            eventOn(tavern_events.GROUP_CHAT_CREATED, () => console.info('group-persona:created'));
            eventOn(tavern_events.PERSONA_CHANGED, id => console.info('group-persona:persona:' + id));
            console.info('group-persona:ready');
        ` }];
        writeSettings(directories, configuration);
        const { instanceId } = await activate({ groupId: 'Readers', chatId: 'attached' });
        const logsPath = `/tavern-helper/runtime/scripts/${encodeURIComponent(scriptKey)}/logs`;
        await eventually(() => request(logsPath), value => value.body.logs?.some(entry => entry.message === 'group-persona:ready'));
        const input = { instanceId, commandId: 'group-persona-once', command: '/persona-set mode=lookup new.png' };
        expect((await request(slashPath, 'POST', input)).body.admitted).toBe(true);
        expect(await settled(instanceId, input.commandId)).toMatchObject({ status: 'done', result: { pipe: '' } });
        const logs = await request(logsPath);
        expect(logs.body.logs.map(entry => entry.message).filter(message => message.startsWith('group-persona:'))).toEqual([
            'group-persona:ready', 'group-persona:hook:Aria:', 'group-persona:received:Hook New Reader:0:0/A/B',
            'group-persona:rendered:0:Hook New Reader', 'group-persona:hook:Bea:Hook New Reader',
            'group-persona:received:Bea B yes:1:1/A/B', 'group-persona:rendered:1:Bea B yes',
            'group-persona:chat:attached', 'group-persona:created', 'group-persona:persona:new.png',
        ]);
        const saved = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(JSON.parse);
        expect(saved[1]).toMatchObject({ name: 'Aria', is_user: false, mes: 'Hook New Reader', original_avatar: 'Aria.png' });
        expect(saved[2]).toMatchObject({ name: 'Bea', mes: 'Bea B yes', original_avatar: 'Bea.png' });
        expect(saved[0].chat_metadata.variables).toMatchObject({ first: 'A', from_hook: 'B' });
        expect((await request('/macro-variables/global')).body.variables.greeted).toBe('yes');
        expect(fs.readFileSync(decoy)).toEqual(decoyBytes);
        saved.push({ name: 'Aria', is_user: false, mes: 'Intervening row' }); writeChat(file, saved);
        const before = fs.readFileSync(file);
        expect((await request(slashPath, 'POST', input)).body).toMatchObject({ admitted: false, status: 'done', result: { pipe: '' } });
        expect(fs.readFileSync(file)).toEqual(before);
        const pending = { instanceId, commandId: 'cancel-group-persona', command: '/setglobalvar key=group-persona-started yes | /delay 5000 | /persona old.png' };
        expect((await request(slashPath, 'POST', pending)).body.admitted).toBe(true);
        await eventually(() => request('/macro-variables/global'), value => value.body.variables['group-persona-started'] === 'yes');
        expect((await request(`${slashPath}/${pending.commandId}/cancel`, 'POST', { instanceId })).status).toBe(200);
        expect(await settled(instanceId, pending.commandId)).toMatchObject({ status: 'cancelled' });
        expect((await request(slashPath, 'POST', pending)).body).toMatchObject({ admitted: false, status: 'cancelled' });
        expect(readSettings(directories).user_avatar).toBe('new.png');
        expect(fs.readFileSync(file)).toEqual(before);
        expect(fs.readFileSync(decoy)).toEqual(decoyBytes);
        expect((await request(logsPath)).body.logs.filter(entry => entry.message.startsWith('group-persona:hook:'))).toHaveLength(2);
    });

    test('refreshes a pristine greeting for the actual Helper Persona successor before its changed event without repeating deletion', async () => {
        const session = { handle: 'slash-owner', directories, settings: {}, extensionSettings: {}, userName: 'Old Reader', characterAvatar: '' };
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria', description: '', first_mes: 'Hello {{user}} {{setvar::persona_refreshed::yes}}' } });
        createChat(session, 'Aria', 'main', 'Stored old greeting', 'Aria');
        const file = resolveChatPath(session, 'Aria', 'main');
        writeChat(file, [
            { user_name: 'Old Reader', character_name: 'Aria', chat_metadata: { persona: 'old.png', tainted: false, keep: { value: 9 } } },
            { name: 'Aria', is_user: false, is_system: false, mes: 'Stored old greeting', extra: { stale: true } },
        ]);
        const configuration = settings();
        configuration.username = 'Old Reader'; configuration.user_avatar = 'old.png';
        configuration.power_user = { personas: { 'old.png': 'Old Reader', 'new.png': 'New Reader' }, persona_descriptions: {
            'old.png': { description: 'Old persona' }, 'new.png': { description: 'New persona' },
        }, persona_auto_lock: false };
        const avatar = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');
        for (const name of ['old.png', 'new.png']) fs.writeFileSync(path.join(directories.avatars, name), avatar);
        configuration.extension_settings.tavern_helper.script.scripts = [{ ...script, content: `
            eventOn(tavern_events.PERSONA_CHANGED, async () => {
                console.info('persona-greeting:' + (await getChatMessages(0))[0].message);
            });
            console.info('persona-deleted:' + await deletePersona('current'));
            console.info('persona-repeat:' + await deletePersona('old.png'));
        ` }];
        writeSettings(directories, configuration);
        await activate({ characterId: 'Aria', chatId: 'main' });
        const logs = await eventually(() => request(`/tavern-helper/runtime/scripts/${encodeURIComponent(scriptKey)}/logs`), value => value.body.logs?.some(entry => entry.message === 'persona-repeat:false'));
        expect(logs.body.logs.some(entry => entry.message.startsWith('persona-greeting:Hello New Reader'))).toBe(true);
        expect(logs.body.logs.filter(entry => entry.message.startsWith('persona-greeting:'))).toHaveLength(1);
        expect(logs.body.logs.some(entry => entry.message === 'persona-deleted:true')).toBe(true);
        const rows = fs.readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line));
        expect(rows).toHaveLength(2);
        expect(rows[0].chat_metadata).toMatchObject({ keep: { value: 9 }, variables: { persona_refreshed: 'yes' } });
        expect(rows[0].chat_metadata).not.toHaveProperty('persona');
        expect(rows[1].mes).toContain('Hello New Reader');
        expect(rows[1].extra).not.toHaveProperty('stale');
        expect(readSettings(directories).user_avatar).toBe('new.png');
    });
    test('lists native variables through real Helper return modes and observes original HTTP text without replay', async () => {
        const session = { handle: 'slash-owner', directories, settings: {}, extensionSettings: {}, userName: 'Reader', characterAvatar: '' };
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria', description: '' } });
        createChat(session, 'Aria', 'list-variables', 'Hello', 'Aria');
        const configuration = settings();
        configuration.extension_settings.tavern_helper.script.scripts = [{ ...script, content: `
            await triggerSlash('/setvar key=chat-value local | /setglobalvar key=listed-value kept');
            console.info('variables-text:' + await triggerSlash('/listchatvar return=pipe scope=local'));
            console.info('variables-object:' + await triggerSlashWithResult('/listvar return=object scope=unknown'));
            console.info('variables-console:' + await triggerSlash('/listvar return=console scope=global'));
            console.info('variables-none:' + await triggerSlash('/listvar return=none'));
        ` }];
        writeSettings(directories, configuration);
        const { instanceId } = await activate({ characterId: 'Aria', chatId: 'list-variables' });
        const listed = [{ key: 'chat-value', value: 'local', scope: 'local' }, { key: 'listed-value', value: 'kept', scope: 'global' }];
        const text = '### Local variables (list-variables):\nchat-value: local';
        const logs = await eventually(() => request(`/tavern-helper/runtime/scripts/${encodeURIComponent(scriptKey)}/logs`), value => value.body.logs?.some(entry => entry.message === 'variables-none:'));
        for (const message of ['variables-text:' + text, 'variables-object:' + JSON.stringify(listed), 'variables-console:']) {
            expect(logs.body.logs.some(entry => entry.message === message)).toBe(true);
        }
        expect((await request('/tavern-helper/runtime')).body.diagnostics).toEqual(expect.arrayContaining([expect.objectContaining({ scriptKey, message: JSON.stringify(listed) })]));
        const input = { instanceId, commandId: 'list-variables', command: '/listvar return=object scope=global' };
        expect((await request(slashPath, 'POST', input)).body.admitted).toBe(true);
        expect((await settled(instanceId, input.commandId)).result.pipe).toBe(JSON.stringify(listed));
        const textInput = { ...input, commandId: 'list-variables-text', command: '/listchatvar return=pipe scope=local' };
        expect((await request(slashPath, 'POST', textInput)).body.admitted).toBe(true);
        expect((await settled(instanceId, textInput.commandId)).result.pipe).toBe(text);
        const change = { ...input, commandId: 'list-variables-change', command: '/setvar key=chat-value newer' };
        expect((await request(slashPath, 'POST', change)).body.admitted).toBe(true);
        expect(await settled(instanceId, change.commandId)).toMatchObject({ status: 'done' });
        const file = resolveChatPath(session, 'Aria', 'list-variables');
        const before = fs.readFileSync(file), settingsBefore = readSettings(directories);
        expect((await request(slashPath, 'POST', textInput)).body).toMatchObject({ admitted: false, status: 'done', result: { pipe: text } });
        for (const type of ['console', 'none', 'pipe']) {
            const fresh = { ...input, commandId: 'list-variables-' + type, command: `/listvar return=${type} scope=local` };
            expect((await request(slashPath, 'POST', fresh)).body.admitted).toBe(true);
            expect((await settled(instanceId, fresh.commandId)).result.pipe).toBe(type === 'pipe' ? text.replace('local', 'newer') : '');
        }
        for (const type of ['popup-html', 'popup-text', 'invalid', 'Console']) {
            const unavailable = { ...input, commandId: 'list-variables-ui-' + type, command: `/listvar return=${type} | /setglobalvar key=forbidden yes` };
            expect((await request(slashPath, 'POST', unavailable)).body.admitted).toBe(true);
            expect(await settled(instanceId, unavailable.commandId)).toMatchObject({ status: 'error' });
        }
        expect(fs.readFileSync(file)).toEqual(before);
        expect(readSettings(directories)).toEqual(settingsBefore);
    });
    test.each(['character', 'group'])('queries stored script injections through real Helper exports and observes original HTTP results without replay (%s)', async target => {
        const session = { handle: 'slash-owner', directories, settings: {}, extensionSettings: {}, userName: 'Reader', characterAvatar: '' };
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria', description: '' } });
        let file;
        if (target === 'group') {
            fs.writeFileSync(path.join(directories.groups, 'Readers.json'), JSON.stringify({ name: 'Readers', members: ['Aria.png'], chats: ['injections'], chat_id: 'injections' }));
            file = path.join(directories.groupChats, 'injections.jsonl');
            writeChat(file, [{ chat_metadata: { retained: true } }, { name: 'Aria', is_user: false, mes: 'Hello' }]);
        } else {
            createChat(session, 'Aria', 'injections', 'Hello', 'Aria');
            file = resolveChatPath(session, 'Aria', 'injections');
        }
        const rows = fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
        const injects = { scene: { value: '{{char}}: kept scene', position: 1, depth: 4, scan: true, role: 0, filter: '/setglobalvar key=filter-ran yes', opaque: { keep: true } } };
        rows[0].chat_metadata.script_injects = injects;
        writeChat(file, rows);
        const before = fs.readFileSync(file);
        const text = '### Script injections:\n* **scene**: <code>{{char}}: kept scene</code> (IN_CHAT, depth: 4, scan: true, role: 0)';
        const configuration = settings();
        configuration.extension_settings.tavern_helper.script.scripts = [{ ...script, content: `
            console.info('injections:' + await triggerSlash('/listinjects return=object'));
            console.info('injections-result:' + await triggerSlashWithResult('/listinjects return=object'));
            console.info('injections-text:' + await triggerSlash('/listinjects return=pipe'));
            console.info('injections-console:' + await triggerSlash('/listinjects return=console'));
            console.info('injections-none:' + await triggerSlashWithResult('/listinjects return=none'));
        ` }];
        writeSettings(directories, configuration);
        const { instanceId } = await activate({ ...(target === 'group' ? { groupId: 'Readers' } : { characterId: 'Aria' }), chatId: 'injections' });
        const logsPath = `/tavern-helper/runtime/scripts/${encodeURIComponent(scriptKey)}/logs`;
        const logs = await eventually(() => request(logsPath), value => value.body.logs?.some(entry => entry.message === 'injections-none:'));
        for (const message of ['injections:' + JSON.stringify(injects), 'injections-result:' + JSON.stringify(injects), 'injections-text:' + text, 'injections-console:']) {
            expect(logs.body.logs.some(entry => entry.message === message)).toBe(true);
        }
        expect((await request('/tavern-helper/runtime')).body.diagnostics).toEqual(expect.arrayContaining([expect.objectContaining({ scriptKey, message: JSON.stringify(injects) })]));
        expect(fs.readFileSync(file)).toEqual(before);
        const settingsBefore = readSettings(directories);
        const input = { instanceId, commandId: 'list-injects', command: '/listinjects return=object' };
        expect((await request(slashPath, 'POST', input)).body.admitted).toBe(true);
        expect((await settled(instanceId, input.commandId)).result.pipe).toBe(JSON.stringify(injects));
        const textInput = { ...input, commandId: 'list-injects-text', command: '/listinjects return=pipe' };
        expect((await request(slashPath, 'POST', textInput)).body.admitted).toBe(true);
        expect((await settled(instanceId, textInput.commandId)).result.pipe).toBe(text);
        const newer = { ...injects, scene: { ...injects.scene, value: 'Newer saved scene' } };
        rows[0].chat_metadata.script_injects = newer;
        writeChat(file, rows);
        const saved = fs.readFileSync(file);
        expect((await request(slashPath, 'POST', input)).body).toMatchObject({ admitted: false, status: 'done', result: { pipe: JSON.stringify(injects) } });
        expect((await request(slashPath, 'POST', textInput)).body).toMatchObject({ admitted: false, status: 'done', result: { pipe: text } });
        const fresh = { ...input, commandId: 'list-injects-fresh' };
        expect((await request(slashPath, 'POST', fresh)).body.admitted).toBe(true);
        expect((await settled(instanceId, fresh.commandId)).result.pipe).toBe(JSON.stringify(newer));
        for (const type of ['pipe', 'console', 'none']) {
            const returned = { ...input, commandId: 'list-injects-' + type, command: `/listinjects return=${type}` };
            expect((await request(slashPath, 'POST', returned)).body.admitted).toBe(true);
            expect((await settled(instanceId, returned.commandId)).result.pipe).toBe(type === 'pipe' ? text.replace('{{char}}: kept scene', 'Newer saved scene') : '');
        }
        expect((await request(slashPath, 'POST', input, true)).status).toBe(404);
        for (const type of ['popup-html', 'popup-text', 'invalid', 'Console']) {
            const unavailable = { ...input, commandId: 'list-injects-ui-' + type, command: `/listinjects return=${type} | /setglobalvar key=forbidden yes` };
            expect((await request(slashPath, 'POST', unavailable)).body.admitted).toBe(true);
            expect(await settled(instanceId, unavailable.commandId)).toMatchObject({ status: 'error' });
        }
        expect(fs.readFileSync(file)).toEqual(saved);
        expect(readSettings(directories)).toEqual(settingsBefore);
    });
    async function inputHttpSurface(nativeContext = { isMobile: false }) {
        const session = { handle: 'slash-owner', directories, settings: {}, extensionSettings: {}, userName: 'Reader', characterAvatar: '' };
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria' } });
        createChat(session, 'Aria', 'input', 'Hello', 'Aria');
        const configuration = settings();
        configuration.power_user = { send_on_enter: 0 };
        configuration.extension_settings.tavern_helper.script.scripts = [{ ...script, content: `
            eventOn('input-probe', async command => console.info('input-helper:' + await triggerSlashWithResult(command)));
            eventOn('more_messages_loaded', () => console.info('history-loaded'));
            SillyTavern.getContext().registerSlashCommand('scroll-mounted', async () => {
                await SillyTavern.scrollChatToBottom({ waitForFrame: true });
                return 'scrolled';
            });
            eventOn('input-success', () => console.info('input-success'));
            eventOn('input-cancel', () => console.info('input-cancel'));
            console.info('input-ready');
        ` }];
        writeSettings(directories, configuration);
        const { instanceId } = await activate({ characterId: 'Aria', chatId: 'input', nativeContext });
        const logsPath = `/tavern-helper/runtime/scripts/${encodeURIComponent(scriptKey)}/logs`;
        await eventually(() => request(logsPath), value => value.body.logs?.some(entry => entry.message === 'input-ready'));
        const rendered = await request('/chats/input/render', 'POST', { characterId: 'Aria' });
        expect(rendered.status).toBe(200);
        const view = { epoch: randomUUID(), revision: rendered.body.revision, headerPresent: rendered.body.headerPresent,
            nodes: rendered.body.messages.filter(row => typeof row.mes === 'string').map(row => ({ nodeId: randomUUID(), index: row.index, messageId: row.index - (rendered.body.headerPresent ? 1 : 0) })) };
        const surfacePath = '/tavern-helper/display/surface';
        const connected = await request(surfacePath, 'POST', { selection: { kind: 'character', id: 'Aria', chatId: 'input' }, view });
        expect(connected.status).toBe(200);
        return { session, file: resolveChatPath(session, 'Aria', 'input'), instanceId, logsPath, surfacePath, surface: { surfaceId: connected.body.surfaceId, view } };
    }

    test('visual novel toggle reveals the last mounted message at the new alignment', async () => {
        const { instanceId, surfacePath, surface } = await inputHttpSurface();
        for (const align of ['start', 'end']) {
            const commandId = randomUUID();
            expect((await request(slashPath, 'POST', { instanceId, commandId, command: '/vn' })).body.admitted).toBe(true);
            const delivery = await eventually(() => request(surfacePath + '/poll', 'POST', surface), value => value.body.commands?.length);
            const command = delivery.body.commands[0];
            expect(command).toMatchObject({ action: 'revealMessage', messageId: 0, scroll: { align, waitForFrame: false } });
            expect((await request(surfacePath + '/ack', 'POST', { ...surface, commandId: command.id, ok: true, result: { revealed: true } })).status).toBe(200);
            expect(await settled(instanceId, commandId)).toMatchObject({ status: 'done', result: { pipe: '' } });
        }
    });
    test.each(['ack', 'cancel'])('scrollChatToBottom waits for the existing view and honors cancellation (%s)', async mode => {
        const { instanceId, surfacePath, surface, logsPath } = await inputHttpSurface();
        const commandId = randomUUID();
        expect((await request(slashPath, 'POST', { instanceId, commandId, command: '/scroll-mounted' })).body.admitted).toBe(true);
        const delivery = await eventually(() => request(surfacePath + '/poll', 'POST', surface), value => value.body.commands?.length);
        const command = delivery.body.commands[0];
        expect(command).toMatchObject({ action: 'revealMessage', messageId: 0, scroll: { align: 'end', waitForFrame: true } });
        if (mode === 'cancel') await request(slashPath + '/' + commandId + '/cancel', 'POST', { instanceId });
        else expect((await request(surfacePath + '/ack', 'POST', { ...surface, commandId: command.id, ok: true, result: { revealed: true } })).status).toBe(200);
        expect(await settled(instanceId, commandId)).toMatchObject(mode === 'cancel' ? { status: 'cancelled' } : { status: 'done', result: { pipe: 'scrolled' } });
        expect((await request(logsPath)).body.logs.some(entry => entry.message === 'history-loaded')).toBe(false);
    });
    test.each(['ack', 'cancel'])('native chat-render awaits history confirmation before events and pipeline completion (%s)', async mode => {
        const { instanceId, logsPath, surfacePath, surface } = await inputHttpSurface();
        const commandId = randomUUID();
        expect((await request(slashPath, 'POST', { instanceId, commandId, command: '/chat-render scroll=true | /pass continued' })).body.admitted).toBe(true);
        const delivery = await eventually(() => request(surfacePath + '/poll', 'POST', surface), value => value.body.commands?.[0]?.action === 'revealMessage');
        const command = delivery.body.commands[0];
        expect(command).toMatchObject({ messageId: 0, history: 'top' });
        const loaded = async () => (await request(logsPath)).body.logs.filter(entry => entry.message === 'history-loaded');
        expect(await loaded()).toEqual([]);
        if (mode === 'cancel') await request(slashPath + '/' + commandId + '/cancel', 'POST', { instanceId });
        else expect((await request(surfacePath + '/ack', 'POST', { ...surface, commandId: command.id, ok: true, result: { revealed: true } })).status).toBe(200);
        expect(await settled(instanceId, commandId)).toMatchObject(mode === 'cancel' ? { status: 'cancelled' } : { status: 'done', result: { pipe: 'continued' } });
        expect(await loaded()).toHaveLength(mode === 'cancel' ? 0 : 1);
    });
    test('native message jump carries real Helper and HTTP results only after the target view receipt and never replays an observed command', async () => {
        const { file, instanceId, logsPath, surfacePath, surface } = await inputHttpSurface();
        const before = fs.readFileSync(file), settingsBefore = readSettings(directories);
        const helper = request('/tavern-helper/runtime/events', 'POST', { event: 'input-probe', args: ['/chat-jump 0 | /pass helper:{{pipe}}'] });
        const delivery = await eventually(() => request(surfacePath + '/poll', 'POST', surface), value => value.body.commands?.[0]?.action === 'revealMessage');
        expect(delivery.body.commands[0]).toEqual({ id: expect.any(String), action: 'revealMessage', messageId: 0, epoch: surface.view.epoch, revision: surface.view.revision });
        expect((await request(logsPath)).body.logs.some(entry => entry.message.startsWith('input-helper:'))).toBe(false);
        expect((await request(surfacePath + '/ack', 'POST', { ...surface, commandId: delivery.body.commands[0].id, ok: true, result: { revealed: true } })).status).toBe(200);
        expect((await helper).status).toBe(200);
        await eventually(() => request(logsPath), value => value.body.logs?.some(entry => entry.message === 'input-helper:helper:'));
        for (const alias of ['chat-scrollto', 'floor-teleport']) {
            const input = { instanceId, commandId: `jump-${alias}`, command: `/${alias} 0 | /pass after:{{pipe}}` };
            expect((await request(slashPath, 'POST', input)).body.admitted).toBe(true);
            const delivered = await eventually(() => request(surfacePath + '/poll', 'POST', surface), value => value.body.commands?.[0]?.action === 'revealMessage');
            expect((await request(slashPath, 'POST', input)).body.admitted).toBe(false);
            expect((await request(surfacePath + '/poll', 'POST', surface)).body.commands).toEqual([]);
            expect((await request(surfacePath + '/ack', 'POST', { ...surface, commandId: delivered.body.commands[0].id, ok: true, result: { revealed: true } })).status).toBe(200);
            expect(await settled(instanceId, input.commandId)).toMatchObject({ status: 'done', result: { pipe: 'after:' } });
            expect((await request(slashPath, 'POST', input)).body).toMatchObject({ admitted: false, status: 'done', result: { pipe: 'after:' } });
            expect((await request(slashPath, 'POST', { ...input, command: '/chat-jump 0' })).status).toBe(409);
            expect((await request(surfacePath + '/poll', 'POST', surface)).body.commands).toEqual([]);
        }
        expect(fs.readFileSync(file)).toEqual(before);
        expect(readSettings(directories)).toEqual(settingsBefore);
    });
    test('native /clipboard-get carries real Helper and HTTP results only after fresh consent and never reads twice for an observed command', async () => {
        const { file, instanceId, logsPath, surfacePath, surface } = await inputHttpSurface();
        const before = fs.readFileSync(file), settingsBefore = readSettings(directories);
        const text = '原文 <b>literal</b> 😀 {{user}} | /setglobalvar key=clipboard_injection forbidden';
        const helper = request('/tavern-helper/runtime/events', 'POST', { event: 'input-probe', args: ['/clipboard-get'] });
        const delivery = await eventually(() => request(surfacePath + '/poll', 'POST', surface), value => value.body.commands?.[0]?.action === 'readClipboard');
        const command = delivery.body.commands[0];
        expect(command).toEqual({ id: expect.any(String), action: 'readClipboard', epoch: surface.view.epoch, revision: surface.view.revision });
        expect((await request(logsPath)).body.logs.some(entry => entry.message.startsWith('input-helper:'))).toBe(false);
        expect((await request(surfacePath + '/poll', 'POST', { ...surface, dialogCommandId: command.id })).body).toMatchObject({ commands: [], dialogCommandId: command.id });
        expect((await request(surfacePath + '/ack', 'POST', { ...surface, commandId: command.id, ok: true, result: { read: true, text } })).status).toBe(200);
        expect((await helper).status).toBe(200);
        await eventually(() => request(logsPath), value => value.body.logs?.some(entry => entry.message === `input-helper:${text}`));
        for (const result of [{ read: true, text: '' }, { read: false }]) {
            const input = { instanceId, commandId: `clipboard-read-${result.read}`, command: '/clipboard-get | /pass after:{{pipe}}' };
            expect((await request(slashPath, 'POST', input)).body.admitted).toBe(true);
            const delivered = await eventually(() => request(surfacePath + '/poll', 'POST', surface), value => value.body.commands?.[0]?.action === 'readClipboard');
            const commandId = delivered.body.commands[0].id;
            expect((await request(slashPath, 'POST', input)).body.admitted).toBe(false);
            expect((await request(surfacePath + '/poll', 'POST', surface)).body.commands).toEqual([]);
            expect((await request(surfacePath + '/ack', 'POST', { ...surface, commandId, ok: true, result })).status).toBe(200);
            expect(await settled(instanceId, input.commandId)).toMatchObject({ status: 'done', result: { pipe: 'after:' } });
            expect((await request(slashPath, 'POST', input)).body).toMatchObject({ admitted: false, status: 'done', result: { pipe: 'after:' } });
            expect((await request(slashPath, 'POST', { ...input, command: '/clipboard-get | /pass changed' })).status).toBe(409);
            expect((await request(surfacePath + '/poll', 'POST', surface)).body.commands).toEqual([]);
        }
        expect(fs.readFileSync(file)).toEqual(before);
        expect(readSettings(directories)).toEqual(settingsBefore);
    });
    test('native /clipboard-set runs real Helper and HTTP pipelines only after the client receipt without replay or persistent writes', async () => {
        const { file, instanceId, logsPath, surfacePath, surface } = await inputHttpSurface();
        const before = fs.readFileSync(file), settingsBefore = readSettings(directories);
        const text = '原文 <b>literal</b> 😀';
        const helper = request('/tavern-helper/runtime/events', 'POST', { event: 'input-probe', args: [`/clipboard-set ${text} | /pass copied:{{pipe}}`] });
        const delivery = await eventually(() => request(surfacePath + '/poll', 'POST', surface), value => value.body.commands?.[0]?.action === 'copyText');
        const command = delivery.body.commands[0];
        expect(command).toEqual({ id: expect.any(String), action: 'copyText', text, epoch: surface.view.epoch, revision: surface.view.revision });
        expect((await request(logsPath)).body.logs.some(entry => entry.message.startsWith('input-helper:'))).toBe(false);
        expect((await request(surfacePath + '/ack', 'POST', { ...surface, commandId: command.id, ok: true, result: { copied: true } })).status).toBe(200);
        expect((await helper).status).toBe(200);
        await eventually(() => request(logsPath), value => value.body.logs?.some(entry => entry.message === 'input-helper:copied:'));
        const input = { instanceId, commandId: 'clipboard-once', command: '/clipboard-set HTTP text' };
        expect((await request(slashPath, 'POST', input)).body.admitted).toBe(true);
        const delivered = await eventually(() => request(surfacePath + '/poll', 'POST', surface), value => value.body.commands?.[0]?.action === 'copyText');
        const copied = delivered.body.commands[0];
        expect(copied.text).toBe('HTTP text');
        expect((await request(slashPath, 'POST', input)).body.admitted).toBe(false);
        expect((await request(surfacePath + '/poll', 'POST', surface)).body.commands).toEqual([]);
        expect((await request(surfacePath + '/ack', 'POST', { ...surface, commandId: copied.id, ok: true, result: { copied: true } })).status).toBe(200);
        expect(await settled(instanceId, input.commandId)).toMatchObject({ status: 'done', result: { pipe: '' } });
        expect((await request(slashPath, 'POST', input)).body).toMatchObject({ admitted: false, status: 'done', result: { pipe: '' } });
        expect((await request(slashPath, 'POST', { ...input, command: '/clipboard-set changed' })).status).toBe(409);
        expect((await request(surfacePath + '/poll', 'POST', surface)).body.commands).toEqual([]);
        expect(fs.readFileSync(file)).toEqual(before);
        expect(readSettings(directories)).toEqual(settingsBefore);
    });
    test.each(['abort', 'refused', 'disconnect', 'stale', 'owner'].flatMap(mode => [['clipboard-set literal', 'copyText', { copied: true }, mode], ['clipboard-get', 'readClipboard', { read: true, text: 'Private clipboard' }, mode], ['chat-jump 0', 'revealMessage', { revealed: true }, mode]]))('native /%s never continues or replays a delivered %s command after invalidation (%j, %s)', async (source, action, result, mode) => {
        const { file, instanceId, surfacePath, surface } = await inputHttpSurface();
        let before = fs.readFileSync(file);
        const settingsBefore = readSettings(directories);
        const input = { instanceId, commandId: `clipboard-loss-${mode}`, command: `/${source} | /setglobalvar key=clipboard_forbidden yes` };
        expect((await request(slashPath, 'POST', input)).body.admitted).toBe(true);
        const delivery = await eventually(() => request(surfacePath + '/poll', 'POST', surface), value => value.body.commands?.[0]?.action === action);
        const commandId = delivery.body.commands[0].id;
        const ack = { ...surface, commandId, ok: true, result };
        if (mode === 'abort') expect((await request(`${slashPath}/${input.commandId}/cancel`, 'POST', { instanceId })).status).toBe(200);
        if (mode === 'refused') expect((await request(surfacePath + '/ack', 'POST', { ...surface, commandId, ok: false, error: 'Clipboard permission denied.' })).status).toBe(200);
        if (mode === 'disconnect') expect((await request(surfacePath, 'DELETE', { surfaceId: surface.surfaceId })).status).toBe(200);
        if (mode === 'stale') {
            const rows = before.toString('utf8').trim().split('\n').map(JSON.parse);
            rows[rows.length - 1].mes = 'Newer external transcript';
            writeChat(file, rows);
            before = fs.readFileSync(file);
        }
        if (mode === 'owner') expect((await request('/tavern-helper/runtime/reload', 'POST', { nativeContext: { isMobile: true } })).status).toBe(200);
        expect((await request(surfacePath + '/ack', 'POST', ack)).status).toBe(409);
        if (mode === 'stale') {
            const rendered = await request('/chats/input/render', 'POST', { characterId: 'Aria' });
            expect(rendered.status).toBe(200);
            const view = { epoch: randomUUID(), revision: rendered.body.revision, headerPresent: rendered.body.headerPresent,
                nodes: rendered.body.messages.filter(row => typeof row.mes === 'string').map(row => ({ nodeId: randomUUID(), index: row.index, messageId: row.index - (rendered.body.headerPresent ? 1 : 0) })) };
            expect((await request(surfacePath + '/poll', 'POST', { surfaceId: surface.surfaceId, view })).body.commands).toEqual([]);
        }
        if (mode === 'owner') {
            expect((await observe(instanceId, input.commandId)).status).toBe(409);
            expect((await request(slashPath, 'POST', input)).status).toBe(409);
        } else {
            const status = mode === 'abort' ? 'cancelled' : 'error';
            expect(await settled(instanceId, input.commandId)).toMatchObject({ status });
            expect((await request(slashPath, 'POST', input)).body).toMatchObject({ admitted: false, status });
        }
        expect(fs.readFileSync(file)).toEqual(before);
        expect(readSettings(directories)).toEqual(settingsBefore);
    });

    test('native /input and /prompt preserve real Helper receipt semantics, callbacks and pipe isolation without composer, transcript or provider writes', async () => {
        const { file, instanceId, logsPath, surfacePath, surface } = await inputHttpSurface({ isMobile: true });
        const before = fs.readFileSync(file), settingsBefore = readSettings(directories);
        const body = '**raw** <b onclick="bad()">safe</b><script>bad()</script>';
        const callbacks = 'onSuccess={: /event-emit event=input-success | /pass ignored :} onCancel={: /event-emit event=input-cancel | /pass ignored :}';
        const helper = request('/tavern-helper/runtime/events', 'POST', { event: 'input-probe', args: [`/prompt default="draft" rows=2.9 large=on wide=1 okButton="" placeholder="hint" tooltip="tip" ${callbacks} ${body} | /pass after:{{pipe}}`] });
        const first = await eventually(() => request(surfacePath + '/poll', 'POST', surface), value => value.body.commands?.[0]?.action === 'showInput');
        const command = first.body.commands[0];
        expect(command).toMatchObject({ text: body, input: { defaultValue: 'draft', rows: 2, large: true, wide: true, okButton: 'Save', placeholder: 'hint', tooltip: 'tip', submitOnEnter: false } });
        expect(command.html).toContain('**raw** <b>safe</b>');
        expect(command.html).not.toMatch(/script|onclick/);
        for (const key of ['format', 'header', 'headerHtml', 'dialog', 'buttons', 'nodeId', 'focus', 'messageId']) expect(command).not.toHaveProperty(key);
        expect((await request(logsPath)).body.logs.some(entry => entry.message.startsWith('input-helper:'))).toBe(false);
        expect((await request(surfacePath + '/ack', 'POST', { ...surface, commandId: command.id, ok: true, result: { closed: true, value: 'typed' } })).status).toBe(200);
        expect((await helper).status).toBe(200);
        await eventually(() => request(logsPath), value => value.body.logs?.some(entry => entry.message === 'input-helper:after:typed'));
        // Cancel and Escape share the null wire receipt; actual key interaction is client-owned.
        for (const [name, value] of [['empty', ''], ['cancel', null], ['escape', null]]) {
            const input = { instanceId, commandId: `input-${name}`, command: `/input ${callbacks} | /pass after:{{pipe}}` };
            expect((await request(slashPath, 'POST', input)).body.admitted).toBe(true);
            const delivered = await eventually(() => request(surfacePath + '/poll', 'POST', surface), result => result.body.commands?.[0]?.action === 'showInput');
            const dialog = delivered.body.commands[0];
            expect(dialog).toMatchObject({ text: '', input: { defaultValue: '', rows: 4, large: false, wide: false, okButton: 'Ok', placeholder: '', tooltip: '', submitOnEnter: false } });
            expect((await observe(instanceId, input.commandId)).body.finishedAt).toBeUndefined();
            expect((await request(slashPath, 'POST', input)).body.admitted).toBe(false);
            expect((await request(surfacePath + '/poll', 'POST', { ...surface, dialogCommandId: dialog.id })).body).toMatchObject({ commands: [], dialogCommandId: dialog.id });
            const ack = { ...surface, commandId: dialog.id, ok: true, result: { closed: true, value } };
            expect((await request(surfacePath + '/ack', 'POST', ack)).status).toBe(200);
            expect(await settled(instanceId, input.commandId)).toMatchObject({ status: 'done', result: { pipe: 'after:' } });
            expect((await request(surfacePath + '/ack', 'POST', ack)).status).toBe(200);
            expect((await request(slashPath, 'POST', input)).body).toMatchObject({ admitted: false, status: 'done', result: { pipe: 'after:' } });
            expect((await request(surfacePath + '/poll', 'POST', surface)).body.commands).toEqual([]);
        }
        const logs = (await request(logsPath)).body.logs;
        expect(logs.filter(entry => entry.message === 'input-success')).toHaveLength(2);
        expect(logs.filter(entry => entry.message === 'input-cancel')).toHaveLength(2);
        for (const [name, value, handlers, status, pipe] of [
            ['unchosen-success', null, 'onSuccess=invalid', 'done', ''],
            ['unchosen-cancel', '', 'onCancel=invalid', 'done', ''],
            ['bad-success', '', 'onSuccess=invalid', 'error'],
            ['bad-cancel', null, 'onCancel=invalid', 'error'],
            ['handler-error', 'typed', 'onSuccess={: /var input_missing :}', 'error'],
        ]) {
            const input = { instanceId, commandId: `input-${name}`, command: `/input ${handlers}` };
            expect((await request(slashPath, 'POST', input)).body.admitted).toBe(true);
            const delivery = await eventually(() => request(surfacePath + '/poll', 'POST', surface), result => result.body.commands?.[0]?.action === 'showInput');
            expect((await request(surfacePath + '/ack', 'POST', { ...surface, commandId: delivery.body.commands[0].id, ok: true, result: { closed: true, value } })).status).toBe(200);
            expect(await settled(instanceId, input.commandId)).toMatchObject({ status, ...(status === 'done' ? { result: { pipe } } : {}) });
            expect((await request(slashPath, 'POST', input)).body).toMatchObject({ admitted: false, status });
        }
        expect(fs.readFileSync(file)).toEqual(before);
        expect(readSettings(directories)).toEqual(settingsBefore);
    });

    test.each([
        ['zero rows', 'rows=0'], ['too many rows', 'rows=101'], ['infinite rows', 'rows=Infinity'], ['negative rows', 'rows=-1'],
        ['oversized default', `default="${'x'.repeat(65537)}"`], ['oversized caption', `okButton="${'x'.repeat(257)}"`],
        ['oversized placeholder', `placeholder="${'x'.repeat(4097)}"`], ['oversized tooltip', `tooltip="${'x'.repeat(4097)}"`],
        ['oversized serialized options', `default="${'\n'.repeat(65536)}"`], ['oversized body', 'x'.repeat(65537)],
    ])('native /input rejects %s before display admission or later writes', async (_name, args) => {
        const { file, instanceId, surfacePath, surface } = await inputHttpSurface();
        const before = fs.readFileSync(file), settingsBefore = readSettings(directories);
        const input = { instanceId, commandId: 'input-bound', command: `/input ${args} | /setglobalvar key=input_forbidden yes` };
        expect((await request(slashPath, 'POST', input)).body.admitted).toBe(true);
        expect(await settled(instanceId, input.commandId)).toMatchObject({ status: 'error' });
        expect((await request(surfacePath + '/poll', 'POST', surface)).body.commands).toEqual([]);
        expect(fs.readFileSync(file)).toEqual(before);
        expect(readSettings(directories)).toEqual(settingsBefore);
    });

    test.each(['abort', 'failed', 'disconnect', 'stale', 'owner'])('native /input never runs callbacks or replays after %s invalidates a delivered prompt', async mode => {
        const { file, instanceId, surfacePath, surface } = await inputHttpSurface();
        let before = fs.readFileSync(file);
        const settingsBefore = readSettings(directories);
        const input = { instanceId, commandId: `input-loss-${mode}`, command: '/input onSuccess={: /setglobalvar key=input_forbidden success :} onCancel={: /setglobalvar key=input_forbidden cancel :} | /setglobalvar key=input_forbidden pipeline' };
        expect((await request(slashPath, 'POST', input)).body.admitted).toBe(true);
        const delivery = await eventually(() => request(surfacePath + '/poll', 'POST', surface), value => value.body.commands?.[0]?.action === 'showInput');
        const commandId = delivery.body.commands[0].id;
        const ack = { ...surface, commandId, ok: true, result: { closed: true, value: 'late' } };
        if (mode === 'abort') expect((await request(`${slashPath}/${input.commandId}/cancel`, 'POST', { instanceId })).status).toBe(200);
        if (mode === 'failed') expect((await request(surfacePath + '/ack', 'POST', { ...surface, commandId, ok: false, error: 'Input unavailable.' })).status).toBe(200);
        if (mode === 'disconnect') expect((await request(surfacePath, 'DELETE', { surfaceId: surface.surfaceId })).status).toBe(200);
        if (mode === 'stale') {
            const rows = before.toString('utf8').trim().split('\n').map(JSON.parse);
            rows[rows.length - 1].mes = 'Newer external transcript';
            writeChat(file, rows);
            before = fs.readFileSync(file);
        }
        if (mode === 'owner') expect((await request('/tavern-helper/runtime/reload', 'POST', { nativeContext: { isMobile: true } })).status).toBe(200);
        expect((await request(surfacePath + '/ack', 'POST', ack)).status).toBe(409);
        if (mode === 'stale') {
            const rendered = await request('/chats/input/render', 'POST', { characterId: 'Aria' });
            expect(rendered.status).toBe(200);
            const view = { epoch: randomUUID(), revision: rendered.body.revision, headerPresent: rendered.body.headerPresent,
                nodes: rendered.body.messages.filter(row => typeof row.mes === 'string').map(row => ({ nodeId: randomUUID(), index: row.index, messageId: row.index - (rendered.body.headerPresent ? 1 : 0) })) };
            expect((await request(surfacePath + '/poll', 'POST', { surfaceId: surface.surfaceId, view })).status).toBe(200);
        }
        if (mode === 'owner') {
            expect((await observe(instanceId, input.commandId)).status).toBe(409);
            expect((await request(slashPath, 'POST', input)).status).toBe(409);
        } else {
            const status = mode === 'abort' ? 'cancelled' : 'error';
            expect(await settled(instanceId, input.commandId)).toMatchObject({ status });
            expect((await request(slashPath, 'POST', input)).body).toMatchObject({ admitted: false, status });
        }
        expect(fs.readFileSync(file)).toEqual(before);
        expect(readSettings(directories)).toEqual(settingsBefore);
    });

    test.each(['character', 'group'])('native reasoning visibility uses header-free IDs and rejects invalid %s ranges without changing history', async kind => {
        const rows = [{ mes: 'First' }, { mes: 'Last', extra: { reasoning: 'Private original' } }];
        if (kind === 'character') rows.unshift({ chat_metadata: {} });
        const { file, run } = await reloadFixture(kind, rows);
        const before = fs.readFileSync(file);
        expect((await run('/reasoning-expand')).status).toBe('error');
        const display = await connectEditDisplay(kind);
        for (const [input, mode, start, end] of [['/reasoning-expand', 'expand', 1, 1], ['/toggle-reasoning 0-1', 'toggle', 0, 1], ['/pass 0 | /collapse-reasoning', 'collapse', 0, 0]]) {
            const pending = run(input + ' | /pass out:{{pipe}}');
            const { command, reply } = await display.dialog('setReasoningVisibility');
            expect(command.reasoning).toEqual({ mode, start, end });
            expect(JSON.stringify(command)).not.toContain('Private original');
            expect((await reply({ matched: end === 1 })).status).toBe(200);
            expect(await pending).toMatchObject({ status: 'done', result: { pipe: 'out:' } });
        }
        for (const range of ['1-0', '-1', '0-2']) {
            expect(await run('/reasoning-toggle ' + range)).toMatchObject({ status: 'done', result: { pipe: '' } });
        }
        expect(fs.readFileSync(file)).toEqual(before);
    });

    test.each(['character', 'group'])('native /pm-render distinguishes preview from order-only redraw on the selected %s display', async kind => {
        const { file, run } = await reloadFixture(kind, kind === 'group' ? [{ mes: 'Hello' }] : undefined);
        const before = fs.readFileSync(file);
        expect((await run('/pm-render')).status).toBe('error');
        const display = await connectEditDisplay(kind);
        for (const [suffix, action] of [['', 'previewPromptManager'], [' refresh=false', 'renderPromptManager'], [' refresh=true', 'previewPromptManager']]) {
            const pending = run('/pass prior | /pm-render' + suffix + ' | /pass out:{{pipe}}');
            const { reply } = await display.dialog(action);
            expect((await reply({ applied: true })).status).toBe(200);
            expect(await pending).toMatchObject({ status: 'done', result: { pipe: 'out:' } });
        }
        expect(fs.readFileSync(file)).toEqual(before);
    });

    test.each(['character', 'group'])('native /panels and /chat-manager require the selected %s display and return empty pipes', async kind => {
        const { file, run } = await reloadFixture(kind, kind === 'group' ? [{ mes: 'Hello' }] : undefined);
        const before = fs.readFileSync(file);
        expect((await run('/panels')).status).toBe('error');
        expect((await run('/chat-manager')).status).toBe('error');
        const display = await connectEditDisplay(kind);
        for (const name of ['panels', 'togglepanels', 'chat-manager', 'chat-history', 'manage-chats']) {
            const pending = run('/pass prior | /' + name + ' | /pass out:{{pipe}}');
            const { reply } = await display.dialog(name.endsWith('panels') ? 'togglePanels' : 'showChatManager');
            expect((await reply({ applied: true })).status).toBe(200);
            expect(await pending).toMatchObject({ status: 'done', result: { pipe: 'out:' } });
        }
        expect(fs.readFileSync(file)).toEqual(before);
    });

    test.each(['character', 'group'])('native /pick-icon distinguishes selection, no icon and cancellation in %s pipes', async kind => {
        const { file, run } = await reloadFixture(kind, kind === 'group' ? [{ mes: 'Hello' }] : undefined);
        const display = await connectEditDisplay(kind);
        const before = fs.readFileSync(file);
        for (const [value, pipe] of [['fa-cog', 'fa-cog'], ['', ''], [null, 'false']]) {
            const pending = run('/pick-icon | /pass selection:{{pipe}}');
            const { command, reply } = await display.dialog('showIconPicker');
            expect(command.icons).toContainEqual(['fa-cog', 'fa-gear']);
            expect((await reply({ value })).status).toBe(200);
            expect(await pending).toMatchObject({ status: 'done', result: { pipe: 'selection:' + pipe } });
        }
        expect(fs.readFileSync(file)).toEqual(before);
    });

    test('native /buttons runs real Helper and HTTP selections without writes, replay or cancellation effects', async () => {
        const session = { handle: 'slash-owner', directories, settings: {}, extensionSettings: {}, userName: 'Reader', characterAvatar: '' };
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria' } });
        createChat(session, 'Aria', 'buttons', 'Hello', 'Aria');
        const file = resolveChatPath(session, 'Aria', 'buttons');
        const configuration = settings();
        configuration.extension_settings.variables = { global: { choices: '["same","same","last"]', tooMany: JSON.stringify(Array(129).fill('x')), tooLarge: JSON.stringify(Array(17).fill('x'.repeat(4096))) } };
        configuration.extension_settings.tavern_helper.script.scripts = [{ ...script, content: `
            eventOn('buttons-probe', async command => console.info('buttons-helper:' + await triggerSlashWithResult(command)));
            console.info('buttons-ready');
        ` }];
        writeSettings(directories, configuration);
        const { instanceId } = await activate({ characterId: 'Aria', chatId: 'buttons' });
        const logsPath = `/tavern-helper/runtime/scripts/${encodeURIComponent(scriptKey)}/logs`;
        await eventually(() => request(logsPath), value => value.body.logs?.some(entry => entry.message === 'buttons-ready'));
        const rendered = await request('/chats/buttons/render', 'POST', { characterId: 'Aria' });
        const view = { epoch: randomUUID(), revision: rendered.body.revision, headerPresent: rendered.body.headerPresent,
            nodes: rendered.body.messages.filter(row => typeof row.mes === 'string').map(row => ({ nodeId: randomUUID(), index: row.index, messageId: row.index - (rendered.body.headerPresent ? 1 : 0) })) };
        const surfacePath = '/tavern-helper/display/surface';
        const connected = await request(surfacePath, 'POST', { selection: { kind: 'character', id: 'Aria', chatId: 'buttons' }, view });
        expect(connected.status).toBe(200);
        const surface = { surfaceId: connected.body.surfaceId, view };
        const before = fs.readFileSync(file), settingsBefore = readSettings(directories);
        const helper = request('/tavern-helper/runtime/events', 'POST', { event: 'buttons-probe', args: ['/buttons labels=choices multiple=true **raw** <b onclick="bad()">safe</b><script>bad()</script>'] });
        const first = await eventually(() => request(surfacePath + '/poll', 'POST', surface), value => value.body.commands?.[0]?.action === 'showButtons');
        const command = first.body.commands[0];
        expect(command.buttons).toEqual({ multiple: true, labels: [{ text: 'same' }, { text: 'same' }, { text: 'last' }] });
        expect(command.html).toContain('**raw** <b>safe</b>');
        expect(command.html).not.toMatch(/script|onclick/);
        expect((await request(surfacePath + '/ack', 'POST', { ...surface, commandId: command.id, ok: true, result: { closed: true, selection: [2, 0, 1] } })).status).toBe(200);
        expect((await helper).status).toBe(200);
        await eventually(() => request(logsPath), value => value.body.logs?.some(entry => entry.message === 'buttons-helper:["last","same","same"]'));
        for (const [multiple, selection, pipe] of [[false, [1], 'same'], [false, null, ''], [true, [], '[]'], [true, null, '[]']]) {
            const input = { instanceId, commandId: `buttons-${multiple}-${selection === null ? 'dismiss' : selection.length ? 'selected' : 'empty'}`, command: `/buttons labels=choices multiple=${multiple} Body | /pass after:{{pipe}}` };
            expect((await request(slashPath, 'POST', input)).body.admitted).toBe(true);
            const delivery = await eventually(() => request(surfacePath + '/poll', 'POST', surface), value => value.body.commands?.[0]?.action === 'showButtons');
            const id = delivery.body.commands[0].id;
            expect((await observe(instanceId, input.commandId)).body.finishedAt).toBeUndefined();
            expect((await request(surfacePath + '/poll', 'POST', { ...surface, dialogCommandId: id })).body).toMatchObject({ commands: [], dialogCommandId: id });
            const ack = { ...surface, commandId: id, ok: true, result: { closed: true, selection } };
            expect((await request(surfacePath + '/ack', 'POST', ack)).status).toBe(200);
            expect(await settled(instanceId, input.commandId)).toMatchObject({ status: 'done', result: { pipe: 'after:' + pipe } });
            expect((await request(surfacePath + '/ack', 'POST', ack)).status).toBe(200);
            expect((await request(slashPath, 'POST', input)).body).toMatchObject({ admitted: false, status: 'done', result: { pipe: 'after:' + pipe } });
            expect((await request(surfacePath + '/poll', 'POST', surface)).body.commands).toEqual([]);
        }
        for (const labels of ['tooMany', 'tooLarge']) {
            const input = { instanceId, commandId: `buttons-${labels}`, command: `/buttons labels=${labels} Body | /setglobalvar key=buttons_forbidden yes` };
            expect((await request(slashPath, 'POST', input)).body.admitted).toBe(true);
            expect(await settled(instanceId, input.commandId)).toMatchObject({ status: 'error' });
        }
        for (const [index, labels] of ['invalid', '[]', '[""]', '[{"text":""}]'].entries()) {
            const input = { instanceId, commandId: `buttons-invalid-${index}`, command: `/buttons labels=${labels} Body` };
            expect((await request(slashPath, 'POST', input)).body.admitted).toBe(true);
            expect(await settled(instanceId, input.commandId)).toMatchObject({ status: 'done', result: { pipe: '' } });
        }
        const cancelled = { instanceId, commandId: 'buttons-cancel', command: '/buttons labels=choices Body | /setglobalvar key=buttons_forbidden yes' };
        expect((await request(slashPath, 'POST', cancelled)).body.admitted).toBe(true);
        const pending = await eventually(() => request(surfacePath + '/poll', 'POST', surface), value => value.body.commands?.[0]?.action === 'showButtons');
        expect((await request(`${slashPath}/${cancelled.commandId}/cancel`, 'POST', { instanceId })).status).toBe(200);
        expect(await settled(instanceId, cancelled.commandId)).toMatchObject({ status: 'cancelled' });
        expect((await request(surfacePath + '/ack', 'POST', { ...surface, commandId: pending.body.commands[0].id, ok: true, result: { closed: true, selection: [0] } })).status).toBe(409);
        expect((await request(slashPath, 'POST', cancelled)).body).toMatchObject({ admitted: false, status: 'cancelled' });
        expect((await request(surfacePath, 'DELETE', { surfaceId: surface.surfaceId })).status).toBe(200);
        const disconnected = { instanceId, commandId: 'buttons-disconnected', command: '/buttons labels=choices Body | /setglobalvar key=buttons_forbidden yes' };
        expect((await request(slashPath, 'POST', disconnected)).body.admitted).toBe(true);
        expect(await settled(instanceId, disconnected.commandId)).toMatchObject({ status: 'error', error: { message: expect.stringContaining('connected native display') } });
        expect(fs.readFileSync(file)).toEqual(before);
        expect(readSettings(directories)).toEqual(settingsBefore);
    });

    test.each(['character', 'headerless group'])('standalone /popup preserves choices and raw HTML through real Helper and HTTP without writes or replay (%s)', async target => {
        const session = { handle: 'slash-owner', directories, settings: {}, extensionSettings: {}, userName: 'Reader', characterAvatar: '' };
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria' } });
        const character = target === 'character';
        let file;
        if (character) {
            createChat(session, 'Aria', 'standalone-dialog', 'Hello', 'Aria');
            file = resolveChatPath(session, 'Aria', 'standalone-dialog');
        } else {
            fs.writeFileSync(path.join(directories.groups, 'Readers.json'), JSON.stringify({ name: 'Readers', members: ['Aria.png'], chats: ['standalone-dialog'], chat_id: 'standalone-dialog' }));
            file = path.join(directories.groupChats, 'standalone-dialog.jsonl');
            writeChat(file, [{ name: 'Historical', is_user: false, mes: 'Preserved message zero' }]);
        }
        const body = '**literal** <b onclick="bad()">safe</b><script>bad()</script><img src="bad">';
        const configuration = settings();
        configuration.extension_settings.tavern_helper.script.scripts = [{ ...script, content: `
            eventOn('dialog-probe', async command => console.info('dialog-helper:' + await triggerSlashWithResult(command)));
            console.info('dialog-ready');
        ` }];
        writeSettings(directories, configuration);
        const { instanceId } = await activate(character ? { characterId: 'Aria', chatId: 'standalone-dialog' } : { groupId: 'Readers', chatId: 'standalone-dialog' });
        const logsPath = `/tavern-helper/runtime/scripts/${encodeURIComponent(scriptKey)}/logs`;
        await eventually(() => request(logsPath), value => value.body.logs?.some(entry => entry.message === 'dialog-ready'));
        const rendered = character ? await request('/chats/standalone-dialog/render', 'POST', { characterId: 'Aria' }) : await request('/groups/Readers/chats/standalone-dialog/render', 'POST', {});
        expect(rendered.status).toBe(200);
        const view = { epoch: randomUUID(), revision: rendered.body.revision, headerPresent: rendered.body.headerPresent,
            nodes: rendered.body.messages.filter(row => typeof row.mes === 'string').map(row => ({ nodeId: randomUUID(), index: row.index, messageId: row.index - (rendered.body.headerPresent ? 1 : 0) })) };
        const surfacePath = '/tavern-helper/display/surface';
        const connected = await request(surfacePath, 'POST', { selection: { kind: character ? 'character' : 'group', id: character ? 'Aria' : 'Readers', chatId: 'standalone-dialog' }, view });
        expect(connected.status).toBe(200);
        const surface = { surfaceId: connected.body.surfaceId, view };
        const before = fs.readFileSync(file), settingsBefore = readSettings(directories);
        const helper = request('/tavern-helper/runtime/events', 'POST', { event: 'dialog-probe', args: ['/popup cancelButton="No" result=true ' + body] });
        const helperDelivery = await eventually(() => request(surfacePath + '/poll', 'POST', surface), value => value.body.commands?.[0]?.action === 'showDialog');
        const helperDialog = helperDelivery.body.commands[0];
        expect((await request(logsPath)).body.logs.some(entry => entry.message.startsWith('dialog-helper:'))).toBe(false);
        expect((await request(surfacePath + '/ack', 'POST', { ...surface, commandId: helperDialog.id, ok: true, result: { closed: true, choice: 0 } })).status).toBe(200);
        expect((await helper).status).toBe(200);
        await eventually(() => request(logsPath), value => value.body.logs?.some(entry => entry.message === 'dialog-helper:0'));
        for (const choice of [1, 0, null]) for (const result of [false, true]) {
            const input = { instanceId, commandId: `standalone-${choice}-${result}`, command: `/popup cancelButton="false" result=${result} ${body} | /pass after:{{pipe}}` };
            expect((await request(slashPath, 'POST', input)).body.admitted).toBe(true);
            const delivery = await eventually(() => request(surfacePath + '/poll', 'POST', surface), value => value.body.commands?.[0]?.action === 'showDialog');
            const dialog = delivery.body.commands[0];
            expect(dialog).toMatchObject({ action: 'showDialog', text: body, dialog: { scroll: true, large: false, wide: false, wider: false, transparent: false, okButton: 'OK', cancelButton: 'false' } });
            expect(dialog).not.toHaveProperty('format');
            expect(dialog).not.toHaveProperty('headerHtml');
            expect(dialog.html).toContain('**literal** <b>safe</b>');
            expect(dialog.html).not.toMatch(/<(?:script|img)\b|onclick=|src=/i);
            expect((await observe(instanceId, input.commandId)).body.finishedAt).toBeUndefined();
            expect((await request(slashPath, 'POST', input)).body.admitted).toBe(false);
            expect((await request(surfacePath + '/poll', 'POST', { ...surface, dialogCommandId: dialog.id })).body).toMatchObject({ commands: [], dialogCommandId: dialog.id });
            const ack = { ...surface, commandId: dialog.id, ok: true, result: { closed: true, choice } };
            expect((await request(surfacePath + '/ack', 'POST', ack)).status).toBe(200);
            const pipe = 'after:' + (result ? String(choice ?? '') : body);
            expect(await settled(instanceId, input.commandId)).toMatchObject({ status: 'done', result: { pipe } });
            expect((await request(surfacePath + '/ack', 'POST', ack)).status).toBe(200);
            expect((await request(slashPath, 'POST', input)).body).toMatchObject({ admitted: false, status: 'done', result: { pipe } });
            expect((await request(surfacePath + '/poll', 'POST', surface)).body.commands).toEqual([]);
        }
        const cancelled = { instanceId, commandId: 'standalone-cancel', command: '/popup text | /setglobalvar key=dialog_forbidden yes' };
        expect((await request(slashPath, 'POST', cancelled)).body.admitted).toBe(true);
        const pending = await eventually(() => request(surfacePath + '/poll', 'POST', surface), value => value.body.commands?.[0]?.action === 'showDialog');
        expect((await request(`${slashPath}/${cancelled.commandId}/cancel`, 'POST', { instanceId })).status).toBe(200);
        expect(await settled(instanceId, cancelled.commandId)).toMatchObject({ status: 'cancelled' });
        expect((await request(surfacePath + '/ack', 'POST', { ...surface, commandId: pending.body.commands[0].id, ok: true, result: { closed: true, choice: 1 } })).status).toBe(409);
        expect((await request(slashPath, 'POST', cancelled)).body).toMatchObject({ admitted: false, status: 'cancelled' });
        const afterCancel = await request(surfacePath + '/poll', 'POST', { ...surface, dialogCommandId: pending.body.commands[0].id });
        expect(afterCancel.body.commands).toEqual([]);
        expect(afterCancel.body).not.toHaveProperty('dialogCommandId');
        for (const [key, limit] of [['okButton', 256], ['cancelButton', 256], ['tooltip', 4096], ['header', 8192]]) {
            const input = { instanceId, commandId: `standalone-bound-${key}`, command: `/popup ${key}="${'x'.repeat(limit + 1)}" text | /setglobalvar key=dialog_forbidden yes` };
            expect((await request(slashPath, 'POST', input)).body.admitted).toBe(true);
            expect(await settled(instanceId, input.commandId)).toMatchObject({ status: 'error' });
            expect((await request(surfacePath + '/poll', 'POST', surface)).body.commands).toEqual([]);
        }
        expect(fs.readFileSync(file)).toEqual(before);
        expect(readSettings(directories)).toEqual(settingsBefore);
        expect((await request(surfacePath, 'DELETE', { surfaceId: surface.surfaceId })).status).toBe(200);
        const disconnected = { instanceId, commandId: 'standalone-disconnected', command: '/popup text | /setglobalvar key=dialog_forbidden yes' };
        expect((await request(slashPath, 'POST', disconnected)).body.admitted).toBe(true);
        expect(await settled(instanceId, disconnected.commandId)).toMatchObject({ status: 'error', error: { message: expect.stringContaining('connected native display') } });
        expect(fs.readFileSync(file)).toEqual(before);
        expect(readSettings(directories)).toEqual(settingsBefore);
    });

    test.each([
        ['character', 'listvar', 'markdown'],
        ['headerless group', 'listvar', 'markdown'],
        ['character', 'listinjects return=popup-text', 'text'],
        ['headerless group', 'listinjects return=popup-text', 'text'],
        ['character', 'char-get field=description return=popup-html', 'markdown'],
    ])('awaits native popup dismissal before advancing Slash and never replays or persists output (%s, %s)', async (target, command, format) => {
        const session = { handle: 'slash-owner', directories, settings: {}, extensionSettings: {}, userName: 'Reader', characterAvatar: '' };
        const markup = '**Kept** <script>forbidden()</script><img src="forbidden" onerror="forbidden()"> {{setglobalvar::popup_forbidden::yes}}';
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria', description: markup } });
        const selection = target === 'character' ? { characterId: 'Aria', chatId: 'native-popup' } : { groupId: 'Readers', chatId: 'native-popup' };
        let file;
        if (target === 'character') {
            createChat(session, 'Aria', 'native-popup', 'Hello', 'Aria');
            file = resolveChatPath(session, 'Aria', 'native-popup');
            const rows = fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
            rows[0].chat_metadata.script_injects = { scene: { value: markup, position: 1, depth: 3, filter: '/setglobalvar key=popup_filtered yes' } };
            writeChat(file, rows);
        } else {
            fs.writeFileSync(path.join(directories.groups, 'Readers.json'), JSON.stringify({ name: 'Readers', members: ['Aria.png'], chats: ['native-popup'], chat_id: 'native-popup' }));
            file = path.join(directories.groupChats, 'native-popup.jsonl');
            writeChat(file, [{ name: 'Historical', is_user: false, mes: 'Preserved message zero' }]);
        }
        const configuration = settings();
        configuration.extension_settings.variables = { global: { markup } };
        writeSettings(directories, configuration);
        const { instanceId } = await activate(selection);
        const rendered = target === 'character'
            ? await request('/chats/native-popup/render', 'POST', { characterId: 'Aria' })
            : await request('/groups/Readers/chats/native-popup/render', 'POST', {});
        expect(rendered.status).toBe(200);
        const view = { epoch: randomUUID(), revision: rendered.body.revision, headerPresent: rendered.body.headerPresent,
            nodes: rendered.body.messages.filter(row => typeof row.mes === 'string').map(row => ({ nodeId: randomUUID(), index: row.index, messageId: row.index - (rendered.body.headerPresent ? 1 : 0) })) };
        const surfacePath = '/tavern-helper/display/surface';
        const connected = await request(surfacePath, 'POST', { selection: { kind: target === 'character' ? 'character' : 'group', id: target === 'character' ? 'Aria' : 'Readers', chatId: 'native-popup' }, view });
        expect(connected.status).toBe(200);
        const surface = { surfaceId: connected.body.surfaceId, view };
        const before = fs.readFileSync(file), settingsBefore = readSettings(directories);
        const input = { instanceId, commandId: 'popup-dismissal', command: `/${command} | /pass popup-dismissed:{{pipe}}` };
        expect((await request(slashPath, 'POST', input)).body.admitted).toBe(true);
        const delivery = await eventually(() => request(surfacePath + '/poll', 'POST', surface), value => value.body.commands?.length === 1);
        const popup = delivery.body.commands[0];
        const expectedText = command === 'listvar' ? '### Local variables (native-popup):\nNo local variables\n\n### Global variables:\nmarkup: ' + markup
            : command.startsWith('char-get') ? markup : '### Script injections:\n' + (target === 'character' ? '* **scene**: <code>' + markup + '</code> (IN_CHAT, depth: 3, scan: false, role: 0)' : 'No script injections for the current chat');
        expect(popup).toMatchObject({ action: 'showPopup', format, text: expectedText });
        if (format === 'markdown') {
            expect(popup.html).toContain('<strong>Kept</strong>');
            expect(popup.html).not.toMatch(/<(?:script|img)\b|\sonerror=|\ssrc=/i);
        } else expect(popup).not.toHaveProperty('html');
        expect((await observe(instanceId, input.commandId)).body.finishedAt).toBeUndefined();
        expect((await request(slashPath, 'POST', input)).body.admitted).toBe(false);
        expect((await request(surfacePath + '/poll', 'POST', { ...surface, dialogCommandId: popup.id })).body).toMatchObject({ commands: [], dialogCommandId: popup.id });
        expect(fs.readFileSync(file)).toEqual(before);
        expect(readSettings(directories)).toEqual(settingsBefore);
        const ack = { surfaceId: surface.surfaceId, commandId: popup.id, ok: true, view, result: { closed: true } };
        expect((await request(surfacePath + '/ack', 'POST', ack)).status).toBe(200);
        expect(await settled(instanceId, input.commandId)).toMatchObject({ status: 'done', result: { pipe: 'popup-dismissed:' } });
        expect((await request(surfacePath + '/ack', 'POST', ack)).status).toBe(200);
        expect((await request(slashPath, 'POST', input)).body).toMatchObject({ admitted: false, status: 'done', result: { pipe: 'popup-dismissed:' } });
        const poll = await request(surfacePath + '/poll', 'POST', surface);
        expect(poll.body.commands).toEqual([]);
        expect(poll.body).not.toHaveProperty('dialogCommandId');
        const cancelled = { instanceId, commandId: 'popup-cancelled', command: `/${command} | /setglobalvar key=popup_forbidden yes` };
        expect((await request(slashPath, 'POST', cancelled)).body.admitted).toBe(true);
        const cancelledDelivery = await eventually(() => request(surfacePath + '/poll', 'POST', surface), value => value.body.commands?.[0]?.action === 'showPopup');
        expect((await request(`${slashPath}/${cancelled.commandId}/cancel`, 'POST', { instanceId })).status).toBe(200);
        expect(await settled(instanceId, cancelled.commandId)).toMatchObject({ status: 'cancelled' });
        expect((await request(slashPath, 'POST', cancelled)).body).toMatchObject({ admitted: false, status: 'cancelled' });
        const cancelledPopup = cancelledDelivery.body.commands[0];
        const afterCancel = await request(surfacePath + '/poll', 'POST', { ...surface, dialogCommandId: cancelledPopup.id });
        expect(afterCancel.body.commands).toEqual([]);
        expect(afterCancel.body).not.toHaveProperty('dialogCommandId');
        expect((await request(surfacePath + '/ack', 'POST', { ...ack, commandId: cancelledPopup.id })).status).toBe(409);
        expect(fs.readFileSync(file)).toEqual(before);
        expect(readSettings(directories)).toEqual(settingsBefore);
        expect((await request(surfacePath, 'DELETE', { surfaceId: surface.surfaceId })).status).toBe(200);
        const disconnected = { instanceId, commandId: 'popup-disconnected', command: `/${command} | /setglobalvar key=popup_forbidden yes` };
        expect((await request(slashPath, 'POST', disconnected)).body.admitted).toBe(true);
        expect(await settled(instanceId, disconnected.commandId)).toMatchObject({ status: 'error', error: { message: expect.stringContaining('connected native display') } });
        expect(fs.readFileSync(file)).toEqual(before);
        expect(readSettings(directories)).toEqual(settingsBefore);
    });
    test.each([
        ['character', 'listvar scope=global', 'toast-html', 'markdown'],
        ['character', 'listchatvar scope=global', 'toast-text', 'text'],
        ['character', 'listinjects', 'toast-html', 'markdown'],
        ['headerless group', 'listinjects', 'toast-text', 'text'],
        ['character', 'char-get field=description', 'toast-html', 'markdown'],
        ['character', 'char-data field=description', 'toast-text', 'text'],
    ])('awaits native toast mounting, not dismissal, through real Helper and HTTP without writes or replay (%s, %s, %s)', async (target, command, type, format) => {
        const session = { handle: 'slash-owner', directories, settings: {}, extensionSettings: {}, userName: 'Reader', characterAvatar: '' };
        const markup = '**Kept** <script>forbidden()</script><img src="forbidden" onerror="forbidden()"> {{setglobalvar::toast_forbidden::yes}}';
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria', description: markup } });
        const character = target === 'character';
        let file;
        if (character) {
            createChat(session, 'Aria', 'native-toast', 'Hello', 'Aria');
            file = resolveChatPath(session, 'Aria', 'native-toast');
            const rows = fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
            rows[0].chat_metadata.script_injects = { scene: { value: markup, position: 1, depth: 3, filter: '/setglobalvar key=toast_filtered yes' } };
            writeChat(file, rows);
        } else {
            fs.writeFileSync(path.join(directories.groups, 'Readers.json'), JSON.stringify({ name: 'Readers', members: ['Aria.png'], chats: ['native-toast'], chat_id: 'native-toast' }));
            file = path.join(directories.groupChats, 'native-toast.jsonl');
            writeChat(file, [{ name: 'Historical', is_user: false, mes: 'Preserved message zero' }]);
        }
        const configuration = settings();
        configuration.extension_settings.variables = { global: { markup } };
        const slash = `/${command} return=${type} | /pass toast-mounted:{{pipe}}`;
        configuration.extension_settings.tavern_helper.script.scripts = [{ ...script, content: `
            eventOn('toast-probe', async () => console.info('toast-helper:' + await triggerSlash(${JSON.stringify(slash)})));
            console.info('toast-ready');
        ` }];
        writeSettings(directories, configuration);
        const { instanceId } = await activate(character ? { characterId: 'Aria', chatId: 'native-toast' } : { groupId: 'Readers', chatId: 'native-toast' });
        const logsPath = `/tavern-helper/runtime/scripts/${encodeURIComponent(scriptKey)}/logs`;
        await eventually(() => request(logsPath), value => value.body.logs?.some(entry => entry.message === 'toast-ready'));
        const rendered = character ? await request('/chats/native-toast/render', 'POST', { characterId: 'Aria' }) : await request('/groups/Readers/chats/native-toast/render', 'POST', {});
        expect(rendered.status).toBe(200);
        const view = { epoch: randomUUID(), revision: rendered.body.revision, headerPresent: rendered.body.headerPresent,
            nodes: rendered.body.messages.filter(row => typeof row.mes === 'string').map(row => ({ nodeId: randomUUID(), index: row.index, messageId: row.index - (rendered.body.headerPresent ? 1 : 0) })) };
        const surfacePath = '/tavern-helper/display/surface';
        const connected = await request(surfacePath, 'POST', { selection: { kind: character ? 'character' : 'group', id: character ? 'Aria' : 'Readers', chatId: 'native-toast' }, view });
        expect(connected.status).toBe(200);
        const surface = { surfaceId: connected.body.surfaceId, view };
        const before = fs.readFileSync(file), settingsBefore = readSettings(directories);
        const expectedText = command.startsWith('listvar') || command.startsWith('listchatvar') ? '### Global variables:\nmarkup: ' + markup
            : command.startsWith('char-') ? markup : '### Script injections:\n' + (character ? '* **scene**: <code>' + markup + '</code> (IN_CHAT, depth: 3, scan: false, role: 0)' : 'No script injections for the current chat');
        const triggered = request('/tavern-helper/runtime/events', 'POST', { event: 'toast-probe' });
        const helperDelivery = await eventually(() => request(surfacePath + '/poll', 'POST', surface), value => value.body.commands?.length === 1);
        const helperToast = helperDelivery.body.commands[0];
        expect(helperToast).toMatchObject({ action: 'showToast', format, text: expectedText });
        expect(helperDelivery.body).not.toHaveProperty('dialogCommandId');
        expect((await request(logsPath)).body.logs.some(entry => entry.message.startsWith('toast-helper:'))).toBe(false);
        expect(fs.readFileSync(file)).toEqual(before);
        expect(readSettings(directories)).toEqual(settingsBefore);
        const helperAck = { surfaceId: surface.surfaceId, commandId: helperToast.id, ok: true, view, result: { shown: true } };
        expect((await request(surfacePath + '/ack', 'POST', helperAck)).status).toBe(200);
        expect((await triggered).status).toBe(200);
        await eventually(() => request(logsPath), value => value.body.logs?.some(entry => entry.message === 'toast-helper:toast-mounted:'));
        const input = { instanceId, commandId: 'toast-mounting', command: slash };
        expect((await request(slashPath, 'POST', input)).body.admitted).toBe(true);
        const delivery = await eventually(() => request(surfacePath + '/poll', 'POST', surface), value => value.body.commands?.length === 1);
        const toast = delivery.body.commands[0];
        expect(toast).toMatchObject({ action: 'showToast', format, text: expectedText });
        expect(toast.id).not.toBe(helperToast.id);
        expect(delivery.body).not.toHaveProperty('dialogCommandId');
        for (const output of [helperToast, toast]) {
            if (format === 'markdown') {
                if (command === 'listinjects') expect(output.html).toContain('<strong>scene</strong>: <code>**Kept**');
                else expect(output.html).toContain('<strong>Kept</strong>');
                expect(output.html).not.toMatch(/<(?:script|img)\b|<[^>]*\s(?:onerror|src)=/i);
            } else expect(output).not.toHaveProperty('html');
        }
        expect((await observe(instanceId, input.commandId)).body.finishedAt).toBeUndefined();
        expect((await request(slashPath, 'POST', input)).body.admitted).toBe(false);
        const pending = await request(surfacePath + '/poll', 'POST', surface);
        expect(pending.body.commands).toEqual([]);
        expect(pending.body).not.toHaveProperty('dialogCommandId');
        expect(fs.readFileSync(file)).toEqual(before);
        expect(readSettings(directories)).toEqual(settingsBefore);
        const ack = { surfaceId: surface.surfaceId, commandId: toast.id, ok: true, view, result: { shown: true } };
        expect((await request(surfacePath + '/ack', 'POST', ack)).status).toBe(200);
        expect(await settled(instanceId, input.commandId)).toMatchObject({ status: 'done', result: { pipe: 'toast-mounted:' } });
        expect((await request(surfacePath + '/ack', 'POST', ack)).status).toBe(200);
        expect((await request(slashPath, 'POST', input)).body).toMatchObject({ admitted: false, status: 'done', result: { pipe: 'toast-mounted:' } });
        expect((await request(surfacePath + '/poll', 'POST', surface)).body.commands).toEqual([]);
        const cancelled = { instanceId, commandId: 'toast-cancelled', command: `/${command} return=${type} | /setglobalvar key=toast_forbidden yes` };
        expect((await request(slashPath, 'POST', cancelled)).body.admitted).toBe(true);
        const cancelledDelivery = await eventually(() => request(surfacePath + '/poll', 'POST', surface), value => value.body.commands?.[0]?.action === 'showToast');
        expect((await request(`${slashPath}/${cancelled.commandId}/cancel`, 'POST', { instanceId })).status).toBe(200);
        expect(await settled(instanceId, cancelled.commandId)).toMatchObject({ status: 'cancelled' });
        expect((await request(surfacePath + '/ack', 'POST', { ...ack, commandId: cancelledDelivery.body.commands[0].id })).status).toBe(409);
        expect((await request(slashPath, 'POST', cancelled)).body).toMatchObject({ admitted: false, status: 'cancelled' });
        expect((await request(surfacePath + '/poll', 'POST', surface)).body.commands).toEqual([]);
        const failed = { instanceId, commandId: 'toast-mount-failed', command: `/${command} return=${type} | /setglobalvar key=toast_forbidden yes` };
        expect((await request(slashPath, 'POST', failed)).body.admitted).toBe(true);
        const failedDelivery = await eventually(() => request(surfacePath + '/poll', 'POST', surface), value => value.body.commands?.[0]?.action === 'showToast');
        expect((await request(surfacePath + '/ack', 'POST', { surfaceId: surface.surfaceId, commandId: failedDelivery.body.commands[0].id, ok: false, view, error: 'Notification capacity reached.' })).status).toBe(200);
        const failure = await settled(instanceId, failed.commandId);
        expect(failure.status).toBe('error');
        expect((await request(slashPath, 'POST', failed)).body).toMatchObject({ admitted: false, status: 'error', error: failure.error });
        expect((await request(surfacePath + '/poll', 'POST', surface)).body.commands).toEqual([]);
        expect(fs.readFileSync(file)).toEqual(before);
        expect(readSettings(directories)).toEqual(settingsBefore);
    });

    test.each(['sys', 'comment', 'send', 'sendas'].flatMap(command => ['toast-html', 'toast-text', 'popup-html', 'popup-text'].map(type => [command, type])))('refreshes the committed /%s row before its %s sink, then confirms output or cancels without replay', async (command, type) => {
        const session = { handle: 'slash-owner', directories, settings: {}, extensionSettings: {}, userName: 'Reader', characterAvatar: '' };
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria' } });
        createChat(session, 'Aria', 'message-display', 'Hello', 'Aria');
        const file = resolveChatPath(session, 'Aria', 'message-display');
        const { instanceId } = await activate({ characterId: 'Aria', chatId: 'message-display' });
        const readView = async () => {
            const rendered = await request('/chats/message-display/render', 'POST', { characterId: 'Aria' });
            expect(rendered.status).toBe(200);
            return { epoch: randomUUID(), revision: rendered.body.revision, headerPresent: rendered.body.headerPresent,
                nodes: rendered.body.messages.filter(row => typeof row.mes === 'string').map(row => ({ nodeId: randomUUID(), index: row.index, messageId: row.index - (rendered.body.headerPresent ? 1 : 0) })) };
        };
        const view = await readView();
        const surfacePath = '/tavern-helper/display/surface';
        const connected = await request(surfacePath, 'POST', { selection: { kind: 'character', id: 'Aria', chatId: 'message-display' }, view });
        expect(connected.status).toBe(200);
        const surface = { surfaceId: connected.body.surfaceId, view };
        const publishRefresh = async refresh => {
            expect(refresh.action).toBe('refresh');
            const nextView = await readView();
            expect(nextView.revision).not.toBe(surface.view.revision);
            expect((await request(surfacePath + '/ack', 'POST', { surfaceId: surface.surfaceId, commandId: refresh.id, ok: true, view: nextView, result: { refreshed: true } })).status).toBe(200);
            surface.view = nextView;
        };
        const text = '**Committed** <b>literal</b> {{unknown}}';
        const input = { instanceId, commandId: 'message-display-once', command: `/${command} return=${type} ${text} | /pass message-displayed:{{pipe}}` };
        expect((await request(slashPath, 'POST', input)).body.admitted).toBe(true);
        const refreshDelivery = await eventually(() => request(surfacePath + '/poll', 'POST', surface), value => value.body.commands?.length === 1);
        const committed = fs.readFileSync(file);
        expect(committed.toString().trim().split('\n').map(JSON.parse).slice(1).map(row => row.mes)).toEqual(['Hello', text]);
        expect((await observe(instanceId, input.commandId)).body.finishedAt).toBeUndefined();
        expect((await request(slashPath, 'POST', input)).body.admitted).toBe(false);
        await publishRefresh(refreshDelivery.body.commands[0]);
        const delivery = await eventually(() => request(surfacePath + '/poll', 'POST', surface), value => value.body.commands?.length === 1);
        const output = delivery.body.commands[0];
        const toast = type.startsWith('toast');
        expect(output).toMatchObject({ action: toast ? 'showToast' : 'showPopup', epoch: surface.view.epoch, format: type.endsWith('html') ? 'markdown' : 'text', text });
        if (type.endsWith('html')) expect(output.html).toContain('<strong>Committed</strong>');
        else expect(output).not.toHaveProperty('html');
        if (toast) expect(delivery.body).not.toHaveProperty('dialogCommandId');
        expect((await observe(instanceId, input.commandId)).body.finishedAt).toBeUndefined();
        const ack = { surfaceId: surface.surfaceId, commandId: output.id, ok: true, view: surface.view, result: toast ? { shown: true } : { closed: true } };
        expect((await request(surfacePath + '/ack', 'POST', ack)).status).toBe(200);
        expect(await settled(instanceId, input.commandId)).toMatchObject({ status: 'done', result: { pipe: 'message-displayed:' } });
        expect((await request(surfacePath + '/ack', 'POST', ack)).status).toBe(200);
        expect((await request(slashPath, 'POST', input)).body).toMatchObject({ admitted: false, status: 'done', result: { pipe: 'message-displayed:' } });
        expect((await request(surfacePath + '/poll', 'POST', surface)).body.commands).toEqual([]);
        expect(fs.readFileSync(file)).toEqual(committed);
        const cancelled = { instanceId, commandId: 'message-display-cancelled', command: `/${command} return=${type} ${text} | /setglobalvar key=display_forbidden yes` };
        expect((await request(slashPath, 'POST', cancelled)).body.admitted).toBe(true);
        const cancelledRefresh = await eventually(() => request(surfacePath + '/poll', 'POST', surface), value => value.body.commands?.length === 1);
        await publishRefresh(cancelledRefresh.body.commands[0]);
        const cancelledOutput = await eventually(() => request(surfacePath + '/poll', 'POST', surface), value => value.body.commands?.length === 1);
        expect(cancelledOutput.body.commands[0].action).toBe(toast ? 'showToast' : 'showPopup');
        const cancelledCommit = fs.readFileSync(file);
        expect(cancelledCommit.toString().trim().split('\n').map(JSON.parse).slice(1).map(row => row.mes)).toEqual(['Hello', text, text]);
        expect((await request(`${slashPath}/${cancelled.commandId}/cancel`, 'POST', { instanceId })).status).toBe(200);
        expect(await settled(instanceId, cancelled.commandId)).toMatchObject({ status: 'cancelled' });
        expect((await request(surfacePath + '/ack', 'POST', { ...ack, commandId: cancelledOutput.body.commands[0].id, view: surface.view })).status).toBe(409);
        expect((await request(slashPath, 'POST', cancelled)).body).toMatchObject({ admitted: false, status: 'cancelled' });
        expect((await request(surfacePath + '/poll', 'POST', surface)).body.commands).toEqual([]);
        expect(fs.readFileSync(file)).toEqual(cancelledCommit);
        expect(readSettings(directories).extension_settings.variables?.global ?? {}).not.toHaveProperty('display_forbidden');
        const failed = { instanceId, commandId: 'message-refresh-failed', command: `/${command} return=${type} ${text} | /setglobalvar key=display_forbidden yes` };
        expect((await request(slashPath, 'POST', failed)).body.admitted).toBe(true);
        const failedRefresh = await eventually(() => request(surfacePath + '/poll', 'POST', surface), value => value.body.commands?.length === 1);
        expect(failedRefresh.body.commands[0].action).toBe('refresh');
        const failedCommit = fs.readFileSync(file);
        expect(failedCommit.toString().trim().split('\n').map(JSON.parse).slice(1).map(row => row.mes)).toEqual(['Hello', text, text, text]);
        expect((await request(surfacePath + '/ack', 'POST', { surfaceId: surface.surfaceId, commandId: failedRefresh.body.commands[0].id, ok: false, view: surface.view, error: 'View refresh failed.' })).status).toBe(200);
        expect(await settled(instanceId, failed.commandId)).toMatchObject({ status: 'error' });
        expect((await request(slashPath, 'POST', failed)).body).toMatchObject({ admitted: false, status: 'error' });
        expect((await request(surfacePath + '/poll', 'POST', surface)).body.commands).toEqual([]);
        expect(fs.readFileSync(file)).toEqual(failedCommit);
        expect(readSettings(directories).extension_settings.variables?.global ?? {}).not.toHaveProperty('display_forbidden');
    });
    test.each(['character', 'group', 'headerless group'].flatMap(target => ['chat-html', 'chat-text'].map(type => [target, type])))('publishes safe list rows through real Helper exports and observes HTTP duplicates without replay (%s, %s)', async (target, type) => {
        const session = { handle: 'slash-owner', directories, settings: {}, extensionSettings: {}, userName: 'Reader', characterAvatar: '' };
        const markup = `<b title="one'">& literal {{setglobalvar::forbidden::yes}}</b>`;
        const escapedMarkup = `&lt;b title=&quot;one&#39;&quot;&gt;&amp; literal {{setglobalvar::forbidden::yes}}&lt;/b&gt;`;
        const injects = { scene: { value: markup, position: 1, depth: 3, scan: true, role: 2, filter: '/setglobalvar key=filtered yes', opaque: { keep: true } } };
        const metadata = { retained: { future: true }, script_injects: injects };
        let file, selection;
        if (target === 'character') {
            await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria', description: '' } });
            createChat(session, 'Aria', 'list-chat-text', 'Hello', 'Aria');
            file = resolveChatPath(session, 'Aria', 'list-chat-text');
            const rows = fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
            rows[0].chat_metadata = metadata;
            writeChat(file, rows);
            selection = { characterId: 'Aria', chatId: 'list-chat-text' };
        } else {
            fs.writeFileSync(path.join(directories.groups, 'Readers.json'), JSON.stringify({ name: 'Readers', members: [], chats: ['list-chat-text'], chat_id: 'list-chat-text' }));
            file = path.join(directories.groupChats, 'list-chat-text.jsonl');
            const message = { name: 'Historical', is_user: false, mes: 'Preserved message zero', extra: { opaque: true } };
            writeChat(file, target === 'headerless group' ? [message] : [{ chat_metadata: metadata }, message]);
            selection = { groupId: 'Readers', chatId: 'list-chat-text' };
        }
        const before = fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
        const originalMessages = target === 'headerless group' ? before : before.slice(1);
        const configuration = settings();
        configuration.extension_settings.variables = { global: { markup } };
        configuration.extension_settings.tavern_helper.script.scripts = [{ ...script, content: `
            console.info('chat-list-variables:' + await triggerSlashWithResult('/listchatvar return=${type} scope=global'));
            console.info('chat-list-injections:' + await triggerSlash('/listinjects return=${type}'));
        ` }];
        writeSettings(directories, configuration);
        const { instanceId } = await activate(selection);
        const logs = await eventually(() => request(`/tavern-helper/runtime/scripts/${encodeURIComponent(scriptKey)}/logs`), value => value.body.logs?.some(entry => entry.message === 'chat-list-injections:'));
        expect(logs.body.logs.some(entry => entry.message === 'chat-list-variables:')).toBe(true);
        let stored = fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
        expect(stored.slice(target === 'headerless group' ? 0 : 1, -2)).toEqual(originalMessages);
        if (target === 'headerless group') expect(stored[0]).not.toHaveProperty('chat_metadata');
        else expect(stored[0].chat_metadata).toEqual(metadata);
        const variableText = type === 'chat-html' ? '<h3>Global variables:</h3>\n<p>markup: <b>&amp; literal {{setglobalvar::forbidden::yes}}</b></p>' : '### Global variables:\nmarkup: ' + escapedMarkup;
        const injectionText = stored.at(-1).mes;
        if (type === 'chat-text') expect(injectionText).toBe('### Script injections:\n' + (target === 'headerless group' ? 'No script injections for the current chat' : '* **scene**: &lt;code&gt;' + escapedMarkup + '&lt;/code&gt; (IN_CHAT, depth: 3, scan: true, role: 2)'));
        else {
            expect(injectionText).toContain('<h3>Script injections:</h3>');
            expect(injectionText).toContain(target === 'headerless group' ? 'No script injections for the current chat' : '{{setglobalvar::forbidden::yes}}');
            const { document } = parseHTML('<html><body></body></html>');
            document.body.innerHTML = injectionText;
            expect(document.body.querySelector('script,iframe,img,[title],[onerror],[onclick]')).toBeNull();
        }
        for (const [index, mes] of [variableText, injectionText].entries()) expect(stored.at(index - 2)).toMatchObject({ name: 'SillyTavern System', is_user: false, is_system: true, force_avatar: 'img/five.png', mes, extra: { type: 'generic', swipeable: false } });
        expect(readSettings(directories).extension_settings.variables.global).toEqual({ markup });
        const input = { instanceId, commandId: 'list-chat-once', command: `/listvar return=${type} scope=global` };
        expect((await request(slashPath, 'POST', input)).body.admitted).toBe(true);
        expect(await settled(instanceId, input.commandId)).toMatchObject({ status: 'done', result: { pipe: '' } });
        stored = fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
        expect(stored.filter(row => row.extra?.type === 'generic').map(row => row.mes)).toEqual([variableText, injectionText, variableText]);
        const changed = { instanceId, commandId: 'list-chat-text-change', command: '/setglobalvar key=markup Changed' };
        expect((await request(slashPath, 'POST', changed)).body.admitted).toBe(true);
        expect(await settled(instanceId, changed.commandId)).toMatchObject({ status: 'done' });
        const bytes = fs.readFileSync(file);
        expect((await request(slashPath, 'POST', input)).body).toMatchObject({ admitted: false, status: 'done', result: { pipe: '' } });
        expect(fs.readFileSync(file)).toEqual(bytes);
        expect(readSettings(directories).extension_settings.variables.global).toEqual({ markup: 'Changed' });
    });
    test('rejects malformed injection lists through both Helper exports and retains failed HTTP observations after repair', async () => {
        const session = { handle: 'slash-owner', directories, settings: {}, extensionSettings: {}, userName: 'Reader', characterAvatar: '' };
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria', description: '' } });
        createChat(session, 'Aria', 'malformed-injections', 'Hello', 'Aria');
        const file = resolveChatPath(session, 'Aria', 'malformed-injections');
        const rows = fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
        rows[0].chat_metadata.script_injects = { broken: null };
        writeChat(file, rows);
        const before = fs.readFileSync(file), configuration = settings();
        configuration.extension_settings.tavern_helper.script.scripts = [{ ...script, content: `
            for (const [name, run] of [['triggerSlash', triggerSlash], ['triggerSlashWithResult', triggerSlashWithResult]]) {
                for (const type of ['pipe', 'object', 'console', 'none']) {
                    let rejected = false;
                    try { await run('/listinjects return=' + type + ' | /setglobalvar key=forbidden yes'); }
                    catch (error) { if (!String(error).includes('position')) throw error; rejected = true; }
                    console.info('malformed-list:' + name + ':' + type + ':' + rejected);
                }
            }
        ` }];
        writeSettings(directories, configuration);
        const { instanceId } = await activate({ characterId: 'Aria', chatId: 'malformed-injections' });
        const logs = await eventually(() => request(`/tavern-helper/runtime/scripts/${encodeURIComponent(scriptKey)}/logs`), value => value.body.logs?.some(entry => entry.message === 'malformed-list:triggerSlashWithResult:none:true'));
        for (const name of ['triggerSlash', 'triggerSlashWithResult']) for (const type of ['pipe', 'object', 'console', 'none']) {
            expect(logs.body.logs.some(entry => entry.message === `malformed-list:${name}:${type}:true`)).toBe(true);
        }
        const settingsBefore = readSettings(directories), failed = [];
        for (const type of ['pipe', 'object', 'console', 'none']) {
            const input = { instanceId, commandId: 'malformed-' + type, command: `/listinjects return=${type} | /setglobalvar key=forbidden yes` };
            expect((await request(slashPath, 'POST', input)).body.admitted).toBe(true);
            const result = await settled(instanceId, input.commandId);
            expect(result).toMatchObject({ status: 'error', error: { message: expect.stringContaining('position') } });
            failed.push({ input, result });
        }
        expect(fs.readFileSync(file)).toEqual(before);
        expect(readSettings(directories)).toEqual(settingsBefore);
        rows[0].chat_metadata.script_injects = {};
        writeChat(file, rows);
        for (const { input, result } of failed) {
            const duplicate = (await request(slashPath, 'POST', input)).body;
            expect(duplicate).toMatchObject({ admitted: false, status: 'error', error: result.error });
        }
        const fresh = { instanceId, commandId: 'repaired-list', command: '/listinjects return=object' };
        expect((await request(slashPath, 'POST', fresh)).body.admitted).toBe(true);
        expect(await settled(instanceId, fresh.commandId)).toMatchObject({ status: 'done', result: { pipe: '{}' } });
        expect(readSettings(directories)).toEqual(settingsBefore);
    });


    test('uses source preset settings projection in actual Helper reads and updater arithmetic without activation', async () => {
        const name = 'Read projection', file = path.join(directories.openAI_Settings, `${name}.json`);
        fs.writeFileSync(file, JSON.stringify({
            temperature: '0.5', openai_max_context: '4096', openai_max_tokens: '128', n: '2',
            stream_openai: 'false', names_behavior: ' 1 ', prompts: [],
            image_inlining: true, inline_image_quality: 'high', max_context_unlocked: false,
            prompt_order: [{ character_id: 100001, order: [] }], extensions: {}, native_only: { keep: true },
        }));
        const configuration = settings();
        Object.assign(configuration.oai_settings, { image_inlining: false, inline_image_quality: 'high', max_context_unlocked: false });
        configuration.extension_settings.tavern_helper.script.scripts = [{ ...script, content: `
            const initial = getPreset(${JSON.stringify(name)}).settings;
            console.info('preset-read:' + initial.temperature + ':' + initial.should_stream + ':' + initial.character_name_prefix);
            const updated = await updatePresetWith(${JSON.stringify(name)}, preset => {
                preset.settings.temperature += 0.25;
                preset.settings.allow_sending_images = 'disabled';
                return preset;
            });
            await updatePresetWith('in_use', preset => preset);
            console.info('preset-updated:' + updated.settings.temperature);
        ` }];
        writeSettings(directories, configuration);
        const before = readSettings(directories).oai_settings;
        await activate();
        const logsPath = `/tavern-helper/runtime/scripts/${encodeURIComponent(scriptKey)}/logs`;
        const logs = await eventually(() => request(logsPath), value => value.body.logs?.some(entry => entry.message === 'preset-updated:0.75'));
        expect(logs.body.logs.some(entry => entry.message === 'preset-read:0.5:true:completion')).toBe(true);
        expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toMatchObject({ temperature: 0.75, n: 2, stream_openai: true, native_only: { keep: true }, image_inlining: false, inline_image_quality: 'auto', max_context_unlocked: true });
        expect(readSettings(directories).oai_settings).toMatchObject({ chat_completion_source: before.chat_completion_source, openai_model: before.openai_model, preset_settings_openai: before.preset_settings_openai, max_context_unlocked: true, inline_image_quality: 'auto' });
    });

    test('changes source prompt states through Helper and HTTP while previews observe the active order without replay', async () => {
        const session = { handle: 'slash-owner', directories, settings: {}, extensionSettings: {}, userName: 'Reader', characterAvatar: '' };
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria', description: '' } });
        createChat(session, 'Aria', 'prompt-entries', 'Hello', 'Aria');
        const configuration = settings();
        Object.assign(configuration.oai_settings, {
            openai_max_context: 4096, openai_max_tokens: 128, new_chat_prompt: '',
            prompts: [
                { identifier: 'main', name: 'Main', role: 'system', content: 'Retained main instruction', system_prompt: true },
                { identifier: 'rule', name: 'Optional rule', role: 'system', content: 'Optional requirement', system_prompt: false, vendor: { retained: true } },
                { identifier: 'chatHistory', name: 'History', marker: true },
            ],
            prompt_order: [
                { character_id: 77, order: [{ identifier: 'rule', enabled: false }], opaque: true },
                { character_id: 100001, order: [
                    { identifier: 'main', enabled: true }, { identifier: 'rule', enabled: true, opaque: { retained: true } }, { identifier: 'chatHistory', enabled: true },
                ], opaque: { retained: true } },
            ],
        });
        configuration.extension_settings.tavern_helper.script.scripts = [{ ...script, content: "await triggerSlash('/setpromptentry identifier=rule off'); console.info('prompt-state:' + await triggerSlash('/getpromptentry identifier=rule'));" }];
        writeSettings(directories, configuration);
        const settingsBefore = readSettings(directories).oai_settings;
        const file = resolveChatPath(session, 'Aria', 'prompt-entries');
        const chatBefore = fs.readFileSync(file);
        const { instanceId, commands } = await activate({ characterId: 'Aria', chatId: 'prompt-entries' });
        expect(commands.find(command => command.name === 'getpromptentry').aliases).toEqual(['getpromptentries']);
        expect(commands.find(command => command.name === 'setpromptentry').aliases).toEqual(['setpromptentries']);
        await eventually(() => request(`/tavern-helper/runtime/scripts/${encodeURIComponent(scriptKey)}/logs`), value => value.body.logs?.some(entry => entry.message === 'prompt-state:false'));
        const saved = readSettings(directories).oai_settings;
        expect(saved).toEqual({ ...settingsBefore, prompt_order: settingsBefore.prompt_order.map(order => order.character_id !== 100001 ? order : {
            ...order, order: order.order.map(entry => entry.identifier === 'rule' ? { ...entry, enabled: false } : entry),
        }) });
        const preview = () => request('/generations/preview', 'POST', { characterId: 'Aria', chatId: 'prompt-entries', type: 'normal', input: 'Question' });
        const disabled = await preview();
        expect(disabled.status).toBe(200);
        expect(disabled.body.messages.some(message => message.content.includes('Retained main instruction'))).toBe(true);
        expect(disabled.body.messages.some(message => message.content.includes('Optional requirement'))).toBe(false);
        const input = { instanceId, commandId: 'prompt-toggle-once', command: '/setpromptentries name="Optional rule" toggle | /getpromptentries identifier=rule' };
        expect((await request(slashPath, 'POST', input)).body.admitted).toBe(true);
        expect(await settled(instanceId, input.commandId)).toMatchObject({ status: 'done', result: { pipe: 'true' } });
        const enabled = await preview();
        expect(enabled.status).toBe(200);
        expect(enabled.body.messages.some(message => message.content.includes('Optional requirement'))).toBe(true);
        const newer = readSettings(directories);
        newer.oai_settings.prompt_order.find(order => order.character_id === 100001).order.find(entry => entry.identifier === 'rule').enabled = false;
        newer.oai_settings.temp_openai = 0.42;
        writeSettings(directories, newer);
        const latestBytes = fs.readFileSync(path.join(directories.root, 'settings.json'));
        expect((await request(slashPath, 'POST', input)).body).toMatchObject({ admitted: false, status: 'done', result: { pipe: 'true' } });
        expect(fs.readFileSync(path.join(directories.root, 'settings.json'))).toEqual(latestBytes);
        const read = { instanceId, commandId: 'prompt-state-fresh', command: '/getpromptentry identifier=rule' };
        expect((await request(slashPath, 'POST', read)).body.admitted).toBe(true);
        expect(await settled(instanceId, read.commandId)).toMatchObject({ status: 'done', result: { pipe: 'false' } });
        expect(fs.readFileSync(file)).toEqual(chatBefore);
    });
    test('applies prompt toggles to actual Helper generation requests without changing the saved chat or script owner', async () => {
        const bodies = [];
        const providerApp = express();
        providerApp.use(express.json());
        providerApp.post('/v1/chat/completions', (req, res) => {
            bodies.push(req.body);
            res.json({ choices: [{ index: 0, message: { role: 'assistant', content: 'Reply' }, finish_reason: 'stop' }] });
        });
        const provider = await new Promise(resolve => { const value = providerApp.listen(0, '127.0.0.1', () => resolve(value)); });
        try {
            const session = { handle: 'slash-owner', directories, settings: {}, extensionSettings: {}, userName: 'Reader', characterAvatar: '' };
            await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria', description: '' } });
            createChat(session, 'Aria', 'generated-prompts', 'Hello', 'Aria');
            const configuration = settings();
            Object.assign(configuration.oai_settings, {
                chat_completion_source: 'custom', custom_model: 'test', custom_url: `http://127.0.0.1:${provider.address().port}/v1`,
                openai_max_context: 4096, openai_max_tokens: 128, new_chat_prompt: '',
                prompts: [
                    { identifier: 'main', role: 'system', content: 'Persistent rule', system_prompt: true },
                    { identifier: 'rule', role: 'system', content: 'Optional provider rule', system_prompt: false },
                    { identifier: 'chatHistory', marker: true },
                ],
                prompt_order: [{ character_id: 100001, order: ['main', 'rule', 'chatHistory'].map(identifier => ({ identifier, enabled: true })) }],
            });
            configuration.extension_settings.tavern_helper.script.scripts = [{ ...script, content: `
                if (builtin.promptManager.messages !== null) throw Error('Unexpected previous packing');
                let previous, count = 0;
                eventOn('chat_completion_prompt_ready', data => {
                    const root = builtin.promptManager.messages;
                    if (root.identifier !== 'root' || root === previous || data.dryRun) throw Error('Expected a fresh live packing');
                    const main = root.getItemByIdentifier('main').getItemByIdentifier('main');
                    if (main.content !== 'Persistent rule' || !root.getItemByIdentifier('chatHistory').getChat().some(row => row.content.includes('Question'))) throw Error('Lost packed main or history');
                    if (root.hasItemWithIdentifier('rule') !== (count === 1)) throw Error('Stale prompt order');
                    main.content = 'Detached local edit';
                    previous = root;
                    count++;
                });
                for (const state of ['off', 'on']) {
                    await triggerSlash('/setpromptentry identifier=rule ' + state);
                    const reply = await generate({ generation_id: 'prompt-' + state, user_input: 'Question' });
                    if (reply !== 'Reply') throw Error('Unexpected generation result');
                    if (previous !== builtin.promptManager.messages) throw Error('Prompt identity changed');
                }
                if (count !== 2) throw Error('Missing prompt listener');
                console.info('prompt-generation-finished');
            ` }];
            writeSettings(directories, configuration);
            const settingsBefore = readSettings(directories).oai_settings;
            const chatFile = resolveChatPath(session, 'Aria', 'generated-prompts');
            const before = fs.readFileSync(chatFile);
            const { instanceId } = await activate({ characterId: 'Aria', chatId: 'generated-prompts' });
            await eventually(() => request(`/tavern-helper/runtime/scripts/${encodeURIComponent(scriptKey)}/logs`), value => value.body.logs?.some(entry => entry.message === 'prompt-generation-finished'), 600);
            expect(bodies).toHaveLength(2);
            expect(bodies[0]).toMatchObject({ model: 'test', stream: false });
            expect(bodies[0].messages.some(message => message.content.includes('Persistent rule'))).toBe(true);
            expect(bodies[0].messages.some(message => message.content.includes('Optional provider rule'))).toBe(false);
            expect(bodies[1].messages.some(message => message.content.includes('Optional provider rule'))).toBe(true);
            expect(fs.readFileSync(chatFile)).toEqual(before);
            expect(readSettings(directories).oai_settings).toEqual(settingsBefore);
            expect((await request(slashPath)).body.instanceId).toBe(instanceId);
        } finally {
            await stopAllTavernHelperRuntimes();
            provider.closeAllConnections();
            await new Promise(resolve => provider.close(resolve));
        }
    });
    test('cancels a queued prompt toggle without changing active state or replaying its command ID', async () => {
        const configuration = settings();
        configuration.oai_settings.prompts = [{ identifier: 'rule', name: 'Rule', role: 'system', content: 'Keep enabled' }];
        configuration.oai_settings.prompt_order = [{ character_id: 100001, order: [{ identifier: 'rule', enabled: true }] }];
        writeSettings(directories, configuration);
        const { instanceId } = await activate();
        const input = { instanceId, commandId: 'prompt-cancel', command: '/setglobalvar key=promptToggleStarted yes | /delay 5000 | /setpromptentry identifier=rule off' };
        expect((await request(slashPath, 'POST', input)).body.admitted).toBe(true);
        await eventually(() => request('/macro-variables/global'), value => value.body.variables.promptToggleStarted === 'yes');
        const before = fs.readFileSync(path.join(directories.root, 'settings.json'));
        expect((await request(`${slashPath}/${input.commandId}/cancel`, 'POST', { instanceId })).status).toBe(200);
        expect(await settled(instanceId, input.commandId)).toMatchObject({ status: 'cancelled' });
        expect((await request(slashPath, 'POST', input)).body).toMatchObject({ admitted: false, status: 'cancelled' });
        expect(fs.readFileSync(path.join(directories.root, 'settings.json'))).toEqual(before);
    });
    test('persists native variable effects once and observes duplicate command IDs instead of replaying', async () => {
        const { instanceId } = await activate();
        const input = { instanceId, commandId: 'once', command: '/setglobalvar key=count "  " | /getglobalvar count' };
        const admitted = await request(slashPath, 'POST', input);
        expect(admitted.status).toBe(202);
        expect(admitted.body.admitted).toBe(true);
        expect((await settled(instanceId, 'once')).result.pipe).toBe('  ');
        const variables = await request('/macro-variables/global');
        expect(variables.body.variables.count).toBe('  ');
        const changed = { ...variables.body.variables, count: 'external edit' };
        expect((await request('/macro-variables/global', 'PUT', { expectedRevision: variables.body.revision, variables: changed, experimental: variables.body.experimental })).status).toBe(200);
        const repeated = await request(slashPath, 'POST', input);
        expect(repeated.status).toBe(202);
        expect(repeated.body).toMatchObject({ admitted: false, status: 'done', result: { pipe: '  ' } });
        expect((await request('/macro-variables/global')).body.variables.count).toBe('external edit');
        expect((await request(slashPath, 'POST', { ...input, command: '/setglobalvar key=count overwritten' })).status).toBe(409);
        expect((await observe(instanceId, 'once')).headers.get('cache-control')).toBe('no-store');
    });
    test('native World Info preserves raw book fields, cancels a pending edit and rejects stale sibling drafts', async () => {
        const file = path.join(directories.worlds, 'Lore.json');
        const original = { vendor: { keep: true }, entries: { custom: { uid: 5, key: ['needle'], content: 'initial', other: 7 } } };
        fs.writeFileSync(file, JSON.stringify(original));
        const config = settings();
        config.extension_settings.tavern_helper.script.scripts = [{ ...script, content: `
            const ctx = SillyTavern.getContext();
            const events = [];
            eventOn('worldinfo_updated', async (name, book) => {
                await Promise.resolve();
                events.push([name, book.entries.custom.content, (await ctx.loadWorldInfo(name)).entries.custom.content]);
                book.entries.custom.content = 'observer only';
            });
            eventOn('world-draft', async () => {
                const stale = await ctx.loadWorldInfo('Lore');
                const live = await SillyTavern.loadWorldInfo('Lore');
                live.entries.custom.content = 'queued';
                await ctx.saveWorldInfo('Lore', live);
                const queued = await ctx.loadWorldInfo('Lore');
                live.entries.custom.content = 'committed';
                await SillyTavern.saveWorldInfo('Lore', live, true);
                let rejected = false;
                try { await ctx.saveWorldInfo('Lore', stale, true); } catch { rejected = true; }
                const invalid = await ctx.loadWorldInfo('Lore'); invalid.loop = invalid;
                try { await ctx.saveWorldInfo('Lore', invalid, true); } catch { console.info('cycle-rejected'); }
                const names = ctx.getWorldInfoNames(); names.length = 0;
                await ctx.updateWorldInfoList();
                console.info('draft:' + JSON.stringify([queued.entries.custom.content, rejected, events, SillyTavern.getWorldInfoNames()]));
            });
        ` }];
        writeSettings(directories, config);
        await activate();
        await request('/tavern-helper/runtime/events', 'POST', { event: 'world-draft' });
        const logs = (await request('/tavern-helper/runtime/scripts/' + encodeURIComponent(scriptKey) + '/logs')).body.logs;
        expect(logs.map(entry => entry.message)).toContain('draft:' + JSON.stringify(['queued', true, [['Lore', 'committed', 'committed']], ['Lore']]));
        expect(logs.map(entry => entry.message)).toContain('cycle-rejected');
        original.entries.custom.content = 'committed';
        expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(original);
    });

    test('native World Info debounced creation checks ownership and protects redacted and externally replaced books', async () => {
        const file = name => path.join(directories.worlds, name + '.json');
        const privateBook = { entries: {}, api_key: 'private-fixture' };
        fs.writeFileSync(file('Private'), JSON.stringify(privateBook));
        const config = settings();
        config.extension_settings.tavern_helper.script.scripts = [{ ...script, content: `
            const { loadWorldInfo, saveWorldInfo } = SillyTavern;
            eventOn('queue-world', async name => {
                const draft = await loadWorldInfo(name);
                draft.entries.one = { uid: 1, content: 'from script' };
                await saveWorldInfo(name, draft);
            });
            eventOn('private-world', async () => {
                const draft = await loadWorldInfo('Private');
                try { await saveWorldInfo('Private', draft, true); } catch { console.info('private:' + draft.api_key); }
            });
        ` }];
        writeSettings(directories, config);
        await activate();
        const queue = name => request('/tavern-helper/runtime/events', 'POST', { event: 'queue-world', args: [name] });
        await request('/tavern-helper/runtime/events', 'POST', { event: 'private-world' });
        const logs = (await request('/tavern-helper/runtime/scripts/' + encodeURIComponent(scriptKey) + '/logs')).body.logs;
        expect(logs.map(entry => entry.message)).toContain('private:[redacted]');
        expect(JSON.parse(fs.readFileSync(file('Private'), 'utf8'))).toEqual(privateBook);
        await queue('Fresh');
        await eventually(() => fs.existsSync(file('Fresh')), Boolean, 500);
        expect(JSON.parse(fs.readFileSync(file('Fresh'), 'utf8')).entries.one.content).toBe('from script');
        await queue('Race');
        fs.writeFileSync(file('Race'), '{"entries":{},"external":true}');
        await new Promise(resolve => setTimeout(resolve, 1100));
        expect(JSON.parse(fs.readFileSync(file('Race'), 'utf8'))).toEqual({ entries: {}, external: true });
        await queue('Retired');
        await stopAllTavernHelperRuntimes();
        await new Promise(resolve => setTimeout(resolve, 1100));
        expect(fs.existsSync(file('Retired'))).toBe(false);
    });

    test('native World Info prompt honors newest-first input, scan fields, dry-run hooks and raw positions', async () => {
        const config = settings();
        config.world_info_settings = { world_info: { globalSelect: ['Probe'] }, world_info_depth: 1, world_info_budget: 100 };
        const rows = [
            ['Before', 0], ['After', 1, { key: ['special'], matchScenario: true }], ['Top', 2], ['Bottom', 3],
            ['Depth', 4, { depth: 0, role: 1 }], ['Example', 5], ['Outlet', 7, { outletName: 'custom' }],
            ['Too old', 0, { key: ['older'] }], ['Wrong trigger', 0, { triggers: ['continue'] }],
        ];
        const entries = Object.fromEntries(rows.map(([content, position, extra], uid) => [uid, { uid, content, key: ['needle'], keysecondary: [], position, order: 100, ...extra }]));
        fs.writeFileSync(path.join(directories.worlds, 'Probe.json'), JSON.stringify({ entries }));
        config.extension_settings.tavern_helper.script.scripts = [{ ...script, content: `
            const ctx = SillyTavern.getContext();
            const events = [];
            eventOn('worldinfo_entries_loaded', async lores => {
                await Promise.resolve();
                lores.globalLore.find(entry => entry.uid === 0).content = 'Edited';
                events.push('loaded');
            });
            eventOn('world_info_activated', entries => events.push(entries.map(entry => entry.uid).sort()));
            eventOn('world-scan', async () => {
                const fields = { trigger: 'normal', scenario: 'special' };
                const dry = await ctx.getWorldInfoPrompt(['needle', 'older'], 4096, true, fields);
                const live = await SillyTavern.getWorldInfoPrompt(['needle', 'older'], 4096, false, fields);
                console.info('scan:' + JSON.stringify([dry, live.worldInfoString, events]));
            });
        ` }];
        writeSettings(directories, config);
        await activate();
        await request('/tavern-helper/runtime/events', 'POST', { event: 'world-scan' });
        const logs = (await request('/tavern-helper/runtime/scripts/' + encodeURIComponent(scriptKey) + '/logs')).body.logs;
        const line = logs.find(entry => entry.message.startsWith('scan:'));
        expect(line ?? logs).toHaveProperty('message');
        expect(JSON.parse(line.message.slice(5))).toEqual([{
            worldInfoString: 'EditedAfter', worldInfoBefore: 'Edited', worldInfoAfter: 'After',
            worldInfoDepth: [{ depth: 0, role: 1, entries: ['Depth'] }], worldInfoExamples: [{ position: 0, content: 'Example' }],
            anBefore: ['Top'], anAfter: ['Bottom'], outletEntries: { custom: ['Outlet'] },
        }, 'EditedAfter', ['loaded', 'loaded', [0, 1, 2, 3, 4, 5, 6]]]);
        expect(JSON.parse(fs.readFileSync(path.join(directories.worlds, 'Probe.json'), 'utf8')).entries[0].content).toBe('Before');
    });

    test('native World Info prompt discards dry-run variables and rejects stale metadata from activation listeners', async () => {
        const session = { handle: 'slash-owner', directories, settings: {}, extensionSettings: {}, userName: 'Reader', characterAvatar: '' };
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria', description: '' } });
        createChat(session, 'Aria', 'wi', 'Hello', 'Aria');
        const config = settings();
        config.world_info_settings = { world_info: { globalSelect: ['Effects'] }, world_info_depth: 1 };
        const entry = { uid: 0, key: ['needle'], keysecondary: [], position: 0, order: 10, content: '{{setvar::worldtest::yes}}Activated' };
        fs.writeFileSync(path.join(directories.worlds, 'Effects.json'), JSON.stringify({ entries: { 0: entry } }));
        config.extension_settings.tavern_helper.script.scripts = [{ ...script, content: `
            const scan = dry => SillyTavern.getWorldInfoPrompt(['needle'], 4096, dry);
            const current = () => getVariables({ type: 'chat' }).worldtest;
            eventOn('world-effects', async () => {
                await scan(true);
                const before = current();
                await scan(false);
                const saved = current();
                eventOn('world_info_activated', () => replaceVariables({worldtest: 'listener'}, {type: 'chat'}));
                try { await scan(false); } catch (error) {
                    console.info('effects:' + JSON.stringify([before, saved, current(), error.message]));
                }
            });
        ` }];
        writeSettings(directories, config);
        await activate({ characterId: 'Aria', chatId: 'wi' });
        await request('/tavern-helper/runtime/events', 'POST', { event: 'world-effects' });
        const logs = (await request('/tavern-helper/runtime/scripts/' + encodeURIComponent(scriptKey) + '/logs')).body.logs;
        expect(logs.map(entry => entry.message)).toContain('effects:' + JSON.stringify([null, 'yes', 'listener', 'Chat changed during World Info scanning.']));
    });

    test('native World Info converts embedded books with missing and repeated IDs into saveable raw entries', async () => {
        const config = settings();
        config.extension_settings.tavern_helper.script.scripts = [{ ...script, content: `
            const book = { name: 'Source', entries: [
                { keys: ['first'], content: 'one', enabled: true, position: 'before_char' },
                { id: 9, keys: [], content: 'replaced' },
                { id: 9, keys: ['second'], content: 'two', enabled: false, extensions: { position: 4, depth: 0, other: 3 } },
            ] };
            const result = SillyTavern.getContext().convertCharacterBook(book);
            await SillyTavern.saveWorldInfo('Converted', result, true);
            console.info('assigned:' + book.entries[0].id);
        ` }];
        writeSettings(directories, config);
        await activate();
        const file = path.join(directories.worlds, 'Converted.json');
        const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
        expect(Object.keys(saved.entries)).toEqual(['0', '9']);
        expect(saved.entries[0]).toMatchObject({ key: ['first'], position: 0, disable: false, uid: 0 });
        expect(saved.entries[9]).toMatchObject({ content: 'two', disable: true, depth: 0, position: 4, extensions: { other: 3 } });
        expect(saved.originalData.entries[1].content).toBe('replaced');
        const logs = (await request('/tavern-helper/runtime/scripts/' + encodeURIComponent(scriptKey) + '/logs')).body.logs;
        expect(logs.map(entry => entry.message)).toContain('assigned:0');
    });

    test('runs lorebook commands through a real Helper instance and retains the original read on retry', async () => {
        const session = { handle: 'slash-owner', directories, settings: {}, extensionSettings: {}, userName: 'Reader', characterAvatar: '' };
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria', description: '' } });
        createChat(session, 'Aria', 'lore', 'Hello', 'Aria');
        const initial = settings();
        initial.world_info_settings = { world_info: { globalSelect: ['Lore'] } };
        initial.extension_settings.tavern_helper.script.scripts = [{ ...script, content: "console.info(await triggerSlash('/findentry file=Lore needle | /getentryfield file=Lore'));" }];
        writeSettings(directories, initial);
        const file = path.join(directories.worlds, 'Lore.json');
        const book = { entries: { unrelatedKey: { uid: 44, key: ['{{char}}', 'needle'], content: 'Lore for {{char}}' } } };
        fs.writeFileSync(file, JSON.stringify(book));
        const catalog = await activate({ characterId: 'Aria', chatId: 'lore' });
        expect(catalog.commands.find(command => command.name === 'getentryfield').aliases).toEqual(['getlorefield', 'getwifield']);
        const logs = await eventually(() => request(`/tavern-helper/runtime/scripts/${encodeURIComponent(scriptKey)}/logs`), value => value.body.logs?.some(entry => entry.message === 'Lore for Aria'));
        expect(logs.status).toBe(200);
        const input = { instanceId: catalog.instanceId, commandId: 'lore-once', command: '/getlorefield file=Lore 44' };
        expect((await request(slashPath, 'POST', input)).body.admitted).toBe(true);
        expect((await settled(catalog.instanceId, input.commandId)).result.pipe).toBe('Lore for Aria');
        const find = { ...input, commandId: 'find-once', command: '/findwi file=Lore needle' };
        expect((await request(slashPath, 'POST', find)).body.admitted).toBe(true);
        expect((await settled(catalog.instanceId, find.commandId)).result.pipe).toBe('44');
        book.entries.unrelatedKey.content = 'Newer lore';
        book.entries.unrelatedKey.key = ['old'];
        book.entries.newMatch = { uid: 91, key: ['needle'], content: 'New match' };
        fs.writeFileSync(file, JSON.stringify(book));
        const retried = await request(slashPath, 'POST', input);
        expect(retried.body).toMatchObject({ admitted: false, status: 'done', result: { pipe: 'Lore for Aria' } });
        const fresh = { ...input, commandId: 'lore-fresh', command: '/getentryfield file=Lore 44' };
        expect((await request(slashPath, 'POST', fresh)).body.admitted).toBe(true);
        expect((await settled(catalog.instanceId, fresh.commandId)).result.pipe).toBe('Newer lore');
        expect((await request(slashPath, 'POST', find)).body).toMatchObject({ admitted: false, status: 'done', result: { pipe: '44' } });
        const findFresh = { ...find, commandId: 'find-fresh' };
        expect((await request(slashPath, 'POST', findFresh)).body.admitted).toBe(true);
        expect((await settled(catalog.instanceId, findFresh.commandId)).result.pipe).toBe('91');
        const global = { ...input, commandId: 'global-books', command: '/getglobalwi' };
        expect((await request(slashPath, 'POST', global)).body.admitted).toBe(true);
        expect((await settled(catalog.instanceId, global.commandId)).result.pipe).toBe('["Lore"]');
        const before = fs.readFileSync(file);
        expect((await request(slashPath, 'POST', input, true)).status).toBe(404);
        expect(fs.readFileSync(file)).toEqual(before);
    });
    test('creates a primary book from the real Helper export and never replays a completed chat binding', async () => {
        const session = { handle: 'slash-owner', directories, settings: {}, extensionSettings: {}, userName: 'Reader', characterAvatar: '' };
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria', description: 'Kept character' } });
        createChat(session, 'Aria', 'bindings', 'Hello', 'Aria');
        const initial = settings();
        initial.extension_settings.tavern_helper.script.scripts = [{ ...script, content: "console.info(await triggerSlash('/getcharbook name=Owned create=true'));" }];
        writeSettings(directories, initial);
        const catalog = await activate({ characterId: 'Aria', chatId: 'bindings' });
        await eventually(() => request(`/tavern-helper/runtime/scripts/${encodeURIComponent(scriptKey)}/logs`), value => value.body.logs?.some(entry => entry.message === 'Owned'));
        expect((await readCharacter(session, 'Aria')).data.extensions.world).toBe('Owned');
        expect(JSON.parse(fs.readFileSync(path.join(directories.worlds, 'Owned.json'), 'utf8'))).toEqual({ entries: {} });
        const input = { instanceId: catalog.instanceId, commandId: 'bind-once', command: '/getchatbook name=Original' };
        expect((await request(slashPath, 'POST', input)).body.admitted).toBe(true);
        expect((await settled(catalog.instanceId, input.commandId)).result.pipe).toBe('Original');
        const binding = getChatWorldBook(session, 'Aria', 'bindings');
        fs.writeFileSync(path.join(directories.worlds, 'Newer.json'), '{"entries":{}}');
        saveChatWorldBook(session, 'Aria', 'bindings', { expectedRevision: binding.revision, name: 'Newer' });
        expect((await request(slashPath, 'POST', input)).body).toMatchObject({ admitted: false, status: 'done', result: { pipe: 'Original' } });
        expect(getChatWorldBook(session, 'Aria', 'bindings').name).toBe('Newer');
    });
    test.each([false, true])('group chat-book commands use real Helper exports and preserve HTTP observation-only retries; header=%s', async header => {
        const group = { name: 'Readers', members: [], chats: ['shared'], chat_id: 'shared' };
        for (const id of ['Readers', 'Elsewhere']) fs.writeFileSync(path.join(directories.groups, `${id}.json`), JSON.stringify({ ...group, id }));
        const file = path.join(directories.groupChats, 'shared.jsonl');
        const body = ' { "name": "Former", "mes": "Original message zero", "extra": { "retained": true } }\r\n';
        fs.writeFileSync(file, (header ? '{"chat_metadata":{"retained":true},"opaque":"header"}\n' : '') + body);
        const initial = settings();
        initial.extension_settings.tavern_helper.script.scripts = [{ ...script, content: "console.info('group-book:' + await triggerSlash('/getchatlore create=false'));" }];
        writeSettings(directories, initial);
        const { instanceId } = await activate({ groupId: 'Readers', chatId: 'shared' });
        await eventually(() => request(`/tavern-helper/runtime/scripts/${encodeURIComponent(scriptKey)}/logs`), value => value.body.logs?.some(entry => entry.message === 'group-book:'));
        const before = fs.readFileSync(file);
        const { record } = createGeneration({ handle: 'slash-owner', directories, characterId: 'Elsewhere', chatId: 'shared', targetKind: 'group', type: 'normal', clientRequestId: 'group-book-preflight' });
        const blocked = { instanceId, commandId: 'blocked-group-book', command: '/getchatwi name=Blocked' };
        try {
            expect((await request(slashPath, 'POST', blocked)).body.admitted).toBe(true);
            expect(await settled(instanceId, blocked.commandId)).toMatchObject({ status: 'error' });
            expect(fs.readFileSync(file)).toEqual(before);
            expect(fs.existsSync(path.join(directories.worlds, 'Blocked.json'))).toBe(false);
        } finally { fail(record, 'validation', 'Fixture finished before dispatch.'); }
        expect((await request(slashPath, 'POST', blocked)).body).toMatchObject({ admitted: false, status: 'error' });
        const input = { instanceId, commandId: 'create-group-book', command: '/getchatbook name=Original' };
        expect((await request(slashPath, 'POST', input)).body.admitted).toBe(true);
        expect(await settled(instanceId, input.commandId)).toMatchObject({ status: 'done', result: { pipe: 'Original' } });
        const bound = fs.readFileSync(file, 'utf8');
        expect(bound.endsWith(body)).toBe(true);
        fs.writeFileSync(path.join(directories.worlds, 'Newer.json'), '{"entries":{}}');
        const firstLine = bound.indexOf('\n'), metadata = JSON.parse(bound.slice(0, firstLine));
        metadata.chat_metadata.world_info = 'Newer';
        fs.writeFileSync(file, JSON.stringify(metadata) + bound.slice(firstLine));
        const newer = fs.readFileSync(file);
        expect((await request(slashPath, 'POST', input)).body).toMatchObject({ admitted: false, status: 'done', result: { pipe: 'Original' } });
        expect(fs.readFileSync(file)).toEqual(newer);
        const fresh = { instanceId, commandId: 'read-group-book', command: '/getchatlore create=false' };
        expect((await request(slashPath, 'POST', fresh)).body.admitted).toBe(true);
        expect(await settled(instanceId, fresh.commandId)).toMatchObject({ status: 'done', result: { pipe: 'Newer' } });
    });

    test('does not create a chat worldbook when the Helper has no selected chat', async () => {
        const { instanceId } = await activate();
        const input = { instanceId, commandId: 'no-chat', command: '/getchatbook name=Forbidden' };
        expect((await request(slashPath, 'POST', input)).body.admitted).toBe(true);
        expect((await settled(instanceId, input.commandId)).result.pipe).toBe('');
        expect(fs.existsSync(path.join(directories.worlds, 'Forbidden.json'))).toBe(false);
    });

    test('source entry mutation emits persisted updates once and repeated HTTP IDs cannot overwrite newer entries', async () => {
        const file = path.join(directories.worlds, 'Owned.json');
        fs.writeFileSync(file, JSON.stringify({ opaque: { keep: true }, entries: {} }));
        const initial = settings();
        initial.extension_settings.tavern_helper.script.scripts = [{ ...script, content: `
            let updates = 0;
            eventOn(tavern_events.WORLDINFO_UPDATED, (name, book) => {
                if (name === 'Owned') console.info('updated:' + (++updates) + ':' + book.entries['0'].content);
            });
            console.info('created:' + await triggerSlash('/createentry file=Owned key=ScriptSeed Initial'));
        ` }];
        writeSettings(directories, initial);
        const { instanceId } = await activate();
        const logsPath = `/tavern-helper/runtime/scripts/${encodeURIComponent(scriptKey)}/logs`;
        await eventually(() => request(logsPath), value => value.body.logs?.some(item => item.message === 'created:0'));
        const command = { instanceId, commandId: 'entry-write-once', command: '/setentryfield file=Owned uid=0 Updated' };
        expect((await request(slashPath, 'POST', command)).status).toBe(202);
        expect((await settled(instanceId, command.commandId)).status).toBe('done');
        const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
        expect(saved.entries[0]).toMatchObject({ uid: 0, key: ['ScriptSeed'], comment: 'ScriptSeed', content: 'Updated' });
        expect(saved.opaque).toEqual({ keep: true });
        saved.entries[0].content = 'Newer outside';
        fs.writeFileSync(file, JSON.stringify(saved));
        const repeated = await request(slashPath, 'POST', command);
        expect(repeated.status).toBe(202);
        expect(repeated.body).toMatchObject({ admitted: false, status: 'done' });
        expect(JSON.parse(fs.readFileSync(file, 'utf8')).entries[0].content).toBe('Newer outside');
        const logs = await request(logsPath);
        expect(logs.body.logs.filter(item => item.message.startsWith('updated:')).map(item => item.message)).toEqual(['updated:1:Initial', 'updated:2:Updated']);
    });
    test('executes messages through the real runtime chat API and observes the original result on retry', async () => {
        const session = { handle: 'slash-owner', directories, settings: {}, extensionSettings: {}, userName: 'Reader', characterAvatar: '' };
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria', description: '' } });
        createChat(session, 'Aria', 'messages', 'Hello', 'Aria');
        const file = resolveChatPath(session, 'Aria', 'messages');
        const rows = [{ chat_metadata: { opaque: true } }, { name: 'Aria', is_user: false, mes: 'Inspected reply' }, { name: 'Narrator', is_user: false, is_system: true, mes: 'Hidden reply', extra: { type: 'narrator' } }];
        writeChat(file, rows);
        const configuration = settings();
        configuration.extension_settings.tavern_helper.script.scripts = [{ ...script, content: "console.info('source-messages:' + await triggerSlash('/messages 0-1'));" }];
        writeSettings(directories, configuration);
        const { instanceId } = await activate({ characterId: 'Aria', chatId: 'messages' });
        const source = await eventually(() => request(`/tavern-helper/runtime/scripts/${encodeURIComponent(scriptKey)}/logs`), value => value.body.logs?.some(entry => entry.message === 'source-messages:Aria: Inspected reply'));
        expect(source.body.logs.filter(entry => entry.message.startsWith('source-messages:')).map(entry => entry.message)).toEqual(['source-messages:Aria: Inspected reply']);
        const input = { instanceId, commandId: 'messages-once', command: '/messages 0-1' };
        expect((await request(slashPath, 'POST', input)).body.admitted).toBe(true);
        expect((await settled(instanceId, input.commandId)).result.pipe).toBe('Aria: Inspected reply');
        rows[1].mes = 'Newer reply';
        writeChat(file, rows);
        expect((await request(slashPath, 'POST', input)).body).toMatchObject({ admitted: false, status: 'done', result: { pipe: 'Aria: Inspected reply' } });
        expect((await request(slashPath, 'POST', { ...input, commandId: 'messages-current' })).body.admitted).toBe(true);
        expect((await settled(instanceId, 'messages-current')).result.pipe).toBe('Aria: Newer reply');
        expect(JSON.parse(fs.readFileSync(file, 'utf8').split('\n')[0])).toEqual(rows[0]);
    });
    test('a group swipe waits for another group sharing the transcript and completed HTTP retries do not swipe again', async () => {
        const group = { name: 'Readers', members: [], chats: ['shared'], chat_id: 'shared' };
        for (const id of ['Readers', 'Elsewhere']) fs.writeFileSync(path.join(directories.groups, `${id}.json`), JSON.stringify({ ...group, id }));
        const file = path.join(directories.groupChats, 'shared.jsonl');
        writeChat(file, [{ chat_metadata: { retained: true } }, { name: 'Former', is_user: false, mes: 'First', swipe_id: 0, swipes: ['First', 'Second'] }]);
        const { instanceId } = await activate({ groupId: 'Readers', chatId: 'shared' });
        const before = fs.readFileSync(file);
        const { record } = createGeneration({ handle: 'slash-owner', directories, characterId: 'Elsewhere', chatId: 'shared', targetKind: 'group', type: 'normal', clientRequestId: 'group-swipe-wait' });
        const input = { instanceId, commandId: 'group-waiting-swipe', command: '/swipe await=true direction=left' };
        try {
            expect((await request(slashPath, 'POST', input)).body.admitted).toBe(true);
            await new Promise(resolve => setTimeout(resolve, 120));
            expect((await observe(instanceId, input.commandId)).body).toMatchObject({ status: 'running' });
            expect(fs.readFileSync(file)).toEqual(before);
            fail(record, 'validation', 'Fixture finished before dispatch.');
            expect(await settled(instanceId, input.commandId)).toMatchObject({ status: 'done', result: { pipe: '' } });
            const completed = fs.readFileSync(file);
            expect(JSON.parse(completed.toString('utf8').trim().split('\n')[1])).toMatchObject({ mes: 'Second', swipe_id: 1 });
            expect((await request(slashPath, 'POST', input)).body).toMatchObject({ admitted: false, status: 'done' });
            expect(fs.readFileSync(file)).toEqual(completed);
        } finally { fail(record, 'validation', 'Fixture finished before dispatch.'); }
    });

    test.each([false, true])('reads attached group messages through native Slash during another group admission without writing the transcript (headerless=%s)', async headerless => {
        const session = { handle: 'slash-owner', directories, settings: {}, extensionSettings: {}, userName: 'Reader', characterAvatar: '' };
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria', description: '' } });
        const group = { name: 'Readers', members: ['Aria.png'], disabled_members: [], chats: ['shared'], chat_id: 'shared' };
        for (const id of ['Readers', 'Elsewhere']) fs.writeFileSync(path.join(directories.groups, `${id}.json`), JSON.stringify({ ...group, id }));
        const file = path.join(directories.groupChats, 'shared.jsonl');
        const messages = [{ name: 'Reader', is_user: true, mes: 'Question' }, { name: 'Aria', is_user: false, mes: 'Answer', extra: { retained: true } }];
        writeChat(file, headerless ? messages : [{ chat_metadata: { retained: true } }, ...messages]);
        const configuration = settings();
        configuration.extension_settings.tavern_helper.script.scripts = [{ ...script, content: "console.info('group-messages:' + await triggerSlash('/messages names=on hidden=on 0-1'));" }];
        writeSettings(directories, configuration);
        const { instanceId } = await activate({ groupId: 'Readers', chatId: 'shared' });
        const expected = 'Reader: Question\n\nAria: Answer';
        await eventually(() => request(`/tavern-helper/runtime/scripts/${encodeURIComponent(scriptKey)}/logs`), value => value.body.logs?.some(entry => entry.message === `group-messages:${expected}`));
        const bytes = fs.readFileSync(file);
        const { record } = createGeneration({ handle: session.handle, directories, clientRequestId: 'other-group-shared-chat', characterId: 'Elsewhere', targetKind: 'group', chatId: 'shared', type: 'normal' });
        try {
            const input = { instanceId, commandId: 'group-messages-active', command: '/message names=on hidden=on 0-1' };
            expect((await request(slashPath, 'POST', input)).body.admitted).toBe(true);
            expect(await settled(instanceId, input.commandId)).toMatchObject({ status: 'done', result: { pipe: expected } });
            expect((await request(slashPath, 'POST', input)).body).toMatchObject({ admitted: false, status: 'done', result: { pipe: expected } });
            const ariaId = String((await listCharacters(session)).findIndex(character => character.id === 'Aria'));
            for (const [commandId, command, pipe] of [['group-count', '/countmember', '1'], ['group-member', '/memberget field=avatar 0', 'Aria.png'], ['group-member-id', '/memberget field=id 0', ariaId], ['group-member-fuzzy-id', '/getmember field=id Aria', ariaId]]) {
                const query = { instanceId, commandId, command };
                expect((await request(slashPath, 'POST', query)).body.admitted).toBe(true);
                expect(await settled(instanceId, commandId)).toMatchObject({ status: 'done', result: { pipe } });
                expect((await request(slashPath, 'POST', query)).body).toMatchObject({ admitted: false, status: 'done', result: { pipe } });
            }
            expect(fs.readFileSync(file)).toEqual(bytes);
        } finally { fail(record, 'test_cleanup', 'Test finished before dispatch.'); }
    });
    test.each(['stop', 'generate-stop'])('native /%s cannot stop a different group sharing the selected transcript', async command => {
        const group = { name: 'Readers', members: [], disabled_members: [], chats: ['shared'], chat_id: 'shared' };
        for (const id of ['Readers', 'Elsewhere']) fs.writeFileSync(path.join(directories.groups, id + '.json'), JSON.stringify({ ...group, id }));
        const file = path.join(directories.groupChats, 'shared.jsonl');
        writeChat(file, [{ name: 'Reader', is_user: true, mes: 'Question' }]);
        const bytes = fs.readFileSync(file);
        const { instanceId } = await activate({ groupId: 'Readers', chatId: 'shared' });
        const records = [];
        const admit = characterId => {
            const { record } = createGeneration({ handle: 'slash-owner', directories, clientRequestId: 'stop-' + characterId,
                characterId, targetKind: 'group', chatId: 'shared', type: 'normal' });
            records.push(record);
            return record;
        };
        const input = { instanceId, commandId: 'stop-unrelated', command: '/' + command };
        try {
            const other = admit('Elsewhere');
            expect((await request(slashPath, 'POST', input)).body.admitted).toBe(true);
            expect(await settled(instanceId, input.commandId)).toMatchObject({ status: 'done', result: { pipe: 'false' } });
            expect(other.controller.signal.aborted).toBe(false);
            expect(() => admit('Readers')).toThrow('active generation');
            fail(other, 'test_cleanup', 'Test finished before dispatch.');
            const selected = admit('Readers');
            expect((await request(slashPath, 'POST', input)).body).toMatchObject({ admitted: false, result: { pipe: 'false' } });
            expect(selected.controller.signal.aborted).toBe(false);
            const next = { ...input, commandId: 'stop-selected' };
            expect((await request(slashPath, 'POST', next)).body.admitted).toBe(true);
            expect(await settled(instanceId, next.commandId)).toMatchObject({ status: 'done', result: { pipe: 'true' } });
            expect(selected.controller.signal.aborted).toBe(true);
            expect(fs.readFileSync(file)).toEqual(bytes);
        } finally { for (const record of records) fail(record, 'test_cleanup', 'Test finished before dispatch.'); }
    });

    test('group member fuzzy lookup captures stable card identity and revision', () => {
        const group = { members: ['Aria.png', 'Other.png'] };
        const catalog = [
            { id: 'card-other', avatar: 'Other.png', name: 'Other', revision: 'revision-other' },
            { id: 'card-aria', avatar: 'Aria.png', name: 'Aria', revision: 'revision-aria' },
        ];
        expect(resolveNativeGroupMember(group, catalog, 'Other')).toEqual({
            id: 'card-other', index: 0, avatar: 'Other.png', name: 'Other', revision: 'revision-other',
        });
    });
    test('persists group member actions through actual Helper exports and observes duplicate HTTP commands without moving twice', async () => {
        const session = { handle: 'slash-owner', directories, settings: {}, extensionSettings: {}, userName: 'Reader', characterAvatar: '' };
        for (const characterId of ['Aria', 'Other']) await saveCharacter(session, { characterId, card: { name: characterId } });
        const groupFile = path.join(directories.groups, 'Readers.json');
        const group = { id: 'Readers', name: 'Readers', members: ['Aria.png', 'Other.png'], disabled_members: [], chats: ['shared'], chat_id: 'shared', future: { retained: true } };
        fs.writeFileSync(groupFile, JSON.stringify(group));
        const file = path.join(directories.groupChats, 'shared.jsonl');
        writeChat(file, [{ name: 'Aria', is_user: false, mes: 'Original headerless row', extra: { retained: true } }]);
        const before = fs.readFileSync(file);
        const configuration = settings();
        configuration.extension_settings.tavern_helper.script.scripts = [{ ...script, content: `
            let updates = 0;
            eventOn('group_updated', (...args) => { if (args.length) throw Error('Unexpected group event payload'); updates++; });
            const disabled = await triggerSlash('/disablemember 0tail');
            const moved = await triggerSlash('/memberdown Aria');
            console.info('member-actions:' + JSON.stringify({ disabled, moved, updates }));
        ` }];
        writeSettings(directories, configuration);
        const { instanceId } = await activate({ groupId: 'Readers', chatId: 'shared' });
        await eventually(() => request(`/tavern-helper/runtime/scripts/${encodeURIComponent(scriptKey)}/logs`), value => value.body.logs?.some(entry => entry.message === 'member-actions:' + JSON.stringify({ disabled: '', moved: '', updates: 2 })));
        expect(JSON.parse(fs.readFileSync(groupFile, 'utf8'))).toMatchObject({ members: ['Other.png', 'Aria.png'], disabled_members: ['Aria.png'], future: { retained: true } });
        const input = { instanceId, commandId: 'member-move-once', command: '/enable Aria | /member-up 1' };
        expect((await request(slashPath, 'POST', input)).body.admitted).toBe(true);
        expect(await settled(instanceId, input.commandId)).toMatchObject({ status: 'done', result: { pipe: '' } });
        expect(JSON.parse(fs.readFileSync(groupFile, 'utf8'))).toMatchObject({ members: ['Aria.png', 'Other.png'], disabled_members: [], future: { retained: true } });
        const newer = JSON.parse(fs.readFileSync(groupFile, 'utf8'));
        newer.members.reverse(); newer.future.external = true;
        fs.writeFileSync(groupFile, JSON.stringify(newer));
        const committed = fs.readFileSync(groupFile), savedSettings = fs.readFileSync(path.join(directories.root, 'settings.json'));
        expect((await request(slashPath, 'POST', input)).body).toMatchObject({ admitted: false, status: 'done', result: { pipe: '' } });
        expect(fs.readFileSync(groupFile)).toEqual(committed);
        expect(fs.readFileSync(file)).toEqual(before);
        expect(fs.readFileSync(path.join(directories.root, 'settings.json'))).toEqual(savedSettings);
    });
    test('source member add/remove exports preserve disabled history and observe HTTP duplicates without replay', async () => {
        const session = { handle: 'slash-owner', directories, settings: {}, extensionSettings: {}, userName: 'Reader', characterAvatar: '' };
        for (const characterId of ['Aria', 'Other', 'Third']) await saveCharacter(session, { characterId, card: { name: characterId, opaque: { keep: characterId } } });
        const cards = Object.fromEntries(fs.readdirSync(directories.characters).map(avatar => [avatar, fs.readFileSync(path.join(directories.characters, avatar))]));
        const groupFile = path.join(directories.groups, 'Readers.json');
        const disabled = ['Other.png', 'ghost.png', 'Other.png'];
        const group = { id: 'Readers', name: 'Readers', members: ['Aria.png'], disabled_members: disabled, chats: ['shared'], chat_id: 'shared', date_last_chat: 1, future: { retained: true } };
        fs.writeFileSync(groupFile, JSON.stringify(group));
        const chatFile = path.join(directories.groupChats, 'shared.jsonl');
        fs.writeFileSync(chatFile, '{"name":"Historical","mes":"Untouched source bytes","opaque":[1,2]}\r\n');
        const transcript = fs.readFileSync(chatFile);
        const configuration = settings();
        configuration.extension_settings.tavern_helper.script.scripts = [{ ...script, content: `
            let updates = 0;
            eventOn('group_updated', (...args) => {
                if (args.length) throw Error('Unexpected group event payload');
                console.info('source-member-update:' + (++updates));
            });
            const added = await triggerSlash('/addmember Other');
            const duplicate = await triggerSlash('/memberadd Other');
            const removed = await triggerSlash('/removemember Othr');
            const restored = await triggerSlash('/member-add Other.png');
            console.info('source-member-roundtrip:' + JSON.stringify({ added, duplicate, removed, restored, updates }));
        ` }];
        writeSettings(directories, configuration);
        const { instanceId } = await activate({ groupId: 'Readers', chatId: 'shared' });
        const logsPath = `/tavern-helper/runtime/scripts/${encodeURIComponent(scriptKey)}/logs`;
        await eventually(() => request(logsPath), value => value.body.logs?.some(entry => entry.message === 'source-member-roundtrip:' + JSON.stringify({ added: 'Other', duplicate: '', removed: '', restored: 'Other', updates: 1 })));
        expect(JSON.parse(fs.readFileSync(groupFile, 'utf8'))).toMatchObject({ members: ['Aria.png', 'Other.png'], disabled_members: disabled, future: { retained: true } });
        expect(JSON.parse(fs.readFileSync(groupFile, 'utf8')).date_last_chat).toBeGreaterThan(1);
        const settingsFile = path.join(directories.root, 'settings.json'), settingsBefore = fs.readFileSync(settingsFile);
        const remove = { instanceId, commandId: 'member-remove-once', command: '/memberremove 1tail' };
        expect((await request(slashPath, 'POST', remove)).body.admitted).toBe(true);
        expect(await settled(instanceId, remove.commandId)).toMatchObject({ status: 'done', result: { pipe: '' } });
        expect(JSON.parse(fs.readFileSync(groupFile, 'utf8'))).toMatchObject({ members: ['Aria.png'], disabled_members: disabled });
        const restored = JSON.parse(fs.readFileSync(groupFile, 'utf8'));
        restored.members.push('Other.png'); restored.future.external = true;
        fs.writeFileSync(groupFile, JSON.stringify(restored));
        let before = fs.readFileSync(groupFile);
        expect((await request(slashPath, 'POST', remove)).body).toMatchObject({ admitted: false, status: 'done', result: { pipe: '' } });
        expect(fs.readFileSync(groupFile)).toEqual(before);
        const add = { instanceId, commandId: 'member-add-once', command: '/member-add Third' };
        expect((await request(slashPath, 'POST', add)).body.admitted).toBe(true);
        expect(await settled(instanceId, add.commandId)).toMatchObject({ status: 'done', result: { pipe: 'Third' } });
        expect(JSON.parse(fs.readFileSync(groupFile, 'utf8'))).toMatchObject({ members: ['Aria.png', 'Other.png', 'Third.png'], disabled_members: disabled, future: { retained: true, external: true } });
        const newer = JSON.parse(fs.readFileSync(groupFile, 'utf8'));
        newer.members.pop(); newer.future.afterAdd = true;
        fs.writeFileSync(groupFile, JSON.stringify(newer));
        before = fs.readFileSync(groupFile);
        expect((await request(slashPath, 'POST', add)).body).toMatchObject({ admitted: false, status: 'done', result: { pipe: 'Third' } });
        expect(fs.readFileSync(groupFile)).toEqual(before);
        expect(fs.readFileSync(chatFile)).toEqual(transcript);
        expect(fs.readFileSync(settingsFile)).toEqual(settingsBefore);
        for (const [avatar, bytes] of Object.entries(cards)) expect(fs.readFileSync(path.join(directories.characters, avatar))).toEqual(bytes);
        expect((await request(logsPath)).body.logs.filter(entry => entry.message.startsWith('source-member-update:')).map(entry => entry.message)).toEqual(['source-member-update:1', 'source-member-update:2']);
    }, 15000);
    test.each(['sys', 'comment', 'send', 'sendas'].flatMap(command => command === 'send' ? [[command, false], [command, true]] : [[command, false]]))('sends /%s rows through the real Helper and observes HTTP duplicates without appending again (count=%s)', async (command, countEnabled) => {
        const session = { handle: 'slash-owner', directories, settings: {}, extensionSettings: {}, userName: 'Reader', characterAvatar: '' };
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria', description: '' } });
        createChat(session, 'Aria', 'narrator', 'Hello', 'Aria');
        const file = resolveChatPath(session, 'Aria', 'narrator');
        const configuration = settings();
        configuration.username = 'Reader';
        configuration.user_avatar = 'reader.png'; configuration.power_user = { personas: { 'reader.png': 'Reader' }, message_token_count_enabled: countEnabled };
        configuration.oai_settings.openai_model = 'gpt-4';
        if (command === 'send' || command === 'sendas') configuration.extension_settings.regex = [{ id: 'message-input', placement: [command === 'send' ? 1 : 3], findRegex: '/source/g', replaceString: 'input', trimStrings: [] }];
        const initialText = command === 'send' || command === 'sendas' ? 'input Aria' : 'source Aria';
        configuration.extension_settings.tavern_helper.script.scripts = [{ ...script, content: `
            eventOn('message_sent', index => console.info('sent:' + index + ':' + getChatMessages(index)[0].message));
            eventOn('message_received', (index, type) => console.info('received:' + index + ':' + getChatMessages(index)[0].message + ':' + type));
            insertOrAssignVariables({ scene: 'II' }, { type: 'chat' });
            await triggerSlash('/sysname Stage');
            console.info('manual:' + await triggerSlash('/${command === 'sys' ? 'nar' : command} return=pipe source {{char}}'));
            eventOn('manual-return', async sink => console.info('return:' + sink + ':' + await triggerSlash('/${command} return=' + sink + ' source <b> & {{char}}</b>')));
        ` }];
        writeSettings(directories, configuration);
        const { instanceId } = await activate({ characterId: 'Aria', chatId: 'narrator' });
        await eventually(() => request(`/tavern-helper/runtime/scripts/${encodeURIComponent(scriptKey)}/logs`), value => value.body.logs?.some(item => item.message === 'manual:' + initialText));
        const rows = () => fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
        expect(rows().at(-1)).toMatchObject(command === 'send' ? { name: 'Reader', mes: initialText, is_user: true, extra: { isSmallSys: false } } : command === 'sendas' ? { name: 'Aria', mes: initialText, is_user: false, extra: { api: 'manual' }, swipes: [initialText] } : { name: command === 'sys' ? 'Stage' : 'Note', mes: initialText, extra: { type: command === 'sys' ? 'narrator' : 'comment' } });
        const input = { instanceId, commandId: 'manual-once', command: `/${command} name="Director" at=-1 compact=true return=object Act {{getvar::scene}}` };
        expect((await request(slashPath, 'POST', input)).body.admitted).toBe(true);
        const completed = await settled(instanceId, input.commandId);
        expect(completed.status).toBe('done');
        const returned = JSON.parse(completed.result.pipe);
        expect(returned).toMatchObject(command === 'send'
            ? { name: 'Director', mes: 'Act II', is_user: true, is_system: false, force_avatar: '/thumbnail?type=persona&file=reader.png', extra: { isSmallSys: true } }
            : command === 'sendas' ? { name: 'Director', mes: 'Act II', is_user: false, is_system: '', force_avatar: 'img/ai4.png', original_avatar: 'img/ai4.png', extra: { bias: null, isSmallSys: true, api: 'manual', model: 'slash command' }, swipes: ['Act II'] }
            : { name: command === 'sys' ? 'Director' : 'Note', mes: 'Act II', is_user: false, is_system: command === 'sys' ? '' : true, force_avatar: command === 'sys' ? 'img/five.png' : 'img/quill.png', extra: { type: command === 'sys' ? 'narrator' : 'comment', isSmallSys: true, api: 'manual', model: 'slash command' } });
        if (command === 'sys' || command === 'sendas') expect(returned.extra.bias).toBeNull();
        else expect(returned.extra).not.toHaveProperty('bias');
        if (command === 'send') expect(returned.extra).toEqual({ isSmallSys: true, ...(countEnabled ? { token_count: 8 } : {}) });
        expect(rows().slice(1).map(row => row.mes)).toEqual(['Hello', 'Act II', initialText]);
        expect(rows()[0].chat_metadata).toMatchObject({ tainted: true, variables: { scene: 'II' } });
        const newer = rows(); newer[2].mes = 'External edit'; writeChat(file, newer);
        const bytes = fs.readFileSync(file);
        expect((await request(slashPath, 'POST', input)).body).toMatchObject({ admitted: false, status: 'done', result: { pipe: completed.result.pipe } });
        expect(fs.readFileSync(file)).toEqual(bytes);
        const rename = { instanceId, commandId: 'narrator-name-once', command: '/sysname Updated' };
        expect((await request(slashPath, 'POST', rename)).body.admitted).toBe(true);
        expect(await settled(instanceId, rename.commandId)).toMatchObject({ status: 'done', result: { pipe: '' } });
        expect(rows()[0].chat_metadata.narrator_name).toBe('Updated');
        const external = rows(); external[0].chat_metadata.narrator_name = 'External name'; writeChat(file, external);
        const renamedBytes = fs.readFileSync(file);
        expect((await request(slashPath, 'POST', rename)).body).toMatchObject({ admitted: false, status: 'done', result: { pipe: '' } });
        expect(fs.readFileSync(file)).toEqual(renamedBytes);
        const logs = (await request(`/tavern-helper/runtime/scripts/${encodeURIComponent(scriptKey)}/logs`)).body.logs.map(item => item.message);
        expect(logs.filter(message => message.startsWith(command === 'sendas' ? 'received:' : 'sent:'))).toEqual(command === 'sendas' ? ['received:1:' + initialText + ':command', 'received:1:Act II:command'] : ['sent:1:' + initialText, 'sent:1:Act II']);
        for (const sink of ['console', 'chat-text', 'chat-html']) {
            const beforeReturn = rows();
            expect((await request('/tavern-helper/runtime/events', 'POST', { event: 'manual-return', args: [sink] })).status).toBe(200);
            const sourceOutput = rows().slice(beforeReturn.length);
            const expected = command === 'send' || command === 'sendas' ? 'input <b> & Aria</b>' : 'source <b> & Aria</b>';
            const returnedText = sink === 'chat-html' ? '<p>' + expected.replace('& Aria', '&amp; Aria') + '</p>' : expected.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
            expect(sourceOutput.map(row => row.mes)).toEqual(sink === 'console' ? [expected] : [expected, returnedText]);
            if (sink !== 'console') expect(sourceOutput.at(-1)).toMatchObject({ name: 'SillyTavern System', is_user: false, is_system: true, extra: { type: 'generic', swipeable: false } });
            const sourceLogs = (await request(`/tavern-helper/runtime/scripts/${encodeURIComponent(scriptKey)}/logs`)).body.logs;
            expect(sourceLogs.some(item => item.message === 'return:' + sink + ':')).toBe(true);
            const returnInput = { instanceId, commandId: 'manual-return-' + sink, command: `/${command} return=${sink} literal <i> & {{char}}</i>` };
            const beforeHttp = rows();
            expect((await request(slashPath, 'POST', returnInput)).body.admitted).toBe(true);
            expect(await settled(instanceId, returnInput.commandId)).toMatchObject({ status: 'done', result: { pipe: '' } });
            const returnedHttp = sink === 'chat-html' ? '<p>literal <i> &amp; Aria</i></p>' : 'literal &lt;i&gt; &amp; Aria&lt;/i&gt;';
            expect(rows().slice(beforeHttp.length).map(row => row.mes)).toEqual(sink === 'console' ? ['literal <i> & Aria</i>'] : ['literal <i> & Aria</i>', returnedHttp]);
            const confirmed = fs.readFileSync(file);
            expect((await request(slashPath, 'POST', returnInput)).body).toMatchObject({ admitted: false, status: 'done', result: { pipe: '' } });
            expect(fs.readFileSync(file)).toEqual(confirmed);
        }
    });

    test('adds and deletes swipes through the actual Helper export and never replays HTTP mutations', async () => {
        const session = { handle: 'slash-owner', directories, settings: {}, extensionSettings: {}, userName: 'Reader', characterAvatar: '' };
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria', description: '' } });
        createChat(session, 'Aria', 'swipes', 'Hello', 'Aria');
        const file = resolveChatPath(session, 'Aria', 'swipes');
        const initial = settings();
        initial.extension_settings.tavern_helper.script.scripts = [{ ...script, content: `
            eventOn('message_swipe_deleted', data => console.info('deleted:' + data.swipeId + ':' + data.newSwipeId));
            eventOn('message_swiped', index => console.info('swiped:' + index));
            console.info('added:' + await triggerSlash('/swipeadd Script alternative'));
        ` }];
        writeSettings(directories, initial);
        const { instanceId } = await activate({ characterId: 'Aria', chatId: 'swipes' });
        const rows = () => fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
        expect(rows()[1].swipes).toEqual(['Hello', 'Script alternative']);
        const add = { instanceId, commandId: 'add-swipe-once', command: '/addswipe switch=true HTTP alternative' };
        expect((await request(slashPath, 'POST', add)).body.admitted).toBe(true);
        expect(await settled(instanceId, add.commandId)).toMatchObject({ status: 'done', result: { pipe: '2' } });
        expect(rows()[1]).toMatchObject({ swipe_id: 2, mes: 'HTTP alternative' });
        const newer = rows(); newer[1].mes = 'External update'; newer[1].swipes[2] = 'External update'; writeChat(file, newer);
        let bytes = fs.readFileSync(file);
        expect((await request(slashPath, 'POST', add)).body).toMatchObject({ admitted: false, status: 'done', result: { pipe: '2' } });
        expect(fs.readFileSync(file)).toEqual(bytes);
        const remove = { instanceId, commandId: 'delete-swipe-once', command: '/swipedel 3' };
        expect((await request(slashPath, 'POST', remove)).body.admitted).toBe(true);
        expect(await settled(instanceId, remove.commandId)).toMatchObject({ status: 'done', result: { pipe: '1' } });
        expect(rows()[1]).toMatchObject({ swipes: ['Hello', 'Script alternative'], mes: 'Script alternative', swipe_id: 1 });
        const external = rows(); external[1].swipes.push('External alternative'); writeChat(file, external); bytes = fs.readFileSync(file);
        expect((await request(slashPath, 'POST', remove)).body).toMatchObject({ admitted: false, status: 'done', result: { pipe: '1' } });
        expect(fs.readFileSync(file)).toEqual(bytes);
        const logs = (await request(`/tavern-helper/runtime/scripts/${encodeURIComponent(scriptKey)}/logs`)).body.logs.map(item => item.message);
        expect(logs.filter(message => message.startsWith('deleted:'))).toEqual(['deleted:2:1']);
        expect(logs.filter(message => message.startsWith('swiped:'))).toEqual(['swiped:0', 'swiped:0']);
    });

    test('navigates saved swipes through actual Helper exports and observes HTTP retries without replay', async () => {
        const session = { handle: 'slash-owner', directories, settings: {}, extensionSettings: {}, userName: 'Reader', characterAvatar: '' };
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria', description: '' } });
        createChat(session, 'Aria', 'navigate-swipes', 'First', 'Aria');
        const file = resolveChatPath(session, 'Aria', 'navigate-swipes');
        const rows = () => fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
        const initial = rows();
        Object.assign(initial[1], { swipe_id: 0, swipes: ['First', 'Second'], swipe_info: [{ extra: { first: true } }, { extra: { second: true } }], extra: { first: true } });
        writeChat(file, initial);
        const configuration = settings();
        configuration.extension_settings.tavern_helper.script.scripts = [{ ...script, content: `
            eventOn('message_swiped', index => console.info('navigated:' + index + ':' + getChatMessages(index)[0].message));
            console.info('source-navigation:' + await triggerSlashWithResult('/swipe await=true direction=left'));
        ` }];
        writeSettings(directories, configuration);
        const { instanceId } = await activate({ characterId: 'Aria', chatId: 'navigate-swipes' });
        const logsPath = `/tavern-helper/runtime/scripts/${encodeURIComponent(scriptKey)}/logs`;
        await eventually(() => request(logsPath), value => value.body.logs?.some(entry => entry.message === 'source-navigation:'));
        expect(rows()[1]).toMatchObject({ mes: 'Second', swipe_id: 1, extra: { second: true } });
        const input = { instanceId, commandId: 'navigate-once', command: '/swipe await=true direction=left' };
        expect((await request(slashPath, 'POST', input)).body.admitted).toBe(true);
        expect(await settled(instanceId, input.commandId)).toMatchObject({ status: 'done', result: { pipe: '' } });
        expect(rows()[1]).toMatchObject({ mes: 'First', swipe_id: 0, extra: { first: true } });
        const newer = rows(); newer[1].mes = 'External edit'; writeChat(file, newer);
        const bytes = fs.readFileSync(file);
        expect((await request(slashPath, 'POST', input)).body).toMatchObject({ admitted: false, status: 'done', result: { pipe: '' } });
        expect(fs.readFileSync(file)).toEqual(bytes);
        const generation = rows(); generation[0].chat_metadata.tainted = true; generation[1].swipe_id = 1; generation[1].mes = 'Second'; generation[1].extra = {}; writeChat(file, generation);
        const beforeRejected = fs.readFileSync(file);
        const unsupported = { instanceId, commandId: 'no-overswipe-generation', command: '/swipe await=true | /setglobalvar key=overswipe-ran forbidden' };
        expect((await request(slashPath, 'POST', unsupported)).body.admitted).toBe(true);
        expect(await settled(instanceId, unsupported.commandId)).toMatchObject({ status: 'error', error: { message: expect.stringContaining('overswipe generation') } });
        expect((await request(slashPath, 'POST', unsupported)).body).toMatchObject({ admitted: false, status: 'error' });
        expect(fs.readFileSync(file)).toEqual(beforeRejected);
        expect((await request('/macro-variables/global')).body.variables).not.toHaveProperty('overswipe-ran');
        const logs = (await request(logsPath)).body.logs.map(entry => entry.message);
        expect(logs.filter(message => message.startsWith('navigated:'))).toEqual(['navigated:0:Second', 'navigated:0:First']);
    });

    test.each([['triggerSlash', ''], ['triggerSlashWithResult', ' await=false']])('keeps %s non-awaited navigation owned through event delivery and HTTP cancellation', async (helper, argument) => {
        const session = { handle: 'slash-owner', directories, settings: {}, extensionSettings: {}, userName: 'Reader', characterAvatar: '' };
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria', description: '' } });
        createChat(session, 'Aria', 'background-swipes', 'First', 'Aria');
        const file = resolveChatPath(session, 'Aria', 'background-swipes');
        const rows = () => fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
        const initial = rows();
        Object.assign(initial[1], { swipe_id: 0, swipes: ['First', 'Second'] });
        writeChat(file, initial);
        const configuration = settings();
        configuration.extension_settings.tavern_helper.script.scripts = [{ ...script, content: `
            let navigations = 0;
            eventOn('message_swiped', async () => {
                const current = ++navigations;
                console.info('background-navigation:' + current);
                if (current === 2) await new Promise(resolve => eventOnce('release-navigation', resolve));
                console.info('released-navigation:' + current);
            });
            console.info('background-pipe:' + await ${helper}('/swipe${argument} direction=left | /messages names=false 0'));
        ` }];
        writeSettings(directories, configuration);
        const { instanceId } = await activate({ characterId: 'Aria', chatId: 'background-swipes' });
        const logsPath = `/tavern-helper/runtime/scripts/${encodeURIComponent(scriptKey)}/logs`;
        const source = await eventually(() => request(logsPath), value => value.body.logs?.some(entry => entry.message === 'released-navigation:1'));
        const messages = source.body.logs.map(entry => entry.message);
        expect(messages.indexOf('background-pipe:First')).toBeGreaterThanOrEqual(0);
        expect(messages.indexOf('background-pipe:First')).toBeLessThan(messages.indexOf('background-navigation:1'));
        expect(rows()[1]).toMatchObject({ mes: 'Second', swipe_id: 1 });

        const input = { instanceId, commandId: 'background-cancel', command: '/swipe direction=left | /setglobalvar key=navigation-pipeline advanced' };
        expect((await request(slashPath, 'POST', input)).body.admitted).toBe(true);
        await eventually(() => request(logsPath), value => value.body.logs?.some(entry => entry.message === 'background-navigation:2'));
        expect((await request('/macro-variables/global')).body.variables['navigation-pipeline']).toBe('advanced');
        const running = await observe(instanceId, input.commandId);
        expect(running.body.status).toBe('running');
        expect(running.body.finishedAt).toBeUndefined();
        expect((await request(slashPath, 'POST', input)).body).toMatchObject({ admitted: false, status: 'running' });
        expect(rows()[1]).toMatchObject({ mes: 'First', swipe_id: 0 });
        expect((await request(`${slashPath}/${input.commandId}/cancel`, 'POST', { instanceId })).status).toBe(200);
        expect(await settled(instanceId, input.commandId)).toMatchObject({ status: 'cancelled', effectsMayBePartial: true });
        const newer = rows(); newer[1].mes = 'External edit'; writeChat(file, newer);
        const bytes = fs.readFileSync(file);
        const release = { instanceId, commandId: 'release-cancelled-navigation', command: '/event-emit event=release-navigation' };
        expect((await request(slashPath, 'POST', release)).body.admitted).toBe(true);
        expect(await settled(instanceId, release.commandId)).toMatchObject({ status: 'done' });
        await eventually(() => request(logsPath), value => value.body.logs?.some(entry => entry.message === 'released-navigation:2'));
        expect((await request(slashPath, 'POST', input)).body).toMatchObject({ admitted: false, status: 'cancelled' });
        expect(fs.readFileSync(file)).toEqual(bytes);
        const completed = { instanceId, commandId: 'background-completion', command: '/swipe direction=left' };
        expect((await request(slashPath, 'POST', completed)).body.admitted).toBe(true);
        expect(await settled(instanceId, completed.commandId)).toMatchObject({ status: 'done', effectsMayBePartial: false, result: { pipe: '' } });
        expect(rows()[1]).toMatchObject({ mes: 'Second', swipe_id: 1 });
        const retained = fs.readFileSync(file);
        expect((await request(slashPath, 'POST', completed)).body).toMatchObject({ admitted: false, status: 'done' });
        expect(fs.readFileSync(file)).toEqual(retained);
        const final = (await request(logsPath)).body.logs.map(entry => entry.message);
        expect(final.filter(message => message.startsWith('background-navigation:'))).toEqual(['background-navigation:1', 'background-navigation:2', 'background-navigation:3']);
    });

    test('an aborted pipeline cancels its queued swipe and duplicate HTTP IDs never reschedule it', async () => {
        const session = { handle: 'slash-owner', directories, settings: {}, extensionSettings: {}, userName: 'Reader', characterAvatar: '' };
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria', description: '' } });
        createChat(session, 'Aria', 'abort-background-swipe', 'First', 'Aria');
        const file = resolveChatPath(session, 'Aria', 'abort-background-swipe');
        const rows = fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
        Object.assign(rows[1], { swipe_id: 0, swipes: ['First', 'Second'] }); writeChat(file, rows);
        const { instanceId } = await activate({ characterId: 'Aria', chatId: 'abort-background-swipe' });
        const before = fs.readFileSync(file);
        const input = { instanceId, commandId: 'abort-background', command: '/swipe direction=left | /abort cancel queued swipe' };
        expect((await request(slashPath, 'POST', input)).body.admitted).toBe(true);
        expect(await settled(instanceId, input.commandId)).toMatchObject({ status: 'cancelled', result: { isAborted: true } });
        expect((await request(slashPath, 'POST', input)).body).toMatchObject({ admitted: false, status: 'cancelled' });
        expect(fs.readFileSync(file)).toEqual(before);
    });

    test('reports a non-awaited overswipe failure after retaining the foreground pipeline outcome', async () => {
        const session = { handle: 'slash-owner', directories, settings: {}, extensionSettings: {}, userName: 'Reader', characterAvatar: '' };
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria', description: '' } });
        createChat(session, 'Aria', 'background-overswipe', 'First', 'Aria');
        const file = resolveChatPath(session, 'Aria', 'background-overswipe');
        const rows = fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
        rows[0].chat_metadata.tainted = true;
        Object.assign(rows[1], { swipe_id: 0, swipes: ['First'] }); writeChat(file, rows);
        const { instanceId } = await activate({ characterId: 'Aria', chatId: 'background-overswipe' });
        const before = fs.readFileSync(file);
        const input = { instanceId, commandId: 'background-overswipe', command: '/swipe | /setglobalvar key=background-foreground completed' };
        expect((await request(slashPath, 'POST', input)).body.admitted).toBe(true);
        expect(await settled(instanceId, input.commandId)).toMatchObject({ status: 'error', effectsMayBePartial: true, error: { message: expect.stringContaining('overswipe generation') } });
        expect((await request('/macro-variables/global')).body.variables['background-foreground']).toBe('completed');
        expect((await request(slashPath, 'POST', input)).body).toMatchObject({ admitted: false, status: 'error' });
        expect(fs.readFileSync(file)).toEqual(before);
    });

    test.each(['release', 'cancel'])('non-awaited HTTP swipe keeps its owner while waiting for generation: %s', async mode => {
        const session = { handle: 'slash-owner', directories, settings: {}, extensionSettings: {}, userName: 'Reader', characterAvatar: '' };
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria', description: '' } });
        createChat(session, 'Aria', 'wait-background-swipe', 'First', 'Aria');
        const file = resolveChatPath(session, 'Aria', 'wait-background-swipe');
        const rows = fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
        Object.assign(rows[1], { swipe_id: 0, swipes: ['First', 'Second'] }); writeChat(file, rows);
        const { instanceId } = await activate({ characterId: 'Aria', chatId: 'wait-background-swipe' });
        const { record } = createGeneration({ handle: session.handle, directories, clientRequestId: 'swipe-wait-provider', characterId: 'Aria', chatId: 'wait-background-swipe', type: 'normal' });
        const before = fs.readFileSync(file);
        const input = { instanceId, commandId: 'wait-background-swipe', command: '/swipe direction=left | /setglobalvar key=waiting-background admitted' };
        try {
            expect((await request(slashPath, 'POST', input)).body.admitted).toBe(true);
            await eventually(() => request('/macro-variables/global'), value => value.body.variables['waiting-background'] === 'admitted');
            expect((await observe(instanceId, input.commandId)).body.status).toBe('running');
            expect(fs.readFileSync(file)).toEqual(before);
            if (mode === 'cancel') {
                expect((await request(`${slashPath}/${input.commandId}/cancel`, 'POST', { instanceId })).status).toBe(200);
                expect(await settled(instanceId, input.commandId)).toMatchObject({ status: 'cancelled' });
            }
            fail(record, 'validation', 'Fixture finished before dispatch.');
            const terminal = await settled(instanceId, input.commandId);
            expect(terminal.status).toBe(mode === 'release' ? 'done' : 'cancelled');
            if (mode === 'release') expect(JSON.parse(fs.readFileSync(file, 'utf8').trim().split('\n')[1])).toMatchObject({ mes: 'Second', swipe_id: 1 });
            else expect(fs.readFileSync(file)).toEqual(before);
            const after = fs.readFileSync(file);
            expect((await request(slashPath, 'POST', input)).body).toMatchObject({ admitted: false, status: terminal.status });
            expect(fs.readFileSync(file)).toEqual(after);
        } finally { fail(record, 'validation', 'Fixture cleanup.'); }
    });

    test.each(['/addswipe Must not append', '/delswipe 1', '/swipe await=true', '/sys Must not append', '/sysname Forbidden', '/comment Must not append', '/send Must not append', '/sendas name=Aria Must not append'])('cancels before a later message mutation and does not replay it: %s', async command => {
        const session = { handle: 'slash-owner', directories, settings: {}, extensionSettings: {}, userName: 'Reader', characterAvatar: '' };
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria', description: '' } });
        createChat(session, 'Aria', 'cancel-swipes', 'Hello', 'Aria');
        const file = resolveChatPath(session, 'Aria', 'cancel-swipes');
        const rows = fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
        Object.assign(rows[1], { swipes: ['Hello', 'Another'], swipe_id: 0 }); writeChat(file, rows);
        const before = fs.readFileSync(file), { instanceId } = await activate({ characterId: 'Aria', chatId: 'cancel-swipes' });
        const input = { instanceId, commandId: 'cancel-swipe', command: '/setglobalvar key=swipeStarted yes | /delay 5000 | ' + command };
        expect((await request(slashPath, 'POST', input)).body.admitted).toBe(true);
        await eventually(() => request('/macro-variables/global'), response => response.body.variables.swipeStarted === 'yes');
        expect((await request(`${slashPath}/${input.commandId}/cancel`, 'POST', { instanceId })).status).toBe(200);
        expect(await settled(instanceId, input.commandId)).toMatchObject({ status: 'cancelled' });
        expect((await request(slashPath, 'POST', input)).body).toMatchObject({ admitted: false, status: 'cancelled' });
        expect(fs.readFileSync(file)).toEqual(before);
    });

    test('deletes resolved senders through the actual Helper and never replays the cancel alias', async () => {
        const session = { handle: 'slash-owner', directories, settings: {}, extensionSettings: {}, userName: 'Reader', characterAvatar: '' };
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria', description: '' } });
        await saveCharacter(session, { characterId: 'Other card', card: { name: 'Other speaker', description: '' } });
        createChat(session, 'Aria', 'delete-sender', 'Hello', 'Aria');
        const file = resolveChatPath(session, 'Aria', 'delete-sender');
        const initial = [{ chat_metadata: { opaque: true } }, { name: 'Aria', mes: 'Retained until HTTP', opaque: { keep: true } }, { name: 'Other speaker', is_system: true, mes: 'Deleted by source export' }];
        writeChat(file, initial);
        const configuration = settings();
        configuration.extension_settings.tavern_helper.script.scripts = [{ ...script, content: "await triggerSlash('/delname \\\"Other card.png\\\"'); console.info('remaining:' + getChatMessages('0-99').map(row => row.name).join(','));" }];
        writeSettings(directories, configuration);
        const { instanceId } = await activate({ characterId: 'Aria', chatId: 'delete-sender' });
        const rows = () => fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
        await eventually(() => request(`/tavern-helper/runtime/scripts/${encodeURIComponent(scriptKey)}/logs`), value => value.body.logs?.some(item => item.message === 'remaining:Aria'));
        expect(rows()).toEqual(initial.slice(0, 2));
        const input = { instanceId, commandId: 'delete-sender-once', command: '/cancel Aria' };
        expect((await request(slashPath, 'POST', input)).body.admitted).toBe(true);
        expect(await settled(instanceId, input.commandId)).toMatchObject({ status: 'done', result: { pipe: '' } });
        expect(rows()).toEqual([initial[0]]);
        writeChat(file, initial);
        const newer = fs.readFileSync(file);
        expect((await request(slashPath, 'POST', input)).body).toMatchObject({ admitted: false, status: 'done', result: { pipe: '' } });
        expect(fs.readFileSync(file)).toEqual(newer);
    });

    test('cancels before sender deletion and never replays a later mutation', async () => {
        const session = { handle: 'slash-owner', directories, settings: {}, extensionSettings: {}, userName: 'Reader', characterAvatar: '' };
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria', description: '' } });
        createChat(session, 'Aria', 'cancel-sender-deletion', 'Preserve this reply', 'Aria');
        const file = resolveChatPath(session, 'Aria', 'cancel-sender-deletion');
        const before = fs.readFileSync(file);
        const { instanceId } = await activate({ characterId: 'Aria', chatId: 'cancel-sender-deletion' });
        const input = { instanceId, commandId: 'cancel-sender-deletion', command: '/setglobalvar key=deletionStarted yes | /delay 5000 | /delname Aria' };
        expect((await request(slashPath, 'POST', input)).body.admitted).toBe(true);
        await eventually(() => request('/macro-variables/global'), response => response.body.variables.deletionStarted === 'yes');
        expect((await request(`${slashPath}/${input.commandId}/cancel`, 'POST', { instanceId })).status).toBe(200);
        expect(await settled(instanceId, input.commandId)).toMatchObject({ status: 'cancelled' });
        expect((await request(slashPath, 'POST', input)).body).toMatchObject({ admitted: false, status: 'cancelled' });
        expect(fs.readFileSync(file)).toEqual(before);
    });

    test('/tokens runs through actual Helper exports and duplicate HTTP observation retains the admitted model count', async () => {
        const configuration = settings(); configuration.oai_settings.openai_model = 'gpt-4';
        configuration.extension_settings.tavern_helper.script.scripts = [{ ...script, content: `console.info('tokens-helper:' + await triggerSlash('/tokens Hello world'));` }];
        writeSettings(directories, configuration);
        const { instanceId } = await activate();
        const logsPath = `/tavern-helper/runtime/scripts/${encodeURIComponent(scriptKey)}/logs`;
        await eventually(() => request(logsPath), value => value.body.logs?.some(item => item.message === 'tokens-helper:8'), 1000);
        const input = { instanceId, commandId: 'count-tokens-once', command: '/tokens Hello world' };
        expect((await request(slashPath, 'POST', input)).body.admitted).toBe(true);
        expect(await settled(instanceId, input.commandId)).toMatchObject({ status: 'done', result: { pipe: '8' } });
        const current = readSettings(directories); current.oai_settings.openai_model = 'gpt-3.5-turbo-0301'; writeSettings(directories, current);
        expect((await request(slashPath, 'POST', input)).body).toMatchObject({ admitted: false, status: 'done', result: { pipe: '8' } });
        const next = { ...input, commandId: 'count-tokens-new-model' };
        expect((await request(slashPath, 'POST', next)).body.admitted).toBe(true);
        expect(await settled(instanceId, next.commandId)).toMatchObject({ status: 'done', result: { pipe: '18' } });
        expect(readSettings(directories).future).toEqual({ keep: true });
    }, 15000);
    test('/trimtokens runs through actual Helper exports and duplicate HTTP IDs retain the admitted model result', async () => {
        const configuration = settings(); configuration.oai_settings.openai_model = 'gpt-4';
        configuration.extension_settings.tavern_helper.script.scripts = [{ ...script, content: `console.info('trim-helper:' + JSON.stringify([await triggerSlash('/trimtokens limit=1 Hello world'), await triggerSlash('/trimtokens limit=1 direction=start Hello world')]));` }];
        writeSettings(directories, configuration);
        const { instanceId } = await activate();
        const logsPath = `/tavern-helper/runtime/scripts/${encodeURIComponent(scriptKey)}/logs`;
        await eventually(() => request(logsPath), value => value.body.logs?.some(item => item.message === 'trim-helper:[" world","Hello"]'), 1000);
        const input = { instanceId, commandId: 'trim-tokens-once', command: '/parser-flag STRICT_ESCAPING on | /trimtokens limit=6 "<|endoftext|>abcdef"' };
        expect((await request(slashPath, 'POST', input)).body.admitted).toBe(true);
        expect(await settled(instanceId, input.commandId)).toMatchObject({ status: 'done', result: { pipe: '<|endoftext|>abcdef' } });
        const current = readSettings(directories); current.oai_settings.openai_model = 'gpt-3.5-turbo-0301'; writeSettings(directories, current);
        expect((await request(slashPath, 'POST', input)).body).toMatchObject({ admitted: false, status: 'done', result: { pipe: '<|endoftext|>abcdef' } });
        const next = { ...input, commandId: 'trim-tokens-new-model' };
        expect((await request(slashPath, 'POST', next)).body.admitted).toBe(true);
        expect(await settled(instanceId, next.commandId)).toMatchObject({ status: 'done', result: { pipe: '<|endoftext|' } });
        expect(readSettings(directories).future).toEqual({ keep: true });
    }, 15000);
    test('char-create runs through real Helper exports and duplicate HTTP IDs only observe the original creation', async () => {
        const session = { handle: 'slash-owner', directories, settings: {}, extensionSettings: {}, userName: 'Reader', characterAvatar: '' };
        const configuration = settings();
        configuration.extension_settings.tavern_helper.script.scripts = [{ ...script, content: `console.info('create-helper:' + await triggerSlash('/char-create name=Created select=false description=Helper'));` }];
        writeSettings(directories, configuration);
        const { instanceId } = await activate();
        const logsPath = `/tavern-helper/runtime/scripts/${encodeURIComponent(scriptKey)}/logs`;
        await eventually(() => request(logsPath), value => value.body.logs?.some(item => item.message === 'create-helper:Created.png'));
        expect((await readCharacter(session, 'Created')).data.description).toBe('Helper');
        const input = { instanceId, commandId: 'create-character-once', command: '/char-create name=Created select=false description=HTTP' };
        expect((await request(slashPath, 'POST', input)).body.admitted).toBe(true);
        expect(await settled(instanceId, input.commandId)).toMatchObject({ status: 'done', result: { pipe: 'Created1.png' } });
        const created = await readCharacter(session, 'Created1');
        expect(created.data.description).toBe('HTTP');
        await saveCharacter(session, { characterId: created.id, card: { name: 'Newer', description: 'Keep later edit' }, create: false, expectedRevision: created.revision });
        const newer = fs.readFileSync(path.join(directories.characters, 'Created1.png'));
        expect((await request(slashPath, 'POST', input)).body).toMatchObject({ admitted: false, status: 'done', result: { pipe: 'Created1.png' } });
        expect(fs.readdirSync(directories.characters).sort()).toEqual(['Created.png', 'Created1.png']);
        expect(fs.readFileSync(path.join(directories.characters, 'Created1.png'))).toEqual(newer);
        expect(readSettings(directories).future).toEqual({ keep: true });
    });

    test('char-update persists source Helper fields before its event and duplicate HTTP IDs never replay', async () => {
        const session = { handle: 'slash-owner', directories, settings: {}, extensionSettings: {}, userName: 'Reader', characterAvatar: '' };
        await saveCharacter(session, { characterId: 'Aria', card: { spec: 'chara_card_v3', spec_version: '3.0', data: { name: 'Aria', description: 'Before', extensions: { keep: true } }, opaque: 'Keep schema' } });
        createChat(session, 'Aria', 'update-card', 'Keep greeting', 'Aria');
        const transcript = fs.readFileSync(resolveChatPath(session, 'Aria', 'update-card'));
        const configuration = settings();
        configuration.extension_settings.tavern_helper.script.scripts = [{ ...script, content: `
            eventOn('character_edited', async event => {
                const persisted = await getCharacter('current');
                console.info('card-event:' + event.detail.id + ':' + event.detail.character.description + ':' + persisted.description);
            });
            console.info('card-update:' + await triggerSlash('/char-update description="Helper update" tags="native, source" favorite=true'));
            console.info('card-read:' + await triggerSlashWithResult('/char-get field=description'));
        ` }];
        writeSettings(directories, configuration);
        const { instanceId } = await activate({ characterId: 'Aria', chatId: 'update-card' });
        const logsPath = `/tavern-helper/runtime/scripts/${encodeURIComponent(scriptKey)}/logs`;
        const logs = await eventually(() => request(logsPath), value => value.body.logs?.some(item => item.message === 'card-read:Helper update'));
        expect(logs.body.logs.map(entry => entry.message)).toEqual(expect.arrayContaining(['card-event:0:Helper update:Helper update', 'card-update:Aria.png']));
        expect((await readCharacter(session, 'Aria')).raw).toMatchObject({ spec: 'chara_card_v3', spec_version: '3.0', opaque: 'Keep schema', data: { description: 'Helper update', tags: ['native', 'source'], extensions: { fav: true, keep: true } } });
        const input = { instanceId, commandId: 'update-character-once', command: '/char-update description="HTTP update" talkativeness=0.2 depthPrompt=Injected depthPromptDepth=2 depthPromptRole=user' };
        expect((await request(slashPath, 'POST', input)).body.admitted).toBe(true);
        expect(await settled(instanceId, input.commandId)).toMatchObject({ status: 'done', result: { pipe: 'Aria.png' } });
        const current = await readCharacter(session, 'Aria');
        expect(current.data).toMatchObject({ description: 'HTTP update', extensions: { talkativeness: 0.2, depth_prompt: { prompt: 'Injected', depth: 2, role: 'user' }, keep: true } });
        const after = structuredClone(current.raw); after.data.description = 'External edit';
        await saveCharacter(session, { characterId: 'Aria', card: after, create: false, expectedRevision: current.revision });
        const newer = fs.readFileSync(path.join(directories.characters, 'Aria.png'));
        expect((await request(slashPath, 'POST', input)).body).toMatchObject({ admitted: false, status: 'done', result: { pipe: 'Aria.png' } });
        expect(fs.readFileSync(path.join(directories.characters, 'Aria.png')).equals(newer)).toBe(true);
        const observed = await request(logsPath);
        expect(observed.body.logs.map(entry => entry.message).filter(message => message.startsWith('card-event:'))).toEqual(['card-event:0:Helper update:Helper update', 'card-event:0:HTTP update:HTTP update']);
        expect(fs.readFileSync(resolveChatPath(session, 'Aria', 'update-card'))).toEqual(transcript);
        expect(readSettings(directories).future).toEqual({ keep: true });
    });

    test('char-duplicate and dupe emit source events for real Helper copies and observe duplicate HTTP IDs without replay', async () => {
        const session = { handle: 'slash-owner', directories, settings: {}, extensionSettings: {}, userName: 'Reader', characterAvatar: '' };
        await saveCharacter(session, { characterId: 'Aria', card: { spec: 'chara_card_v3', spec_version: '3.0', data: { name: 'Aria', description: 'Original', extensions: { opaque: true } } } });
        const bytes = fs.readFileSync(path.join(directories.characters, 'Aria.png'));
        createChat(session, 'Aria', 'duplicate-card', 'Keep greeting', 'Aria');
        const transcript = fs.readFileSync(resolveChatPath(session, 'Aria', 'duplicate-card'));
        const configuration = settings();
        configuration.extension_settings.tavern_helper.script.scripts = [{ ...script, content: `
            eventOn('character_duplicated', async event => {
                const copy = await getCharacter(event.newAvatar);
                console.info('duplicate-event:' + event.oldAvatar + ':' + event.newAvatar + ':' + copy.description);
            });
            console.info('duplicate-helper:' + await triggerSlash('/dupe'));
        ` }];
        writeSettings(directories, configuration);
        const { instanceId } = await activate({ characterId: 'Aria', chatId: 'duplicate-card' });
        const logsPath = `/tavern-helper/runtime/scripts/${encodeURIComponent(scriptKey)}/logs`;
        await eventually(() => request(logsPath), value => value.body.logs?.some(item => item.message === 'duplicate-helper:Aria_1.png'));
        expect(fs.readFileSync(path.join(directories.characters, 'Aria_1.png')).equals(bytes)).toBe(true);
        const input = { instanceId, commandId: 'duplicate-character-once', command: '/char-duplicate char=Aria_1.png' };
        expect((await request(slashPath, 'POST', input)).body.admitted).toBe(true);
        expect(await settled(instanceId, input.commandId)).toMatchObject({ status: 'done', result: { pipe: 'Aria_2.png' } });
        expect(fs.readFileSync(path.join(directories.characters, 'Aria_2.png')).equals(bytes)).toBe(true);
        const copy = await readCharacter(session, 'Aria_2');
        await saveCharacter(session, { characterId: copy.id, card: { name: 'Newer copy' }, create: false, expectedRevision: copy.revision });
        const newer = fs.readFileSync(path.join(directories.characters, 'Aria_2.png'));
        expect((await request(slashPath, 'POST', input)).body).toMatchObject({ admitted: false, status: 'done', result: { pipe: 'Aria_2.png' } });
        expect(fs.readFileSync(path.join(directories.characters, 'Aria_2.png')).equals(newer)).toBe(true);
        expect(fs.readdirSync(directories.characters).sort()).toEqual(['Aria.png', 'Aria_1.png', 'Aria_2.png']);
        const observed = await request(logsPath);
        expect(observed.body.logs.map(entry => entry.message).filter(message => message.startsWith('duplicate-event:'))).toEqual(['duplicate-event:Aria.png:Aria_1.png:Original', 'duplicate-event:Aria_1.png:Aria_2.png:Original']);
        expect(fs.readFileSync(resolveChatPath(session, 'Aria', 'duplicate-card'))).toEqual(transcript);
        expect(readSettings(directories).future).toEqual({ keep: true });
    });

    test('char-delete emits committed source events through real Helper exports and repeated HTTP IDs never delete a recreated card', async () => {
        const session = { handle: 'slash-owner', directories, settings: {}, extensionSettings: {}, userName: 'Reader', characterAvatar: '' };
        for (const id of ['Aria', 'Other', 'Target']) await saveCharacter(session, { characterId: id, card: { name: id, description: 'Original ' + id } });
        createChat(session, 'Aria', 'active-chat', 'Active greeting', 'Aria');
        createChat(session, 'Other', 'keep-chat', 'Keep greeting', 'Other');
        createChat(session, 'Target', 'deleted-chat', 'Deleted greeting', 'Target');
        const transcript = fs.readFileSync(resolveChatPath(session, 'Other', 'keep-chat'));
        const configuration = settings();
        configuration.tag_map = { 'Aria.png': ['Keep'], 'Other.png': ['B'], 'Target.png': ['C'] };
        configuration.extension_settings.tavern_helper.script.scripts = [{ ...script, content: `
            eventOn('chat_deleted', name => console.info('delete-chat:' + name));
            eventOn('characterDeleted', event => console.info('delete-character:' + event.id + ':' + event.character.avatar + ':' + event.character.description));
            eventOn('delete-current-probe', async () => console.info('delete-helper:' + await triggerSlash('/char-delete char=Other.png silent=true')));
        ` }];
        writeSettings(directories, configuration);
        const { instanceId } = await activate({ characterId: 'Aria', chatId: 'active-chat' });
        const logsPath = `/tavern-helper/runtime/scripts/${encodeURIComponent(scriptKey)}/logs`;
        expect((await request('/tavern-helper/runtime/events', 'POST', { event: 'delete-current-probe' })).status).toBe(200);
        await eventually(() => request(logsPath), value => value.body.logs?.some(item => item.message === 'delete-helper:true'));
        expect(fs.existsSync(path.join(directories.characters, 'Other.png'))).toBe(false);
        expect(fs.readFileSync(resolveChatPath(session, 'Other', 'keep-chat'))).toEqual(transcript);
        const rendered = await request('/chats/active-chat/render', 'POST', { characterId: 'Aria' });
        expect(rendered.status).toBe(200);
        const surfacePath = '/tavern-helper/display/surface';
        const view = { epoch: randomUUID(), revision: rendered.body.revision, headerPresent: rendered.body.headerPresent, nodes: [] };
        const connected = await request(surfacePath, 'POST', { selection: { kind: 'character', id: 'Aria', chatId: 'active-chat' }, view });
        expect(connected.status).toBe(200);
        const surface = { surfaceId: connected.body.surfaceId, view };
        const declined = { instanceId, commandId: 'delete-character-declined', command: '/char-delete char=Target.png' };
        expect((await request(slashPath, 'POST', declined)).body.admitted).toBe(true);
        const cancelledDialog = await eventually(() => request(surfacePath + '/poll', 'POST', surface), value => value.body.commands?.[0]?.action === 'showDialog');
        expect((await request(surfacePath + '/ack', 'POST', { ...surface, commandId: cancelledDialog.body.commands[0].id, ok: true, result: { closed: true, choice: 0 } })).status).toBe(200);
        expect(await settled(instanceId, declined.commandId)).toMatchObject({ status: 'done', result: { pipe: 'false' } });
        expect(fs.existsSync(path.join(directories.characters, 'Target.png'))).toBe(true);
        const input = { instanceId, commandId: 'delete-character-once', command: '/char-delete char=Target.png deleteChats=true' };
        expect((await request(slashPath, 'POST', input)).body.admitted).toBe(true);
        const confirmation = await eventually(() => request(surfacePath + '/poll', 'POST', surface), value => value.body.commands?.[0]?.action === 'showDialog');
        expect((await request(slashPath, 'POST', input)).body.admitted).toBe(false);
        expect((await request(surfacePath + '/poll', 'POST', { ...surface, dialogCommandId: confirmation.body.commands[0].id })).body.commands).toEqual([]);
        const ack = { ...surface, commandId: confirmation.body.commands[0].id, ok: true, result: { closed: true, choice: 1 } };
        expect((await request(surfacePath + '/ack', 'POST', ack)).status).toBe(200);
        expect(await settled(instanceId, input.commandId)).toMatchObject({ status: 'done', result: { pipe: 'true' } });
        expect(fs.existsSync(path.join(directories.characters, 'Target.png'))).toBe(false);
        expect(fs.existsSync(resolveChatPath(session, 'Target', 'deleted-chat'))).toBe(false);
        const observed = (await request(logsPath)).body.logs.map(entry => entry.message).filter(message => message.startsWith('delete-'));
        expect(observed).toEqual(['delete-character:1:Other.png:Original Other', 'delete-helper:true', 'delete-chat:deleted-chat', 'delete-character:1:Target.png:Original Target']);
        await saveCharacter(session, { characterId: 'Target', card: { name: 'Recreated', description: 'Do not replay deletion' } });
        createChat(session, 'Target', 'deleted-chat', 'Recreated greeting', 'Recreated');
        const recreated = fs.readFileSync(path.join(directories.characters, 'Target.png'));
        expect((await request(slashPath, 'POST', input)).body).toMatchObject({ admitted: false, status: 'done', result: { pipe: 'true' } });
        expect((await request(slashPath, 'POST', { ...input, command: '/char-delete char=Target.png silent=true' })).status).toBe(409);
        expect(fs.readFileSync(path.join(directories.characters, 'Target.png'))).toEqual(recreated);
        expect(fs.existsSync(resolveChatPath(session, 'Target', 'deleted-chat'))).toBe(true);
        expect((await request(surfacePath + '/ack', 'POST', ack)).status).toBe(200);
        expect((await request(surfacePath + '/poll', 'POST', surface)).body.commands).toEqual([]);
        expect((await request(logsPath)).body.logs.map(entry => entry.message).filter(message => message.startsWith('delete-'))).toEqual(observed);
        expect(readSettings(directories).tag_map).toEqual({ 'Aria.png': ['Keep'] });
        expect(readSettings(directories).future).toEqual({ keep: true });
    });
    test('char-delete current completes its admitted HTTP command and duplicates remain observable after the selected card is gone', async () => {
        const session = { handle: 'slash-owner', directories, settings: {}, extensionSettings: {}, userName: 'Reader', characterAvatar: '' };
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria' } });
        createChat(session, 'Aria', 'current-delete', 'Retained', 'Aria');
        const { instanceId } = await activate({ characterId: 'Aria', chatId: 'current-delete' });
        const input = { instanceId, commandId: 'delete-current-once', command: '/char-delete silent=true' };
        expect((await request(slashPath, 'POST', input)).body.admitted).toBe(true);
        expect(await settled(instanceId, input.commandId)).toMatchObject({ status: 'done', result: { pipe: 'true' } });
        expect(fs.existsSync(path.join(directories.characters, 'Aria.png'))).toBe(false);
        expect(fs.existsSync(resolveChatPath(session, 'Aria', 'current-delete'))).toBe(true);
        expect((await request(slashPath, 'POST', input)).body).toMatchObject({ admitted: false, status: 'done', result: { pipe: 'true' } });
    });


    test('executes native character reads and message-role writes once through HTTP admission', async () => {
        const session = { handle: 'slash-owner', directories, settings: {}, extensionSettings: {}, userName: 'Reader', characterAvatar: '' };
        await saveCharacter(session, { characterId: 'Aria', card: { spec: 'chara_card_v2', spec_version: '2.0', data: {
            name: 'Aria', description: 'HTTP-native description', personality: 'Patient', extensions: { fav: true },
        } } });
        createChat(session, 'Aria', 'native-role', 'Hello', 'Aria');
        const file = resolveChatPath(session, 'Aria', 'native-role');
        const rows = [{ chat_metadata: { opaque: true } }, { name: 'Aria', is_user: false, mes: 'Answer' }];
        writeChat(file, rows);
        const configuration = settings();
        configuration.extension_settings.tavern_helper.script.scripts = [{ ...script, content: `
            eventOn('message_edited', index => console.info('role-edited:' + index + ':' + getChatMessages(index)[0].role));
            eventOn('message_updated', index => console.info('role-updated:' + index + ':' + getChatMessages(index)[0].role));
            console.info('avatar-key:' + await triggerSlash('/char-get field=avatar'));
            console.info('favorite:' + await triggerSlash('/char-get field=fav'));
            console.info('chat-id:' + await triggerSlash('/char-get field=chat'));
            console.info('closure-text:' + await triggerSlash('/upper {: /incglobalvar must-not-run :} | /pass continued'));
            const local = await triggerSlash('/setvar key=nullable [null] | /getvar index=0 nullable');
            const global = await triggerSlashWithResult('/setglobalvar key=nullable [null] | /getglobalvar index=0 nullable');
            console.info('null-index:' + local + ':' + global);
            const localPadding = await triggerSlash('/setvar key=padding ["  "] | /getvar index=0 padding');
            const globalPadding = await triggerSlashWithResult('/setglobalvar key=padding {"item":"  "} | /getglobalvar index=item padding');
            console.info('padding:' + JSON.stringify({ local: localPadding, global: globalPadding }));
        ` }];
        writeSettings(directories, configuration);
        const { instanceId } = await activate({ characterId: 'Aria', chatId: 'native-role' });
        const probes = await eventually(() => request(`/tavern-helper/runtime/scripts/${encodeURIComponent(scriptKey)}/logs`), value => value.body.logs?.some(entry => entry.message === 'padding:' + JSON.stringify({ local: '  ', global: '  ' })));
        expect(probes.body.logs.some(entry => entry.message === 'avatar-key:Aria.png')).toBe(true);
        expect(probes.body.logs.some(entry => entry.message === 'null-index:null:null')).toBe(true);
        expect(probes.body.logs.some(entry => entry.message === 'favorite:true')).toBe(true);
        expect(probes.body.logs.some(entry => entry.message === 'chat-id:native-role')).toBe(true);
        expect(probes.body.logs.some(entry => entry.message === 'closure-text:continued')).toBe(true);
        const favorite = { instanceId, commandId: 'favorite-read', command: '/char-get return=object field=fav' };
        expect((await request(slashPath, 'POST', favorite)).body.admitted).toBe(true);
        expect((await settled(instanceId, favorite.commandId)).result.pipe).toBe('true');
        const liveChat = { instanceId, commandId: 'selected-chat-read', command: '/char-get return=object field=chat' };
        expect((await request(slashPath, 'POST', liveChat)).body.admitted).toBe(true);
        expect((await settled(instanceId, liveChat.commandId)).result.pipe).toBe('"native-role"');
        const formatting = { instanceId, commandId: 'prompt-processing-once', command: '/ppp " SINGLE " | /ppp' };
        expect((await request(slashPath, 'POST', formatting)).body.admitted).toBe(true);
        expect((await settled(instanceId, formatting.commandId)).result.pipe).toBe('single');
        const later = readSettings(directories); later.oai_settings.custom_prompt_post_processing = 'merge'; writeSettings(directories, later);
        expect((await request(slashPath, 'POST', formatting)).body).toMatchObject({ admitted: false, status: 'done', result: { pipe: 'single' } });
        expect(readSettings(directories).oai_settings.custom_prompt_post_processing).toBe('merge');
        const read = { instanceId, commandId: 'character-read', command: '/char-get field=description' };
        expect((await request(slashPath, 'POST', read)).body.admitted).toBe(true);
        expect((await settled(instanceId, read.commandId)).result.pipe).toBe('HTTP-native description');
        const change = { instanceId, commandId: 'message-role-once', command: '/message-role at=0 user' };
        expect((await request(slashPath, 'POST', change)).body.admitted).toBe(true);
        expect((await settled(instanceId, change.commandId)).result.pipe).toBe('user');
        const expectedEvents = ['role-edited:0:user', 'role-updated:0:user'];
        const observed = await eventually(() => request(`/tavern-helper/runtime/scripts/${encodeURIComponent(scriptKey)}/logs`), value => expectedEvents.every(message => value.body.logs?.some(item => item.message === message)));
        expect(observed.body.logs.map(item => item.message).filter(message => message.startsWith('role-'))).toEqual(expectedEvents);
        rows[1].is_user = false;
        writeChat(file, rows);
        expect((await request(slashPath, 'POST', change)).body).toMatchObject({ admitted: false, status: 'done', result: { pipe: 'user' } });
        expect(JSON.parse(fs.readFileSync(file, 'utf8').split('\n')[1])).toMatchObject({ is_user: false, mes: 'Answer' });
        const afterDuplicate = await request(`/tavern-helper/runtime/scripts/${encodeURIComponent(scriptKey)}/logs`);
        expect(afterDuplicate.body.logs.map(item => item.message).filter(message => message.startsWith('role-'))).toEqual(expectedEvents);
        const comment = { ...change, commandId: 'comment-source', command: '/comment Annotation' };
        expect((await request(slashPath, 'POST', comment)).body.admitted).toBe(true);
        expect((await settled(instanceId, comment.commandId)).result.pipe).toBe('');
        const normalize = { ...change, commandId: 'normalize-comment', command: '/message-role at=1 assistant' };
        expect((await request(slashPath, 'POST', normalize)).body.admitted).toBe(true);
        expect((await settled(instanceId, normalize.commandId)).result.pipe).toBe('assistant');
        const normalized = JSON.parse(fs.readFileSync(file, 'utf8').trim().split('\n')[2]);
        expect(normalized.extra).not.toHaveProperty('type');
        const allEvents = [...expectedEvents, 'role-edited:1:assistant', 'role-updated:1:assistant'];
        const notifications = await eventually(() => request(`/tavern-helper/runtime/scripts/${encodeURIComponent(scriptKey)}/logs`), value => value.body.logs?.filter(entry => entry.message.startsWith('role-')).length === allEvents.length);
        expect(notifications.body.logs.map(entry => entry.message).filter(message => message.startsWith('role-'))).toEqual(allEvents);
        normalized.extra.type = 'comment';
        const restored = fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
        restored[2] = normalized;
        writeChat(file, restored);
        const restoredBytes = fs.readFileSync(file);
        expect((await request(slashPath, 'POST', normalize)).body).toMatchObject({ admitted: false, status: 'done', result: { pipe: 'assistant' } });
        expect(fs.readFileSync(file)).toEqual(restoredBytes);
        const duplicateLogs = await request(`/tavern-helper/runtime/scripts/${encodeURIComponent(scriptKey)}/logs`);
        expect(duplicateLogs.body.logs.map(entry => entry.message).filter(message => message.startsWith('role-'))).toEqual(allEvents);
    });

    test('expands source macros and variable-derived ranges before reading native messages', async () => {
        const session = { handle: 'slash-owner', directories, settings: {}, extensionSettings: {}, userName: 'Reader', characterAvatar: '' };
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria', description: '' } });
        createChat(session, 'Aria', 'native-ranges', 'First', 'Aria');
        const file = resolveChatPath(session, 'Aria', 'native-ranges');
        writeChat(file, [
            { chat_metadata: { opaque: true } },
            { name: 'Aria', is_user: false, mes: 'First' },
            { name: 'Aria', is_user: false, mes: 'Second' },
            { name: 'Aria', is_user: false, mes: 'Third' },
        ]);
        const configuration = settings();
        configuration.extension_settings.tavern_helper.script.scripts = [{ ...script, content: `
            insertOrAssignVariables({ range: '1-2' }, { type: 'chat' });
            console.info('range-last:' + getChatMessages('{{lastMessageId}}')[0].message);
            console.info('range-variable:' + getChatMessages('{{getvar::range}}').map(row => row.message).join(','));
            console.info('range-negative:' + getChatMessages('-2--1').map(row => row.message).join(','));
            console.info('range-invalid:' + getChatMessages('not-a-range').length + ':' + getChatMessages('99')[0].message);
        ` }];
        writeSettings(directories, configuration);
        await activate({ characterId: 'Aria', chatId: 'native-ranges' });
        const expected = ['range-last:Third', 'range-variable:Second,Third', 'range-negative:Second,Third', 'range-invalid:0:Third'];
        const logs = await eventually(() => request(`/tavern-helper/runtime/scripts/${encodeURIComponent(scriptKey)}/logs`), value => expected.every(message => value.body.logs?.some(item => item.message === message)));
        expect(logs.body.logs.map(item => item.message).filter(message => message.startsWith('range-'))).toEqual(expected);
        expect(JSON.parse(fs.readFileSync(file, 'utf8').split('\n')[0])).toEqual({ chat_metadata: { opaque: true, variables: { range: '1-2' } } });
    });
    test('finds source-tagged characters through Helper and observes the original query on duplicate admission', async () => {
        const session = { handle: 'slash-owner', directories, settings: {}, extensionSettings: {}, userName: 'Reader', characterAvatar: '' };
        await saveCharacter(session, { characterId: 'A', card: { name: 'Écho', description: '' } });
        await saveCharacter(session, { characterId: 'B', card: { name: 'Écho', description: '' } });
        const initial = settings();
        initial.tags = [{ id: 'friend', name: 'Friend' }];
        initial.tag_map = { 'A.png': ['friend'] };
        initial.extension_settings.tavern_helper.script.scripts = [{ ...script, content: "console.info(await triggerSlash('/findchar tag=Friend echo'));" }];
        writeSettings(directories, initial);
        const { instanceId } = await activate({ characterId: 'B' });
        await eventually(() => request(`/tavern-helper/runtime/scripts/${encodeURIComponent(scriptKey)}/logs`), value => value.body.logs?.some(item => item.message === 'A.png'));
        const input = { instanceId, commandId: 'find-character-once', command: '/char-find tag=Friend echo' };
        expect((await request(slashPath, 'POST', input)).body.admitted).toBe(true);
        expect((await settled(instanceId, input.commandId)).result.pipe).toBe('A.png');
        fs.unlinkSync(path.join(directories.characters, 'A.png'));
        expect((await request(slashPath, 'POST', input)).body).toMatchObject({ admitted: false, status: 'done', result: { pipe: 'A.png' } });
        const fresh = { ...input, commandId: 'find-character-fresh' };
        expect((await request(slashPath, 'POST', fresh)).body.admitted).toBe(true);
        expect((await settled(instanceId, fresh.commandId)).result.pipe).toBe('');
    });
    test('renames a sender and avatar once through the real HTTP runtime without replaying a duplicate command', async () => {
        const session = { handle: 'slash-owner', directories, settings: {}, extensionSettings: {}, userName: 'Reader', characterAvatar: '' };
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria', description: '' } });
        await saveCharacter(session, { characterId: 'Other card', card: { name: 'Other speaker', description: '' } });
        createChat(session, 'Aria', 'sender', 'Hello', 'Aria');
        const file = resolveChatPath(session, 'Aria', 'sender');
        const rows = [{ chat_metadata: { opaque: true } }, { name: 'Aria', is_user: false, mes: 'Answer', extra: { keep: true } }];
        writeChat(file, rows);
        const { instanceId } = await activate({ characterId: 'Aria', chatId: 'sender' });
        const change = { instanceId, commandId: 'message-name-once', command: '/message-name "Other card"' };
        expect((await request(slashPath, 'POST', change)).body.admitted).toBe(true);
        expect((await settled(instanceId, change.commandId)).result.pipe).toBe('Other speaker');
        expect(fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse)).toEqual([
            rows[0], { ...rows[1], name: 'Other speaker', force_avatar: '/thumbnail?type=avatar&file=Other%20card.png', original_avatar: 'Other card.png' },
        ]);
        rows[1].name = 'Newer sender';
        writeChat(file, rows);
        const newer = fs.readFileSync(file);
        expect((await request(slashPath, 'POST', change)).body).toMatchObject({ admitted: false, status: 'done', result: { pipe: 'Other speaker' } });
        expect(fs.readFileSync(file)).toEqual(newer);
    });
    test('resolves group senders through real Helper Slash exports and never repeats a manual group send', async () => {
        const session = { handle: 'slash-owner', directories, settings: {}, extensionSettings: {}, userName: 'Reader', characterAvatar: '' };
        for (const characterId of ['A', 'Zed']) await saveCharacter(session, { characterId, card: { name: 'Écho' } });
        fs.writeFileSync(path.join(directories.groups, 'Zed.json'), JSON.stringify({ id: 'Zed', name: 'Group', members: ['Zed.png', 'A.png'], chats: ['sender'], chat_id: 'sender' }));
        const file = path.join(directories.groupChats, 'sender.jsonl');
        const row = { name: 'Before', is_user: false, mes: 'Answer', extra: { retained: true } };
        writeChat(file, [{ chat_metadata: { opaque: true } }, row]);
        const initial = settings();
        initial.extension_settings.tavern_helper.script.scripts = [{ ...script, content: "console.info('group-sender:' + await triggerSlash('/message-name echo'));" }];
        writeSettings(directories, initial);
        const { instanceId } = await activate({ groupId: 'Zed', chatId: 'sender' });
        await eventually(() => request(`/tavern-helper/runtime/scripts/${encodeURIComponent(scriptKey)}/logs`), value => value.body.logs?.some(item => item.message === 'group-sender:Écho'));
        expect(fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse)[1]).toEqual({ ...row, name: 'Écho', force_avatar: '/thumbnail?type=avatar&file=Zed.png', original_avatar: 'Zed.png' });
        const input = { instanceId, commandId: 'group-sendas-once', command: '/sendas name=echo return=object New answer' };
        expect((await request(slashPath, 'POST', input)).body.admitted).toBe(true);
        const terminal = await settled(instanceId, input.commandId);
        expect(terminal.status).toBe('done');
        const sent = JSON.parse(terminal.result.pipe);
        expect(sent).toMatchObject({ name: 'Écho', mes: 'New answer', force_avatar: '/thumbnail?type=avatar&file=Zed.png', original_avatar: 'Zed.png' });
        expect(fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse).at(-1)).toEqual(sent);
        const before = fs.readFileSync(file);
        expect((await request(slashPath, 'POST', input)).body).toMatchObject({ admitted: false, status: 'done', result: terminal.result });
        expect(fs.readFileSync(file)).toEqual(before);
    });
    test('hides through the real Helper export and never replays a completed visibility command', async () => {
        const session = { handle: 'slash-owner', directories, settings: {}, extensionSettings: {}, userName: 'Reader', characterAvatar: '' };
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria', description: '' } });
        createChat(session, 'Aria', 'visibility', 'Hello', 'Aria');
        const file = resolveChatPath(session, 'Aria', 'visibility');
        const rows = [{ chat_metadata: { opaque: true } }, { name: 'Aria', is_user: false, mes: 'Answer', extra: { keep: true } }];
        writeChat(file, rows);
        const initial = settings();
        initial.extension_settings.tavern_helper.script.scripts = [{ ...script, content: "await triggerSlash('/hide name=Aria 0'); console.info('hidden:' + getChatMessages('0')[0].is_hidden);" }];
        writeSettings(directories, initial);
        const { instanceId } = await activate({ characterId: 'Aria', chatId: 'visibility' });
        await eventually(() => request(`/tavern-helper/runtime/scripts/${encodeURIComponent(scriptKey)}/logs`), value => value.body.logs?.some(item => item.message === 'hidden:true'));
        expect(fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse)).toEqual([rows[0], { ...rows[1], is_system: true }]);
        const input = { instanceId, commandId: 'unhide-once', command: '/unhide name=Aria 0' };
        expect((await request(slashPath, 'POST', input)).body.admitted).toBe(true);
        expect((await settled(instanceId, input.commandId)).result.pipe).toBe('');
        expect(JSON.parse(fs.readFileSync(file, 'utf8').split('\n')[1]).is_system).toBe(false);
        rows[1].is_system = true;
        writeChat(file, rows);
        const newer = fs.readFileSync(file);
        expect((await request(slashPath, 'POST', input)).body).toMatchObject({ admitted: false, status: 'done', result: { pipe: '' } });
        expect(fs.readFileSync(file)).toEqual(newer);
    });
    test('cancels a real awaited command and never executes the later variable mutation', async () => {
        const { instanceId } = await activate();
        const input = { instanceId, commandId: 'cancel', command: '/setglobalvar key=started yes | /delay 5000 | /setglobalvar key=late forbidden' };
        expect((await request(slashPath, 'POST', input)).status).toBe(202);
        await eventually(() => request('/macro-variables/global'), response => response.body.variables.started === 'yes');
        const cancelled = await request(`${slashPath}/cancel/cancel`, 'POST', { instanceId });
        expect(cancelled.status).toBe(200);
        expect(['cancelling', 'cancelled']).toContain(cancelled.body.status);
        const terminal = await settled(instanceId, 'cancel');
        expect(terminal).toMatchObject({ status: 'cancelled', effectsMayBePartial: true });
        expect((await request('/macro-variables/global')).body.variables).toEqual({ started: 'yes' });
        expect((await request(`${slashPath}/cancel/cancel`, 'POST', { instanceId })).body.status).toBe('cancelled');
    });
    test('cancels an off-thread lorebook search while keeping HTTP responsive and later writes absent', async () => {
        const entries = Object.fromEntries(Array.from({ length: 12000 }, (_, uid) => [uid, { uid, content: '', key: [`${'a'.repeat(80)}!`] }]));
        fs.writeFileSync(path.join(directories.worlds, 'Costly.json'), JSON.stringify({ entries }));
        const { instanceId } = await activate();
        const input = { instanceId, commandId: 'cancel-search', command: `/setglobalvar key=started yes | /findentry file=Costly ${'a'.repeat(200000)} | /setglobalvar key=late forbidden` };
        expect((await request(slashPath, 'POST', input)).status).toBe(202);
        await eventually(() => request('/macro-variables/global'), response => response.body.variables.started === 'yes');
        expect((await request(`${slashPath}/${input.commandId}/cancel`, 'POST', { instanceId })).status).toBe(200);
        expect(await settled(instanceId, input.commandId)).toMatchObject({ status: 'cancelled', effectsMayBePartial: true });
        expect((await request('/macro-variables/global')).body.variables).toEqual({ started: 'yes' });
        expect((await request(slashPath, 'POST', input)).body).toMatchObject({ admitted: false, status: 'cancelled' });
        const followup = { instanceId, commandId: 'after-search', command: '/test pattern=/safe/ safe' };
        expect((await request(slashPath, 'POST', followup)).body.admitted).toBe(true);
        expect(await settled(instanceId, followup.commandId, 600)).toMatchObject({ status: 'done', result: { pipe: 'true' } });
    });
    test('selects an actual preset once and observes duplicate IDs without reactivating it', async () => {
        fs.writeFileSync(path.join(directories.openAI_Settings, 'Native selection.json'), JSON.stringify({ temperature: 0.28 }));
        const { instanceId } = await activate();
        const input = { instanceId, commandId: 'preset-once', command: '/preset native selection' };
        expect((await request(slashPath, 'POST', input)).body.admitted).toBe(true);
        expect((await settled(instanceId, input.commandId)).result.pipe).toBe('Native selection');
        expect(readSettings(directories).oai_settings).toMatchObject({ preset_settings_openai: 'Native selection', temp_openai: 0.28, openai_model: 'test' });
        const latest = readSettings(directories);
        latest.oai_settings.temp_openai = 0.67;
        writeSettings(directories, latest);
        expect((await request(slashPath, 'POST', input)).body).toMatchObject({ admitted: false, status: 'done', result: { pipe: 'Native selection' } });
        expect(readSettings(directories).oai_settings.temp_openai).toBe(0.67);
        expect((await request(slashPath, 'POST', { instanceId, commandId: 'preset-read', command: '/preset' })).body.admitted).toBe(true);
        expect((await settled(instanceId, 'preset-read')).result.pipe).toBe('Native selection');
    });

    test.each([false, true])('applies a real global Persona default lock without a loaded chat and never toggles duplicate IDs (characterSelected=%s)', async characterSelected => {
        const initial = readSettings(directories);
        writeSettings(directories, { ...initial, user_avatar: 'reader.png', username: 'Held alias', power_user: {
            ...initial.power_user, personas: { 'reader.png': 'Reader' }, persona_descriptions: { 'reader.png': { description: 'Kept description', vendor: true } },
        } });
        if (characterSelected) await saveCharacter({ handle: 'slash-owner', directories }, { characterId: 'Aria', card: { name: 'Aria' } });
        const catalog = await activate(characterSelected ? { characterId: 'Aria' } : {}), { instanceId } = catalog;
        expect(catalog.commands.find(command => command.name === 'persona-lock').aliases).toEqual(['lock', 'bind']);
        const input = { instanceId, commandId: 'persona-once', command: '/bind type=default on' };
        expect((await request(slashPath, 'POST', input)).body.admitted).toBe(true);
        expect((await settled(instanceId, input.commandId)).result.pipe).toBe('true');
        expect(readSettings(directories).power_user.default_persona).toBe('reader.png');
        expect((await request(slashPath, 'POST', input)).body).toMatchObject({ admitted: false, status: 'done', result: { pipe: 'true' } });
        expect(readSettings(directories).power_user.default_persona).toBe('reader.png');
        expect((await request(slashPath, 'POST', { ...input, commandId: 'persona-toggle' })).body.admitted).toBe(true);
        expect((await settled(instanceId, 'persona-toggle')).result.pipe).toBe('true');
        expect(readSettings(directories).power_user.default_persona).not.toBe('reader.png');
        const held = fs.readFileSync(path.join(directories.root, 'settings.json'));
        const delayed = { instanceId, commandId: 'persona-cancel', command: '/delay 5000 | /lock type=default on' };
        expect((await request(slashPath, 'POST', delayed)).body.admitted).toBe(true);
        expect((await request(`${slashPath}/${delayed.commandId}/cancel`, 'POST', { instanceId })).status).toBe(200);
        expect((await settled(instanceId, delayed.commandId)).status).toBe('cancelled');
        expect(fs.readFileSync(path.join(directories.root, 'settings.json'))).toEqual(held);
        expect(readSettings(directories).oai_settings).toEqual(initial.oai_settings);
        expect(readSettings(directories).username).toBe('Held alias');
    });

    test('replacement fences stale admissions, reads and cancellations without touching the new owner', async () => {
        const first = await activate();
        expect((await request(slashPath, 'POST', { instanceId: first.instanceId, commandId: 'old', command: '/pass old' })).status).toBe(202);
        await settled(first.instanceId, 'old');
        expect((await request(`/tavern-helper/runtime/scripts/${encodeURIComponent(scriptKey)}/reload`, 'POST', {})).status).toBe(200);
        const next = await request(slashPath);
        expect(next.body.instanceId).not.toBe(first.instanceId);
        expect((await request(slashPath, 'POST', { instanceId: first.instanceId, commandId: 'old', command: '/setglobalvar key=stale forbidden' })).status).toBe(409);
        expect((await observe(first.instanceId, 'old')).status).toBe(409);
        expect((await request(`${slashPath}/old/cancel`, 'POST', { instanceId: first.instanceId })).status).toBe(409);
        expect((await request('/macro-variables/global')).body.variables.stale).toBeUndefined();
        expect((await request(slashPath, 'POST', { instanceId: next.body.instanceId, commandId: 'old', command: '/pass explicit new owner' })).status).toBe(202);
        expect((await settled(next.body.instanceId, 'old')).result.pipe).toBe('explicit new owner');
    });
    test('foreign accounts cannot discover or cancel another instance', async () => {
        const { instanceId } = await activate();
        await request(slashPath, 'POST', { instanceId, commandId: 'private', command: '/delay 5000' });
        expect((await request(slashPath, 'GET', undefined, true)).status).toBe(404);
        expect((await request(`${slashPath}/private?instanceId=${instanceId}`, 'GET', undefined, true)).status).toBe(404);
        expect((await request(`${slashPath}/private/cancel`, 'POST', { instanceId }, true)).status).toBe(404);
        expect((await observe(instanceId, 'private')).body.status).toBe('running');
        await request(`${slashPath}/private/cancel`, 'POST', { instanceId });
        expect((await settled(instanceId, 'private')).status).toBe('cancelled');
    });
    test('rejects excess in-flight work before effects while duplicate IDs remain observable', async () => {
        const { instanceId } = await activate();
        const admissions = Array.from({ length: 4 }, (_, index) => ({ instanceId, commandId: `active-${index}`, command: '/delay 5000' }));
        for (const input of admissions) expect((await request(slashPath, 'POST', input)).body.admitted).toBe(true);
        expect((await request(slashPath, 'POST', admissions[0])).body.admitted).toBe(false);
        expect((await request(slashPath, 'POST', { instanceId, commandId: 'excess', command: '/setglobalvar key=excess forbidden' })).status).toBe(409);
        expect((await observe(instanceId, 'excess')).status).toBe(404);
        expect((await request('/macro-variables/global')).body.variables.excess).toBeUndefined();
        for (const input of admissions) await request(`${slashPath}/${input.commandId}/cancel`, 'POST', { instanceId });
        for (const input of admissions) expect((await settled(instanceId, input.commandId)).status).toBe('cancelled');
    });
    test('debug admission pauses before effects and supports resume and single-step without replay', async () => {
        const { instanceId } = await activate();
        const input = { instanceId, commandId: 'debug-step', command: '/setglobalvar key=debug_step first | /setglobalvar key=debug_step second', debug: true };
        const admitted = await request(slashPath, 'POST', input);
        expect(admitted.status).toBe(202);
        expect(admitted.body).toMatchObject({ admitted: true, debug: { status: 'running', frames: [] } });
        const first = await eventually(() => observe(instanceId, input.commandId), value => value.body.debug?.status === 'paused');
        expect(first.body.debug.frames).toEqual([{ commandName: 'setglobalvar', start: expect.any(Number), end: expect.any(Number) }]);
        expect(first.body.debug.pauseId).toBe(1);
        expect((await request('/macro-variables/global')).body.variables.debug_step).toBeUndefined();
        const firstControl = { instanceId, action: 'step', pauseId: first.body.debug.pauseId };
        const step = await request(`${slashPath}/${input.commandId}/debug`, 'POST', firstControl);
        expect(step.status).toBe(200);
        expect(step.body.debug.status).toBe('running');
        const second = await eventually(() => observe(instanceId, input.commandId), value => value.body.debug?.status === 'paused' && value.body.debug.frames[0].start > first.body.debug.frames[0].start);
        expect((await request('/macro-variables/global')).body.variables.debug_step).toBe('first');
        expect(second.body.debug.pauseId).toBe(2);
        expect((await request(`${slashPath}/${input.commandId}/debug`, 'POST', firstControl)).status).toBe(409);
        expect(second.body.debug.frames[0].commandName).toBe('setglobalvar');
        expect(second.body.debug.frames[0]).not.toHaveProperty('source');
        expect(second.body.debug.frames[0]).not.toHaveProperty('arguments');
        expect((await request(`${slashPath}/${input.commandId}/debug`, 'POST', { instanceId, action: 'resume', pauseId: second.body.debug.pauseId })).body.debug.status).toBe('running');
        expect((await settled(instanceId, input.commandId)).status).toBe('done');
        expect((await request('/macro-variables/global')).body.variables.debug_step).toBe('second');
        expect((await request(slashPath, 'POST', { ...input, debug: false })).status).toBe(409);
        expect((await request(slashPath, 'POST', input)).body.admitted).toBe(false);
        expect((await request(`${slashPath}/${input.commandId}/debug`, 'POST', { instanceId, action: 'resume', pauseId: second.body.debug.pauseId })).status).toBe(409);
        expect((await request(`${slashPath}/${input.commandId}/debug`, 'POST', { instanceId, action: 'resume' })).status).toBe(400);
    });
    test('debugger supports stepInto and stepOut across nested Slash closures', async () => {
        const { instanceId } = await activate();
        const input = { instanceId, commandId: 'debug-nested', command: '/run {: /setglobalvar key=debug_inner first | /setglobalvar key=debug_inner second :} | /setglobalvar key=debug_outer done', debug: true };
        expect((await request(slashPath, 'POST', input)).status).toBe(202);
        const parent = await eventually(() => observe(instanceId, input.commandId), value => value.body.debug?.status === 'paused');
        expect(parent.body.debug.frames).toHaveLength(1);
        expect(parent.body.debug.frames[0].commandName).toBe('run');
        expect((await request(`${slashPath}/${input.commandId}/debug`, 'POST', { instanceId, action: 'stepInto', pauseId: parent.body.debug.pauseId })).status).toBe(200);
        const child = await eventually(() => observe(instanceId, input.commandId), value => value.body.debug?.status === 'paused' && value.body.debug.frames.length === 2);
        expect(child.body.debug.frames[1].commandName).toBe('setglobalvar');
        expect((await request(`${slashPath}/${input.commandId}/debug`, 'POST', { instanceId, action: 'stepOut', pauseId: child.body.debug.pauseId })).status).toBe(200);
        const outer = await eventually(() => observe(instanceId, input.commandId), value => value.body.debug?.status === 'paused' && value.body.debug.frames.length === 1 && value.body.debug.frames[0].start > parent.body.debug.frames[0].start);
        expect((await request('/macro-variables/global')).body.variables.debug_inner).toBe('second');
        expect((await request('/macro-variables/global')).body.variables.debug_outer).toBeUndefined();
        expect(outer.body.debug.frames[0].commandName).toBe('setglobalvar');
        await request(`${slashPath}/${input.commandId}/debug`, 'POST', { instanceId, action: 'resume', pauseId: outer.body.debug.pauseId });
        expect((await settled(instanceId, input.commandId)).status).toBe('done');
        expect((await request('/macro-variables/global')).body.variables.debug_outer).toBe('done');
    });
    test('cancelling a paused debugger releases it before any command effect', async () => {
        const { instanceId } = await activate();
        const input = { instanceId, commandId: 'debug-cancel', command: '/setglobalvar key=debug_cancel forbidden | /pass forbidden', debug: true };
        expect((await request(slashPath, 'POST', input)).status).toBe(202);
        await eventually(() => observe(instanceId, input.commandId), value => value.body.debug?.status === 'paused');
        expect((await request(`${slashPath}/${input.commandId}/cancel`, 'POST', { instanceId })).body.status).toBe('cancelling');
        expect((await settled(instanceId, input.commandId)).status).toBe('cancelled');
        expect((await observe(instanceId, input.commandId)).body.debug.status).toBe('finished');
        expect((await request('/macro-variables/global')).body.variables.debug_cancel).toBeUndefined();
    });
    test('parser diagnostics identify errors before effects and invalid envelopes never admit', async () => {
        const { instanceId } = await activate();
        const input = { instanceId, commandId: 'unknown', command: '/setglobalvar key=forbidden bad | /not-a-native-command' };
        expect((await request(slashPath, 'POST', input)).status).toBe(202);
        const failure = await settled(instanceId, 'unknown');
        expect(failure).toMatchObject({
            status: 'error',
            effectsMayBePartial: false,
            error: { code: 'execution', diagnostic: { kind: 'parser', index: expect.any(Number), line: 0, column: expect.any(Number) } },
        });
        expect(failure.error.diagnostic.column).toBe(failure.error.diagnostic.index);
        expect((await request('/macro-variables/global')).body.variables.forbidden).toBeUndefined();
        for (const change of [{ parserFlags: { 3: true } }, { debug: 'true' }, { command: ' ' }, { command: 'x'.repeat(262_145) }, { commandId: '../escape' }, { injected: true }]) {
            expect((await request(slashPath, 'POST', { ...input, commandId: 'invalid', ...change })).status).toBe(400);
        }
        expect((await observe(instanceId, 'invalid')).status).toBe(404);
    });
});
