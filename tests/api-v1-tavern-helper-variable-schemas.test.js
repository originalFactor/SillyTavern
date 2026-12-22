import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import express from 'express';
import * as z from 'zod';
import { afterEach, beforeAll, beforeEach, describe, expect, test } from '@jest/globals';
import { router } from '../dist/src/endpoints/api-v1.js';
import { DEFAULT_USER, USER_DIRECTORY_TEMPLATE } from '../dist/src/constants.js';
import { readSettings, writeSettings } from '../dist/src/headless/session.js';
import { saveGroup } from '../dist/src/headless/group-management.js';
import { getTavernHelperRuntime, stopAllTavernHelperRuntimes, validateTavernHelperVariables } from '../dist/src/headless/tavern-helper-runtime.js';
import { serverDirectory } from '../dist/src/server-directory.js';
import { setConfigFilePath } from '../dist/src/util.js';

const runtimeRoute = '/tavern-helper/runtime';
const validationRoute = runtimeRoute + '/variables/validate';
const selection = { characterId: 'schema-card', chatId: 'Schema' };
let root, directories, server, base;
const session = () => ({ handle: 'variable-schemas', directories });
async function request(resource, method = 'GET', body, account = 'variable-schemas') {
    const response = await fetch(base + resource, {
        method,
        headers: { 'Content-Type': 'application/json', 'X-Test-Account': account },
        body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, body: await response.json(), headers: response.headers };
}
function scripts(...contents) {
    const settings = readSettings(directories);
    settings.extension_settings.tavern_helper.script.scripts = contents.map((content, index) => ({
        type: 'script', id: `schema-${index}`, name: `Schema ${index}`, enabled: true, content,
    }));
    writeSettings(directories, settings);
}
async function start(...contents) {
    scripts(...contents);
    const status = await request(runtimeRoute);
    const result = status.body.mode === 'native'
        ? await request(runtimeRoute + '/start', 'POST', selection)
        : await request(runtimeRoute + '/mode', 'PUT', { mode: 'native', expectedRevision: status.body.revision, ...selection });
    expect(result.status).toBe(200);
    expect(result.body.scripts.every(script => script.state === 'running')).toBe(true);
    expect(result.body.diagnostics).toEqual([]);
    return result.body;
}
const validate = (runtime, variables, type = 'global', target = selection) => request(validationRoute, 'POST', { type, variables, selection: target, executionId: runtime.executionId });
const refinedSchema = `registerVariableSchema(z.object({ rows: z.array(z.object({ score: z.number().refine(value => value % 2 === 0, 'Even score required') })) }), {type:'global'});`;

beforeAll(() => setConfigFilePath(path.join(serverDirectory, 'default/config.yaml')));
beforeEach(async () => {
    process.env.SILLYTAVERN_API_V1_ENABLED = 'true';
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-variable-schemas-'));
    directories = Object.fromEntries(Object.entries(USER_DIRECTORY_TEMPLATE).map(([key, value]) => [key, path.join(root, value)]));
    for (const directory of Object.values(directories)) fs.mkdirSync(directory, { recursive: true });
    writeSettings(directories, {
        main_api: 'openai', oai_settings: { chat_completion_source: 'openai', openai_model: 'test-model' },
        extension_settings: { variables: { global: { original: true } }, tavern_helper: { script: { enabled: { global: true }, scripts: [] } } },
    });
    const app = express();
    app.use(express.json({ limit: '8mb' }));
    app.use((req, _res, next) => {
        req.user = { profile: { ...DEFAULT_USER, handle: req.get('X-Test-Account') || 'variable-schemas' }, directories };
        next();
    });
    app.use('/api/v1', router);
    server = await new Promise(resolve => { const value = app.listen(0, '127.0.0.1', () => resolve(value)); });
    base = `http://127.0.0.1:${server.address().port}/api/v1`;
    const card = { spec: 'chara_card_v2', spec_version: '2.0', data: { name: 'Schema Character', description: '', extensions: {} } };
    expect((await request('/characters', 'POST', { characterId: selection.characterId, card })).status).toBe(201);
    const chatDirectory = path.join(directories.chats, selection.characterId);
    fs.mkdirSync(chatDirectory, { recursive: true });
    fs.writeFileSync(path.join(chatDirectory, `${selection.chatId}.jsonl`), [
        { chat_metadata: { variables: { original: true } } },
        { name: 'Schema Character', is_user: false, is_system: false, mes: 'Stored reply', variables: { 0: { original: true } } },
    ].map(JSON.stringify).join('\n'));
});
afterEach(async () => {
    await stopAllTavernHelperRuntimes();
    if (server) await new Promise(resolve => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
    delete process.env.SILLYTAVERN_API_V1_ENABLED;
});

describe('native variable schema validation', () => {
    test('uses original refinements and reports string paths without changing stored variables', async () => {
        const runtime = await start(refinedSchema);
        expect(runtime.scripts[0].schemas.global.properties.rows.items.properties.score).toMatchObject({ type: 'number' });
        const settingsBefore = fs.readFileSync(path.join(directories.root, 'settings.json'), 'utf8');
        const chatBefore = fs.readFileSync(path.join(directories.chats, selection.characterId, `${selection.chatId}.jsonl`), 'utf8');
        const invalid = await validate(runtime, { rows: [{ score: 3 }] });
        expect(invalid.status).toBe(200);
        expect(invalid.headers.get('cache-control')).toBe('no-store');
        expect(invalid.body).toEqual({ valid: false, applied: true, issues: [{ path: ['rows', '0', 'score'], message: 'Even score required' }], executionId: runtime.executionId });
        expect((await validate(runtime, { rows: [{ score: 4 }] })).body).toEqual({ valid: true, applied: true, issues: [], executionId: runtime.executionId });
        expect(fs.readFileSync(path.join(directories.root, 'settings.json'), 'utf8')).toBe(settingsBefore);
        expect(fs.readFileSync(path.join(directories.chats, selection.characterId, `${selection.chatId}.jsonl`), 'utf8')).toBe(chatBefore);
    });

    test('discards coercion, defaults, stripping and transform outputs, protecting direct caller input', async () => {
        const runtime = await start(`registerVariableSchema(z.preprocess(value => {
            value.refinerMutation = true;
            return value;
        }, z.object({ count:z.coerce.number(), label:z.string().default('added') }).transform(value => ({count:value.count + 100, secret:'never publish'}))), {type:'global'});`);
        const draft = { count: '7', extra: { keep: true } };
        const before = JSON.stringify(draft);
        const stored = JSON.stringify(readSettings(directories));
        const result = validateTavernHelperVariables(session(), { type: 'global', variables: draft, executionId: runtime.executionId });
        expect(result).toEqual({ valid: true, applied: true, issues: [], executionId: runtime.executionId });
        expect(JSON.stringify(draft)).toBe(before);
        expect(JSON.stringify(readSettings(directories))).toBe(stored);
        expect(JSON.stringify((await request(runtimeRoute)).body)).not.toContain('never publish');
    });

    test('passes the original JSON numeric value to refiners rather than a stringify round trip', async () => {
        const runtime = await start(`registerVariableSchema(z.object({value:z.number().refine(value => Object.is(value, -0), 'Negative zero required')}), {type:'global'});`);
        expect(validateTavernHelperVariables(session(), { type: 'global', variables: { value: -0 }, executionId: runtime.executionId })).toMatchObject({ valid: true, applied: true });
        expect((await validate(runtime, { value: 0 })).body).toMatchObject({ valid: false, applied: true });
    });

    test('does not bypass an existing owner when persisted runtime mode changes', async () => {
        const runtime = await start(`registerVariableSchema(z.object({}).refine(() => { throw Error('Must not evaluate after mode drift'); }), {type:'global'});`);
        const settings = readSettings(directories);
        settings.extension_settings.tavern_helper_runtime.mode = 'legacy';
        writeSettings(directories, settings);
        expect((await validate(runtime, {})).status).toBe(409);
        expect((await request(validationRoute, 'POST', { type: 'global', variables: {} })).status).toBe(409);
    });

    test('last registration wins across owners; disposing a superseded owner preserves the newest schema', async () => {
        const runtime = await start(
            `registerVariableSchema(z.object({value:z.literal('first')}), {type:'global'}); eventOn('replace-schema', () => registerVariableSchema(z.object({value:z.literal('third')}), {type:'global'}));`,
            `registerVariableSchema(z.object({value:z.literal('second')}), {type:'global'});`,
        );
        expect((await validate(runtime, { value: 'first' })).body.valid).toBe(false);
        expect((await validate(runtime, { value: 'second' })).body.valid).toBe(true);
        expect((await request(runtimeRoute + '/events', 'POST', { event: 'replace-schema' })).status).toBe(200);
        expect((await validate(runtime, { value: 'second' })).body.valid).toBe(false);
        expect((await validate(runtime, { value: 'third' })).body.valid).toBe(true);
        const native = getTavernHelperRuntime(session());
        native.instances.get(runtime.scripts[1].key).stop();
        expect((await validate(runtime, { value: 'third' })).body.valid).toBe(true);
        native.instances.get(runtime.scripts[0].key).stop();
        expect((await validate(runtime, { value: 'first' })).body).toEqual({ valid: true, applied: false, issues: [], executionId: runtime.executionId });
    });

    test('clears a disposed newest registration without reviving an older active schema', async () => {
        const runtime = await start(
            `registerVariableSchema(z.object({value:z.literal('first')}), {type:'global'});`,
            `registerVariableSchema(z.object({value:z.literal('second')}), {type:'global'});`,
        );
        getTavernHelperRuntime(session()).instances.get(runtime.scripts[1].key).stop();
        expect((await validate(runtime, { value: 'neither' })).body).toEqual({ valid: true, applied: false, issues: [], executionId: runtime.executionId });
    });

    test('returns unapplied without a schema or native owner and conflicts with inspected stopped/replaced lifetimes', async () => {
        expect((await request(validationRoute, 'POST', { type: 'global', variables: {} })).body).toEqual({ valid: true, applied: false, issues: [] });
        const runtime = await start(`registerVariableSchema(z.object({value:z.literal('active')}), {type:'global'});`);
        expect((await validate(runtime, {}, 'message')).body).toEqual({ valid: true, applied: false, issues: [], executionId: runtime.executionId });
        expect((await request(runtimeRoute + '/stop', 'POST', { executionId: runtime.executionId })).status).toBe(200);
        expect((await validate(runtime, {})).status).toBe(409);
        expect((await request(validationRoute, 'POST', { type: 'global', variables: {} })).body).toEqual({ valid: true, applied: false, issues: [] });
        const replacement = await start(`registerVariableSchema(z.object({value:z.literal('replacement')}), {type:'global'});`);
        expect(replacement.executionId).not.toBe(runtime.executionId);
        expect((await validate(runtime, {})).status).toBe(409);
        expect((await validate(replacement, { value: 'replacement' })).body.valid).toBe(true);
    });

    test('rejects missing, stale and foreign-session identities before executing a throwing refiner', async () => {
        const runtime = await start(`registerVariableSchema(z.object({}).refine(() => { throw Error('Custom schema failure'); }), {type:'global'});`);
        expect((await request(validationRoute, 'POST', { type: 'global', variables: {} })).status).toBe(409);
        expect((await validate({ executionId: randomUUID() }, {})).status).toBe(409);
        expect((await request(validationRoute, 'POST', { type: 'global', variables: {}, executionId: runtime.executionId }, 'other-session')).status).toBe(409);
        const result = await validate(runtime, {});
        expect(result.status).toBe(500);
        expect(result.body).not.toHaveProperty('valid');
    });

    test('matches only the requested scope target and does not evaluate another target schema', async () => {
        const runtime = await start(`for (const type of ['global','preset','character','chat','message']) registerVariableSchema(z.object({}).refine(() => { throw Error('Evaluated ' + type); }), {type});`);
        for (const type of ['preset', 'character', 'chat', 'message']) {
            for (const target of [{}, { presetName: 'Other', characterId: 'other-card', chatId: 'Other' }, { groupId: selection.characterId, chatId: selection.chatId }]) {
                expect((await validate(runtime, {}, type, target)).body).toEqual({ valid: true, applied: false, issues: [], executionId: runtime.executionId });
            }
        }
        expect((await validate(runtime, {}, 'global', {})).status).toBe(500);
        for (const type of ['character', 'chat', 'message']) expect((await validate(runtime, {}, type)).status).toBe(500);
        expect((await validate(runtime, {}, 'chat', { characterId: selection.characterId, chatId: 'Other' })).body.applied).toBe(false);
        expect((await validate(runtime, {}, 'character', { characterId: selection.characterId, chatId: 'Other' })).status).toBe(500);
    });

    test('applies preset and group schemas only to the current selection', async () => {
        scripts(`for (const type of ['preset','chat','message']) registerVariableSchema(z.object({pass:z.literal(true)}), {type});`);
        expect((await request('/presets/chat-completion/Selected', 'PUT', { preset: { temperature: 0.5 } })).status).toBe(200);
        saveGroup(session(), { groupId: 'group', group: { name: 'Group', members: [], chats: ['Group Chat'], chat_id: 'Group Chat' } });
        fs.writeFileSync(path.join(directories.groupChats, 'Group Chat.jsonl'), JSON.stringify({ chat_metadata: {} }) + '\n');
        const status = await request(runtimeRoute);
        const started = await request(runtimeRoute + '/mode', 'PUT', { mode: 'native', expectedRevision: status.body.revision, presetName: 'Selected', groupId: 'group', chatId: 'Group Chat' });
        expect(started.status).toBe(200);
        const runtime = started.body;
        expect((await validate(runtime, {}, 'preset', { presetName: 'Other' })).body.applied).toBe(false);
        expect((await validate(runtime, {}, 'preset', { presetName: 'Selected' })).body).toMatchObject({ valid: false, applied: true });
        for (const type of ['chat', 'message']) {
            expect((await validate(runtime, {}, type, { groupId: 'group', chatId: 'Group Chat' })).body).toMatchObject({ valid: false, applied: true });
            expect((await validate(runtime, {}, type, { characterId: 'group', chatId: 'Group Chat' })).body.applied).toBe(false);
            expect((await validate(runtime, {}, type, { groupId: 'other', chatId: 'Group Chat' })).body.applied).toBe(false);
        }
    });

    test('fails visibly when a refiner synchronously replaces its registration', async () => {
        const runtime = await start(`registerVariableSchema(z.object({}).refine(() => {
            registerVariableSchema(z.object({replacement:z.literal(true)}), {type:'global'});
            return true;
        }), {type:'global'});`);
        expect((await validate(runtime, {})).status).toBe(409);
        expect((await validate(runtime, { replacement: true })).body).toMatchObject({ valid: true, applied: true });
        expect((await validate(runtime, {})).body).toMatchObject({ valid: false, applied: true });
    });

    test('fails visibly if the registering owner is synchronously disposed during safeParse', async () => {
        const runtime = await start('');
        const native = getTavernHelperRuntime(session());
        const owner = native.instances.get(runtime.scripts[0].key);
        native.createHelperApi(owner).registerVariableSchema(z.object({}).refine(() => { owner.stop(); return true; }), { type: 'global' });
        expect((await validate(runtime, {})).status).toBe(409);
        expect((await validate(runtime, {})).body).toEqual({ valid: true, applied: false, issues: [], executionId: runtime.executionId });
    });

    test('per-script restart removes old registrations when replacement does not register a schema', async () => {
        const runtime = await start(refinedSchema);
        scripts('');
        const reloaded = await request(runtimeRoute + `/scripts/${encodeURIComponent(runtime.scripts[0].key)}/reload`, 'POST', {});
        expect(reloaded.status).toBe(200);
        expect(reloaded.body.executionId).toBe(runtime.executionId);
        expect((await validate(runtime, { rows: [{ score: 3 }] })).body).toEqual({ valid: true, applied: false, issues: [], executionId: runtime.executionId });
    });

    test('does not blanket-enforce schemas on runtime API variable writes', async () => {
        const runtime = await start(`registerVariableSchema(z.object({score:z.number().positive()}), {type:'global'});
            replaceVariables({score:-1}, {type:'global'});`);
        expect(readSettings(directories).extension_settings.variables.global).toEqual({ score: -1 });
        expect((await validate(runtime, { score: -1 })).body).toMatchObject({ valid: false, applied: true });
    });

    test('validates strict JSON objects and exact UTF-8 7 MiB boundary before evaluating schemas', async () => {
        for (const variables of [null, [], 5, 'text']) expect((await request(validationRoute, 'POST', { type: 'global', variables })).status).toBe(400);
        expect((await request(validationRoute, 'POST', { type: 'script', variables: {} })).status).toBe(400);
        expect((await request(validationRoute, 'POST', { type: 'global', variables: {}, extra: true })).status).toBe(400);
        expect((await request(validationRoute, 'POST', { type: 'global', variables: {}, selection: { characterId: 'a', groupId: 'b', chatId: 'c' } })).status).toBe(400);
        const exact = { text: 'x'.repeat(7_340_032 - Buffer.byteLength(JSON.stringify({ text: '' }))) };
        expect((await request(validationRoute, 'POST', { type: 'global', variables: exact })).body).toEqual({ valid: true, applied: false, issues: [] });
        expect((await request(validationRoute, 'POST', { type: 'global', variables: { text: exact.text + 'é' } })).status).toBe(413);
        const circular = {}; circular.self = circular;
        for (const variables of [{ bad: undefined }, { bad: Infinity }, { bad: NaN }, { bad: 1n }, { bad() {} }, { bad: new Date() }, { bad: Symbol('bad') }, circular]) {
            expect(() => validateTavernHelperVariables(session(), { type: 'global', variables })).toThrow(expect.objectContaining({ status: 400, code: 'validation' }));
        }
    });
});
