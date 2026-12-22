import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { router } from '../dist/src/endpoints/api-v1.js';
import { readPersonaContext, applyPersonaContext, listPersonas, selectPersona, selectSourcePersona, savePersona } from '../dist/src/headless/persona-management.js';
import { readSettings, writeSettings, writeChat } from '../dist/src/headless/session.js';
import { clearGenerations, createGeneration } from '../dist/src/headless/generation-store.js';
import { write as writeCard } from '../dist/src/character-card-parser.js';
import { USER_DIRECTORY_TEMPLATE } from '../dist/src/constants.js';
import { setConfigFilePath } from '../dist/src/util.js';

const image = fs.readFileSync(new URL('../default/content/companion-user.png', import.meta.url));
const character = { kind: 'character', id: 'hero', chatId: 'room' };
const group = { kind: 'group', id: 'team', chatId: 'shared' };
let root, directories, session, file, groupFile, groupChat, rows, server, base, enabled;
function saveRows(target, values) { fs.writeFileSync(target, values.map(row => JSON.stringify(row)).join('\n') + '\n'); }
function stored(target = file) { return fs.readFileSync(target, 'utf8').split('\n').filter(line => line.trim()).map(line => JSON.parse(line)); }
function editSettings(update) { const value = readSettings(directories); update(value, value.power_user); writeSettings(directories, value); }
function connect(id = 'connected.png', key = 'hero.png', type = 'group') {
    editSettings((_settings, p) => { p.persona_descriptions[id].connections = [{ type, id: key, vendorConnection: true }]; });
}
async function resolve(selection = character, owner = session) { return readPersonaContext(owner, { selection }); }
async function apply(document, extra = {}, owner = session, guard) {
    return applyPersonaContext(owner, { selection: document.selection, expectedRevision: document.revision, ...extra }, guard);
}
function settingsBytes() { return fs.readFileSync(path.join(directories.root, 'settings.json')); }

beforeAll(async () => {
    enabled = process.env.SILLYTAVERN_API_V1_ENABLED;
    process.env.SILLYTAVERN_API_V1_ENABLED = 'true';
    setConfigFilePath(path.resolve('default/config.yaml'));
    const app = express();
    app.use(express.json());
    app.use((request, _response, next) => { request.user = { directories, profile: { handle: 'persona-context-test' } }; next(); });
    app.use('/api/v1', router);
    server = await new Promise(resolve => { const listening = app.listen(0, '127.0.0.1', () => resolve(listening)); });
    base = `http://127.0.0.1:${server.address().port}/api/v1`;
});
beforeEach(() => {
    clearGenerations();
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-persona-context-'));
    directories = Object.fromEntries(Object.entries(USER_DIRECTORY_TEMPLATE).map(([key, value]) => [key, path.join(root, value)]));
    for (const directory of Object.values(directories)) fs.mkdirSync(directory, { recursive: true });
    writeSettings(directories, {
        username: 'Custom active alias', user_avatar: 'current.png',
        oai_settings: { openai_model: 'provider-private-model', openai_api_key: 'provider-private-key', custom_url: 'https://private.invalid' },
        extension_settings: { privateExtension: { secret: 'extension-private' } },
        privateTop: { keep: true },
        power_user: {
            personas: { 'current.png': 'Current', 'fallback.png': 'Default', 'connected.png': 'Connected', 'second.png': 'Second', 'locked.png': 'Locked' },
            // Source precedence follows descriptor enumeration, not the name catalog.
            persona_descriptions: {
                'second.png': { vendor: { keep: 'second' }, description: 'Second text' },
                'connected.png': { role: 2, vendor: { keep: true }, depth: 6, description: 'Connected text', position: 1, lorebook: '' },
                'current.png': { description: 'Current text' }, 'fallback.png': { description: 'Default text' }, 'locked.png': { description: 'Locked text' },
            },
            default_persona: null, persona_auto_lock: false, persona_allow_multi_connections: false,
            persona_description: 'Active snapshot', persona_description_position: 9,
            privatePower: { keep: true },
        },
    });
    session = { handle: 'persona-context-test', directories, settings: readSettings(directories), extensionSettings: {}, userName: 'Custom active alias', characterAvatar: '' };
    for (const id of Object.keys(readSettings(directories).power_user.personas)) fs.writeFileSync(path.join(directories.avatars, id), image);
    fs.writeFileSync(path.join(directories.characters, 'hero.png'), writeCard(image, JSON.stringify({ name: 'Hero', data: { name: 'Hero', extensions: { vendor: true } } })));
    fs.mkdirSync(path.join(directories.chats, character.id), { recursive: true });
    file = path.join(directories.chats, character.id, `${character.chatId}.jsonl`);
    rows = [
        { user_name: 'Historical alias', character_name: 'Hero', vendorHeader: ['keep'], chat_metadata: { vendor: { keep: true }, variables: { old: 1 } } },
        { name: 'Historical user', is_user: true, mes: 'Old text', extra: { vendor: ['keep'] } },
        { name: 'Hero', is_user: false, mes: 'Reply', swipes: ['First', 'Reply'], swipe_id: 1, opaque: true },
    ];
    saveRows(file, rows);
    groupFile = path.join(directories.groups, `${group.id}.json`);
    fs.writeFileSync(groupFile, JSON.stringify({ name: 'Team', members: ['hero.png'], chats: ['shared'], chat_id: 'shared', vendor: { keep: true } }));
    groupChat = path.join(directories.groupChats, `${group.chatId}.jsonl`);
    saveRows(groupChat, rows);
});
afterEach(() => { jest.restoreAllMocks(); clearGenerations(); fs.rmSync(root, { recursive: true, force: true }); });
afterAll(async () => {
    if (server) await new Promise(resolve => server.close(resolve));
    if (enabled === undefined) delete process.env.SILLYTAVERN_API_V1_ENABLED; else process.env.SILLYTAVERN_API_V1_ENABLED = enabled;
});

