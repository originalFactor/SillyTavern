import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { USER_DIRECTORY_TEMPLATE } from '../dist/src/constants.js';
import { saveCharacter } from '../dist/src/headless/character-management.js';
import { getGroup, saveGroup } from '../dist/src/headless/group-management.js';
import { mutateNativeSlashTag, readNativeSlashTags } from '../dist/src/headless/slash-tags.js';
import { readCharacter } from '../dist/src/headless/session.js';

let root;
let file;
let session;
let selection;
let active;
let host;
let diagnostics;
let publications;
let uncertain;

beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'native-slash-tags-'));
    const directories = Object.fromEntries(Object.entries(USER_DIRECTORY_TEMPLATE).map(([key, value]) => [key, path.join(root, value)]));
    for (const directory of Object.values(directories)) fs.mkdirSync(directory, { recursive: true });
    session = { handle: 'native-tags', directories, settings: {}, extensionSettings: {}, userName: 'Reader', characterAvatar: '' };
    file = path.join(directories.root, 'settings.json');
    fs.writeFileSync(file, JSON.stringify({ tags: [{ id: 'known', name: 'Résumé', sort_order: 2, opaque: { keep: ['unchanged'] } }], tag_map: { 'Aria.png': [] }, credentials: { token: 'private-test-secret' } }));
    await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria' } });
    selection = { characterId: 'Aria', chatId: 'main', presetName: 'Preset' };
    active = true;
    diagnostics = [];
    publications = 0;
    uncertain = [];
    host = {
        session: () => session,
        selection: () => ({ ...selection }),
        assertActive: () => { if (!active) throw Error('owner lost'); },
        emit: async () => {},
        diagnostic: message => diagnostics.push(message),
        applyMacroLike: () => { throw Error('Already parsed tag text must not be expanded again.'); },
        flushSettings: jest.fn(async () => {}),
        publishNativeEffect: publish => {
            publications++;
            try { publish(); } catch (error) { uncertain.push(error); throw error; }
        },
    };
});

afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
});

function store(patch) {
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), ...patch }));
}

function stored() {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
}

