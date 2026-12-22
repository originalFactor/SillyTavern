import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeAll, expect, test } from '@jest/globals';
import { USER_DIRECTORY_TEMPLATE } from '../dist/src/constants.js';
import { serverDirectory } from '../dist/src/server-directory.js';
import { setConfigFilePath } from '../dist/src/util.js';
import { writeSettings, readSettings } from '../dist/src/headless/session.js';
import { saveCharacter } from '../dist/src/headless/character-management.js';
import { readGlobalMacros } from '../dist/src/headless/macro-management.js';
import { getTavernHelperRuntime, stopAllTavernHelperRuntimes } from '../dist/src/headless/tavern-helper-runtime.js';
import { clearGenerations, createGeneration, fail } from '../dist/src/headless/generation-store.js';

const roots = [];
beforeAll(() => setConfigFilePath(path.join(serverDirectory, 'default/config.yaml')));
afterEach(async () => {
    await stopAllTavernHelperRuntimes();
    clearGenerations();
    for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

async function fixture(content, prompts, order, group = false, experimental = true) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'native-prompt-collection-')); roots.push(root);
    const directories = Object.fromEntries(Object.entries(USER_DIRECTORY_TEMPLATE).map(([key, value]) => [key, path.join(root, value)]));
    for (const directory of Object.values(directories)) fs.mkdirSync(directory, { recursive: true });
    writeSettings(directories, { main_api: 'openai', username: 'Reader',
        power_user: { experimental_macro_engine: experimental },
        oai_settings: { prompts, prompt_order: [{ character_id: 100001, order }], custom_include_headers: 'Authorization: retained privately' },
        extension_settings: { tavern_helper: { script: { enabled: { global: true }, scripts: [{ type: 'script', id: 'collector', name: 'Collector', enabled: true, content }] } } },
    });
    const session = { handle: path.basename(root), directories, settings: readSettings(directories), userName: 'Reader', extensionSettings: {} };
    const selection = {};
    let transcript;
    if (group) {
        await saveCharacter(session, { characterId: 'alpha', card: { name: 'Display Alpha' } });
        await saveCharacter(session, { characterId: 'beta', card: { name: 'Display Beta' } });
        Object.assign(selection, { groupId: 'team', chatId: 'shared' });
        fs.writeFileSync(path.join(directories.groups, 'team.json'), JSON.stringify({ id: 'team', name: 'Collection group', members: ['alpha.png', 'missing.png', 'beta.png'], disabled_members: ['beta.png'], chats: ['shared'], chat_id: 'shared' }));
        transcript = path.join(directories.groupChats, 'shared.jsonl');
        fs.writeFileSync(transcript, JSON.stringify({ name: 'Historical speaker', mes: 'Headerless history' }) + '\n');
    }
    const runtime = getTavernHelperRuntime(session);
    await runtime.setMode(session, 'native', runtime.getStatus(session).revision, selection);
    return { session, runtime, transcript };
}

const dynamic = ['worldInfoBefore', 'worldInfoAfter', 'charDescription', 'charPersonality', 'scenario', 'personaDescription'];

