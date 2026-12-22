import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Fuse from 'fuse.js';
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { USER_DIRECTORY_TEMPLATE } from '../dist/src/constants.js';
import { readSettings, writeSettings } from '../dist/src/headless/session.js';
import { listPresets } from '../dist/src/headless/presets.js';
import { selectNativeSlashInstruct } from '../dist/src/headless/slash-instruct-template.js';

let root, directories, session, host, alive;
const name = 'Zqx Instruct Alpha';
const template = { name: 'Embedded name', enabled: false, input_sequence: '<USER>', output_sequence: '<BOT>',
    separator_sequence: '</BOT>', names: true, wrap: true, macro: false, future_template: { fileOnly: true }, api_key: 'file-private' };
const instructFile = () => path.join(directories.instruct, `${name}.json`);
const contextFile = () => path.join(directories.context, `${name}.json`);
const bytes = () => fs.readFileSync(path.join(root, 'settings.json'));
function update(change) { const settings = readSettings(directories); change(settings); writeSettings(directories, settings); }
function context() { fs.writeFileSync(contextFile(), JSON.stringify({ story_string: 'Paired story', story_string_position: 0, single_line: true, opaque_template: true })); }
const select = (value = '', quiet = false, forceGet = false) => selectNativeSlashInstruct(host, value, quiet, forceGet);

beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-slash-instruct-'));
    directories = Object.fromEntries(Object.entries(USER_DIRECTORY_TEMPLATE).map(([key, value]) => [key, path.join(root, value)]));
    for (const directory of Object.values(directories)) fs.mkdirSync(directory, { recursive: true });
    writeSettings(directories, { main_api: 'openai', future: { keep: true },
        oai_settings: { chat_completion_source: 'custom', custom_url: 'https://private.invalid/v1', custom_model: 'saved-model', openai_api_key: 'provider-private' },
        power_user: {
            instruct: { enabled: false, preset: 'Original', input_sequence: 'Active input', output_suffix: 'Active suffix', bind_to_context: false, api_key: 'active-private', opaque: { keep: true } },
            context: { name: 'Original context', preset: 'Original context', story_string: 'Active story', opaque: { keep: true }, api_key: 'context-private' },
            sysprompt: { enabled: true, content: 'Retained system prompt' },
        },
    });
    fs.writeFileSync(instructFile(), JSON.stringify(template));
    fs.writeFileSync(path.join(directories.instruct, 'Zqx Instruct Alpha Extra.json'), JSON.stringify({ input_sequence: 'Extra input' }));
    fs.writeFileSync(path.join(directories.instruct, 'Zqx Instruct Alpine.json'), JSON.stringify({ input_sequence: 'Alpine input' }));
    session = { handle: 'slash-instruct-test', directories, settings: readSettings(directories), extensionSettings: {}, userName: 'Reader', characterAvatar: '' };
    alive = true;
    host = { session: () => session, selection: () => ({}), assertActive() { if (!alive) throw Error('cancelled or owner lost'); },
        diagnostic: jest.fn(), emit: jest.fn(async () => {}), flushSettings: jest.fn(async () => {}), applyMacroLike: value => value };
});
afterEach(() => { jest.restoreAllMocks(); fs.rmSync(root, { recursive: true, force: true }); });