describe('shared native slash tag mutations', () => {
    test('matches the first accent-insensitive definition without trimming, splitting or re-expanding text', async () => {
        store({ tags: [{ id: 'first', name: 'Résumé', opaque: { secret: 'retained' } }, { id: 'second', name: 'resume' }, { id: 'literal', name: ' A, {{literal}}, B ' }], tag_map: { 'Aria.png': ['second'] } });
        expect(await mutateNativeSlashTag(host, 'add', undefined, 'ReSuMe')).toBe('true');
        expect(stored().tag_map['Aria.png']).toEqual(['second', 'first']);
        expect(await mutateNativeSlashTag(host, 'add', undefined, ' A, {{literal}}, B ')).toBe('true');
        expect(stored().tag_map['Aria.png']).toEqual(['second', 'first', 'literal']);
        expect(await mutateNativeSlashTag(host, 'remove', undefined, 're\u0301sume\u0301')).toBe('true');
        expect(stored().tag_map['Aria.png']).toEqual(['second', 'literal']);
        expect(stored().tags).toEqual([{ id: 'first', name: 'Résumé', opaque: { secret: 'retained' } }, { id: 'second', name: 'resume' }, { id: 'literal', name: ' A, {{literal}}, B ' }]);
        expect(await readNativeSlashTags(host, true, undefined, 'resume')).toBe('false');
        expect(await readNativeSlashTags(host, true, undefined, ' A, {{literal}}, B ')).toBe('true');
    });

    test('creates source UUID/default fields, preserving the exact name and opaque existing fields', async () => {
        store({ tags: [{ id: 'old', name: 'Old', sort_order: 4.5, opaque: { keep: true } }, { id: 'legacy', name: 'Legacy' }] });
        const before = Date.now();
        expect(await mutateNativeSlashTag(host, 'add', undefined, ' Café, {{literal}} ')).toBe('true');
        const settings = stored(), created = settings.tags[2];
        expect(created).toEqual({ id: expect.stringMatching(/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/), name: ' Café, {{literal}} ', folder_type: 'NONE', filter_state: 'UNDEFINED', sort_order: 5.5, is_hidden_on_character_card: false, color: '', color2: '', create_date: expect.any(Number) });
        expect(created.create_date).toBeGreaterThanOrEqual(before);
        expect(created.create_date).toBeLessThanOrEqual(Date.now());
        expect(settings.tags[0]).toEqual({ id: 'old', name: 'Old', sort_order: 4.5, opaque: { keep: true } });
        expect(settings.tags[1]).toEqual({ id: 'legacy', name: 'Legacy' });
        expect(settings.tag_map['Aria.png']).toEqual([created.id]);
        expect(settings.credentials).toEqual({ token: 'private-test-secret' });
        expect(await readNativeSlashTags(host, true, undefined, ' cafe, {{literal}} ')).toBe('true');
        expect(publications).toBe(1);
        expect(host.flushSettings).toHaveBeenCalledTimes(1);
    });

    test.each([['empty', []], ['negative', [{ id: 'negative', name: 'Negative', sort_order: -5 }]]])('new tag order starts above zero for %s catalog', async (_label, tags) => {
        store({ tags });
        expect(await mutateNativeSlashTag(host, 'add', undefined, 'New')).toBe('true');
        expect(stored().tags.at(-1).sort_order).toBe(1);
    });

    test('only the empty string is empty; warnings retain the source callback messages', async () => {
        expect(await mutateNativeSlashTag(host, 'add', 'Missing', 'New')).toBe('false');
        expect(await mutateNativeSlashTag(host, 'add', undefined, '')).toBe('false');
        expect(await mutateNativeSlashTag(host, 'remove', undefined, 'Unknown')).toBe('false');
        expect(diagnostics).toEqual(['Character Missing not found.', 'Tag name must be provided.', 'Tag Unknown not found.']);
        expect(await mutateNativeSlashTag(host, 'add', undefined, '   ')).toBe('true');
        expect(stored().tags.at(-1).name).toBe('   ');
        expect(await mutateNativeSlashTag(host, 'remove', undefined, '   ')).toBe('true');
        expect(stored().tags.at(-1).name).toBe('   ');
    });

    test('creates a bounded catalog and assignment when settings storage does not yet exist', async () => {
        fs.rmSync(file);
        expect(await mutateNativeSlashTag(host, 'remove', undefined, 'New')).toBe('false');
        expect(fs.existsSync(file)).toBe(false);
        expect(await mutateNativeSlashTag(host, 'add', undefined, 'New')).toBe('true');
        const settings = stored();
        expect(settings).toEqual({ tags: [expect.objectContaining({ name: 'New', sort_order: 1 })], tag_map: { 'Aria.png': [settings.tags[0].id] } });
        expect(publications).toBe(1);
    });

    test('add deduplicates all assignment IDs only when appending; remove deletes only the first matching ID', async () => {
        store({ tag_map: { 'Aria.png': ['other', 'other', 'known', 'known', 'last'] } });
        let before = fs.readFileSync(file);
        expect(await mutateNativeSlashTag(host, 'add', undefined, 'resume')).toBe('false');
        expect(fs.readFileSync(file).equals(before)).toBe(true);
        expect(await mutateNativeSlashTag(host, 'remove', undefined, 'resume')).toBe('true');
        expect(stored().tag_map['Aria.png']).toEqual(['other', 'other', 'known', 'last']);
        expect(await mutateNativeSlashTag(host, 'remove', undefined, 'resume')).toBe('true');
        expect(stored().tag_map['Aria.png']).toEqual(['other', 'other', 'last']);
        before = fs.readFileSync(file);
        expect(await mutateNativeSlashTag(host, 'remove', undefined, 'resume')).toBe('false');
        expect(fs.readFileSync(file).equals(before)).toBe(true);
        expect(await mutateNativeSlashTag(host, 'add', undefined, 'resume')).toBe('true');
        expect(stored().tag_map['Aria.png']).toEqual(['other', 'last', 'known']);
        expect(stored().tags).toHaveLength(1);
        expect(publications).toBe(3);
    });

    test.each(['missing entity', 'empty tag', 'missing tag', 'missing assignment', 'missing map entry', 'missing map'])('%s is a byte-preserving no-op without flushing or managed publication', async mode => {
        if (mode === 'missing assignment') store({ tag_map: { 'Aria.png': ['unrelated', 'last'] } });
        if (mode === 'missing map entry') store({ tag_map: { unused: ['known'] } });
        if (mode === 'missing map') {
            const settings = stored();
            delete settings.tag_map;
            fs.writeFileSync(file, JSON.stringify(settings));
        }
        const before = fs.readFileSync(file);
        expect(await mutateNativeSlashTag(host, mode === 'empty tag' || mode === 'missing entity' ? 'add' : 'remove', mode === 'missing entity' ? 'Missing' : undefined, mode === 'empty tag' ? '' : mode === 'missing tag' ? 'Unknown' : 'resume')).toBe('false');
        expect(fs.readFileSync(file).equals(before)).toBe(true);
        expect(publications).toBe(0);
        expect(host.flushSettings).not.toHaveBeenCalled();
        expect(uncertain).toEqual([]);
        expect(JSON.stringify(diagnostics)).not.toContain('private-test-secret');
    });

    test('prefers characters over named groups, honors ordered group members, and distinguishes explicit and current group targets', async () => {
        await saveCharacter(session, { characterId: 'Other', card: { name: 'Aria' } });
        saveGroup(session, { groupId: 'collision', group: { name: 'Aria', members: ['Other.png', 'Aria.png'], chats: [], chat_id: '' } });
        saveGroup(session, { groupId: 'named', group: { name: 'Café Club', members: [], chats: [], chat_id: '' } });
        expect(await mutateNativeSlashTag(host, 'add', 'aria', 'resume')).toBe('true');
        expect(stored().tag_map['Aria.png']).toEqual(['known']);
        expect(stored().tag_map.collision).toBeUndefined();
        selection = { groupId: 'collision', chatId: 'group' };
        expect(await mutateNativeSlashTag(host, 'add', 'Aria', 'resume')).toBe('true');
        expect(stored().tag_map['Other.png']).toEqual(['known']);
        expect(await mutateNativeSlashTag(host, 'add', '', 'resume')).toBe('true');
        expect(stored().tag_map.collision).toEqual(['known']);
        expect(await mutateNativeSlashTag(host, 'add', 'cafe\u0301 club', 'resume')).toBe('true');
        expect(stored().tag_map.named).toEqual(['known']);
        expect(await mutateNativeSlashTag(host, 'remove', undefined, 'resume')).toBe('true');
        expect(stored().tag_map.collision).toEqual([]);
        expect(stored().tag_map['Other.png']).toEqual(['known']);
    });

    test.each(['__proto__', 'constructor', 'toString'])('uses own data properties for group/map key %s', async id => {
        saveGroup(session, { groupId: id, group: { name: `Group ${id}`, members: [], chats: [], chat_id: '' } });
        store({ tag_map: JSON.parse('{"__proto__":["unrelated"],"constructor":["unrelated"],"toString":["unrelated"]}') });
        selection = { groupId: id, chatId: 'group' };
        expect(await mutateNativeSlashTag(host, 'add', undefined, 'resume')).toBe('true');
        expect(stored().tag_map[id]).toEqual(['unrelated', 'known']);
        expect(await mutateNativeSlashTag(host, 'remove', undefined, 'resume')).toBe('true');
        expect(stored().tag_map[id]).toEqual(['unrelated']);
        expect({}.known).toBeUndefined();
    });

    test.each([
        ['bad action', 'replace', undefined, 'Name'], ['object name', 'add', {}, 'Name'], ['array name', 'add', [], 'Name'],
        ['object tag', 'add', undefined, {}], ['array tag', 'add', undefined, []], ['null tag', 'add', undefined, null], ['oversized tag', 'add', undefined, 'x'.repeat(65_537)],
    ])('rejects %s before storage publication', async (_label, action, name, tag) => {
        const before = fs.readFileSync(file);
        await expect(mutateNativeSlashTag(host, action, name, tag)).rejects.toThrow();
        expect(fs.readFileSync(file).equals(before)).toBe(true);
        expect(publications).toBe(0);
    });

    test.each([
        ['null catalog', { tags: null }], ['invalid definition', { tags: [{ id: 'bad', name: 1 }] }], ['invalid order', { tags: [{ id: 'bad', name: 'Bad', sort_order: null }] }],
        ['invalid map', { tag_map: [] }], ['invalid assignment', { tag_map: { 'Aria.png': [1] } }], ['invalid unrelated assignment', { tag_map: { elsewhere: null } }],
        ['oversized catalog', { tags: Array.from({ length: 4097 }, (_, i) => ({ id: String(i), name: 'Tag' })) }],
        ['oversized assignments', { tag_map: { 'Aria.png': Array(4097).fill('unknown') } }],
    ])('fails closed on %s', async (_label, patch) => {
        store(patch);
        const before = fs.readFileSync(file);
        await expect(mutateNativeSlashTag(host, 'add', undefined, 'New')).rejects.toThrow(/unreadable, invalid or oversized/);
        expect(fs.readFileSync(file).equals(before)).toBe(true);
        expect(publications).toBe(0);
        expect(uncertain).toEqual([]);
    });

    test.each(['json', 'utf8', 'array', 'container', 'nonfinite', 'oversized'])('fails closed on corrupt %s settings without disclosing stored secrets', async mode => {
        const bytes = mode === 'json' ? Buffer.from('{"private-test-secret":') : mode === 'utf8' ? Buffer.from([0x7b, 0x22, 0xff, 0x22, 0x3a, 0x31, 0x7d])
            : Buffer.from(mode === 'array' ? '[]' : mode === 'container' ? '{"power_user":null,"secret":"private-test-secret"}' : mode === 'nonfinite' ? '{"opaque":{"number":1e999}}' : ' '.repeat(16 * 1024 * 1024 + 1));
        fs.writeFileSync(file, bytes);
        const error = await mutateNativeSlashTag(host, 'add', undefined, 'New').catch(error => error);
        expect(error.message).toMatch(/unreadable, invalid or oversized/);
        expect(error.message).not.toContain('private-test-secret');
        expect(fs.readFileSync(file).equals(bytes)).toBe(true);
        expect(publications).toBe(0);
    });

    test.each(['catalog', 'assignments', 'map entries', 'tag bytes', 'settings bytes'])('enforces post-mutation %s capacity before flushing', async mode => {
        if (mode === 'catalog') store({ tags: Array.from({ length: 4096 }, (_, i) => ({ id: String(i), name: `Tag ${i}`, sort_order: i })) });
        if (mode === 'assignments') store({ tag_map: { 'Aria.png': Array.from({ length: 4096 }, (_, i) => `unknown-${i}`) } });
        if (mode === 'map entries') store({ tag_map: Object.fromEntries(Array.from({ length: 10000 }, (_, i) => [`unused-${i}`, []])) });
        if (mode === 'tag bytes') {
            const settings = stored();
            settings.tags[0].opaque = 'x'.repeat(4_194_304 - Buffer.byteLength(JSON.stringify([settings.tags, settings.tag_map])) - 20);
            fs.writeFileSync(file, JSON.stringify(settings));
        }
        if (mode === 'settings bytes') {
            // Raw input fits 16 MiB; the mandatory formatted publication would exceed it.
            store({ opaque: 'x'.repeat(16 * 1024 * 1024 - fs.statSync(file).size - 20) });
        }
        const before = fs.readFileSync(file);
        await expect(mutateNativeSlashTag(host, 'add', undefined, mode === 'assignments' || mode === 'map entries' || mode === 'settings bytes' ? 'resume' : 'Brand new tag')).rejects.toThrow(/unreadable, invalid or oversized/);
        expect(fs.readFileSync(file).equals(before)).toBe(true);
        expect(publications).toBe(0);
        expect(host.flushSettings).not.toHaveBeenCalled();
    });

    test.each(['owner', 'session', 'character', 'group', 'chat', 'preset', 'cancel'])('rechecks %s after queued settings flush', async mode => {
        const before = fs.readFileSync(file);
        host.flushSettings = async () => {
            if (mode === 'owner' || mode === 'cancel') active = false;
            else if (mode === 'session') session = { ...session };
            else selection = { ...selection, [mode === 'character' ? 'characterId' : mode === 'group' ? 'groupId' : mode === 'chat' ? 'chatId' : 'presetName']: 'changed' };
        };
        await expect(mutateNativeSlashTag(host, 'add', undefined, 'resume')).rejects.toThrow();
        expect(fs.readFileSync(file).equals(before)).toBe(true);
        expect(publications).toBe(0);
        expect(uncertain).toEqual([]);
    });

    test.each(['definitions', 'assignments', 'character target', 'group target'])('rejects newer %s across flush rather than overwriting', async mode => {
        if (mode === 'group target') {
            saveGroup(session, { groupId: 'group', group: { name: 'Group', members: [], chats: [], chat_id: '' } });
            selection = { groupId: 'group', chatId: 'group' };
        }
        let newer;
        host.flushSettings = async () => {
            if (mode === 'definitions') store({ tags: [{ id: 'known', name: 'Changed', sort_order: 2 }] });
            if (mode === 'assignments') store({ tag_map: { elsewhere: ['newer'] } });
            if (mode === 'character target') {
                const { revision } = await readCharacter(session, 'Aria');
                await saveCharacter(session, { characterId: 'Aria', card: { name: 'Renamed' }, create: false, expectedRevision: revision });
            }
            if (mode === 'group target') {
                const { revision } = await getGroup(session, 'group');
                saveGroup(session, { groupId: 'group', group: { name: 'Renamed group', members: [], chats: [], chat_id: '' }, create: false, expectedRevision: revision });
            }
            newer = fs.readFileSync(file);
        };
        await expect(mutateNativeSlashTag(host, 'add', undefined, 'resume')).rejects.toThrow(/changed while/);
        expect(fs.readFileSync(file).equals(newer)).toBe(true);
        expect(publications).toBe(0);
        expect(uncertain).toEqual([]);
    });

    test('flushes queued edits and merges latest unrelated settings without rewriting credentials or opaque tag fields', async () => {
        host.flushSettings = async () => store({ queued: { saved: true }, credentials: { token: 'new-private-secret' }, extension_settings: { nested: { keep: true } }, oai_settings: { custom_url: 'https://kept.invalid' }, headless_oai_settings_deleted: ['custom_url'] });
        expect(await mutateNativeSlashTag(host, 'add', undefined, 'resume')).toBe('true');
        expect(stored()).toEqual({ tags: [{ id: 'known', name: 'Résumé', sort_order: 2, opaque: { keep: ['unchanged'] } }], tag_map: { 'Aria.png': ['known'] }, credentials: { token: 'new-private-secret' }, queued: { saved: true }, extension_settings: { nested: { keep: true } }, oai_settings: { custom_url: 'https://kept.invalid' }, headless_oai_settings_deleted: ['custom_url'] });
        expect(JSON.stringify(diagnostics)).not.toContain('new-private-secret');
        expect(publications).toBe(1);
    });

    test('checks settings capacity again after a queued unrelated edit', async () => {
        let newer;
        host.flushSettings = async () => {
            store({ opaque: 'x'.repeat(16 * 1024 * 1024 - fs.statSync(file).size - 20) });
            newer = fs.readFileSync(file);
        };
        await expect(mutateNativeSlashTag(host, 'add', undefined, 'resume')).rejects.toThrow(/unreadable, invalid or oversized/);
        expect(fs.readFileSync(file).equals(newer)).toBe(true);
        expect(publications).toBe(0);
    });

    test('passes actual disk failure through the uncertainty hook without leaking storage details', async () => {
        const before = fs.readFileSync(file);
        jest.spyOn(fs, 'renameSync').mockImplementation(() => { throw Error('private-test-secret'); });
        await expect(mutateNativeSlashTag(host, 'add', undefined, 'resume')).rejects.toThrow('Tag settings could not be saved.');
        expect(publications).toBe(1);
        expect(uncertain).toHaveLength(1);
        expect(uncertain[0].message).not.toContain('private-test-secret');
        expect(fs.readFileSync(file).equals(before)).toBe(true);
    });

    test('supports the direct native host without managed publication or queued settings hooks', async () => {
        delete host.publishNativeEffect;
        delete host.flushSettings;
        expect(await mutateNativeSlashTag(host, 'add', undefined, 'resume')).toBe('true');
        expect(stored().tag_map['Aria.png']).toEqual(['known']);
        expect(await mutateNativeSlashTag(host, 'remove', undefined, 'resume')).toBe('true');
        expect(stored().tag_map['Aria.png']).toEqual([]);
        expect(stored().tags[0].name).toBe('Résumé');
    });
});