describe('read-only source-derived Persona context resolution', () => {
    test('publishes exact private-field-free documents and the existing catalog envelope through explicit POST routes', async () => {
        connect();
        const settings = settingsBytes(), transcript = fs.readFileSync(file);
        const response = await fetch(`${base}/personas/context/resolve`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ selection: character }) });
        expect(response.status).toBe(200);
        const document = await response.json();
        expect(Object.keys(document).sort()).toEqual(['autoLock', 'chatRevision', 'choices', 'lockedId', 'needsApply', 'personaRevision', 'proposedId', 'reason', 'revision', 'selectedId', 'selection', 'warnings']);
        expect(document).toMatchObject({ selection: character, selectedId: 'current.png', proposedId: 'connected.png', reason: 'connection', choices: [], autoLock: false, lockedId: '', needsApply: true });
        expect(document.personaRevision).toBe(listPersonas(session).revision);
        expect(JSON.stringify(document)).not.toMatch(/provider-private|extension-private|private\.invalid|persona-context-test/);
        expect(settingsBytes()).toEqual(settings); expect(fs.readFileSync(file)).toEqual(transcript);
        const capabilities = await (await fetch(`${base}/capabilities`)).json();
        expect(capabilities.resources.personaContext).toBe(true);
        const activated = await fetch(`${base}/personas/context/activate`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ selection: character, expectedRevision: document.revision }) });
        expect(activated.status).toBe(200);
        const result = await activated.json();
        expect(Object.keys(result).sort()).toEqual(['catalog', 'context', 'greeting']);
        expect(result.greeting).toMatchObject({ refreshed: false, chatRevision: result.context.chatRevision, warnings: { macroWarnings: [], regexWarnings: [], macroStateChanges: { local: false, global: false } } });
        expect(Object.keys(result.catalog).sort()).toEqual(['defaultId', 'personas', 'revision', 'selectedId', 'username']);
        expect(result.catalog.selectedId).toBe('connected.png');
    });

    test.each([
        ['chat', true, true, true, 'locked.png'],
        ['connection', false, true, true, 'connected.png'],
        ['default', false, false, true, 'fallback.png'],
        ['current', false, false, false, 'current.png'],
    ])('%s takes the correct chat > connection > default > current priority', async (reason, lock, connection, fallback, proposedId) => {
        if (lock) { rows[0].chat_metadata.persona = 'locked.png'; saveRows(file, rows); }
        if (connection) connect();
        if (fallback) editSettings((_settings, p) => { p.default_persona = 'fallback.png'; });
        expect(await resolve()).toMatchObject({ reason, proposedId });
    });

    test('repairs in avatar filename order, excluding unregistered images and registered non-images', async () => {
        fs.unlinkSync(path.join(directories.avatars, 'current.png'));
        fs.writeFileSync(path.join(directories.avatars, '00-arbitrary.png'), image);
        editSettings((_settings, p) => { p.personas['01-not-an-image.txt'] = 'Not an avatar'; });
        fs.writeFileSync(path.join(directories.avatars, '01-not-an-image.txt'), 'not an avatar');
        const before = settingsBytes(), transcript = fs.readFileSync(file), avatars = fs.readdirSync(directories.avatars);
        const document = await resolve();
        expect(document).toMatchObject({ selectedId: 'current.png', proposedId: 'connected.png', reason: 'current', needsApply: true });
        expect(settingsBytes()).toEqual(before); expect(fs.readdirSync(directories.avatars)).toEqual(avatars);
        expect((await apply(document)).catalog).toMatchObject({ selectedId: 'connected.png', username: 'Connected' });
        expect(fs.readFileSync(file)).toEqual(transcript);
        expect(fs.existsSync(path.join(directories.avatars, 'current.png'))).toBe(false);
    });

    test.each([character, group])('plans repair before a competing $kind lock, but replaces it only with explicit auto-lock activation', async selection => {
        const target = selection.kind === 'character' ? file : groupChat;
        rows[0].chat_metadata.persona = 'locked.png'; saveRows(target, rows);
        fs.unlinkSync(path.join(directories.avatars, 'current.png'));
        fs.unlinkSync(path.join(directories.avatars, 'second.png'));
        connect('second.png', selection.kind === 'character' ? 'hero.png' : group.id);
        const ordinary = await resolve(selection);
        expect(ordinary).toMatchObject({ reason: 'chat', proposedId: 'locked.png', choices: [] });
        expect(ordinary.warnings).not.toContainEqual(expect.stringContaining('connected'));
        editSettings((_settings, p) => { p.persona_auto_lock = true; p.default_persona = 'missing.png'; });
        const before = settingsBytes(), transcript = fs.readFileSync(target), plan = await resolve(selection);
        expect(plan).toMatchObject({ selectedId: 'current.png', proposedId: 'connected.png', reason: 'current', lockedId: 'locked.png', needsApply: true });
        await expect(apply(ordinary)).rejects.toMatchObject({ status: 409 });
        expect(settingsBytes()).toEqual(before); expect(fs.readFileSync(target)).toEqual(transcript);
        const result = await apply(plan);
        expect(result.catalog).toMatchObject({ selectedId: 'connected.png', defaultId: '', username: 'Connected' });
        expect(result.context).toMatchObject({ reason: 'chat', lockedId: 'connected.png', needsApply: false });
        expect(stored(target)).toEqual([{ ...rows[0], chat_metadata: { ...rows[0].chat_metadata, persona: 'connected.png' } }, ...rows.slice(1)]);
    });

    test('repair auto-lock preempts multi-choice and default, and pins the repair avatar until activation', async () => {
        fs.unlinkSync(path.join(directories.avatars, 'current.png'));
        connect('second.png'); connect('locked.png');
        editSettings((_settings, p) => { p.persona_allow_multi_connections = true; p.default_persona = 'fallback.png'; });
        expect(await resolve()).toMatchObject({ reason: 'choice', choices: [{ id: 'second.png' }, { id: 'locked.png' }] });
        editSettings((_settings, p) => { p.persona_auto_lock = true; });
        const before = settingsBytes(), transcript = fs.readFileSync(file), plan = await resolve();
        expect(plan).toMatchObject({ reason: 'current', proposedId: 'connected.png', choices: [], lockedId: '' });
        await expect(apply(plan, { personaId: 'second.png' })).rejects.toMatchObject({ status: 400 });
        fs.unlinkSync(path.join(directories.avatars, 'connected.png'));
        await expect(apply(plan)).rejects.toMatchObject({ status: 409 });
        expect(settingsBytes()).toEqual(before); expect(fs.readFileSync(file)).toEqual(transcript);
    });

    test('keeps an unavailable current avatar and custom alias rather than importing an arbitrary existing avatar', async () => {
        editSettings((settings, p) => { settings.user_avatar = 'unregistered.png'; settings.username = 'Keep this alias'; p.personas = {}; p.persona_descriptions = {}; });
        fs.writeFileSync(path.join(directories.avatars, 'arbitrary.png'), image);
        const document = await resolve(), settings = settingsBytes();
        expect(document).toMatchObject({ selectedId: 'unregistered.png', proposedId: '', reason: 'none', needsApply: false });
        expect(document.warnings.length).toBeGreaterThan(0);
        const result = await apply(document);
        expect(result.catalog).toMatchObject({ selectedId: 'unregistered.png', username: 'Keep this alias' });
        expect(settingsBytes()).toEqual(settings);
    });

    test('uses actual card avatars and group IDs, matching connection.id without filtering its type', async () => {
        connect('connected.png', 'hero', 'character');
        expect((await resolve()).reason).toBe('current');
        connect('connected.png', 'hero.png', 'group');
        expect((await resolve()).proposedId).toBe('connected.png');
        connect('second.png', 'team', 'character');
        expect(await resolve(group)).toMatchObject({ reason: 'connection', proposedId: 'second.png' });
    });

    test('uses descriptor order for multiple connections when source multi-choice is disabled', async () => {
        connect(); connect('second.png');
        expect(await resolve()).toMatchObject({ reason: 'connection', proposedId: 'second.png', choices: [] });
    });

    test('resolve never writes, creates missing avatars, clears references or executes generation work', async () => {
        connect();
        editSettings((_settings, p) => { p.default_persona = 'missing-default.png'; });
        rows[0].chat_metadata.persona = 'missing-lock.png'; saveRows(file, rows);
        fs.unlinkSync(path.join(directories.avatars, 'connected.png'));
        const settings = settingsBytes(), transcript = fs.readFileSync(file), avatars = fs.readdirSync(directories.avatars);
        const rename = jest.spyOn(fs, 'renameSync'), write = jest.spyOn(fs, 'writeFileSync'), mkdir = jest.spyOn(fs, 'mkdirSync');
        const first = await resolve(); expect(await resolve()).toEqual(first);
        expect(first).toMatchObject({ reason: 'current', proposedId: 'current.png', lockedId: 'missing-lock.png', needsApply: true });
        expect(first.warnings).toHaveLength(3);
        expect(first.warnings.every(message => message.length <= 1024)).toBe(true);
        expect(rename).not.toHaveBeenCalled(); expect(write).not.toHaveBeenCalled(); expect(mkdir).not.toHaveBeenCalled();
        expect(settingsBytes()).toEqual(settings); expect(fs.readFileSync(file)).toEqual(transcript); expect(fs.readdirSync(directories.avatars)).toEqual(avatars);
    });

    test.each([
        {}, { selection: character, unexpected: true }, { selection: { ...character, extra: true } },
        { selection: { kind: 'global', id: 'hero', chatId: 'room' } }, { selection: { ...character, id: '../escape' } },
        { selection: { kind: 'character', id: 'hero' } }, { selection: character, personaId: 'connected.png' },
    ])('rejects an inexact resolve input %#', async input => { await expect(readPersonaContext(session, input)).rejects.toMatchObject({ status: 400 }); });
});

