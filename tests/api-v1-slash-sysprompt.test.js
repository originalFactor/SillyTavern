import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Fuse from 'fuse.js';
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { USER_DIRECTORY_TEMPLATE } from '../dist/src/constants.js';
import { readSettings, writeSettings } from '../dist/src/headless/session.js';
import { activePreset, listPresets, setSystemPromptEnabled } from '../dist/src/headless/presets.js';
import { selectNativeSlashSystemPrompt } from '../dist/src/headless/slash-system-prompt-template.js';

let root, directories, session, host, alive;
const name = 'Zqx System Prompt Alpha';
const template = { name: 'Ignored embedded name', enabled: false, content: 'Selected system content', post_history: 'Selected PHI', api_key: 'named-private', opaque: { fileOnly: true } };
const file = () => path.join(directories.sysprompt, `${name}.json`);
const bytes = () => fs.readFileSync(path.join(root, 'settings.json'));
const select = (value = '', quiet = false, forceGet = false) => selectNativeSlashSystemPrompt(host, value, quiet, forceGet);
function update(change) { const settings = readSettings(directories); change(settings); writeSettings(directories, settings); }

beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-slash-sysprompt-'));
    directories = Object.fromEntries(Object.entries(USER_DIRECTORY_TEMPLATE).map(([key, value]) => [key, path.join(root, value)]));
    for (const directory of Object.values(directories)) fs.mkdirSync(directory, { recursive: true });
    writeSettings(directories, { main_api: 'openai', future: { keep: true },
        oai_settings: { chat_completion_source: 'custom', custom_url: 'https://private.invalid/v1', custom_model: 'retained-model', openai_api_key: 'provider-private' },
        power_user: {
            sysprompt: { enabled: false, name: 'Original system', content: 'Active system', post_history: 'Active PHI', api_key: 'active-private', opaque: { keep: true } },
            instruct: { enabled: false, preset: 'Retained instruct', input_sequence: 'Retained input' },
            context: { preset: 'Retained context', story_string: 'Retained story' },
        },
    });
    fs.writeFileSync(file(), JSON.stringify(template));
    fs.writeFileSync(path.join(directories.sysprompt, 'Zqx System Prompt Alpha Extra.json'), JSON.stringify({ content: 'Extra system' }));
    fs.writeFileSync(path.join(directories.sysprompt, 'Zqx System Prompt Alpine.json'), JSON.stringify({ content: 'Alpine system' }));
    session = { handle: 'slash-sysprompt-test', directories, settings: readSettings(directories), extensionSettings: {}, userName: 'Reader', characterAvatar: '' };
    alive = true;
    host = { session: () => session, selection: () => ({}), assertActive() { if (!alive) throw Error('cancelled or owner lost'); },
        diagnostic: jest.fn(), emit: jest.fn(async () => {}), flushSettings: jest.fn(async () => {}), applyMacroLike: value => value };
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

