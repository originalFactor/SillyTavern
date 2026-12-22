import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, jest, test } from '@jest/globals';
import { USER_DIRECTORY_TEMPLATE } from '../dist/src/constants.js';
import { saveCharacter } from '../dist/src/headless/character-management.js';
import { readCharacter } from '../dist/src/headless/session.js';
import { applyNativeTagImport, previewNativeTagImport } from '../dist/src/headless/slash-tag-import.js';

let root, file, session, selection, host, active, publications;
const read = () => JSON.parse(fs.readFileSync(file, 'utf8'));
const patch = value => fs.writeFileSync(file, JSON.stringify({ ...read(), ...value }));
const choose = (action, selected = [], remember = false) => ({ action, selected, remember });
const commit = (preview, decision, mode) => applyNativeTagImport(host, undefined, mode, preview.revision, decision);
async function card(tags) {
    const current = await readCharacter(session, 'Aria');
    await saveCharacter(session, { characterId: 'Aria', card: { ...current.raw, tags }, create: false, expectedRevision: current.revision });
}
beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'native-tag-import-'));
    const directories = Object.fromEntries(Object.entries(USER_DIRECTORY_TEMPLATE).map(([key, value]) => [key, path.join(root, value)]));
    for (const directory of Object.values(directories)) fs.mkdirSync(directory, { recursive: true });
    session = { handle: 'native-tag-import', directories, settings: {}, extensionSettings: {}, userName: 'Owner', characterAvatar: '' };
    file = path.join(directories.root, 'settings.json');
    fs.writeFileSync(file, JSON.stringify({ tags: [{ id: 'known', name: 'Résumé', sort_order: 2, opaque: { keep: true } }], tag_map: { 'Aria.png': [] }, credentials: { token: 'private-tag-import' } }));
    await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria', tags: ['resume', 'New'] } });
    selection = { characterId: 'Aria', chatId: 'main', presetName: 'Preset' };
    active = true; publications = 0;
    host = { session: () => session, selection: () => ({ ...selection }), assertActive: () => { if (!active) throw Error('owner lost'); },
        emit: async () => {}, diagnostic: jest.fn(), applyMacroLike: () => { throw Error('Unexpected second macro expansion'); }, flushSettings: jest.fn(async () => {}),
        publishNativeEffect: publish => { publications++; publish(); } };
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

test('preserves source existing/new ordering, duplicate candidates, exclusions and accent-versus-lowercase grouping', async () => {
    await card([' ROOT ', 'TAVERN', '', ' Resume ', 'Résumé', 'new', 'NEW', 'root']);
    const before = fs.readFileSync(file);
    const preview = await previewNativeTagImport(host);
    expect(preview).toMatchObject({ characterName: 'Aria', mode: 'ask', candidates: [
        { kind: 'existing', name: 'Résumé' }, { kind: 'existing', name: 'Résumé' },
        { kind: 'new', name: 'Resume' }, { kind: 'new', name: 'new' }, { kind: 'new', name: 'NEW' }, { kind: 'new', name: 'root' },
    ] });
    expect(preview.revision).toMatch(/^[0-9a-f]{64}$/);
    expect(fs.readFileSync(file).equals(before)).toBe(true);
    expect(host.flushSettings).not.toHaveBeenCalled();
    expect(publications).toBe(0);
});

test('applies the fifty-tag cap after excluding already assigned tags and reserved names', async () => {
    patch({ tag_map: { 'Aria.png': ['known'] } });
    await card(['ROOT', 'Résumé', ...Array.from({ length: 55 }, (_, index) => `New ${index}`)]);
    const preview = await previewNativeTagImport(host, undefined, 'all');
    expect(preview.candidates.map(item => item.name)).toEqual(Array.from({ length: 50 }, (_, index) => `New ${index}`));
    expect(await commit(preview, choose('all'), 'all')).toBe('true');
    expect(read().tags.map(item => item.name)).toEqual(['Résumé', ...preview.candidates.map(item => item.name)]);
    expect(read().tag_map['Aria.png']).toHaveLength(51);
    expect(publications).toBe(1);
});