describe('explicit choices, fallback, cleanup and scoped auto-lock', () => {
    test('requires an explicit available choice, and returns a genuinely fresh unresolved choice when auto-lock is disabled', async () => {
        connect(); connect('second.png');
        editSettings((_settings, p) => { p.persona_allow_multi_connections = true; });
        const document = await resolve(), before = settingsBytes(), transcript = fs.readFileSync(file);
        expect(document).toMatchObject({ reason: 'choice', proposedId: '', needsApply: true, choices: [{ id: 'second.png', name: 'Second' }, { id: 'connected.png', name: 'Connected' }] });
        await expect(apply(document)).rejects.toMatchObject({ status: 409, code: 'confirmation_required', retryable: false });
        for (const personaId of ['fallback.png', '../escape.png', null]) await expect(apply(document, { personaId })).rejects.toMatchObject({ status: 400 });
        expect(settingsBytes()).toEqual(before);
        const result = await apply(document, { personaId: 'connected.png' });
        expect(result.catalog).toMatchObject({ selectedId: 'connected.png', username: 'Connected' });
        expect(result.context).toEqual(await resolve());
        expect(result.context).toMatchObject({ reason: 'choice', selectedId: 'connected.png', proposedId: '', needsApply: true });
        expect(fs.readFileSync(file)).toEqual(transcript);
    });

    test.each(['default', 'current'])('None falls back to an available %s instead of auto-picking a connected Persona', async mode => {
        connect(); connect('second.png');
        editSettings((_settings, p) => { p.persona_allow_multi_connections = true; if (mode === 'default') p.default_persona = 'fallback.png'; });
        const result = await apply(await resolve(), { personaId: '' });
        expect(result.catalog.selectedId).toBe(mode === 'default' ? 'fallback.png' : 'current.png');
        expect(result.catalog.username).toBe(mode === 'default' ? 'Default' : 'Custom active alias');
    });

    test('does not accept personaId, even None, when no multi-choice is required', async () => {
        const document = await resolve(), before = settingsBytes();
        await expect(apply(document, { personaId: '' })).rejects.toMatchObject({ status: 400 });
        expect(settingsBytes()).toEqual(before);
    });

    test('clears only unavailable chat/default references on explicit apply and never activates an unavailable default', async () => {
        connect();
        rows[0].chat_metadata.persona = 'missing-chat.png'; saveRows(file, rows);
        editSettings((_settings, p) => { p.default_persona = 'fallback.png'; });
        fs.unlinkSync(path.join(directories.avatars, 'fallback.png'));
        const other = path.join(path.dirname(file), 'other.jsonl'); fs.copyFileSync(file, other);
        const otherBytes = fs.readFileSync(other), descriptor = readSettings(directories).power_user.persona_descriptions['fallback.png'];
        const result = await apply(await resolve());
        expect(result.catalog).toMatchObject({ selectedId: 'connected.png', defaultId: '' });
        expect(result.context.lockedId).toBe('');
        expect(stored()[0].chat_metadata).toEqual({ vendor: { keep: true }, variables: { old: 1 } });
        expect(stored().slice(1)).toEqual(rows.slice(1));
        expect(fs.readFileSync(other)).toEqual(otherBytes);
        expect(readSettings(directories).power_user.persona_descriptions['fallback.png']).toEqual(descriptor);
        expect(fs.existsSync(path.join(directories.avatars, 'fallback.png'))).toBe(false);
    });

    test('cleanup with no available candidate retains the current identifier, alias and active description snapshot', async () => {
        rows[0].chat_metadata.persona = 'missing-lock.png'; saveRows(file, rows);
        editSettings((_settings, p) => { p.personas = {}; p.persona_descriptions = {}; p.default_persona = 'missing-default.png'; });
        const document = await resolve();
        expect(document).toMatchObject({ reason: 'none', proposedId: '', needsApply: true });
        const result = await apply(document), settings = readSettings(directories);
        expect(result.catalog).toMatchObject({ selectedId: 'current.png', username: 'Custom active alias', defaultId: '' });
        expect(settings.power_user.persona_description).toBe('Active snapshot');
        expect(stored()[0].chat_metadata).toEqual({ vendor: { keep: true }, variables: { old: 1 } });
        expect(stored().slice(1)).toEqual(rows.slice(1));
    });

    test('ignores unavailable connections before deciding whether multi-choice is necessary', async () => {
        connect(); connect('second.png');
        editSettings((_settings, p) => { p.persona_allow_multi_connections = true; });
        fs.unlinkSync(path.join(directories.avatars, 'second.png'));
        const document = await resolve();
        expect(document).toMatchObject({ reason: 'connection', proposedId: 'connected.png', choices: [] });
        expect(document.warnings).toHaveLength(1);
        expect((await apply(document)).catalog.selectedId).toBe('connected.png');
    });

    test.each(['character', 'group'])('auto-locks only the scoped %s metadata, preserving every opaque field and row', async kind => {
        const selection = kind === 'group' ? group : character, target = kind === 'group' ? groupChat : file;
        connect('connected.png', kind === 'group' ? 'team' : 'hero.png');
        editSettings((_settings, p) => { p.persona_auto_lock = true; });
        const unselected = kind === 'group' ? file : groupChat, other = fs.readFileSync(unselected), groupBytes = fs.readFileSync(groupFile);
        const result = await apply(await resolve(selection));
        expect(result.context).toMatchObject({ reason: 'chat', lockedId: 'connected.png', selectedId: 'connected.png', needsApply: false });
        expect(stored(target)).toEqual([{ ...rows[0], chat_metadata: { ...rows[0].chat_metadata, persona: 'connected.png' } }, ...rows.slice(1)]);
        expect(fs.readFileSync(unselected)).toEqual(other); expect(fs.readFileSync(groupFile)).toEqual(groupBytes);
    });

    test('reuses native legacy member-name and group-id chat normalization without rewriting the descriptor', async () => {
        const selection = { ...group, chatId: group.id }, target = path.join(directories.groupChats, `${group.id}.jsonl`);
        fs.writeFileSync(groupFile, JSON.stringify({ name: 'Legacy team', members: ['Hero'], vendor: { keep: true } }));
        saveRows(target, rows.slice(1));
        connect('connected.png', group.id, 'character');
        editSettings((_settings, p) => { p.persona_auto_lock = true; });
        const descriptor = fs.readFileSync(groupFile), transcript = fs.readFileSync(target), document = await resolve(selection);
        expect(document).toMatchObject({ selection, reason: 'connection', proposedId: 'connected.png' });
        expect(fs.readFileSync(target)).toEqual(transcript);
        const result = await apply(document);
        expect(result.context).toMatchObject({ reason: 'chat', selectedId: 'connected.png', lockedId: 'connected.png' });
        expect(stored(target)).toEqual([{ chat_metadata: { persona: 'connected.png' } }, ...rows.slice(1)]);
        expect(fs.readFileSync(groupFile)).toEqual(descriptor);
    });

    test('adds one proper metadata header to a headerless group without losing the first row or opaque rows', async () => {
        saveRows(groupChat, rows.slice(1));
        connect('connected.png', 'team');
        editSettings((_settings, p) => { p.persona_auto_lock = true; });
        const document = await resolve(group);
        expect(stored(groupChat)).toEqual(rows.slice(1));
        await apply(document);
        expect(stored(groupChat)).toEqual([{ chat_metadata: { persona: 'connected.png' } }, ...rows.slice(1)]);
    });

    test.each([character, group])('accepts legacy null locks for $kind without locking an unbound current Persona', async selection => {
        rows[0].chat_metadata.persona = null;
        const target = selection.kind === 'group' ? groupChat : file;
        saveRows(target, rows);
        const before = settingsBytes(), transcript = fs.readFileSync(target), document = await resolve(selection);
        expect(document).toMatchObject({ lockedId: '', reason: 'current', needsApply: false });
        expect((await apply(document)).catalog.username).toBe('Custom active alias');
        expect(settingsBytes().equals(before)).toBe(true);
        expect(fs.readFileSync(target).equals(transcript)).toBe(true);
        editSettings((_settings, p) => { p.persona_auto_lock = true; });
        const ready = await resolve(selection), prepared = settingsBytes();
        expect(ready).toMatchObject({ reason: 'current', autoLock: true, needsApply: false });
        await apply(ready);
        expect(fs.readFileSync(target)).toEqual(transcript);
        expect(settingsBytes()).toEqual(prepared);
        expect(readSettings(directories).username).toBe('Custom active alias');
    });

    test.each([character, group])('None retains the unbound current Persona without auto-locking $kind', async selection => {
        connect('connected.png', selection.kind === 'group' ? 'team' : 'hero.png');
        connect('second.png', selection.kind === 'group' ? 'team' : 'hero.png');
        editSettings((_settings, p) => { p.persona_allow_multi_connections = true; p.persona_auto_lock = true; });
        const target = selection.kind === 'group' ? groupChat : file, before = settingsBytes(), transcript = fs.readFileSync(target);
        const result = await apply(await resolve(selection), { personaId: '' });
        expect(result.catalog).toMatchObject({ selectedId: 'current.png', username: 'Custom active alias' });
        expect(result.context).toMatchObject({ reason: 'choice', lockedId: '', needsApply: true });
        expect(settingsBytes()).toEqual(before); expect(fs.readFileSync(target)).toEqual(transcript);
    });

    test('None still auto-locks an actual default resolution instead of the connected choices', async () => {
        connect(); connect('second.png');
        editSettings((_settings, p) => {
            p.persona_allow_multi_connections = true; p.persona_auto_lock = true; p.default_persona = 'fallback.png';
        });
        const result = await apply(await resolve(), { personaId: '' });
        expect(result.catalog).toMatchObject({ selectedId: 'fallback.png', username: 'Default' });
        expect(result.context).toMatchObject({ reason: 'chat', lockedId: 'fallback.png', needsApply: false });
        expect(stored()).toEqual([{ ...rows[0], chat_metadata: { ...rows[0].chat_metadata, persona: 'fallback.png' } }, ...rows.slice(1)]);
    });

    test.each(['connection', 'default', 'repair'])('still auto-locks a same-ID %s binding or a repaired current avatar', async reason => {
        editSettings((_settings, p) => {
            p.persona_auto_lock = true;
            if (reason === 'default') p.default_persona = 'current.png';
        });
        if (reason === 'connection') connect('current.png');
        if (reason === 'repair') fs.unlinkSync(path.join(directories.avatars, 'current.png'));
        const document = await resolve();
        expect(document.needsApply).toBe(true);
        const result = await apply(document), id = reason === 'repair' ? 'connected.png' : 'current.png';
        expect(result.context).toMatchObject({ reason: 'chat', selectedId: id, lockedId: id, needsApply: false });
        expect(stored()).toEqual([{ ...rows[0], chat_metadata: { ...rows[0].chat_metadata, persona: id } }, ...rows.slice(1)]);
        expect(result.catalog.username).toBe(reason === 'repair' ? 'Connected' : 'Custom active alias');
    });

    test('keeps same-ID aliases and byte-identical files on no-op, including headerless groups', async () => {
        saveRows(groupChat, rows.slice(1));
        for (const selection of [character, group]) {
            const document = await resolve(selection), target = selection.kind === 'group' ? groupChat : file;
            const before = settingsBytes(), transcript = fs.readFileSync(target), settingsStat = fs.statSync(path.join(directories.root, 'settings.json')), chatStat = fs.statSync(target);
            expect(document.needsApply).toBe(false);
            expect((await apply(document)).catalog.username).toBe('Custom active alias');
            expect(settingsBytes()).toEqual(before); expect(fs.readFileSync(target)).toEqual(transcript);
            expect(fs.statSync(path.join(directories.root, 'settings.json')).mtimeMs).toBe(settingsStat.mtimeMs); expect(fs.statSync(target).mtimeMs).toBe(chatStat.mtimeMs);
        }
        rows[0].chat_metadata.persona = 'current.png'; saveRows(file, rows);
        expect((await apply(await resolve())).catalog.username).toBe('Custom active alias');
    });
});

