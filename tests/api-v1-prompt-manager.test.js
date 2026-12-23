import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterAll, beforeAll, describe, expect, test } from '@jest/globals';
import { router } from '../dist/src/endpoints/api-v1.js';
import { readSettings, writeSettings } from '../dist/src/headless/session.js';
import { buildPrompt } from '../dist/src/headless/prompt.js';
import { setConfigFilePath } from '../dist/src/util.js';
import { serverDirectory } from '../dist/src/server-directory.js';

let root, server, base, session;
const prompts = [
    { identifier: 'main', role: 'system', content: 'Original {{CHAR}}', vendor: { keep: true } },
    { identifier: 'charDescription', marker: true },
    { identifier: 'chatHistory', marker: true },
    { identifier: 'custom', role: 'user', content: 'Custom for {{user}}', system_prompt: false },
    { identifier: 'jailbreak', role: 'system', content: 'End' },
];
const order = ['main', 'charDescription', 'chatHistory', 'custom', 'jailbreak'].map(identifier => ({ identifier, enabled: true }));
const oai = extra => ({ chat_completion_source: 'openai', openai_model: 'test', openai_max_context: 4096, openai_max_tokens: 100, new_chat_prompt: '', prompts, prompt_order: [{ character_id: 100001, order }], ...extra });
const assemble = (extra = {}, type = 'normal', character = {}) => buildPrompt({ ...session, settings: { ...readSettings(session.directories), oai_settings: oai(extra), power_user: {} } }, { name: 'Aria', description: 'Description', ...character }, [{ name: 'Reader', is_user: true, mes: 'History' }], { type });

