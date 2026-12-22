import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import express from 'express';
import { afterAll, beforeAll, describe, expect, test } from '@jest/globals';
import { router } from '../dist/src/endpoints/api-v1.js';
import { createSession, readSettings, writeSettings } from '../dist/src/headless/session.js';
import { getTavernHelperRuntime } from '../dist/src/headless/tavern-helper-runtime.js';
import { DEFAULT_USER, USER_DIRECTORY_TEMPLATE } from '../dist/src/constants.js';
import { serverDirectory } from '../dist/src/server-directory.js';
import { setConfigFilePath } from '../dist/src/util.js';

function clientModule(file) {
    const source = fs.readFileSync(new URL('../client/lib/' + file, import.meta.url), 'utf8');
    const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } });
    const exports = {};
    new Function('exports', 'require', outputText)(exports, specifier => clientModule(specifier.slice(2) + '.ts'));
    return exports;
}
const { validateTavernHelperVariables, assertTavernHelperVariableValidation } = clientModule('tavern-helper.ts');
let root, directories, server, base, session, runtime, pauseStatus;
const handle = 'client-variable-validation';
const draft = { nested: { 'value.with.dot': ['bad'] }, retained: { opaque: true } };
const schemaScript = {
    type: 'script', id: 'variable-schema', name: 'Variable schema', enabled: true, data: {},
    content: `
        const schema = z.object({ nested: z.object({ 'value.with.dot': z.array(z.string().refine(value => value !== 'bad', { message: 'Choose a permitted value' })) }) })
            .passthrough().transform(value => ({ ...value, transformed: true }));
        for (const type of ['global', 'preset', 'character', 'chat', 'message']) registerVariableSchema(schema, { type });
    `,
};
async function api(endpoint, init = {}) {
    const response = await fetch(base + endpoint, { ...init, headers: { 'Content-Type': 'application/json' } });
    const value = await response.json();
    if (!response.ok) throw Object.assign(Error(value.error?.message ?? `Request failed (${response.status})`), { status: response.status });
    return value;
}
beforeAll(async () => {
    process.env.SILLYTAVERN_API_V1_ENABLED = 'true';
    setConfigFilePath(path.join(serverDirectory, 'default/config.yaml'));
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-client-variable-validation-'));
    directories = Object.fromEntries(Object.entries(USER_DIRECTORY_TEMPLATE).map(([key, value]) => [key, path.join(root, value)]));
    for (const directory of Object.values(directories)) fs.mkdirSync(directory, { recursive: true });
    writeSettings(directories, {
        main_api: 'openai', oai_settings: { chat_completion_source: 'openai', openai_model: 'test-model' },
        extension_settings: { tavern_helper: { script: { enabled: { global: true }, scripts: [schemaScript] } }, unrelated: { keep: true } },
    });
    session = createSession({ user: { profile: { ...DEFAULT_USER, handle }, directories } });
    runtime = getTavernHelperRuntime(session);
    const app = express();
    app.use(express.json({ limit: '8mb' }));
    app.use((request, _response, next) => {
        request.user = { profile: { ...DEFAULT_USER, handle }, directories };
        if (pauseStatus && request.method === 'GET' && request.path === '/api/v1/tavern-helper/runtime') {
            const pause = pauseStatus;
            pauseStatus = null;
            pause.enter();
            void pause.wait.then(next);
        } else next();
    });
    app.use('/api/v1', router);
    server = await new Promise(resolve => { const listener = app.listen(0, '127.0.0.1', () => resolve(listener)); });
    base = `http://127.0.0.1:${server.address().port}/api/v1`;
    await runtime.setMode(session, 'native', runtime.getStatus(session).revision, {});
});
afterAll(async () => {
    await runtime?.stop();
    if (server) await new Promise(resolve => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
    delete process.env.SILLYTAVERN_API_V1_ENABLED;
});

describe('client live registered variable validation', () => {
    test('reports unambiguous nested paths and blocks a global write without changing its draft or unrelated settings', async () => {
        const settings = fs.readFileSync(path.join(directories.root, 'settings.json'), 'utf8');
        const original = JSON.stringify(draft);
        const snapshot = await api('/macro-variables/global');
        await expect((async () => {
            await validateTavernHelperVariables(api, 'global', draft);
            await api('/macro-variables/global', { method: 'PUT', body: JSON.stringify({ ...snapshot, variables: draft, expectedRevision: snapshot.revision }) });
        })()).rejects.toThrow('$.nested["value.with.dot"]["0"]: Choose a permitted value');
        expect(JSON.stringify(draft)).toBe(original);
        expect(fs.readFileSync(path.join(directories.root, 'settings.json'), 'utf8')).toBe(settings);
    });

    test('persists original valid values, never the Zod transformation', async () => {
        const variables = { nested: { 'value.with.dot': ['allowed'] }, retained: { opaque: true } };
        await validateTavernHelperVariables(api, 'global', variables);
        const snapshot = await api('/macro-variables/global');
        const saved = await api('/macro-variables/global', { method: 'PUT', body: JSON.stringify({ variables, experimental: snapshot.experimental, expectedRevision: snapshot.revision }) });
        expect(saved.variables).toEqual(variables);
        expect(Object.hasOwn(saved.variables, 'transformed')).toBe(false);
        expect(readSettings(directories).extension_settings.unrelated).toEqual({ keep: true });
    });

    test.each([
        ['preset', { presetName: 'different-preset' }],
        ['character', { characterId: 'different-character' }],
        ['chat', { characterId: 'different-character', chatId: 'different-chat' }],
        ['message', { groupId: 'different-group', chatId: 'different-chat' }],
    ])('does not apply another target schema to %s variables', async (type, selection) => {
        const result = await validateTavernHelperVariables(api, type, draft, selection);
        expect(result).toMatchObject({ applied: false, valid: true, issues: [] });
        expect(result.executionId).toBe(runtime.getStatus(session).executionId);
    });

    test('preserves saving when native execution is inactive', async () => {
        await runtime.stop();
        try {
            expect(await validateTavernHelperVariables(api, 'global', draft)).toEqual({ applied: false, valid: true, issues: [] });
        } finally { await runtime.start(session, {}); }
    });

    test('cancels delayed preparation before validation or persistence after navigation', async () => {
        let enter, release;
        const entered = new Promise(resolve => { enter = resolve; });
        const wait = new Promise(resolve => { release = resolve; });
        pauseStatus = { enter, wait };
        const controller = new AbortController();
        const before = await api('/macro-variables/global');
        const pending = validateTavernHelperVariables(api, 'global', draft, undefined, controller.signal);
        // Observe the rejection immediately so abort cannot become an unhandled rejection.
        const outcome = pending.then(() => null, error => error);
        await entered;
        controller.abort();
        release();
        expect((await outcome).name).toBe('AbortError');
        expect(await api('/macro-variables/global')).toEqual(before);
    });

    test.each([
        { valid: true, applied: true, issues: [] },
        { valid: true, applied: false, issues: [{ path: [], message: 'hidden failure' }] },
        { valid: false, applied: true, executionId: 'owner', issues: [] },
        { valid: false, applied: false, issues: [{ path: [], message: 'failure' }] },
        { valid: false, applied: true, executionId: 'owner', issues: [{ path: [0], message: 'failure' }] },
    ])('rejects inconsistent validation responses instead of admitting a write: %j', value => {
        expect(() => assertTavernHelperVariableValidation(value)).toThrow('invalid variable validation result');
    });
});