describe('source pristine greeting integration on explicit context identity switches', () => {
    function greetingCard() {
        fs.writeFileSync(path.join(directories.characters, 'hero.png'), writeCard(image, JSON.stringify({ spec: 'chara_card_v2', spec_version: '2.0', data: {
            name: 'Hero', first_mes: 'Hello {{user}} {{incvar::greeted}}', alternate_greetings: ['Alternate {{user}}'], extensions: { vendor: true },
        } }), { preserveSpec: true }));
        saveRows(file, [rows[0], { name: 'Hero', is_user: false, is_system: false, mes: 'Original greeting', extra: { old: true }, opaque: 'discard old greeting' }]);
    }

    test('refreshes only the selected pristine character chat with the newly applied identity and returns its fresh revision', async () => {
        greetingCard(); connect();
        editSettings((_settings, p) => { p.persona_auto_lock = true; });
        const other = path.join(path.dirname(file), 'untouched.jsonl'); fs.copyFileSync(file, other); const otherBytes = fs.readFileSync(other);
        const result = await apply(await resolve()), saved = stored();
        expect(result.greeting).toMatchObject({ refreshed: true, chatRevision: result.context.chatRevision, warnings: { macroStateChanges: { local: true, global: false } } });
        expect(result.context).toEqual(await resolve());
        expect(saved[0]).toEqual({ ...rows[0], chat_metadata: { ...rows[0].chat_metadata, persona: 'connected.png', variables: { old: 1, greeted: 1 } } });
        expect(saved[1]).toMatchObject({ name: 'Hero', is_user: false, is_system: false, mes: 'Hello Connected 1', swipes: ['Hello Connected 1', 'Alternate Connected'], swipe_id: 0 });
        expect(saved[1]).not.toHaveProperty('opaque'); expect(saved[1].extra).toEqual({});
        expect(fs.readFileSync(other)).toEqual(otherBytes);
        expect(session.userName).toBe('Custom active alias');
    });

    test('explicit source character selection retains acknowledged CHARACTER_EDITED variable effects', async () => {
        greetingCard();
        const result = await selectSourcePersona(session, { characterId: 'hero', chatId: 'room' }, 'connected.png', listPersonas(session).revision,
            { assertActive() {}, async emit(event) {
                if (event !== 'character_edited') return;
                const before = { metadata: stored()[0].chat_metadata, globals: readSettings(directories).extension_settings.variables?.global ?? {} };
                const after = { metadata: { ...before.metadata, variables: { ...before.metadata.variables, hook: 'kept' } }, globals: { hook: 'global' } };
                writeChat(file, [{ ...rows[0], chat_metadata: after.metadata }, stored()[1]]);
                editSettings(settings => { settings.extension_settings.variables = { global: after.globals }; });
                return { before, after, metadataSaved: true };
            } });
        expect(result.greeting.refreshed).toBe(true);
        expect(stored()[1].mes).toBe('Hello Connected 1');
        expect(stored()[0].chat_metadata.variables).toEqual({ old: 1, hook: 'kept', greeted: 1 });
        expect(readSettings(directories).extension_settings.variables.global).toEqual({ hook: 'global' });
        expect(result.context).toEqual(await resolve());
    });

    test.each(['user', 'system'])('explicit Persona selection awaits the single %s-row edit hook without replacing history', async role => {
        greetingCard(); const values = stored(); values[1][role === 'user' ? 'is_user' : 'is_system'] = true; saveRows(file, values);
        const transcript = fs.readFileSync(file), events = [];
        const result = await selectSourcePersona(session, { characterId: 'hero', chatId: 'room' }, 'connected.png', listPersonas(session).revision,
            { assertActive() {}, async emit(event, args) { await Promise.resolve(); events.push(event); args[0].detail.character.first_mes = 'Not a replacement'; } });
        expect(events).toEqual(['character_edited']); expect(result.greeting.refreshed).toBe(false);
        expect(fs.readFileSync(file)).toEqual(transcript); expect(result.context).toEqual(await resolve());
    });

    test('same-identity context activation retains aliases and never rebuilds a pristine greeting or executes its macros', async () => {
        greetingCard(); connect('current.png');
        const before = fs.readFileSync(file), settings = settingsBytes();
        const result = await apply(await resolve());
        expect(result.catalog.username).toBe('Custom active alias'); expect(result).not.toHaveProperty('greeting');
        expect(fs.readFileSync(file)).toEqual(before); expect(settingsBytes()).toEqual(settings);
    });

    test('a genuine group identity switch leaves its single greeting untouched instead of running character refresh', async () => {
        greetingCard(); saveRows(groupChat, [rows[0], { name: 'Hero', is_user: false, mes: 'Group greeting', opaque: true }]);
        connect('connected.png', group.id); const before = fs.readFileSync(groupChat);
        const result = await apply(await resolve(group));
        expect(result.catalog.selectedId).toBe('connected.png'); expect(result).not.toHaveProperty('greeting');
        expect(fs.readFileSync(groupChat)).toEqual(before);
        expect(readSettings(directories).extension_settings.variables?.global?.greeted).toBeUndefined();
    });

    test('ordinary context-free select/save never scan or rebuild existing character greetings', () => {
        greetingCard(); const before = fs.readFileSync(file);
        selectPersona(session, 'connected.png', listPersonas(session).revision);
        savePersona(session, 'connected.png', { expectedRevision: listPersonas(session).revision, name: 'Renamed Connected', description: 'Updated description' });
        expect(fs.readFileSync(file)).toEqual(before);
        expect(readSettings(directories).username).toBe('Renamed Connected');
    });
});

