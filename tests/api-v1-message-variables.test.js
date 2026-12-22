import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from '@jest/globals';
import { router } from '../dist/src/endpoints/api-v1.js';
import { clearGenerations, createGeneration, fail } from '../dist/src/headless/generation-store.js';
import { writeChat } from '../dist/src/headless/session.js';
import { setConfigFilePath } from '../dist/src/util.js';

let root, directories, server, base, previousEnabled;
const targets = ['character', 'group'];
const endpoint = (kind, index = '1', group = 'team') => kind === 'character'
    ? `/chats/chat/messages/${index}/variables?characterId=ada`
    : `/groups/${group}/chats/shared/messages/${index}/variables`;
const file = kind => kind === 'character' ? path.join(directories.chats, 'ada', 'chat.jsonl') : path.join(directories.groupChats, 'shared.jsonl');
const descriptor = group => path.join(directories.groups, `${group}.json`);
const rows = kind => fs.readFileSync(file(kind), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
const seed = () => [
    { chat_metadata: { variables: { local: 'keep' }, opaque: ['metadata'] }, vendorHeader: true },
    { name: 'Ada', mes: 'Selected text', swipes: ['Other text', 'Selected text'], swipe_id: 1, variables: [{ other: { intact: true } }, { remove: true, nested: { old: 3 } }], swipe_info: [{ opaque: 1 }, { opaque: 2 }], extra: { reasoning: 'keep' }, opaque: true },
    { mes: 'Unrelated row', variables: [{ untouched: true }], extra: { provider: 'must-not-leak' } },
];
async function request(url, body) {
    const response = await fetch(base + url, body === undefined ? {} : { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { status: response.status, value: await response.json(), cache: response.headers.get('cache-control') };
}
const edit = (state, variables = state.variables) => ({ expectedRevision: state.revision, variables });

beforeAll(async () => {
    setConfigFilePath(path.resolve('default/config.yaml'));
    previousEnabled = process.env.SILLYTAVERN_API_V1_ENABLED;
    process.env.SILLYTAVERN_API_V1_ENABLED = 'true';
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-message-variables-'));
    directories = { root, ...Object.fromEntries(['chats', 'groupChats', 'groups', 'characters'].map(key => [key, path.join(root, key)])) };
    for (const directory of Object.values(directories)) fs.mkdirSync(directory, { recursive: true });
    fs.mkdirSync(path.join(directories.chats, 'ada'));
    fs.writeFileSync(path.join(root, 'settings.json'), JSON.stringify({ oai_settings: { custom_api_key: 'must-not-leak' } }));
    const app = express();
    app.use(express.json({ limit: '8mb', strict: false }));
    app.use((req, _res, next) => { req.user = { profile: { handle: 'message-variables' }, directories }; next(); });
    app.use('/api/v1', router);
    server = await new Promise(resolve => { const listening = app.listen(0, '127.0.0.1', () => resolve(listening)); });
    base = `http://127.0.0.1:${server.address().port}/api/v1`;
});
beforeEach(() => {
    clearGenerations();
    fs.rmSync(path.join(root, 'api-v1-generations'), { recursive: true, force: true });
    for (const kind of targets) writeChat(file(kind), seed());
    for (const group of ['team', 'other']) fs.writeFileSync(descriptor(group), JSON.stringify({ name: group, members: [], chat_id: 'shared', chats: ['shared'], opaque: true }));
});
afterAll(async () => {
    clearGenerations();
    if (server) await new Promise(resolve => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
    if (previousEnabled === undefined) delete process.env.SILLYTAVERN_API_V1_ENABLED; else process.env.SILLYTAVERN_API_V1_ENABLED = previousEnabled;
});

describe('native selected-message variable endpoints', () => {
    test.each(targets)('%s returns only selected swipe variables and preserves every unrelated field on replacement', async kind => {
        const before = rows(kind);
        const read = await request(endpoint(kind));
        expect(read.status).toBe(200);
        expect(read.cache).toBe('no-store');
        expect(read.value).toEqual({ revision: expect.any(String), index: 1, swipeId: 1, variables: before[1].variables[1] });
        const variables = JSON.parse('{"文字🙂":{"array":[null,false,1,"é"],"__proto__":"data"},"constructor":{"safe":true},"macro":"{{setvar::never::run}}"}');
        const saved = await request(endpoint(kind), edit(read.value, variables));
        expect(saved.status).toBe(200);
        expect(saved.value).toEqual({ revision: expect.any(String), index: 1, swipeId: 1, variables });
        expect(saved.value.revision).not.toBe(read.value.revision);
        expect((await request(endpoint(kind))).value).toEqual(saved.value);
        before[1].variables[1] = variables;
        expect(rows(kind)).toEqual(before);
        expect(JSON.stringify(saved.value)).not.toContain('must-not-leak');
    });

    test.each(targets)('%s rejects the metadata header and uses canonical paged row indexes', async kind => {
        expect((await request(endpoint(kind, '0'))).status).toBe(400);
        expect((await request(endpoint(kind, '3'))).status).toBe(404);
        for (const index of ['01', '-1', '1.0', '1e0', '+1', '9007199254740992']) expect((await request(endpoint(kind, encodeURIComponent(index)))).status).toBe(400);
        expect((await request(endpoint(kind, '2'))).value).toMatchObject({ index: 2, swipeId: 0, variables: { untouched: true } });
    });

    test('headerless group row zero remains headerless, while character headers remain mandatory', async () => {
        const message = { mes: 'Legacy group', opaque: true };
        writeChat(file('group'), [message]);
        const state = (await request(endpoint('group', '0'))).value;
        expect(state).toEqual({ revision: expect.any(String), index: 0, swipeId: 0, variables: {} });
        expect((await request(endpoint('group', '0'), edit(state, { added: 1 }))).status).toBe(200);
        expect(rows('group')).toEqual([{ ...message, variables: [{ added: 1 }] }]);
        writeChat(file('character'), [message]);
        expect((await request(endpoint('character', '0'))).status).toBe(422);
    });

    test.each(targets)('%s normalizes legacy numeric maps while retaining the unselected slot', async kind => {
        const before = rows(kind);
        before[1].variables = { 0: { keep: ['legacy'] }, 1: { old: true } };
        writeChat(file(kind), before);
        const state = (await request(endpoint(kind))).value;
        expect(state.variables).toEqual({ old: true });
        expect((await request(endpoint(kind), edit(state, {}))).status).toBe(200);
        before[1].variables = [{ keep: ['legacy'] }, {}];
        expect(rows(kind)).toEqual(before);
    });

    test.each(targets)('%s handles missing and null containers/slots without losing unselected nulls', async kind => {
        for (const mode of ['absent', 'null', 'missing-slot', 'null-slot']) {
            const before = seed();
            if (mode === 'absent') delete before[1].variables;
            else if (mode === 'null') before[1].variables = null;
            else if (mode === 'missing-slot') before[1].variables = [{ other: true }];
            else before[1].variables = [null, null, { trailing: true }];
            writeChat(file(kind), before);
            const state = (await request(endpoint(kind))).value;
            expect(state.variables).toEqual({});
            expect((await request(endpoint(kind), edit(state, { saved: true }))).status).toBe(200);
            const expected = mode === 'null-slot' ? [null, { saved: true }, { trailing: true }] : mode === 'missing-slot' ? [{ other: true }, { saved: true }] : [{}, { saved: true }];
            expect(rows(kind)[1].variables).toEqual(expected);
        }
    });

    test.each(targets)('%s conflicts on full transcript drift, not just variable drift', async kind => {
        for (const change of [
            value => { value[1].mes = 'Changed text'; },
            value => { value[0].chat_metadata.opaque = 'Changed metadata'; },
            value => { value[2].extra.opaque = true; },
            value => { value[1].swipe_id = 0; },
            value => { value[1].variables[0].other.intact = false; },
            value => { value.splice(1, 0, { mes: 'Inserted' }); },
            value => { value.splice(1, 1); },
            value => { value.splice(1); },
        ]) {
            writeChat(file(kind), seed());
            const state = (await request(endpoint(kind))).value;
            const changed = rows(kind); change(changed); writeChat(file(kind), changed);
            const bytes = fs.readFileSync(file(kind));
            expect((await request(endpoint(kind), edit(state, { stale: true }))).status).toBe(409);
            expect(fs.readFileSync(file(kind))).toEqual(bytes);
        }
    });

    test.each(targets)('%s byte-only transcript drift also invalidates an inspected revision', async kind => {
        const state = (await request(endpoint(kind))).value;
        const bytes = Buffer.concat([fs.readFileSync(file(kind)), Buffer.from('\n\n')]);
        fs.writeFileSync(file(kind), bytes);
        expect((await request(endpoint(kind), edit(state))).status).toBe(409);
        expect(fs.readFileSync(file(kind))).toEqual(bytes);
    });

    test('group revision binds the selected descriptor and shared attachment mutations conflict', async () => {
        const state = (await request(endpoint('group'))).value;
        const group = JSON.parse(fs.readFileSync(descriptor('team'), 'utf8')); group.opaque = false;
        fs.writeFileSync(descriptor('team'), JSON.stringify(group));
        expect((await request(endpoint('group'), edit(state))).status).toBe(409);
        const refreshed = (await request(endpoint('group'))).value;
        expect((await request(endpoint('group', '1', 'other'), edit(refreshed))).status).toBe(409);
        const other = (await request(endpoint('group', '1', 'other'))).value;
        expect((await request(endpoint('group', '1', 'other'), edit(other, { shared: true }))).status).toBe(200);
        expect((await request(endpoint('group'), edit(refreshed))).status).toBe(409);
        expect((await request(endpoint('group'))).value.variables).toEqual({ shared: true });
        group.chats = []; fs.writeFileSync(descriptor('team'), JSON.stringify(group));
        expect((await request(endpoint('group'))).status).toBe(404);
    });

    test.each(targets)('%s rejects malformed PUT fields and values without changing bytes', async kind => {
        const state = (await request(endpoint(kind))).value;
        const bytes = fs.readFileSync(file(kind));
        for (const body of [null, [], {}, { variables: {} }, { expectedRevision: 4, variables: {} }, { expectedRevision: state.revision }, ...[null, [], 'text', 5].map(variables => edit(state, variables)), { ...edit(state), swipeId: 0 }, { ...edit(state), experimental: false }, { ...edit(state), provider: {} }]) {
            expect((await request(endpoint(kind), body)).status).toBe(400);
            expect(fs.readFileSync(file(kind))).toEqual(bytes);
        }
        expect((await request(endpoint(kind), { ...edit(state), expectedRevision: '' })).status).toBe(409);
    });

    test.each(targets)('%s rejects corrupt variable containers and selected swipes visibly', async kind => {
        for (const patch of [
            { variables: 'bad' }, { variables: 3 }, { variables: { name: {} } }, { variables: { '01': {} } }, { variables: { 3: {} } },
            { variables: [[], {}] }, { variables: [{}, false] }, { variables: [{}, 'bad'] },
            { swipe_id: -1 }, { swipe_id: '1' }, { swipe_id: 2 }, { swipe_id: null }, { swipes: [] }, { swipes: 'bad' },
        ]) {
            const before = seed(); Object.assign(before[1], patch); writeChat(file(kind), before);
            const bytes = fs.readFileSync(file(kind));
            expect((await request(endpoint(kind))).status).toBe(422);
            expect((await request(endpoint(kind), { expectedRevision: 'stale', variables: {} })).status).toBe(422);
            expect(fs.readFileSync(file(kind))).toEqual(bytes);
        }
    });

    test.each(targets)('%s refuses invalid UTF-8, JSONL and headers without salvaging a save', async kind => {
        const state = (await request(endpoint(kind))).value;
        const valid = fs.readFileSync(file(kind));
        for (const content of [Buffer.concat([valid, Buffer.from('\ninvalid')]), Buffer.concat([valid, Buffer.from([10, 0xff])]), Buffer.from('{"chat_metadata":null}\n{"mes":"row"}'), Buffer.from('{"chat_metadata":{},"mes":"bad"}\n{"mes":"row"}'), Buffer.from('{"chat_metadata":{}}\n[]'), Buffer.from('{"chat_metadata":{}}\n{"chat_metadata":{}}')]) {
            fs.writeFileSync(file(kind), content);
            expect((await request(endpoint(kind))).status).toBe(422);
            expect((await request(endpoint(kind), edit(state))).status).toBe(422);
            expect(fs.readFileSync(file(kind))).toEqual(content);
        }
    });

    test.each(targets)('%s rejects symlinked transcripts on both read and save', async kind => {
        const state = (await request(endpoint(kind))).value;
        const original = file(kind), backing = `${original}.backing`;
        fs.renameSync(original, backing);
        try {
            fs.symlinkSync(backing, original);
            expect((await request(endpoint(kind))).status).toBe(422);
            expect((await request(endpoint(kind), edit(state))).status).toBe(422);
            expect(fs.readFileSync(backing, 'utf8')).toContain('Selected text');
        } finally {
            if (fs.existsSync(original)) fs.unlinkSync(original);
            fs.renameSync(backing, original);
        }
    });

    test.each(targets)('%s bounds variables and complete snapshots before publication', async kind => {
        const state = (await request(endpoint(kind))).value;
        const bytes = fs.readFileSync(file(kind));
        expect((await request(endpoint(kind), edit(state, { huge: 'x'.repeat(7_340_032) }))).status).toBe(422);
        expect(fs.readFileSync(file(kind))).toEqual(bytes);
        const before = seed(); before[2].mes = 'x'.repeat(1024 * 1024);
        writeChat(file(kind), before);
        const large = (await request(endpoint(kind))).value;
        const original = fs.readFileSync(file(kind));
        expect((await request(endpoint(kind), edit(large, { huge: 'x'.repeat(7_340_000) }))).status).toBe(413);
        expect(fs.readFileSync(file(kind))).toEqual(original);
        before[1].variables[1] = { huge: 'x'.repeat(7_340_032) }; before[2].mes = 'small';
        writeChat(file(kind), before);
        expect((await request(endpoint(kind))).status).toBe(422);
        fs.truncateSync(file(kind), 8 * 1024 * 1024 + 1);
        expect((await request(endpoint(kind))).status).toBe(413);
        expect((await request(endpoint(kind), edit(state))).status).toBe(413);
    });

    test.each(targets)('%s fences accepted and restored unresolved generations, including shared group references', async kind => {
        const state = (await request(endpoint(kind))).value;
        const bytes = fs.readFileSync(file(kind));
        const record = createGeneration({ handle: 'message-variables', characterId: kind === 'group' ? 'other' : 'ada', chatId: kind === 'group' ? 'shared' : 'chat', targetKind: kind, clientRequestId: `message-${kind}`, type: 'normal', directories }).record;
        expect((await request(endpoint(kind), edit(state))).status).toBe(409);
        fail(record, 'unknown', 'Unresolved publication');
        clearGenerations();
        expect((await request(endpoint(kind), edit(state))).status).toBe(409);
        expect(fs.readFileSync(file(kind))).toEqual(bytes);
    });
});
