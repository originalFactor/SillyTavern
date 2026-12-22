import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterAll, beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { router } from '../dist/src/endpoints/api-v1.js';
import { readSettings, writeSettings } from '../dist/src/headless/session.js';
import { write as writeCard } from '../dist/src/character-card-parser.js';
import { setConfigFilePath } from '../dist/src/util.js';
import { serverDirectory } from '../dist/src/server-directory.js';

let root, directories, server, base, previousEnabled;
const digest = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const message = mes => ({ name: 'Aria', original_avatar: 'Aria.png', is_user: false, mes, extra: { reasoning: 'raw reasoning', opaque: { keep: true } } });
const transcriptFile = group => group ? path.join(directories.groupChats, 'Chat.jsonl') : path.join(directories.chats, 'Aria', 'Chat.jsonl');
const renderPath = group => group ? '/groups/Display/chats/Chat/render' : '/chats/Chat/render';
const snapshotPath = group => group ? '/groups/Display/chats/Chat/snapshot' : '/chats/Chat/snapshot?characterId=Aria';
const renderBody = (group, options = {}) => ({ ...(group ? {} : { characterId: 'Aria' }), ...options });
async function request(route, body) {
    const response = await fetch(base + route, body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { status: response.status, value: await response.json() };
}

beforeAll(async () => {
    previousEnabled = process.env.SILLYTAVERN_API_V1_ENABLED;
    process.env.SILLYTAVERN_API_V1_ENABLED = 'true';
    setConfigFilePath(path.join(serverDirectory, 'default/config.yaml'));
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-chat-render-revision-'));
    directories = { root, worlds: path.join(root, 'worlds'), characters: path.join(root, 'characters'), chats: path.join(root, 'chats'), groups: path.join(root, 'groups'), groupChats: path.join(root, 'group-chats') };
    for (const directory of Object.values(directories)) fs.mkdirSync(directory, { recursive: true });
    fs.mkdirSync(path.join(directories.chats, 'Aria'));
    fs.writeFileSync(path.join(directories.characters, 'Aria.png'), writeCard(fs.readFileSync(path.join(serverDirectory, 'default/content/default_Seraphina.png')), JSON.stringify({ name: 'Aria', description: 'Display revision fixture' }), { preserveSpec: true }));
    fs.writeFileSync(path.join(directories.groups, 'Display.json'), JSON.stringify({ name: 'Display', members: ['Aria.png'], disabled_members: [], chats: ['Chat'], chat_id: 'Chat' }));
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.user = { profile: { handle: 'render-revision' }, directories }; next(); });
    app.use('/api/v1', router);
    server = await new Promise(resolve => { const listening = app.listen(0, '127.0.0.1', () => resolve(listening)); });
    base = `http://127.0.0.1:${server.address().port}/api/v1`;
});
beforeEach(() => {
    writeSettings(directories, {
        username: 'Reader', main_api: 'openai', oai_settings: {},
        power_user: { context: { story_string: '{{description}}' } },
        extension_settings: { regex: [{ placement: [2], findRegex: '/raw/g', replaceString: 'display', trimStrings: [], markdownOnly: true }] },
    });
});
afterAll(async () => {
    if (server) {
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
    }
    if (root) fs.rmSync(root, { recursive: true, force: true });
    if (previousEnabled === undefined) delete process.env.SILLYTAVERN_API_V1_ENABLED;
    else process.env.SILLYTAVERN_API_V1_ENABLED = previousEnabled;
});