describe('explicit source Persona group reload', () => {
    const selection = { groupId: 'team', chatId: 'shared' };
    let decoy, decoyBytes;
    beforeEach(() => {
        fs.writeFileSync(path.join(directories.characters, 'hero.png'), writeCard(image, JSON.stringify({ spec: 'chara_card_v2', spec_version: '2.0', data: {
            name: 'Hero', first_mes: 'Hello {{user}} {{incvar::greeted}}', extensions: {},
        } }), { preserveSpec: true }));
        fs.writeFileSync(groupFile, JSON.stringify({ name: 'Team', members: ['hero.png'], chats: ['shared', 'decoy'], chat_id: 'decoy' }));
        decoy = path.join(directories.groupChats, 'decoy.jsonl');
        saveRows(decoy, rows); decoyBytes = fs.readFileSync(decoy);
    });
    const choose = options => selectSourcePersona(session, selection, 'connected.png', listPersonas(session).revision, { assertActive: () => {}, ...options });

    test('awaits first-message hooks for the attached empty chat and reports only authoritative published rows', async () => {
        fs.writeFileSync(groupChat, '');
        const events = [];
        const result = await choose({ emit: async (event, args, staged) => {
            events.push([event, args]);
            if (event === 'character_first_message_selected') {
                expect(readSettings(directories).user_avatar).toBe('connected.png');
                expect(staged.metadata).toHaveProperty('integrity');
                expect(staged.messages).toEqual([]);
                expect(staged.globals).toEqual({});
                await Promise.resolve();
                args[0].output = 'Hook {{user}} {{incvar::greeted}}';
            } else if (event === 'message_received' || event === 'character_message_rendered') {
                expect(staged.greeting.mes).toBe('Hook Connected 1');
                expect(staged.messages).toEqual([staged.greeting]);
                expect(fs.readFileSync(groupChat, 'utf8')).toBe('');
            } else if (event === 'chat_id_changed') {
                const published = stored(groupChat);
                expect(published[1].mes).toBe('Hook Connected 1');
                published[0].chat_metadata.listener = { kept: true };
                published.push({ name: 'Hero', is_user: false, mes: 'Newer listener row' });
                saveRows(groupChat, published);
            }
        } });
        expect(events.map(([event]) => event)).toEqual(['character_first_message_selected', 'message_received', 'character_message_rendered', 'chat_id_changed', 'group_chat_created']);
        expect(events[1][1]).toEqual([0, 'first_message']);
        expect(events[2][1]).toEqual([0, 'first_message']);
        expect(events[3][1]).toEqual(['shared']);
        expect(result.groupReload).toMatchObject({ groupId: 'team', chatId: 'shared', created: true, chatRevision: result.context.chatRevision,
            messages: stored(groupChat).slice(1), metadata: stored(groupChat)[0].chat_metadata });
        expect(result.context).toEqual(await resolve(group));
        expect(fs.readFileSync(decoy)).toEqual(decoyBytes);
    });

    test.each(['historical', 'header-only', 'headerless', 'tainted'])('reloads an untainted %s attachment without regenerating or rewriting its transcript', async kind => {
        const values = kind === 'header-only' ? [rows[0]] : kind === 'headerless' ? rows.slice(1)
            : kind === 'tainted' ? [{ ...rows[0], chat_metadata: { tainted: true } }, rows[1]] : rows;
        saveRows(groupChat, values); const before = fs.readFileSync(groupChat), events = [];
        const result = await choose({ emit: async (event, args) => { events.push([event, args]); } });
        expect(result.catalog.selectedId).toBe('connected.png');
        if (kind === 'tainted') {
            expect(result.groupReload).toBeUndefined(); expect(events).toEqual([]);
        } else {
            expect(result.groupReload).toMatchObject({ groupId: 'team', chatId: 'shared', created: false, chatRevision: result.context.chatRevision });
            expect(result.groupReload.messages).toEqual(kind === 'headerless' ? values : values.slice(1));
            expect(events).toEqual([['chat_id_changed', ['shared']]]);
        }
        expect(result.context).toEqual(await resolve(group));
        expect(fs.readFileSync(groupChat)).toEqual(before);
        expect(fs.readFileSync(decoy)).toEqual(decoyBytes);
    });

    test('does not replay a completed empty group reload on a same-identity selection', async () => {
        fs.writeFileSync(groupChat, ''); const emit = jest.fn();
        const result = await choose({ emit });
        expect(result).toMatchObject({ catalog: { selectedId: 'connected.png' }, groupReload: { created: true } });
        const published = fs.readFileSync(groupChat);
        emit.mockClear();
        const retained = await choose({ emit });
        expect(retained.groupReload).toBeUndefined(); expect(emit).not.toHaveBeenCalled();
        expect(fs.readFileSync(groupChat)).toEqual(published);
        expect(fs.readFileSync(decoy)).toEqual(decoyBytes);
    });

    test.each(['cancel', 'hook failure', 'changed Persona', 'changed transcript'])('preserves uncertainty and does not publish stale greetings after %s', async failure => {
        fs.writeFileSync(groupChat, ''); let cancelled = false; const events = [];
        await expect(choose({ assertActive: () => { if (cancelled) throw Error('Owner cancelled'); }, emit: async event => {
            events.push(event);
            if (event !== 'character_first_message_selected') return;
            await Promise.resolve();
            if (failure === 'cancel') cancelled = true;
            else if (failure === 'hook failure') throw Error('Hook failed');
            else if (failure === 'changed Persona') editSettings(settings => { settings.username = 'Concurrent alias'; });
            else saveRows(groupChat, rows);
        } })).rejects.toMatchObject({ status: 409, code: 'unknown' });
        expect(events).toEqual(['character_first_message_selected']);
        expect(fs.readFileSync(groupChat)).toEqual(failure === 'changed transcript' ? Buffer.from(rows.map(row => JSON.stringify(row)).join('\n') + '\n') : Buffer.alloc(0));
        expect(readSettings(directories).user_avatar).toBe('connected.png');
        expect(fs.readFileSync(decoy)).toEqual(decoyBytes);
    });

    test('cancels before selection without publishing identity or group messages', async () => {
        fs.writeFileSync(groupChat, ''); const before = settingsBytes(), emit = jest.fn();
        await expect(choose({ assertActive: () => { throw Error('Owner cancelled'); }, emit })).rejects.toThrow('Owner cancelled');
        expect(settingsBytes()).toEqual(before); expect(emit).not.toHaveBeenCalled();
        expect(fs.readFileSync(groupChat, 'utf8')).toBe('');
    });

    test('keeps an auto-lock header published to an empty attachment instead of treating it as fresh', async () => {
        fs.writeFileSync(groupChat, ''); editSettings((_settings, p) => { p.persona_auto_lock = true; });
        const events = [];
        const result = await choose({ emit: async (event, args) => { events.push([event, args]); } });
        expect(result.groupReload).toMatchObject({ created: false, messages: [], chatRevision: result.context.chatRevision });
        expect(stored(groupChat)).toEqual([{ chat_metadata: { persona: 'connected.png' } }]);
        expect(result.context).toEqual(await resolve(group));
        expect(events).toEqual([['chat_id_changed', ['shared']]]);
        expect(fs.readFileSync(decoy)).toEqual(decoyBytes);
    });
});