describe('source /instruct template selection', () => {
    test.each([false, true])('forceGet=%s queries disabled mode without enabling or flushing', async forceGet => {
        const before = bytes();
        expect(await select('', false, forceGet)).toBe(forceGet ? 'Original' : '');
        expect(bytes()).toEqual(before);
        expect(host.flushSettings).not.toHaveBeenCalled();
        expect(host.diagnostic).not.toHaveBeenCalled();
    });
    test('queries enabled mode and retains a current template active edit as a byte no-op', async () => {
        update(settings => Object.assign(settings.power_user.instruct, { enabled: true, preset: name }));
        const before = bytes();
        expect(await select()).toBe(name);
        expect(await select(name)).toBe(name);
        expect(bytes()).toEqual(before); expect(host.flushSettings).not.toHaveBeenCalled();
    });
    test.each(['zqx instruct alpha', ' Zqx Instruct Alpha ', 'Zqx Instrct Alpa', 'Zqx Instruct Alp'])('uses source default Fuse ranking for %j', async query => {
        const names = listPresets(session, 'instruct').presets.map(preset => preset.name);
        const expected = new Fuse(names).search(query)[0]?.item;
        expect(expected).toBeDefined();
        expect(await select(query, true)).toBe(expected);
        expect(readSettings(directories).power_user.instruct).toMatchObject({ enabled: true, name: expected, preset: expected });
    });
    test.each([false, true])('quiet=%s only suppresses a miss diagnostic and never writes', async quiet => {
        const before = bytes();
        expect(await select('☃☃☃☃☃☃☃', quiet)).toBe('');
        expect(bytes()).toEqual(before); expect(host.flushSettings).not.toHaveBeenCalled();
        expect(host.diagnostic).toHaveBeenCalledTimes(quiet ? 0 : 1);
    });
    test('explicit selection enables and migrates controls, preserving active private/opaque and unrelated settings', async () => {
        const before = readSettings(directories), file = fs.readFileSync(instructFile());
        expect(await select(name)).toBe(name);
        const after = readSettings(directories);
        expect(after.power_user.instruct).toMatchObject({ enabled: true, name, preset: name, input_sequence: '<USER>', output_sequence: '<BOT>', output_suffix: '</BOT>',
            names_behavior: 'always', wrap: true, macro: false, input_suffix: '', system_sequence: '', system_suffix: '', user_alignment_message: '',
            last_system_sequence: '', first_input_sequence: '', last_input_sequence: '', skip_examples: false, system_same_as_user: false,
            sequences_as_stop_strings: true, story_string_prefix: '', story_string_suffix: '', api_key: 'active-private', opaque: { keep: true } });
        expect(after.power_user.instruct).not.toHaveProperty('future_template');
        expect(after.power_user.instruct).not.toHaveProperty('separator_sequence');
        expect(after.power_user.instruct).not.toHaveProperty('names');
        expect(after.power_user.context).toEqual(before.power_user.context);
        expect(after.power_user.sysprompt).toEqual(before.power_user.sysprompt);
        expect(after.oai_settings).toEqual(before.oai_settings);
        expect(fs.readFileSync(instructFile())).toEqual(file);
        expect(host.emit).not.toHaveBeenCalled();
    });
    test('source text controls stringify values while checkbox input uses checked-state truthiness', async () => {
        fs.writeFileSync(instructFile(), JSON.stringify({ input_sequence: 42, output_sequence: null, wrap: 'false', macro: 0, names: false, names_force_groups: true }));
        await select(name, true);
        expect(readSettings(directories).power_user.instruct).toMatchObject({ input_sequence: '42', output_sequence: '', wrap: true, macro: false, names_behavior: 'force', enabled: true });
    });
    test('enabling the already selected template preserves its active edits and applies its exact bound context in one write', async () => {
        update(settings => Object.assign(settings.power_user.instruct, { preset: name, bind_to_context: true, input_sequence: 'Unsaved active input' }));
        context();
        const before = readSettings(directories).power_user.instruct;
        const spy = jest.spyOn(fs, 'renameSync');
        expect(await select(name, true)).toBe(name);
        const after = readSettings(directories);
        expect(after.power_user.instruct).toEqual({ ...before, enabled: true });
        expect(after.power_user.context).toMatchObject({ name, preset: name, story_string: 'Paired story', story_string_position: 0, opaque: { keep: true }, api_key: 'context-private' });
        expect(after.power_user.context).not.toHaveProperty('opaque_template');
        expect(after.power_user.single_line).toBe(true);
        expect(spy.mock.calls.filter(([, destination]) => path.resolve(String(destination)) === path.join(root, 'settings.json'))).toHaveLength(1);
    });
    test('new template binding uses the selected control value rather than the old active binding', async () => {
        context();
        fs.writeFileSync(instructFile(), JSON.stringify({ ...template, bind_to_context: true }));
        await select(name, true);
        expect(readSettings(directories).power_user.context.preset).toBe(name);
        update(settings => { settings.power_user.context.preset = 'Intervening context'; settings.power_user.instruct.preset = 'Other'; });
        fs.writeFileSync(instructFile(), JSON.stringify({ ...template, bind_to_context: false }));
        await select(name, true);
        expect(readSettings(directories).power_user.context.preset).toBe('Intervening context');
    });
    test('binds only an exact paired context and retains a current context active edit', async () => {
        update(settings => { settings.power_user.instruct.bind_to_context = true; });
        fs.writeFileSync(path.join(directories.context, `${name} suffix.json`), JSON.stringify({ story_string: 'Not an exact pair' }));
        const before = readSettings(directories).power_user.context;
        await select(name, true);
        expect(readSettings(directories).power_user.context).toEqual(before);
        context();
        update(settings => { settings.power_user.instruct.enabled = false; settings.power_user.context.preset = name; settings.power_user.context.story_string = 'Active paired edit'; });
        await select(name, true);
        expect(readSettings(directories).power_user.context.story_string).toBe('Active paired edit');
    });
    test.each(['cancel', 'owner', 'active', 'enabled', 'binding', 'target', 'target-deleted', 'paired-active', 'paired-file', 'paired-deleted', 'paired-created', 'global'])('rejects %s drift during awaited flush before any late publication', async drift => {
        update(settings => { settings.power_user.instruct.bind_to_context = true; });
        if (drift !== 'paired-created') context();
        let release;
        host.flushSettings = jest.fn(() => new Promise(resolve => { release = resolve; }));
        const pending = select(name, true);
        expect(host.flushSettings).toHaveBeenCalledTimes(1);
        if (drift === 'cancel') alive = false;
        if (drift === 'owner') session = { ...session, handle: 'replacement-owner' };
        if (drift === 'active') update(settings => { settings.power_user.instruct.input_sequence = 'New active input'; });
        if (drift === 'enabled') update(settings => { settings.power_user.instruct.enabled = true; });
        if (drift === 'binding') update(settings => { settings.power_user.instruct.bind_to_context = false; });
        if (drift === 'target') fs.writeFileSync(instructFile(), JSON.stringify({ input_sequence: 'Changed file' }));
        if (drift === 'target-deleted') fs.unlinkSync(instructFile());
        if (drift === 'paired-active') update(settings => { settings.power_user.context.story_string = 'Changed context'; });
        if (drift === 'paired-file') fs.writeFileSync(contextFile(), JSON.stringify({ story_string: 'Changed paired file' }));
        if (drift === 'paired-deleted') fs.unlinkSync(contextFile());
        if (drift === 'paired-created') context();
        if (drift === 'global') update(settings => { settings.power_user.single_line = !settings.power_user.single_line; });
        const beforeRelease = bytes();
        release();
        await expect(pending).rejects.toThrow();
        expect(bytes()).toEqual(beforeRelease); expect(host.diagnostic).not.toHaveBeenCalled();
    });
    test('preserves provider and private-leaf edits made while settings flush is pending', async () => {
        let release;
        host.flushSettings = () => new Promise(resolve => { release = resolve; });
        const pending = select(name, true);
        update(settings => { settings.oai_settings.custom_model = 'newer-provider'; settings.power_user.instruct.api_key = 'newer-private'; settings.future = { newest: true }; });
        release();
        expect(await pending).toBe(name);
        const saved = readSettings(directories);
        expect(saved.oai_settings.custom_model).toBe('newer-provider');
        expect(saved.power_user.instruct.api_key).toBe('newer-private');
        expect(saved.future).toEqual({ newest: true });
    });
    test.each(['instruct', 'context'])('validates %s before flushing or enabling', async kind => {
        update(settings => { settings.power_user.instruct.bind_to_context = true; });
        context();
        fs.writeFileSync(kind === 'instruct' ? instructFile() : contextFile(), JSON.stringify({ temperature: 'invalid numeric value' }));
        const before = bytes();
        await expect(select(name)).rejects.toMatchObject({ status: 400, code: 'validation' });
        expect(bytes()).toEqual(before); expect(host.flushSettings).not.toHaveBeenCalled();
    });
});

test.each([['none', 'none'], ['invalid', null], [null, null], [42, null], [['always', 'none'], 'none'], [['always'], 'always']])('source Instruct names select maps %j to %j', async (input, expected) => {
    fs.writeFileSync(instructFile(), JSON.stringify({ names_behavior: input }));
    await select(name, true);
    expect(readSettings(directories).power_user.instruct.names_behavior).toBe(expected);
});