beforeAll(async () => {
    process.env.SILLYTAVERN_API_V1_ENABLED = 'true';
    setConfigFilePath(path.join(serverDirectory, 'default/config.yaml'));
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-prompt-manager-'));
    session = { directories: { root, worlds: path.join(root, 'worlds') }, userName: 'Reader', extensionSettings: {} };
    fs.mkdirSync(session.directories.worlds);
    writeSettings(session.directories, { main_api: 'openai', username: 'Reader', oai_settings: oai(), extension_settings: {}, power_user: { persona_description: '' } });
    const app = express();
    app.use(express.json({ limit: "1mb" }));
    app.use((req, _res, next) => { req.user = { directories: session.directories }; next(); });
    app.use('/api/v1', router);
    server = await new Promise(resolve => { const value = app.listen(0, '127.0.0.1', () => resolve(value)); });
    base = `http://127.0.0.1:${server.address().port}/api/v1/prompt-manager`;
});
afterAll(async () => {
    delete process.env.SILLYTAVERN_API_V1_ENABLED;
    if (server) await new Promise(resolve => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
});

async function read() { return (await fetch(base)).json(); }
async function save(body) {
    const response = await fetch(base, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
}

describe('managed prompt assembly', () => {
    test('implicit source field markers are visible as enabled and can be explicitly disabled through the revisioned editor', async () => {
        const previous = readSettings(session.directories);
        try {
            writeSettings(session.directories, { ...previous, oai_settings: oai(), power_user: { persona_description: 'Implicit Persona', persona_description_position: 0 } });
            const displayed = await read();
            expect(displayed.order.find(entry => entry.identifier === 'personaDescription')?.enabled).toBe(true);
            let settings = readSettings(session.directories);
            expect((await buildPrompt({ ...session, settings }, { name: 'Aria' }, [], { type: 'normal' })).messages.some(message => message.content === 'Implicit Persona')).toBe(true);
            const changed = { ...displayed, expectedRevision: displayed.revision, order: displayed.order.map(entry => entry.identifier === 'personaDescription' ? { ...entry, enabled: false } : entry) };
            expect((await save(changed)).status).toBe(200);
            settings = readSettings(session.directories);
            expect((await buildPrompt({ ...session, settings }, { name: 'Aria' }, [], { type: 'normal' })).messages.some(message => message.content === 'Implicit Persona')).toBe(false);
        } finally { writeSettings(session.directories, previous); }
    });
    test('follows order, roles, disabled entries and history markers without duplicating story', async () => {
        expect((await assemble()).messages.map(item => item.content)).toEqual(['Original Aria', 'Description', 'History', 'Custom for Reader', 'End']);
        const changed = [...order].reverse().map(entry => ({ ...entry, enabled: entry.identifier !== 'main' }));
        expect((await assemble({ prompt_order: [{ character_id: 100001, order: changed }] })).messages.map(item => item.content)).toEqual(['End', 'Custom for Reader', 'History', 'Description']);
    });
    test('honors triggers, card overrides, original macro and forbid_overrides', async () => {
        const custom = prompts.map(prompt => prompt.identifier === 'custom' ? { ...prompt, injection_trigger: ['quiet'] } : prompt);
        expect((await assemble({ prompts: custom })).messages.some(item => item.role === 'user' && item.content.startsWith('Custom'))).toBe(false);
        expect((await assemble({ prompts: custom }, 'quiet')).messages.some(item => item.content.startsWith('Custom'))).toBe(true);
        expect((await assemble({}, 'normal', { system_prompt: 'Override: {{original}}' })).messages[0].content).toBe('Override: Original Aria');
        expect((await assemble({ prompts: prompts.map(prompt => ({ ...prompt, forbid_overrides: true })) }, 'normal', { system_prompt: 'Blocked' })).messages[0].content).toBe('Original Aria');
    });
    test('depth zero is after history; deeper injections retain upstream priority and role grouping', async () => {
        const injected = [
            { identifier: 'a', role: 'system', content: 'At zero', injection_position: 1, injection_depth: 0 },
            { identifier: 'b', role: 'user', content: 'Before history', injection_position: 1, injection_depth: 1 },
            { identifier: 'c', role: 'assistant', content: 'Low priority', injection_position: 1, injection_depth: 0, injection_order: 200 },
        ];
        const result = await assemble({ prompts: [...prompts, ...injected], prompt_order: [{ character_id: 100001, order: [...order, ...injected.map(prompt => ({ identifier: prompt.identifier, enabled: true }))] }] });
        expect(result.messages.map(item => item.content)).toEqual(['Original Aria', 'Description', 'Before history', 'History', 'At zero', 'Low priority', 'Custom for Reader', 'End']);
    });
    test('depth Persona stays within history, while quiet instructions remain after post-history prompts', async () => {
        const settings = { ...readSettings(session.directories), oai_settings: oai(), power_user: { persona_description: 'Depth Persona', persona_description_position: 4, persona_description_depth: 0 } };
        const result = await buildPrompt({ ...session, settings }, { name: 'Aria' }, [{ is_user: true, mes: 'History' }], { type: 'quiet', input: 'Quiet last' });
        expect(result.messages.map(message => message.content)).toEqual(['Original Aria', 'History', 'Depth Persona', 'Custom for Reader', 'End', 'Quiet last']);
    });
    test('legacy global settings retain Persona descriptions when migrated to marker assembly', async () => {
        const settings = { ...readSettings(session.directories), oai_settings: oai({ prompt_order: [{ character_id: 100000, order }] }), power_user: { persona_description: 'Legacy Persona', persona_description_position: 0 } };
        const result = await buildPrompt({ ...session, settings }, { name: 'Aria', description: 'Description' }, [], { type: 'normal' });
        expect(result.messages.map(message => message.content)).toContain('Legacy Persona');
    });
    test('macro-prefixed dialogue examples use upstream named system messages', async () => {
        const exampleOrder = [...order, { identifier: 'dialogueExamples', enabled: true }];
        const settings = { ...readSettings(session.directories), oai_settings: oai({ prompt_order: [{ character_id: 100001, order: exampleOrder }] }), power_user: {} };
        const result = await buildPrompt({ ...session, settings }, { name: 'Aria', mes_example: '{{user}}: Hello\n{{char}}: Hi' }, [], { type: 'normal' });
        expect(result.messages.slice(-2)).toEqual([{ role: 'system', name: 'example_user', content: 'Hello' }, { role: 'system', name: 'example_assistant', content: 'Hi' }]);
    });
    test('100001 takes precedence over legacy order; unknown references are skipped like upstream', async () => {
        expect((await assemble({ prompt_order: [{ character_id: 100000, order: [] }, { character_id: 100001, order: [...order, { identifier: 'missing', enabled: true }] }] })).messages).toHaveLength(5);
    });
    test('shared preview/dispatch builder expands case-insensitive character macros and leaves unsupported macros visible', async () => {
        session.settings = readSettings(session.directories);
        const result = await buildPrompt(session, { name: 'Aria', description: 'Description', system_prompt: '{{original}} / {{charIfNotGroup}} / {{getvar::unknown}} / {{unregisteredFixture}}' }, [{ is_user: true, mes: 'History' }], { type: 'normal' });
        expect(result.messages[0].content).toBe('Original Aria / Aria /  / {{unregisteredFixture}}');
        expect(result.messages.filter(item => item.content === 'Description')).toHaveLength(1);
        expect(result.warnings.promptManagerOrdering).toBe(true);
        expect(result.warnings.promptManagerPresets).toBe(false);
    });
});

describe('revision-checked native configuration', () => {
    test('writes only prompt fields, preserves opaque fields and rejects stale writes', async () => {
        const before = await read();
        const settings = readSettings(session.directories);
        settings.oai_settings.openai_model = 'independent-change';
        settings.oai_settings.prompt_order.push({ character_id: 'other', order: [] });
        writeSettings(session.directories, settings);
        const result = await save({ ...before, expectedRevision: before.revision, order: [...before.order].reverse() });
        expect(result.status).toBe(200);
        expect(result.body.prompts[0].vendor.keep).toBe(true);
        expect(readSettings(session.directories).oai_settings.openai_model).toBe('independent-change');
        expect(readSettings(session.directories).oai_settings.prompt_order.some(item => item.character_id === 'other')).toBe(true);
        expect((await save({ ...before, expectedRevision: before.revision })).status).toBe(409);
    });
    test.each([
        { prompts: [{ identifier: 'same' }, { identifier: 'same' }], order: [] },
        { prompts: [{ identifier: 'a', role: 'tool' }], order: [] },
        { prompts: [{ identifier: 'a', injection_depth: -1 }], order: [] },
        { prompts: [{ identifier: 'a', injection_trigger: ['unknown'] }], order: [] },
        { prompts: [{ identifier: 'a' }], order: [{ identifier: 'missing', enabled: true }] },
        { prompts: [{ identifier: 'a' }], order: [{ identifier: 'a', enabled: 'false' }] },
        { prompts: [{ identifier: 'chatHistory', injection_position: 1 }], order: [] },
    ])('rejects malformed native edits without changing disk', async invalid => {
        const before = await read();
        expect((await save({ ...invalid, expectedRevision: before.revision })).status).toBe(400);
        expect((await read()).revision).toBe(before.revision);
    });
});

describe('revision-checked prompt editor operations', () => {
    const operations = body => fetch(base + '/operations', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
        .then(async response => ({ status: response.status, body: await response.json() }));
    const restore = () => {
        const settings = readSettings(session.directories);
        settings.oai_settings.prompts = structuredClone(prompts);
        settings.oai_settings.prompt_order = [{ character_id: 100001, order: structuredClone(order) }];
        writeSettings(session.directories, settings);
    };
    test('edits prompt text by identifier while preserving opaque fields and unrelated settings', async () => {
        restore();
        const before = await read(), settings = readSettings(session.directories);
        settings.oai_settings.openai_model = 'editor-kept-model';
        settings.oai_settings.prompt_order.push({ character_id: 'character-1', order: [] });
        writeSettings(session.directories, settings);
        const result = await operations({ expectedRevision: before.revision, operations: [{ op: 'edit', identifier: 'main', content: 'Edited {{CHAR}}' }] });
        expect(result.status).toBe(200);
        const edited = result.body.prompts.find(prompt => prompt.identifier === 'main');
        expect(edited.content).toBe('Edited {{CHAR}}');
        expect(edited.vendor).toEqual({ keep: true });
        expect(result.body.order).toEqual(before.order);
        expect(result.body.revision).not.toBe(before.revision);
        const saved = readSettings(session.directories);
        expect(saved.oai_settings.openai_model).toBe('editor-kept-model');
        expect(saved.oai_settings.prompt_order.some(item => item.character_id === 'character-1')).toBe(true);
        expect((await operations({ expectedRevision: before.revision, operations: [{ op: 'edit', identifier: 'main', content: 'Stale' }] })).status).toBe(409);
        expect((await read()).prompts.find(prompt => prompt.identifier === 'main').content).toBe('Edited {{CHAR}}');
    });
    test('adds, reorders, toggles and removes prompts through validated operations', async () => {
        restore();
        const before = await read();
        const added = await operations({ expectedRevision: before.revision, operations: [
            { op: 'add', identifier: 'extra', name: 'Extra', content: 'Extra prompt', role: 'user', position: 'in_chat', depth: 2, order: 50, insertion_index: 1 },
        ] });
        expect(added.status).toBe(200);
        expect(added.body.prompts.find(prompt => prompt.identifier === 'extra')).toMatchObject({ name: 'Extra', content: 'Extra prompt', role: 'user', injection_position: 1, injection_depth: 2, injection_order: 50 });
        expect(added.body.order[1]).toEqual({ identifier: 'extra', enabled: true });
        const reordered = await operations({ expectedRevision: added.body.revision, operations: [
            { op: 'reorder', identifier: 'extra', index: added.body.order.length - 1 },
            { op: 'toggle', identifier: 'main', enabled: false },
        ] });
        expect(reordered.status).toBe(200);
        expect(reordered.body.order.at(-1)).toEqual({ identifier: 'extra', enabled: true });
        expect(reordered.body.order.find(entry => entry.identifier === 'main')).toEqual({ identifier: 'main', enabled: false });
        const removed = await operations({ expectedRevision: reordered.body.revision, operations: [{ op: 'remove', identifier: 'extra' }] });
        expect(removed.status).toBe(200);
        expect(removed.body.prompts.some(prompt => prompt.identifier === 'extra')).toBe(false);
        expect(removed.body.order.some(entry => entry.identifier === 'extra')).toBe(false);
        expect(removed.body.order.find(entry => entry.identifier === 'main').enabled).toBe(false);
    });
    test('auto-generates identifiers for unnamed new prompts and rejects duplicate identifiers', async () => {
        restore();
        const before = await read();
        const added = await operations({ expectedRevision: before.revision, operations: [{ op: 'add', name: 'Generated' }] });
        expect(added.status).toBe(200);
        const generated = added.body.prompts.find(prompt => prompt.name === 'Generated');
        expect(generated.identifier).toMatch(/^prompt-[0-9a-f-]{36}$/);
        expect(added.body.order.at(-1).identifier).toBe(generated.identifier);
        expect((await operations({ expectedRevision: added.body.revision, operations: [{ op: 'add', identifier: generated.identifier, name: 'Duplicate' }] })).status).toBe(409);
    });
    test.each([
        ['empty operations', []], ['too many operations', Array.from({ length: 257 }, () => ({ op: 'toggle', identifier: 'main', enabled: true }))],
        ['unknown op', [{ op: 'rename' }]], ['unknown field', [{ op: 'toggle', identifier: 'main', enabled: true, extra: 1 }]],
        ['missing identifier', [{ op: 'toggle', enabled: true }]], ['bad identifier', [{ op: 'toggle', identifier: 'bad id', enabled: true }]],
        ['unknown target', [{ op: 'edit', identifier: 'missing', content: 'x' }]], ['bad role', [{ op: 'edit', identifier: 'main', role: 'tool' }]],
        ['bad content type', [{ op: 'edit', identifier: 'main', content: 7 }]], ['oversized content', [{ op: 'edit', identifier: 'main', content: 'x'.repeat(131073) }]],
        ['bad enabled', [{ op: 'toggle', identifier: 'main', enabled: 'yes' }]], ['bad depth', [{ op: 'edit', identifier: 'main', injection_depth: -1 }]],
        ['bad position', [{ op: 'edit', identifier: 'main', injection_position: 2 }]], ['depth on history', [{ op: 'edit', identifier: 'chatHistory', injection_position: 1 }]],
        ['bad trigger', [{ op: 'edit', identifier: 'main', injection_trigger: ['never'] }]], ['marker removal', [{ op: 'remove', identifier: 'chatHistory' }]],
        ['reorder out of range', [{ op: 'reorder', identifier: 'main', index: 99 }]], ['remove missing', [{ op: 'remove', identifier: 'missing' }]],
        ['add without name', [{ op: 'add' }]], ['add duplicate name not relevant', [{ op: 'add', name: 'X', role: 'tool' }]],
        ['add missing insertion', [{ op: 'add', name: 'X', insertion_index: 99 }]], ['add duplicate identifier against itself', [{ op: 'add', identifier: 'main', name: 'X' }]],
    ])('rejects invalid editor operations (%s) without changing disk', async (_label, list) => {
        restore();
        const before = await read();
        const result = await operations({ expectedRevision: before.revision, operations: list });
        expect([400, 409]).toContain(result.status);
        expect((await read()).revision).toBe(before.revision);
    });
    test('rejects stale revisions and malformed request bodies without writing', async () => {
        restore();
        const before = await read();
        expect((await operations({ expectedRevision: 'stale', operations: [{ op: 'toggle', identifier: 'main', enabled: false }] })).status).toBe(409);
        expect((await operations({ expectedRevision: before.revision, operations: [{ op: 'toggle', identifier: 'main', enabled: false }], extra: true })).status).toBe(400);
        expect((await operations({ expectedRevision: before.revision })).status).toBe(400);
        expect((await operations({ expectedRevision: before.revision, operations: 'invalid' })).status).toBe(400);
        expect((await read()).revision).toBe(before.revision);
    });
    test('edit preserves opaque prompt fields and removed prompts drop cleanly', async () => {
        restore();
        const before = await read();
        expect(before.prompts.find(prompt => prompt.identifier === 'main').vendor).toEqual({ keep: true });
        const result = await operations({ expectedRevision: before.revision, operations: [{ op: 'edit', identifier: 'custom', content: 'Edited custom', role: 'assistant' }] });
        expect(result.status).toBe(200);
        expect(result.body.prompts.find(prompt => prompt.identifier === 'custom')).toMatchObject({ content: 'Edited custom', role: 'assistant', system_prompt: false });
        expect(result.body.prompts.find(prompt => prompt.identifier === 'main').vendor).toEqual({ keep: true });
    });
});

describe('prompt editor body and size validation', () => {
    test('oversized prompt content and unknown body fields are rejected with validation errors', async () => {
        const settings = readSettings(session.directories).oai_settings;
        settings.prompts = structuredClone(prompts);
        settings.prompt_order = [{ character_id: 100001, order: structuredClone(order) }];
        writeSettings(session.directories, settings);
        const before = await read();
        const headers = { 'Content-Type': 'application/json' };
        const oversized = await fetch(base + '/operations', { method: 'POST', headers, body: JSON.stringify({ expectedRevision: before.revision, operations: [{ op: 'edit', identifier: 'main', content: 'x'.repeat(131073) }] }) });
        expect(oversized.status).toBe(400);
        const unknown = await fetch(base + '/operations', { method: 'POST', headers, body: JSON.stringify({ expectedRevision: before.revision, operations: [{ op: 'toggle', identifier: 'main', enabled: false }], extra: true }) });
        expect(unknown.status).toBe(400);
        const missing = await fetch(base + '/operations', { method: 'POST', headers, body: JSON.stringify({ expectedRevision: before.revision }) });
        expect(missing.status).toBe(400);
        expect((await read()).revision).toBe(before.revision);
    });
});