describe('Persona context isolation and stale-state fences', () => {
    test('reads latest provider-only changes after awaited native group normalization', async () => {
        connect('connected.png', group.id);
        const document = await resolve(group), descriptor = fs.readFileSync(groupFile);
        const pending = apply(document);
        editSettings(settings => { settings.oai_settings.openai_model = 'provider-edited-during-group-await'; settings.privateTop.changedDuringAwait = true; });
        const result = await pending;
        expect(result.catalog.selectedId).toBe('connected.png');
        expect(readSettings(directories).oai_settings.openai_model).toBe('provider-edited-during-group-await');
        expect(readSettings(directories).privateTop.changedDuringAwait).toBe(true);
        expect(fs.readFileSync(groupFile)).toEqual(descriptor);
    });

    test('preserves latest provider/private fields, descriptor order and old catalog keys without returning secrets', async () => {
        connect();
        const document = await resolve(), oldRevision = document.personaRevision, original = readSettings(directories);
        editSettings(settings => { settings.oai_settings.openai_model = 'new-private-model'; settings.privateTop.changed = true; });
        expect((await resolve()).personaRevision).toBe(oldRevision);
        const result = await apply(document), settings = readSettings(directories);
        expect(settings.oai_settings.openai_model).toBe('new-private-model'); expect(settings.privateTop).toEqual({ keep: true, changed: true });
        expect(settings.power_user.persona_descriptions).toEqual(original.power_user.persona_descriptions);
        expect(Object.keys(settings.power_user.persona_descriptions)).toEqual(Object.keys(original.power_user.persona_descriptions));
        expect(settings.extension_settings).toEqual(original.extension_settings); expect(settings.power_user.privatePower).toEqual({ keep: true });
        expect(settings.power_user).toMatchObject({ persona_description: 'Connected text', persona_description_position: 0, persona_description_depth: 6, persona_description_role: 2 });
        expect(result.context.personaRevision).toBe(result.catalog.revision);
        expect(JSON.stringify(result)).not.toMatch(/private-model|private-key|extension-private|private\.invalid/);
    });

    test.each(['persona_auto_lock', 'persona_allow_multi_connections'])('%s participates in the existing Persona revision and context token', async field => {
        const document = await resolve();
        editSettings((_settings, p) => { p[field] = true; });
        expect(listPersonas(session).revision).not.toBe(document.personaRevision);
        await expect(apply(document)).rejects.toMatchObject({ status: 409, code: 'conflict' });
    });

    test.each(['persona', 'transcript', 'card', 'avatar removal', 'avatar replacement', 'account', 'chat selection'])('rejects stale %s without publishing a context mutation', async change => {
        connect(); const document = await resolve();
        let owner = session, extra = {};
        if (change === 'persona') editSettings((_settings, p) => { p.personas['connected.png'] = 'Changed'; });
        if (change === 'transcript') fs.appendFileSync(file, JSON.stringify({ mes: 'Concurrent' }) + '\n');
        if (change === 'card') fs.writeFileSync(path.join(directories.characters, 'hero.png'), writeCard(image, JSON.stringify({ name: 'Changed card' })));
        if (change === 'avatar removal') fs.unlinkSync(path.join(directories.avatars, 'connected.png'));
        if (change === 'avatar replacement') fs.writeFileSync(path.join(directories.avatars, 'connected.png'), Buffer.concat([image, Buffer.from('replacement')]));
        if (change === 'account') owner = { ...session, handle: 'another-account' };
        if (change === 'chat selection') { fs.copyFileSync(file, path.join(path.dirname(file), 'other.jsonl')); extra = { selection: { ...character, chatId: 'other' } }; }
        const before = settingsBytes(), transcript = fs.readFileSync(file);
        await expect(apply(document, extra, owner)).rejects.toMatchObject({ status: 409, code: 'conflict' });
        expect(settingsBytes()).toEqual(before); expect(fs.readFileSync(file)).toEqual(transcript);
    });

    test('binds the token to the account root even when every resource byte is copied', async () => {
        connect(); const document = await resolve(), otherRoot = `${root}-other`;
        fs.cpSync(root, otherRoot, { recursive: true });
        const otherDirectories = Object.fromEntries(Object.entries(directories).map(([key, value]) => [key, path.join(otherRoot, path.relative(root, value))]));
        try {
            const owner = { ...session, directories: otherDirectories }, before = fs.readFileSync(path.join(otherDirectories.root, 'settings.json'));
            await expect(apply(document, {}, owner)).rejects.toMatchObject({ code: 'conflict' });
            expect(fs.readFileSync(path.join(otherDirectories.root, 'settings.json'))).toEqual(before);
        } finally { fs.rmSync(otherRoot, { recursive: true, force: true }); }
    });

    test.each(['revision', 'membership', 'attachment'])('rejects changed group %s', async change => {
        connect('connected.png', 'team'); const document = await resolve(group);
        const value = JSON.parse(fs.readFileSync(groupFile, 'utf8'));
        if (change === 'revision') value.vendor.new = true;
        if (change === 'membership') value.members.push('other.png');
        if (change === 'attachment') value.chats = [];
        fs.writeFileSync(groupFile, JSON.stringify(value));
        const before = settingsBytes(), transcript = fs.readFileSync(groupChat);
        await expect(apply(document)).rejects.toMatchObject({ status: change === 'attachment' ? 404 : 409 });
        expect(settingsBytes()).toEqual(before); expect(fs.readFileSync(groupChat)).toEqual(transcript);
    });

    test('rechecks ownership, account and revisions after the async boundary', async () => {
        connect(); let calls = 0;
        const document = await resolve(), before = settingsBytes();
        await expect(apply(document, {}, session, () => { if (++calls === 2) throw new Error('owner disposed'); })).rejects.toThrow('owner disposed');
        expect(settingsBytes()).toEqual(before);
        calls = 0;
        await expect(apply(document, {}, session, () => { if (++calls === 2) session.handle = 'changed-account'; })).rejects.toMatchObject({ code: 'conflict' });
        session.handle = 'persona-context-test';
        calls = 0;
        await expect(apply(document, {}, session, () => { if (++calls === 2) editSettings((_settings, p) => { p.persona_auto_lock = true; }); })).rejects.toMatchObject({ code: 'conflict' });
        expect(readSettings(directories).user_avatar).toBe('current.png');
    });
});