describe('source /sysprompt selection', () => {
    test('disabled lookup and named selection do nothing without forceGet', async () => {
        const before = bytes();
        expect(await select()).toBe('');
        expect(await select(name)).toBe('');
        expect(bytes()).toEqual(before);
        expect(host.flushSettings).not.toHaveBeenCalled();
        expect(host.diagnostic).not.toHaveBeenCalled();
    });
    test('forceGet query returns the disabled name without enabling or saving', async () => {
        const before = bytes();
        expect(await select('', false, true)).toBe('Original system');
        expect(bytes()).toEqual(before);
        expect(host.flushSettings).not.toHaveBeenCalled();
    });
    test('enabled query is a byte no-op', async () => {
        update(settings => { settings.power_user.sysprompt.enabled = true; });
        const before = bytes();
        expect(await select()).toBe('Original system');
        expect(bytes()).toEqual(before);
        expect(host.flushSettings).not.toHaveBeenCalled();
    });
    test('forceGet selection explicitly enables and changes only source system prompt fields', async () => {
        const before = readSettings(directories), originalFile = fs.readFileSync(file());
        expect(await select(name.toLowerCase(), true, true)).toBe(name);
        const saved = readSettings(directories);
        expect(saved.power_user.sysprompt).toEqual({ ...before.power_user.sysprompt, enabled: true, name, content: template.content, post_history: template.post_history });
        expect(saved.power_user.instruct).toEqual(before.power_user.instruct);
        expect(saved.power_user.context).toEqual(before.power_user.context);
        expect(saved.oai_settings).toEqual(before.oai_settings);
        expect(saved.future).toEqual(before.future);
        expect(fs.readFileSync(file())).toEqual(originalFile);
        expect(host.diagnostic).not.toHaveBeenCalled();
    });
    test('same-name selection reloads active edits and resets omitted post-history', async () => {
        update(settings => Object.assign(settings.power_user.sysprompt, { enabled: true, name, content: 'Unsaved active edit', post_history: 'Unsaved PHI' }));
        fs.writeFileSync(file(), JSON.stringify({ content: 'Reloaded named content' }));
        expect(await select(name)).toBe(name);
        expect(readSettings(directories).power_user.sysprompt).toMatchObject({ enabled: true, name, content: 'Reloaded named content', post_history: '', api_key: 'active-private' });
        expect(host.diagnostic).toHaveBeenCalledWith(`System prompt template selected: ${name}`);
    });
    test('non-exact selection uses the default source Fuse winner and a miss does not enable', async () => {
        const names = listPresets(session, 'sysprompt').presets.map(preset => preset.name);
        const expected = new Fuse(names).search('Zqx Systm Promt Alp')[0].item;
        expect(await select('Zqx Systm Promt Alp', true, true)).toBe(expected);
        update(settings => { settings.power_user.sysprompt.enabled = false; });
        const before = bytes();
        expect(await select('zzzzzzzzzzzzzzzzzzzzzz', false, true)).toBe('');
        expect(bytes()).toEqual(before);
        expect(host.diagnostic).toHaveBeenCalledWith('System prompt template not found.');
    });
    test.each([null, false, 0, ''])('falsy source content %j falls back to empty strings', async content => {
        fs.writeFileSync(file(), JSON.stringify({ content, post_history: content }));
        await select(name, true, true);
        expect(readSettings(directories).power_user.sysprompt).toMatchObject({ content: '', post_history: '' });
    });
    test.each(['cancelled', 'session', 'active', 'file'])('rejects a late %s change before publishing a template', async changed => {
        let expected;
        host.flushSettings = async () => {
            if (changed === 'cancelled') alive = false;
            if (changed === 'session') session = { ...session };
            if (changed === 'active') update(settings => { settings.power_user.sysprompt.content = 'Newer active content'; });
            if (changed === 'file') fs.writeFileSync(file(), JSON.stringify({ content: 'Newer named content' }));
            expected = bytes();
        };
        await expect(select(name, true, true)).rejects.toThrow();
        expect(bytes()).toEqual(expected);
    });
    test('preserves unrelated settings changed while source saves were draining', async () => {
        host.flushSettings = async () => update(settings => { settings.future = { newer: true }; settings.power_user.instruct.input_sequence = 'Newer instruct input'; });
        await select(name, true, true);
        const saved = readSettings(directories);
        expect(saved.future).toEqual({ newer: true });
        expect(saved.power_user.instruct.input_sequence).toBe('Newer instruct input');
        expect(saved.power_user.sysprompt.content).toBe(template.content);
    });
    test('explicit switch rejects stale revisions and non-boolean input before saving', () => {
        const current = activePreset(session, 'sysprompt'), before = bytes();
        expect(() => setSystemPromptEnabled(session, { enabled: 'true', expectedRevision: current.revision })).toThrow();
        expect(() => setSystemPromptEnabled(session, { enabled: true, expectedRevision: 'stale' })).toThrow();
        expect(bytes()).toEqual(before);
    });
});