const routes = [
    ['character POST', false, false, '/chats/Chat/render', { characterId: 'Aria', after: 0, limit: 1 }],
    ['character GET', false, false, '/chats/Chat?characterId=Aria&render=true&after=0&limit=1', undefined],
    ['group with metadata', true, false, '/groups/Display/chats/Chat/render', { after: 0, limit: 1 }],
    ['headerless group', true, true, '/groups/Display/chats/Chat/render', { limit: 1 }],
];
describe('transcript revisions on read-only display pages', () => {
    test.each(routes.flatMap(route => ['append', 'replace'].map(change => [...route, change])))('%s preserves the parsed-byte revision during concurrent file changes (case %#)', async (_name, group, headerless, route, body, change) => {
        const file = transcriptFile(group);
        const rows = [...(headerless ? [] : [{ chat_metadata: { variables: {}, opaque: 'preserved' } }]), message('raw source')];
        const before = rows.map(row => JSON.stringify(row)).join('\r\n') + '\r\n';
        fs.writeFileSync(file, before);
        const updated = change === 'append' ? [...rows, message('raw appended')] : [...rows.slice(0, -1), message('raw replaced')];
        const after = updated.map(row => JSON.stringify(row)).join('\n');
        const originalRead = fs.readFileSync;
        let changed = false;
        const spy = jest.spyOn(fs, 'readFileSync').mockImplementation((...args) => {
            const bytes = originalRead(...args);
            if (!changed && args[0] === file) {
                changed = true;
                if (change === 'append') fs.appendFileSync(file, JSON.stringify(message('raw appended')));
                else {
                    fs.writeFileSync(file + '.replacement', after);
                    fs.renameSync(file + '.replacement', file);
                }
            }
            return bytes;
        });
        let response;
        try { response = await request(route, body); }
        finally { spy.mockRestore(); }
        expect(changed).toBe(true);
        expect(response.status).toBe(200);
        expect(response.value).toMatchObject({ revision: digest(before), headerPresent: !headerless, total: rows.length, hasMore: false, nextBefore: null });
        expect(response.value.messages).toHaveLength(1);
        expect(response.value.messages[0]).toMatchObject({ ...rows.at(-1), index: headerless ? 0 : 1 });
        expect(group ? response.value.views[0].display : response.value.messages[0].native_display).toBe('display source');
        const currentBytes = fs.readFileSync(file);
        expect(digest(currentBytes)).not.toBe(response.value.revision);
        const snapshot = await request(snapshotPath(group));
        expect(snapshot.status).toBe(200);
        expect(snapshot.value.revision).toBe(digest(currentBytes));
        const current = await request(renderPath(group), renderBody(group, { before: 100, limit: 1 }));
        expect(current.status).toBe(200);
        expect(current.value.revision).toBe(snapshot.value.revision);
        expect(current.value.messages[0].mes).toBe(change === 'append' ? 'raw appended' : 'raw replaced');
        expect(fs.readFileSync(file)).toEqual(currentBytes);
    });

    test.each([false, true])('keeps one whole-file revision across pages and includes exact whitespace and metadata bytes (group=%s)', async group => {
        const file = transcriptFile(group);
        const rows = [{ chat_metadata: { variables: {}, opaque: 'first' } }, message('raw first'), message('raw second')];
        const original = rows.map(row => ' ' + JSON.stringify(row)).join('\r\n') + '\r\n';
        fs.writeFileSync(file, original);
        const first = await request(renderPath(group), renderBody(group, { after: 0, limit: 1 }));
        const second = await request(renderPath(group), renderBody(group, { after: 1, limit: 1 }));
        expect(first.status).toBe(200); expect(second.status).toBe(200);
        expect(first.value).toMatchObject({ revision: digest(original), headerPresent: true, total: 3, hasMore: true });
        expect(second.value).toMatchObject({ revision: first.value.revision, total: 3, hasMore: false });
        expect(first.value.messages[0].mes).toBe('raw first');
        expect(second.value.messages[0].mes).toBe('raw second');
        const reformatted = rows.map(row => JSON.stringify(row)).join('\n');
        fs.writeFileSync(file, reformatted);
        const formatted = await request(renderPath(group), renderBody(group, { after: 0, limit: 1 }));
        expect(formatted.status).toBe(200);
        expect(formatted.value.messages).toEqual(first.value.messages);
        expect(formatted.value.revision).toBe(digest(reformatted));
        expect(formatted.value.revision).not.toBe(first.value.revision);
        rows[0].chat_metadata.opaque = 'changed metadata';
        const changed = rows.map(row => JSON.stringify(row)).join('\n');
        fs.writeFileSync(file, changed);
        const metadata = await request(renderPath(group), renderBody(group, { after: 0, limit: 1 }));
        expect(metadata.status).toBe(200);
        expect(metadata.value.messages).toEqual(first.value.messages);
        expect(metadata.value.revision).toBe(digest(changed));
        expect(metadata.value.revision).not.toBe(formatted.value.revision);
        expect(fs.readFileSync(file, 'utf8')).toBe(changed);
    });

    test.each([false, true])('does not treat the transcript revision as a display-context revision (group=%s)', async group => {
        const file = transcriptFile(group);
        const raw = [{ chat_metadata: { variables: {} } }, message('raw')].map(row => JSON.stringify(row)).join('\n');
        fs.writeFileSync(file, raw);
        const settings = readSettings(directories);
        settings.extension_settings.regex[0].replaceString = '{{input}}';
        writeSettings(directories, settings);
        const first = await request(renderPath(group), renderBody(group, { after: 0, nativeContext: { input: 'first draft' } }));
        const second = await request(renderPath(group), renderBody(group, { after: 0, nativeContext: { input: 'second draft' } }));
        expect(first.status).toBe(200); expect(second.status).toBe(200);
        expect(first.value.revision).toBe(digest(raw));
        expect(second.value.revision).toBe(first.value.revision);
        expect(group ? first.value.views[0].display : first.value.messages[0].native_display).toBe('first draft');
        expect(group ? second.value.views[0].display : second.value.messages[0].native_display).toBe('second draft');
        expect(fs.readFileSync(file, 'utf8')).toBe(raw);
    });

    test('hashes an empty group file without hashing the synthetic macro header', async () => {
        const file = transcriptFile(true);
        fs.writeFileSync(file, '');
        const rendered = await request(renderPath(true), {});
        expect(rendered.status).toBe(200);
        expect(rendered.value).toMatchObject({ revision: digest(''), headerPresent: false, messages: [], total: 0, hasMore: false, nextBefore: null, views: [], warnings: [] });
        const snapshot = await request(snapshotPath(true));
        expect(snapshot.status).toBe(200);
        expect(snapshot.value.revision).toBe(rendered.value.revision);
        expect(fs.readFileSync(file, 'utf8')).toBe('');
    });

    test.each([false, true])('retains paged access beyond the complete-snapshot byte and message limits (group=%s)', async group => {
        const file = transcriptFile(group);
        const rows = [{ chat_metadata: { variables: {} }, opaqueHeader: 'x'.repeat(8 * 1024 * 1024) }, ...Array.from({ length: 10001 }, (_, index) => message(`raw ${index}`))];
        const raw = rows.map(row => JSON.stringify(row)).join('\n');
        fs.writeFileSync(file, raw);
        const response = await request(renderPath(group), renderBody(group, { before: rows.length, limit: 1 }));
        expect(response.status).toBe(200);
        expect(response.value).toMatchObject({ revision: digest(raw), headerPresent: true, total: rows.length, hasMore: true, nextBefore: rows.length - 1 });
        expect(response.value.messages[0]).toMatchObject({ index: rows.length - 1, mes: 'raw 10000' });
        expect(group ? response.value.views[0].display : response.value.messages[0].native_display).toBe('display 10000');
        expect((await request(snapshotPath(group))).status).toBe(413);
        expect(fs.readFileSync(file, 'utf8')).toBe(raw);
    });
});