describe('safe complete snapshots and nonretryable publication uncertainty', () => {
    test.each([character, group].flatMap(selection => [127, 128].map(count => [selection, count])))('preflights missing descriptors before context activation for %j with %i orphan descriptors', async (selection, count) => {
        editSettings((_settings, p) => {
            p.persona_descriptions = Object.fromEntries(Array.from({ length: count }, (_, index) => [`orphan-${index}.png`, { description: 'Retained' }]));
            p.default_persona = 'connected.png'; p.persona_auto_lock = true;
        });
        const document = await resolve(selection), before = settingsBytes(), target = selection.kind === 'group' ? groupChat : file, transcript = fs.readFileSync(target);
        expect(document).toMatchObject({ proposedId: 'connected.png', needsApply: true });
        if (count === 128) {
            await expect(apply(document)).rejects.toMatchObject({ status: 413, code: 'validation' });
            expect(settingsBytes()).toEqual(before); expect(fs.readFileSync(target)).toEqual(transcript);
            expect(await resolve(selection)).toEqual(document);
        } else {
            expect((await apply(document)).catalog.selectedId).toBe('connected.png');
            expect(Object.keys(readSettings(directories).power_user.persona_descriptions)).toHaveLength(128);
            expect(stored(target)[0].chat_metadata.persona).toBe('connected.png');
        }
    });

    test('rejects activation when a missing descriptor would exceed the byte limit before saving settings or a lock', async () => {
        editSettings((_settings, p) => {
            const descriptors = Object.fromEntries(Array.from({ length: 127 }, (_, index) => [`orphan-${index}.png`, { padding: '' }]));
            const padding = Math.floor((4 * 1024 * 1024 - Buffer.byteLength(JSON.stringify(descriptors))) / 127);
            for (const descriptor of Object.values(descriptors)) descriptor.padding = 'x'.repeat(padding);
            descriptors['orphan-0.png'].padding += 'x'.repeat(4 * 1024 * 1024 - Buffer.byteLength(JSON.stringify(descriptors)));
            p.persona_descriptions = descriptors; p.default_persona = 'connected.png'; p.persona_auto_lock = true;
        });
        const document = await resolve(), before = settingsBytes(), transcript = fs.readFileSync(file);
        await expect(apply(document)).rejects.toMatchObject({ status: 413, code: 'validation' });
        expect(settingsBytes().equals(before)).toBe(true); expect(fs.readFileSync(file)).toEqual(transcript);
    });

    test.each([
        ['invalid JSONL', '{bad json}\n'], ['invalid UTF-8', Buffer.from([0xff, 0xfe])],
        ['invalid metadata', JSON.stringify({ chat_metadata: [] })], ['invalid lock', JSON.stringify({ chat_metadata: { persona: '../unsafe.png' } })],
        ['unexpected metadata row', JSON.stringify({ chat_metadata: {} }) + '\n' + JSON.stringify({ chat_metadata: {} })],
        ['missing character header', JSON.stringify({ mes: 'Headerless' })],
    ])('fails closed on %s', async (_name, bytes) => {
        fs.writeFileSync(file, bytes); const before = settingsBytes();
        await expect(resolve()).rejects.toMatchObject({ status: 422 });
        expect(settingsBytes()).toEqual(before); expect(fs.readFileSync(file)).toEqual(Buffer.from(bytes));
    });

    test.each(['invalid JSON', 'invalid UTF-8', 'array personas', 'null descriptor', 'invalid connection', 'invalid auto-lock'])('rejects corrupt stored settings: %s', async mode => {
        if (mode === 'invalid JSON') fs.writeFileSync(path.join(directories.root, 'settings.json'), '{invalid');
        else if (mode === 'invalid UTF-8') fs.writeFileSync(path.join(directories.root, 'settings.json'), Buffer.from([0xff]));
        else editSettings((_settings, p) => {
            if (mode === 'array personas') p.personas = [];
            if (mode === 'null descriptor') p.persona_descriptions['current.png'] = null;
            if (mode === 'invalid connection') p.persona_descriptions['current.png'].connections = [{ type: 'character', id: 123 }];
            if (mode === 'invalid auto-lock') p.persona_auto_lock = 'true';
        });
        const before = settingsBytes(); await expect(resolve()).rejects.toMatchObject({ status: 422, code: 'storage' }); expect(settingsBytes()).toEqual(before);
    });

    test.each(['resolve corruption', 'activate corruption', 'resolve replacement', 'activate replacement'])('binds the native settings merge to the inspected bytes: %s', async mode => {
        connect(); const document = await resolve(), settingsPath = path.join(directories.root, 'settings.json'), transcript = fs.readFileSync(file);
        const nativeRead = fs.readFileSync; let replaced = false;
        const replacement = mode.endsWith('corruption') ? '{corrupt settings' : JSON.stringify({ ...readSettings(directories), username: 'Concurrent alias' });
        jest.spyOn(fs, 'readFileSync').mockImplementation((target, ...options) => {
            if (target === settingsPath && !replaced) { replaced = true; fs.writeFileSync(settingsPath, replacement); }
            return nativeRead(target, ...options);
        });
        await expect(mode.startsWith('activate') ? apply(document) : resolve()).rejects.toMatchObject({ status: 409, code: 'conflict' });
        expect(replaced).toBe(true); expect(nativeRead(settingsPath, 'utf8')).toBe(replacement); expect(nativeRead(file)).toEqual(transcript);
    });

    test.each(['names', 'description bytes'])('rejects catalog %s above the native limit with 413', async limit => {
        editSettings((_settings, p) => {
            p.personas = Object.fromEntries(Array.from({ length: limit === 'names' ? 129 : 128 }, (_, index) => [`registered-${index}.png`, `Persona ${index}`]));
            if (limit === 'description bytes') p.persona_descriptions = Object.fromEntries(Object.keys(p.personas).map(id => [id, { description: 'x'.repeat(32768) }]));
        });
        const before = settingsBytes();
        await expect(resolve()).rejects.toMatchObject({ status: 413, code: 'validation' });
        expect(settingsBytes().equals(before)).toBe(true);
    });

    test.each(['members', 'chats', 'disabled_members'])('fails closed on corrupt group %s', async key => {
        const value = JSON.parse(fs.readFileSync(groupFile, 'utf8'));
        value[key] = key === 'disabled_members' ? ['../unsafe-avatar.png'] : key === 'chats' ? ['../unsafe-chat'] : 'not-an-array';
        fs.writeFileSync(groupFile, JSON.stringify(value));
        const before = settingsBytes(), transcript = fs.readFileSync(groupChat);
        await expect(resolve(group)).rejects.toMatchObject({ status: 422, code: 'storage' });
        expect(settingsBytes()).toEqual(before); expect(fs.readFileSync(groupChat)).toEqual(transcript);
    });

    test.each(['settings', 'avatar', 'character', 'chat', 'group'])('rejects symlink %s storage without following it', async kind => {
        const target = kind === 'settings' ? path.join(directories.root, 'settings.json') : kind === 'avatar' ? path.join(directories.avatars, 'current.png')
            : kind === 'character' ? path.join(directories.characters, 'hero.png') : kind === 'group' ? groupFile : file;
        const original = `${target}.original`; fs.renameSync(target, original); fs.symlinkSync(original, target, 'file');
        await expect(resolve(kind === 'group' ? group : character)).rejects.toMatchObject({ status: 422 });
        expect(fs.readFileSync(original)).toEqual(fs.readFileSync(target));
    });

    test.each(['bytes', 'rows'])('refuses an incomplete transcript snapshot beyond the %s limit', async limit => {
        if (limit === 'bytes') fs.writeFileSync(file, JSON.stringify({ chat_metadata: {} }) + '\n' + JSON.stringify({ mes: 'x'.repeat(8 * 1024 * 1024) }));
        else saveRows(file, [rows[0], ...Array.from({ length: 10001 }, () => ({ mes: 'row' }))]);
        await expect(resolve()).rejects.toMatchObject({ status: 413 });
    });

    test('preserves all 10000 allowed messages when changing only the metadata lock', async () => {
        connect(); editSettings((_settings, p) => { p.persona_auto_lock = true; });
        const messages = Array.from({ length: 10000 }, (_, index) => ({ mes: `Message ${index}`, opaque: { index } }));
        saveRows(file, [rows[0], ...messages]);
        await apply(await resolve());
        expect(stored().slice(1)).toEqual(messages);
    });

    test('rejects a planned metadata header exceeding the snapshot bound before any settings publication', async () => {
        connect(); editSettings((_settings, p) => { p.persona_auto_lock = true; });
        const header = JSON.stringify(rows[0]), empty = JSON.stringify({ mes: '' });
        const padding = 8 * 1024 * 1024 - Buffer.byteLength(header) - 1 - Buffer.byteLength(empty);
        fs.writeFileSync(file, header + '\n' + JSON.stringify({ mes: 'x'.repeat(padding) }));
        const document = await resolve(), before = settingsBytes(), transcript = fs.readFileSync(file);
        await expect(apply(document)).rejects.toMatchObject({ status: 413 });
        expect(settingsBytes().equals(before)).toBe(true); expect(fs.readFileSync(file).equals(transcript)).toBe(true);
    });

    test.each(['character chat', 'character other chat', 'group chat shared by another group', 'group other chat'])('fences settings and locks before active and unresolved %s admissions', async mode => {
        const grouped = mode.startsWith('group'), selection = grouped ? group : character;
        connect('connected.png', grouped ? 'team' : 'hero.png');
        editSettings((_settings, p) => { p.persona_auto_lock = true; });
        const document = await resolve(selection), before = settingsBytes(), transcript = fs.readFileSync(grouped ? groupChat : file);
        createGeneration({ handle: session.handle, characterId: mode === 'group chat shared by another group' ? 'another-group' : selection.id,
            targetKind: grouped ? 'group' : 'character', chatId: mode.endsWith('other chat') ? 'another-chat' : selection.chatId,
            clientRequestId: `context-${mode}`, type: 'normal', directories });
        for (const state of ['active', 'unresolved']) {
            await expect(apply(document)).rejects.toMatchObject({ status: 409, code: 'conflict', message: expect.stringContaining(state) });
            expect(settingsBytes()).toEqual(before); expect(fs.readFileSync(grouped ? groupChat : file)).toEqual(transcript);
            clearGenerations();
        }
    });

    test('reports unknown without retry or rollback when chat publication fails after settings activation', async () => {
        connect(); editSettings((_settings, p) => { p.persona_auto_lock = true; });
        const document = await resolve(), transcript = fs.readFileSync(file), rename = fs.renameSync;
        let chatAttempts = 0;
        jest.spyOn(fs, 'renameSync').mockImplementation((source, destination) => {
            if (destination === file) { chatAttempts++; throw Object.assign(new Error('Test chat publication failed'), { code: 'EIO' }); }
            return rename(source, destination);
        });
        await expect(apply(document)).rejects.toMatchObject({ status: 409, code: 'unknown', retryable: false, message: expect.stringMatching(/Inspect.*Do not automatically retry/) });
        expect(chatAttempts).toBe(1); expect(readSettings(directories).user_avatar).toBe('connected.png'); expect(fs.readFileSync(file)).toEqual(transcript);
    });

    test('reports uncertainty when avatar availability changes after settings-only activation', async () => {
        connect(); const document = await resolve(), transcript = fs.readFileSync(file); let calls = 0;
        await expect(apply(document, {}, session, () => {
            if (++calls === 3) fs.unlinkSync(path.join(directories.avatars, 'connected.png'));
        })).rejects.toMatchObject({ code: 'unknown', retryable: false });
        expect(readSettings(directories).user_avatar).toBe('connected.png');
        expect(fs.readFileSync(file)).toEqual(transcript);
    });

    test('does not roll back completed settings and chat publication if ownership is subsequently lost', async () => {
        connect(); editSettings((_settings, p) => { p.persona_auto_lock = true; });
        const document = await resolve(); let calls = 0;
        await expect(apply(document, {}, session, () => { if (++calls === 4) throw new Error('owner lost after chat'); })).rejects.toMatchObject({ code: 'unknown', retryable: false });
        expect(readSettings(directories).user_avatar).toBe('connected.png');
        expect(stored()[0].chat_metadata.persona).toBe('connected.png');
    });

    test.each(['owner', 'avatar', 'group', 'admission'])('does not publish a lock after a post-settings %s change and reports partial uncertainty', async change => {
        const selection = change === 'group' ? group : character, target = change === 'group' ? groupChat : file;
        connect('connected.png', change === 'group' ? 'team' : 'hero.png');
        editSettings((_settings, p) => { p.persona_auto_lock = true; });
        const document = await resolve(selection), transcript = fs.readFileSync(target); let calls = 0;
        const guard = () => {
            if (++calls !== (change === 'group' ? 4 : 3)) return;
            if (change === 'owner') throw new Error('owner lost after settings');
            if (change === 'avatar') fs.unlinkSync(path.join(directories.avatars, 'connected.png'));
            if (change === 'group') { const value = JSON.parse(fs.readFileSync(groupFile, 'utf8')); value.members.push('other.png'); fs.writeFileSync(groupFile, JSON.stringify(value)); }
            if (change === 'admission') createGeneration({ handle: session.handle, characterId: character.id, chatId: character.chatId, clientRequestId: 'post-settings-admission', type: 'normal', directories });
        };
        await expect(apply(document, {}, session, guard)).rejects.toMatchObject({ code: 'unknown', retryable: false });
        expect(readSettings(directories).user_avatar).toBe('connected.png'); expect(fs.readFileSync(target)).toEqual(transcript);
    });
});