test.each([[undefined, false], [' QUIET ', true], ['continue', false], [false, false], [0, false]])('native source collection uses effective order, triggers and blank disabled main for %p', async (generationType, quiet) => {
    const f = await fixture(`
        eventOn('collect', (generationType, report) => {
            const result = builtin.promptManager.getPromptCollection(generationType);
            report({ ids: result.collection.map(prompt => prompt.identifier), first: result.get('first'), main: result.get('main'),
                hasQuiet: result.has('quiet'), firstIndex: result.index('first'), missingIndex: result.index('missing'),
                collectionClass: result.constructor.name, promptClass: result.get('first').constructor.name, async: typeof result.then === 'function' });
            result.get('first').content = 'Changed locally';
            result.get('first').injection_trigger.push('mutated');
            result.override(result.get('main'), 0);
            if (result.get('first') !== undefined || result.overriddenPrompts[0] !== 'main') throw Error('Source collection overrides are not operational.');
        });
    `, [
        { identifier: 'first', name: 'First', role: 'system', content: '{{user}} {{incglobalvar::collection_reads}}', injection_trigger: [], injection_position: 1, injection_depth: 3, forbid_overrides: true },
        { identifier: 'main', role: 'system', content: '{{incglobalvar::disabled_main}}' },
        { identifier: 'quiet', role: 'assistant', content: 'Quiet only', injection_trigger: ['quiet'] },
        { identifier: 'disabled', role: 'user', content: '{{incglobalvar::disabled_prompt}}' },
    ], [
        { identifier: 'first', enabled: true }, { identifier: 'missing', enabled: true }, { identifier: 'main', enabled: false },
        { identifier: 'quiet', enabled: true }, { identifier: 'disabled', enabled: false },
    ]);
    const before = readSettings(f.session.directories).oai_settings;
    let report;
    await f.runtime.emit('collect', [generationType, result => { report = structuredClone(result); }]);
    expect(report).toMatchObject({ ids: ['first', 'main', ...(quiet ? ['quiet'] : []), ...dynamic],
        first: { content: 'Reader 1', injection_position: 1, injection_depth: 3, injection_order: 100, forbid_overrides: true, extension: false },
        main: { content: '' }, hasQuiet: quiet, firstIndex: 0, missingIndex: -1, collectionClass: 'PromptCollection', promptClass: 'Prompt', async: false });
    expect(readGlobalMacros(f.session).variables).toEqual({ collection_reads: 1 });
    expect(readSettings(f.session.directories).oai_settings).toEqual(before);
    expect(f.runtime.getStatus(f.session).diagnostics).toEqual([]);
});

test('collection reads prepare fresh saved content and return detached source classes rather than a cached audit', async () => {
    const f = await fixture(`eventOn('collect', report => {
        const result = builtin.promptManager.getPromptCollection();
        report(result.get('main').content);
        result.get('main').content = 'Not persisted';
    });`, [{ identifier: 'main', role: 'system', content: 'Initial {{user}}' }], [{ identifier: 'main', enabled: true }]);
    const results = [];
    await f.runtime.emit('collect', [value => results.push(value)]);
    const settings = readSettings(f.session.directories);
    settings.oai_settings.prompts[0].content = 'Updated {{user}}';
    writeSettings(f.session.directories, settings);
    await f.runtime.emit('collect', [value => results.push(value)]);
    expect(results).toEqual(['Initial Reader', 'Updated Reader']);
    expect(readSettings(f.session.directories).oai_settings.prompts[0].content).toBe('Updated {{user}}');
    expect(f.runtime.getStatus(f.session).diagnostics).toEqual([]);
});

test('attached group collections preserve source avatar-basename group overrides without selecting a speaker or rewriting headerless history', async () => {
    const f = await fixture(`eventOn('collect', report => report(builtin.promptManager.getPromptCollection('quiet').get('main').content));`,
        [{ identifier: 'main', role: 'system', content: '{{group}}|{{user}}|{{char}}' }], [{ identifier: 'main', enabled: true }], true);
    const before = fs.readFileSync(f.transcript, 'utf8');
    let result;
    await f.runtime.emit('collect', [value => { result = value; }]);
    expect(result).toBe('alpha, missing, beta|Reader|');
    expect(fs.readFileSync(f.transcript, 'utf8')).toBe(before);
    expect(f.runtime.getStatus(f.session).selection).toEqual({ groupId: 'team', chatId: 'shared' });
    expect(f.runtime.getStatus(f.session).diagnostics).toEqual([]);
});

test('empty content follows the source no-expansion return instead of invoking empty-string macro hooks', async () => {
    const f = await fixture(`
        registerMacroLike(/^$/, () => { throw Error('Empty source prompts must not execute replacements.'); });
        eventOn('collect', report => report(builtin.promptManager.getPromptCollection().collection.map(prompt => prompt.content)));
    `, [{ identifier: 'main', role: 'system', content: '' }], [{ identifier: 'main', enabled: true }]);
    let result;
    await f.runtime.emit('collect', [value => { result = value; }]);
    expect(result).toEqual(Array(1 + dynamic.length).fill(''));
    expect(f.runtime.getStatus(f.session).diagnostics).toEqual([]);
});