test.each(['all', 'existing', 'none'])('runs %s without dialog, creates only required definitions, and preserves opaque settings', async mode => {
    const before = fs.readFileSync(file);
    const preview = await previewNativeTagImport(host, undefined, mode);
    expect(await commit(preview, choose(mode), mode)).toBe(String(mode !== 'none'));
    expect(read().credentials).toEqual({ token: 'private-tag-import' });
    expect(read().tags[0].opaque).toEqual({ keep: true });
    expect(read().tags.map(item => item.name)).toEqual(mode === 'all' ? ['Résumé', 'New'] : ['Résumé']);
    expect(read().tag_map['Aria.png']).toEqual(mode === 'none' ? [] : mode === 'existing' ? ['known'] : ['known', read().tags[1].id]);
    if (mode === 'none') expect(fs.readFileSync(file).equals(before)).toBe(true);
    else expect(read().tags.every(tag => tag.sort_order === undefined || Number.isFinite(tag.sort_order))).toBe(true);
    expect(publications).toBe(mode === 'none' ? 0 : 1);
});

test.each([[1, 'ask'], [2, 'none'], [3, 'all'], [4, 'existing'], ['3', 'ask'], [null, 'ask'], [99, 'ask']])('resolves saved mode %s with source numeric matching', async (saved, expected) => {
    patch({ power_user: { tag_import_setting: saved, unrelated: true } });
    expect((await previewNativeTagImport(host)).mode).toBe(expected);
    expect((await previewNativeTagImport(host, undefined, '')).mode).toBe(expected);
    expect((await previewNativeTagImport(host, undefined, 'all')).mode).toBe('all');
});

test.each(['selected', 'all', 'existing'])('honors deselection for %s and remembers only the corresponding source mode', async action => {
    const preview = await previewNativeTagImport(host, undefined, 'ask');
    // Source preview is existing Résumé, new resume, new New. Keep only New.
    expect(preview.candidates.map(item => item.name)).toEqual(['Résumé', 'resume', 'New']);
    const result = await commit(preview, choose(action, [2], true), 'ask');
    expect(result).toBe(String(action !== 'existing'));
    expect(read().tags.map(item => item.name)).toEqual(action === 'existing' ? ['Résumé'] : ['Résumé', 'New']);
    expect(read().tag_map['Aria.png']).toEqual(action === 'existing' ? [] : [read().tags[1].id]);
    expect(read().power_user.tag_import_setting).toBe(action === 'selected' ? 1 : action === 'all' ? 3 : 4);
    expect(publications).toBe(1);
});

test('remembering Import None publishes preferences despite a false tag result; cancel never remembers', async () => {
    const preview = await previewNativeTagImport(host);
    const before = fs.readFileSync(file);
    expect(await commit(preview, choose('cancel', [], true))).toBe('false');
    expect(fs.readFileSync(file).equals(before)).toBe(true);
    expect(publications).toBe(0);
    expect(await commit(preview, choose('none', [], true))).toBe('false');
    expect(read().power_user.tag_import_setting).toBe(2);
    expect(read().tags).toEqual([{ id: 'known', name: 'Résumé', sort_order: 2, opaque: { keep: true } }]);
    expect(read().tag_map['Aria.png']).toEqual([]);
    expect(publications).toBe(1);
});

test('deduplicates assignments on a real addition, does not create redundant accent variants and retains unassigned definitions', async () => {
    patch({ tag_map: { 'Aria.png': ['unknown', 'unknown'], other: ['known'] } });
    const preview = await previewNativeTagImport(host, undefined, 'all');
    expect(await commit(preview, choose('all'), 'all')).toBe('true');
    expect(read().tags.map(item => item.name)).toEqual(['Résumé', 'New']);
    expect(read().tag_map).toEqual({ 'Aria.png': ['unknown', 'known', read().tags[1].id], other: ['known'] });
    const next = await previewNativeTagImport(host, undefined, 'all');
    expect(next.candidates).toEqual([]);
    const before = fs.readFileSync(file);
    expect(await commit(next, choose('all'), 'all')).toBe('false');
    expect(fs.readFileSync(file).equals(before)).toBe(true);
    expect(publications).toBe(1);
});