test.each([true, false].flatMap(experimental => [true, false].map(group => [experimental, group])))('direct source preparation retains original one-shot macros and caller data (experimental=%s group=%s)', async (experimental, group) => {
    const f = await fixture(`eventOn('prepare', (original, report) => {
        const input = { identifier: 'caller', content: '{{original}}|{{original}}|{{user}}|{{group}}|{{incglobalvar::direct_reads}}',
            role: 'assistant', enabled: false, injection_trigger: ['continue'], injection_depth: 7 };
        const result = builtin.promptManager.preparePrompt(input, original);
        const collection = builtin.promptManager.getPromptCollection(); collection.add(result);
        report({ content: result.content, role: result.role, depth: result.injection_depth, constructor: result.constructor.name,
            sharedTriggers: result.injection_trigger === input.injection_trigger, unchanged: input.content.startsWith('{{original}}') });
        result.content = 'Local result';
    });`, [{ identifier: 'main', content: '' }], [{ identifier: 'main', enabled: true }], group, experimental);
    const before = readSettings(f.session.directories).oai_settings;
    for (const [index, original] of ['Original text', ''].entries()) {
        let result;
        await f.runtime.emit('prepare', [original, value => { result = structuredClone(value); }]);
        expect(result).toEqual({ content: `${original}||Reader|${group ? 'alpha, missing, beta' : 'Character'}|${index + 1}`, role: 'assistant', depth: 7, constructor: 'Prompt', sharedTriggers: true, unchanged: true });
    }
    expect(readGlobalMacros(f.session).variables).toEqual({ direct_reads: 2 });
    expect(readSettings(f.session.directories).oai_settings).toEqual(before);
    expect(f.runtime.getStatus(f.session).diagnostics).toEqual([]);
});

test('direct preparation preserves empty returns and ignores non-string original values without coercion', async () => {
    const f = await fixture(`eventOn('prepare', report => {
        registerMacroLike(/^$/, () => { throw Error('Empty preparation must not evaluate macros.'); });
        const ignored = { toString() { throw Error('Non-string original must not be coerced.'); } };
        const values = [undefined, null, '', 0, false].map(content => builtin.promptManager.preparePrompt({ content }, ignored).content);
        report({ values, text: builtin.promptManager.preparePrompt({ content: '{{user}}' }, ignored).content });
    });`, [], []);
    let result;
    await f.runtime.emit('prepare', [value => { result = structuredClone(value); }]);
    expect(result).toEqual({ values: ['', '', '', '', ''], text: 'Reader' });
    expect(f.runtime.getStatus(f.session).diagnostics).toEqual([]);
});

test.each(['active', 'unknown'].flatMap(status => ['collection', 'direct'].map(operation => [status, operation])))('%s generation admission fences %s macro effects in a shared headerless group chat', async (status, operation) => {
    const f = await fixture(`eventOn('collect', report => {
        try { ${operation === 'collection' ? 'builtin.promptManager.getPromptCollection()' : "builtin.promptManager.preparePrompt({ content: '{{incvar::blocked}}{{incglobalvar::blocked}}' })"}; report({ succeeded: true }); }
        catch (error) { report({ error: String(error) }); }
    });`, [{ identifier: 'main', role: 'system', content: '{{incvar::blocked}}{{incglobalvar::blocked}}' }], [{ identifier: 'main', enabled: true }], true);
    const before = fs.readFileSync(f.transcript, 'utf8');
    const record = createGeneration({ handle: f.session.handle, characterId: 'another-group-reference', chatId: 'shared', targetKind: 'group', type: 'normal', clientRequestId: 'collection-fence', directories: f.session.directories }).record;
    if (status === 'unknown') fail(record, 'unknown', 'Unresolved provider outcome');
    let result;
    await f.runtime.emit('collect', [value => { result = value; }]);
    expect(result).toEqual({ error: expect.stringMatching(/generation|inspection|unresolved/i) });
    expect(fs.readFileSync(f.transcript, 'utf8')).toBe(before);
    expect(readGlobalMacros(f.session).variables).toEqual({});
    expect(f.runtime.getStatus(f.session).diagnostics).toEqual([]);
});

test('native source queries read fresh effective global and saved character orders without macro evaluation or persistence', async () => {
    const f = await fixture(`eventOn('query', report => {
        const manager = builtin.promptManager, enabled = manager.getPromptsForCharacter({ id: '100001' }, true);
        const main = manager.getPromptById('main');
        report({ raw: main.content, index: manager.getPromptIndexById('main'), missingIndex: manager.getPromptIndexById('absent'),
            missing: manager.getPromptById('absent'), missingEntry: manager.getPromptOrderEntry({ id: 100001 }, 'absent'), noOrder: manager.getPromptOrderForCharacter(null),
            ids: enabled.map(prompt => prompt.identifier), duplicate: enabled[0] === enabled[1],
            character: manager.getPromptsForCharacter({ id: '42' }).map(prompt => prompt.identifier),
            strict: manager.getPromptsForCharacter({ id: 42 }, true).map(prompt => prompt.identifier),
            truthy: manager.getPromptsForCharacter({ id: 42 }, 1).map(prompt => prompt.identifier),
            disabled: manager.isPromptDisabledForActiveCharacter('disabled'), group: manager.getActiveGroupCharacters() });
        main.content = 'Local only'; enabled[0].content = 'Local only';
        manager.getPromptOrderForCharacter({ id: 100001 })[0].enabled = false;
        if (manager.getPromptById('main').content === 'Local only') throw Error('Detached native queries leaked a local edit.');
    });`, [{ identifier: 'main', content: '{{incglobalvar::never}}', injection_trigger: ['quiet'] }, { identifier: 'disabled', content: 'Disabled' }],
    [{ identifier: 'main', enabled: true }, { identifier: 'main', enabled: true }, { identifier: 'disabled', enabled: false }]);
    const settings = readSettings(f.session.directories);
    settings.oai_settings.prompt_order.push({ character_id: 42, order: [{ identifier: 'disabled', enabled: 1 }, { identifier: 'main', enabled: true }, { identifier: 'absent', enabled: true }] });
    writeSettings(f.session.directories, settings);
    let result;
    await f.runtime.emit('query', [value => { result = structuredClone(value); }]);
    expect(result).toEqual({ raw: '{{incglobalvar::never}}', index: 0, missingIndex: -1, missing: null, missingEntry: null, noOrder: [],
        ids: ['main', 'main', ...dynamic], duplicate: true, character: ['disabled', 'main'], strict: ['main'], truthy: ['disabled', 'main'], disabled: true, group: [] });
    expect(readGlobalMacros(f.session).variables).toEqual({}); expect(readSettings(f.session.directories)).toEqual(settings);
    settings.oai_settings.prompts[0].content = 'Updated raw'; writeSettings(f.session.directories, settings);
    await f.runtime.emit('query', [value => { result = structuredClone(value); }]); expect(result.raw).toBe('Updated raw');
    expect(readSettings(f.session.directories)).toEqual(settings); expect(f.runtime.getStatus(f.session).diagnostics).toEqual([]);
});

test.each([false, true])('native group queries preserve descriptor membership and legacy name resolution without reading transcripts (legacy=%s)', async legacy => {
    const f = await fixture(`eventOn('query', report => report(builtin.promptManager.getActiveGroupCharacters()));`, [], [], true);
    const transcript = '{corrupt transcript remains outside descriptor-only query}\n'; fs.writeFileSync(f.transcript, transcript);
    const groupFile = path.join(f.session.directories.groups, 'team.json');
    if (legacy) fs.writeFileSync(groupFile, JSON.stringify({ name: 'Legacy query group', members: ['Display Alpha', 'Display Beta'] }));
    else fs.writeFileSync(path.join(f.session.directories.characters, 'alpha.png'), 'unreadable card');
    const groupBytes = fs.readFileSync(groupFile);
    const record = createGeneration({ handle: f.session.handle, characterId: 'other-group', chatId: 'shared', targetKind: 'group', type: 'normal', clientRequestId: 'query-fence', directories: f.session.directories }).record;
    fail(record, 'unknown', 'Unresolved provider outcome');
    let result; await f.runtime.emit('query', [value => { result = Array.from(value); }]);
    expect(result).toEqual(legacy ? ['alpha', 'beta'] : ['alpha', 'missing', 'beta']); expect(fs.readFileSync(f.transcript, 'utf8')).toBe(transcript);
    expect(fs.readFileSync(groupFile)).toEqual(groupBytes);
    expect(readGlobalMacros(f.session).variables).toEqual({}); expect(f.runtime.getStatus(f.session).diagnostics).toEqual([]);
});