test.each(['tags', 'assignments', 'preference', 'card'])('rejects a stale %s plan without overwriting the newer state', async kind => {
    const preview = await previewNativeTagImport(host);
    if (kind === 'tags') patch({ tags: [...read().tags, { id: 'newer', name: 'Newer' }] });
    if (kind === 'assignments') patch({ tag_map: { 'Aria.png': ['known'] } });
    if (kind === 'preference') patch({ power_user: { tag_import_setting: 3 } });
    if (kind === 'card') await card(['Changed']);
    const before = fs.readFileSync(file);
    await expect(commit(preview, choose('all', [0, 1, 2]))).rejects.toMatchObject({ code: 'conflict' });
    expect(fs.readFileSync(file).equals(before)).toBe(true);
    expect(publications).toBe(0);
});

test('merges latest unrelated settings, including a newly created power_user container', async () => {
    const preview = await previewNativeTagImport(host, undefined, 'all');
    host.flushSettings = async () => patch({ power_user: { opaque: true }, opaque: { latest: 'retained' }, credentials: { token: 'newer-private-value' } });
    expect(await commit(preview, choose('all'), 'all')).toBe('true');
    expect(read().power_user).toEqual({ opaque: true });
    expect(read().opaque).toEqual({ latest: 'retained' });
    expect(read().credentials.token).toBe('newer-private-value');
});

test.each(['preference', 'owner', 'selection', 'card'])('rejects %s changing during settings flush before any import publication', async kind => {
    const preview = await previewNativeTagImport(host);
    let latest;
    host.flushSettings = async () => {
        if (kind === 'preference') patch({ power_user: { tag_import_setting: 3 } });
        if (kind === 'owner') active = false;
        if (kind === 'selection') selection = { ...selection, chatId: 'changed' };
        if (kind === 'card') await card(['Changed']);
        latest = fs.readFileSync(file);
    };
    await expect(commit(preview, choose('selected', [2], true))).rejects.toThrow();
    expect(fs.readFileSync(file).equals(latest)).toBe(true);
    expect(publications).toBe(0);
});

test('refuses a multi-tag capacity overflow atomically before flushing settings', async () => {
    patch({ tags: Array.from({ length: 4095 }, (_, index) => ({ id: String(index), name: `Existing ${index}`, sort_order: index })) });
    await card(['New A', 'New B']);
    const preview = await previewNativeTagImport(host, undefined, 'all');
    const before = fs.readFileSync(file);
    await expect(commit(preview, choose('all'), 'all')).rejects.toMatchObject({ code: 'storage' });
    expect(fs.readFileSync(file).equals(before)).toBe(true);
    expect(host.flushSettings).not.toHaveBeenCalled();
    expect(publications).toBe(0);
});

test.each(['accessor', 'proxy', 'hole', 'duplicate', 'outside', 'unknown'])('rejects a hostile %s decision before getters or writes', async kind => {
    const preview = await previewNativeTagImport(host);
    const getter = jest.fn(() => [0]);
    let input = choose('all', [0]);
    if (kind === 'accessor') Object.defineProperty(input, 'selected', { get: getter });
    if (kind === 'proxy') input = new Proxy(input, { get: getter });
    if (kind === 'hole') input.selected = new Array(1);
    if (kind === 'duplicate') input.selected = [0, 0];
    if (kind === 'outside') input.selected = [100];
    if (kind === 'unknown') input.other = true;
    await expect(commit(preview, input)).rejects.toMatchObject({ code: 'validation' });
    expect(getter).not.toHaveBeenCalled();
    expect(publications).toBe(0);
});

test('returns source false for invalid mode, missing target and group selection without flushing settings', async () => {
    expect(await previewNativeTagImport(host, undefined, 'ALL')).toBeNull();
    expect(await previewNativeTagImport(host, 'missing', 'all')).toBeNull();
    selection = { groupId: 'missing-group', chatId: 'main' };
    expect(await previewNativeTagImport(host, 'Aria', 'all')).toBeNull();
    expect(host.flushSettings).not.toHaveBeenCalled();
    expect(publications).toBe(0);
});
