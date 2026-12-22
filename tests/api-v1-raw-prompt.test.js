import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { afterEach, describe, expect, test } from '@jest/globals';
import { buildPrompt } from '../dist/src/headless/prompt.js';
import { NATIVE_REQUEST_INJECTION_PREFIX, validateRawPromptInput } from '../dist/src/headless/raw-prompt-input.js';

const roots = [];
function fixture() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-raw-prompt-')); roots.push(root);
    const worlds = path.join(root, 'worlds'); fs.mkdirSync(worlds);
    const session = {
        directories: { root, worlds }, userName: 'Reader', extensionSettings: {},
        settings: {
            main_api: 'openai', power_user: {}, world_info_settings: { world_info: { globalSelect: ['Book'] }, world_info_depth: 2 },
            oai_settings: {
                chat_completion_source: 'openai', openai_model: 'gpt-4', openai_max_context: 4096, openai_max_tokens: 100, new_chat_prompt: '',
                prompts: [{ identifier: 'main', content: 'PRESET-MAIN' }, { identifier: 'jailbreak', content: 'PRESET-JAILBREAK' }],
                prompt_order: [{ character_id: 100001, order: ['main', 'chatHistory', 'jailbreak'].map(identifier => ({ identifier, enabled: true })) }],
            },
        },
    };
    const character = { name: 'Aria', description: 'Description', personality: 'Personality', scenario: 'Scenario' };
    const chat = [{ chat_metadata: {} }, { name: 'Reader', is_user: true, mes: 'Old question' }, { name: 'Aria', is_user: false, mes: 'Old answer' }];
    const buildFor = (selectedCharacter, selectedChat, rawPrompt = {}, options = {}) => buildPrompt(session, selectedCharacter, selectedChat, { type: 'normal', characterId: selectedCharacter.name, chatId: 'Chat', preview: true, input: 'Input', rawPrompt, ...options });
    const build = (rawPrompt = {}, options = {}) => buildFor(character, chat, rawPrompt, options);
    const save = entries => fs.writeFileSync(path.join(worlds, 'Book.json'), JSON.stringify({ entries: Object.fromEntries(entries.map(entry => [entry.uid, { key: ['alpha'], keysecondary: [], order: 100, position: 0, ...entry }])) }));
    save([]);
    return { root, session, character, chat, build, buildFor, save };
}
afterEach(() => roots.splice(0).forEach(root => fs.rmSync(root, { recursive: true, force: true })));
const contents = built => built.messages.map(message => message.content);

describe('preset-independent native raw prompt assembly', () => {
    test.each([true, 'hidden', false, 0])('transports transient source ignore=%j without removing macro or WI history', async flag => {
        const f = fixture();
        f.chat[2].mes = 'alpha hidden answer';
        f.chat[2].extra = { [Symbol.for('ignore')]: flag };
        f.character.description = '{{lastMessageId}}|{{lastMessage}}';
        f.save([{ uid: 1, content: 'Retained lore', position: 0 }]);
        const built = await f.build({ ordered_prompts: ['char_description', 'world_info_before', 'chat_history'] });
        expect(contents(built)).toContain('1|alpha hidden answer');
        expect(contents(built)).toContain('Retained lore');
        expect(contents(built).includes('alpha hidden answer')).toBe(!flag);
        expect(built.warnings.worldInfoActivated).toContain('Book:1');
        expect(f.chat[2].extra[Symbol.for('ignore')]).toBe(flag);
        expect(Object.keys(f.chat[2].extra)).toEqual([]);
    });
    test.each([false, true])('ignored malformed tools are skipped before raw validation (temporary=%s)', async temporaryUserInput => {
        const f = fixture();
        f.session.settings.oai_settings.function_calling = true;
        f.chat.splice(2, 0, { name: 'System', mes: '', is_system: true, extra: { tool_invocations: [{ invalid: true }], [Symbol.for('ignore')]: true } });
        const built = await f.build({ ordered_prompts: ['chat_history', 'user_input'] }, { temporaryUserInput });
        expect(contents(built)).toEqual(['Old question', 'Old answer', 'Input']);
        expect(built.messages.some(row => row.role === 'tool' || row.tool_calls)).toBe(false);
    });
    test('does not serialize an ignored raw continuation target or leak it through the nudge', async () => {
        const f = fixture();
        f.chat[2].extra = { [Symbol.for('ignore')]: true };
        f.session.settings.oai_settings.continue_nudge_prompt = 'Continue {{lastChatMessage}}';
        const built = await f.build({ ordered_prompts: ['chat_history'] }, { type: 'continue', input: '' });
        expect(contents(built)).toEqual(['Old question']);
        expect(f.chat[2].mes).toBe('Old answer');
    });
    test('Helper raw filters ignored rows before its history limit and WI projection', async () => {
        const f = fixture();
        f.chat[1].mes = 'visible-key';
        f.chat[2].mes = 'hidden-key';
        f.chat[2].extra = { [Symbol.for('ignore')]: true };
        f.save([{ uid: 1, key: ['visible-key'], content: 'Visible lore' }, { uid: 2, key: ['hidden-key'], content: 'Hidden lore' }]);
        const built = await f.build({ max_chat_history: 1, ordered_prompts: ['world_info_before', 'chat_history', 'user_input'] }, { temporaryUserInput: true });
        expect(contents(built)).toEqual(['Visible lore', 'visible-key', 'Input']);
        expect(built.warnings.worldInfoActivated).toContain('Book:1');
        expect(built.warnings.worldInfoActivated).not.toContain('Book:2');
    });
    test('refreshes raw source indices after callbacks returning no macro changes', async () => {
        const f = fixture();
        let ignored = [0];
        const built = await f.build({ ordered_prompts: ['chat_history', 'user_input'] }, {
            preview: false,
            readSourceIgnoredMessages: () => ignored,
            onHelperInputPrepared: async () => { ignored = [1]; },
            onWorldInfoEntriesLoaded: async () => { ignored = [0]; },
        });
        expect(contents(built)).toEqual(['Old answer', 'Input']);
    });
    test('custom ordering preserves source roles without preset main or jailbreak rows', async () => {
        const f = fixture();
        const built = await f.build({ ordered_prompts: [{ role: 'assistant', content: 'First' }, 'user_input', 'char_description', { role: 'user', content: 'Last' }] });
        expect(built.messages).toEqual([
            { role: 'assistant', content: 'First' }, { role: 'user', content: 'Input' },
            { role: 'system', content: 'Description' }, { role: 'user', content: 'Last' },
        ]);
        expect(built.providerRequest.messages).toEqual(built.messages);
        expect(built.warnings).toMatchObject({ rawPrompt: true, promptManagerOrdering: false });
    });
    test.each([false, true])('raw positional slots accept source casing while empty custom rows are skipped (Helper=%s)', async temporaryUserInput => {
        const f = fixture();
        f.character.mes_example = '<START>\nReader: Example question\nAria: Example answer';
        const plan = { ordered_prompts: [
            { role: 'system', content: '' }, 'DiAlOgUe_ExAmPlEs', 'CHAT_HISTORY',
            { role: 'assistant', content: '' }, 'UsEr_InPuT', { role: 'user', content: ' ' },
        ] };
        const before = structuredClone(plan);
        const built = await f.build(plan, { temporaryUserInput });
        expect(built.providerRequest.messages).toEqual([
            { role: 'system', name: 'example_user', content: 'Example question' },
            { role: 'system', name: 'example_assistant', content: 'Example answer' },
            { role: 'user', content: 'Old question' }, { role: 'assistant', content: 'Old answer' },
            { role: 'user', content: 'Input' }, { role: 'user', content: ' ' },
        ]);
        expect(plan).toEqual(before);
    });
    test.each([
        { label: 'oldest assistant, newest user', roles: ['assistant', 'user'], expected: ['OLD_0', 'OLD_1'], filler: true },
        { label: 'oldest user, newest assistant', roles: ['user', 'assistant'], expected: ['OLD_0', 'OLD_1'], filler: false },
        { label: 'clipped to newest assistant', roles: ['user', 'assistant'], limit: 1, expected: ['OLD_1'], filler: true },
        { label: 'clipped to no rows', roles: ['assistant', 'user'], limit: 0, expected: [], filler: false },
        { label: 'replacement starts with assistant', roles: ['user', 'assistant'], replacement: ['assistant', 'user'], expected: ['VIRTUAL_0', 'VIRTUAL_1'], filler: true },
        { label: 'replacement starts with user', roles: ['assistant', 'user'], replacement: ['user', 'assistant'], expected: ['VIRTUAL_0', 'VIRTUAL_1'], filler: false },
        { label: 'empty selected history', roles: [], expected: [], filler: false },
    ].flatMap(value => [false, true].map(group => ({ ...value, group }))))('Helper raw filler uses the oldest selected role and stays literal: $label (group=$group)', async ({ roles, limit, replacement, expected, filler, group }) => {
        const f = fixture();
        const literal = ' FILLER {{char}}{{incvar::filler_local}}{{incglobalvar::filler_global}} ';
        Object.assign(f.session.settings.oai_settings, { new_chat_prompt: 'BOUNDARY', new_group_chat_prompt: 'NOT_RAW_BOUNDARY', send_if_empty: literal, names_behavior: -1 });
        f.chat.splice(1, f.chat.length - 1, ...roles.map((role, index) => ({ name: role === 'user' ? 'Reader' : 'Aria', is_user: role === 'user', mes: `OLD_${index}` })));
        const groupContext = group ? { group: { id: 'team', members: ['Aria.png'], disabled_members: [] }, characters: [{ ...f.character, avatar: 'Aria.png', data: f.character }] } : undefined;
        const original = structuredClone({ chat: f.chat, settings: f.session.settings });
        const built = await f.build({ ordered_prompts: ['chat_history', 'user_input'], ...(limit !== undefined ? { max_chat_history: limit } : {}), ...(replacement ? { overrides: { chat_history: { prompts: replacement.map((role, index) => ({ role, content: `VIRTUAL_${index}` })) } } } : {}) }, { temporaryUserInput: true, groupContext });
        expect(contents(built)).toEqual(['BOUNDARY', ...(filler ? [literal] : []), ...expected, 'Input']);
        if (filler) expect(built.messages[1]).toEqual({ role: 'user', content: literal });
        expect(built.providerRequest.messages).toEqual(built.messages);
        expect(built.macroEffects).toMatchObject({ localDirty: false, globalDirty: false });
        expect({ chat: f.chat, settings: f.session.settings }).toEqual(original);
    });
    test.each([false, true])('Helper filler stays ahead of depth injections without contributing to history depth (folded input=%s)', async folded => {
        const f = fixture();
        Object.assign(f.session.settings.oai_settings, { new_chat_prompt: 'BOUNDARY', send_if_empty: 'FILLER' });
        f.chat.splice(1, f.chat.length - 1, { name: 'Aria', is_user: false, mes: 'Old assistant' }, { name: 'Reader', is_user: true, mes: 'Latest user' });
        const built = await f.build({ ordered_prompts: ['chat_history', ...(folded ? [] : ['user_input'])] }, { temporaryUserInput: true, extensionPrompts: {
            [`${NATIVE_REQUEST_INJECTION_PREFIX}depth`]: { value: 'DEPTH_ONE', position: 1, depth: 1, role: 0 },
        } });
        expect(contents(built)).toEqual(['BOUNDARY', 'FILLER', 'Old assistant', ...(folded ? ['Latest user', 'DEPTH_ONE'] : ['DEPTH_ONE', 'Latest user']), 'Input']);
    });
    test.each([
        { label: 'no placeholders', ordered_prompts: [], expected: ['Input'] },
        { label: 'history omitted', ordered_prompts: ['char_description', 'user_input'], expected: ['Description', 'Input'] },
        { label: 'history filtered', ordered_prompts: ['chat_history', 'user_input'], overrides: { chat_history: { prompts: [] } }, expected: ['Input'] },
    ])('Helper does not prepare a filler with $label', async ({ ordered_prompts, overrides, expected }) => {
        const f = fixture();
        f.session.settings.oai_settings.send_if_empty = '{{incvar::filler_local}}FILLER';
        f.chat.splice(1, f.chat.length - 1, { name: 'Aria', is_user: false, mes: 'Old assistant' });
        const built = await f.build({ ordered_prompts, ...(overrides ? { overrides } : {}) }, { temporaryUserInput: true });
        expect(contents(built)).toEqual(expected);
        expect(built.macroEffects).toMatchObject({ localDirty: false, globalDirty: false });
    });
    test('ordinary HTTP raw plans retain their separate newest-row filler placement', async () => {
        const f = fixture();
        f.session.settings.oai_settings.send_if_empty = 'HTTP fallback';
        const built = await f.build({ ordered_prompts: ['chat_history', 'user_input'] });
        expect(contents(built)).toEqual(['Old question', 'Old answer', 'HTTP fallback', 'Input']);
    });
    test('keeps direct raw role-prompt content literal rather than expanding its macros', async () => {
        const f = fixture();
        const built = await f.build({ ordered_prompts: [{ role: 'system', content: 'Literal {{user}}' }, 'user_input'] });
        expect(contents(built)).toEqual(['Literal {{user}}', 'Input']);
    });
    test.each(['world_info_before', 'persona_description', 'char_description', 'char_personality', 'scenario', 'world_info_after'])('keeps %s overrides literal without evaluating their variable effects', async field => {
        const f = fixture();
        f.session.settings.power_user.persona_description = 'Saved persona';
        const literal = 'Literal {{char}} {{setvar::raw_override::executed}}{{setglobalvar::raw_override::executed}}';
        const original = structuredClone({ chat: f.chat, settings: f.session.settings });
        const built = await f.build({ ordered_prompts: [field, 'user_input'], overrides: { [field]: literal } });
        expect(built.providerRequest.messages).toEqual([{ role: 'system', content: literal }, { role: 'user', content: 'Input' }]);
        expect(built.macroEffects).toMatchObject({ localDirty: false, globalDirty: false });
        expect({ chat: f.chat, settings: f.session.settings }).toEqual(original);
    });
    test('default placeholders include fields, named examples, chronological history and input in source order', async () => {
        const f = fixture();
        f.session.settings.power_user = { persona_description: 'Persona', persona_description_position: 0 };
        f.character.mes_example = '<START>\nReader: Example question\nAria: Example answer';
        const built = await f.build({ overrides: { world_info_before: 'Before', world_info_after: 'After' } });
        expect(contents(built)).toEqual(['Before', 'Persona', 'Description', 'Personality', 'Scenario', 'After', 'Example question', 'Example answer', 'Old question', 'Old answer', 'Input']);
        expect(built.messages[6]).toEqual({ role: 'system', name: 'example_user', content: 'Example question' });
        expect(built.messages[7]).toEqual({ role: 'system', name: 'example_assistant', content: 'Example answer' });
    });
    test.each([false, true])('applies source system-message squashing without merging examples or chat boundaries (%s)', async enabled => {
        const f = fixture();
        f.session.settings.oai_settings.squash_system_messages = enabled;
        f.session.settings.oai_settings.new_chat_prompt = 'Chat boundary';
        f.character.mes_example = '<START>\nReader: Example question\nAria: Example answer';
        const original = structuredClone({ chat: f.chat, settings: f.session.settings });
        const built = await f.build({ ordered_prompts: [
            { role: 'system', content: 'First' }, { role: 'system', content: 'Second' }, 'dialogue_examples',
            { role: 'system', content: 'Before boundary' }, 'chat_history',
            { role: 'system', content: 'After history' }, { role: 'system', content: 'Last' }, 'user_input',
            { role: 'system', content: 'After user' }, { role: 'system', content: 'End' },
        ] });
        expect(built.messages).toEqual([
            ...(enabled ? [{ role: 'system', content: 'First\nSecond' }] : [{ role: 'system', content: 'First' }, { role: 'system', content: 'Second' }]),
            { role: 'system', name: 'example_user', content: 'Example question' },
            { role: 'system', name: 'example_assistant', content: 'Example answer' },
            { role: 'system', content: 'Before boundary' }, { role: 'system', content: 'Chat boundary' },
            { role: 'user', content: 'Old question' }, { role: 'assistant', content: 'Old answer' },
            ...(enabled ? [{ role: 'system', content: 'After history\nLast' }] : [{ role: 'system', content: 'After history' }, { role: 'system', content: 'Last' }]),
            { role: 'user', content: 'Input' },
            ...(enabled ? [{ role: 'system', content: 'After user\nEnd' }] : [{ role: 'system', content: 'After user' }, { role: 'system', content: 'End' }]),
        ]);
        expect(built.providerRequest.messages).toEqual(built.messages);
        expect(built.segments.flatMap(segment => segment.messages)).toEqual(built.messages);
        expect({ chat: f.chat, settings: f.session.settings }).toEqual(original);
    });
    test.each([
        [-1, false, ['User text', 'Guest text', 'System text', 'Narration']],
        [-1, true, ['User text', 'Guest text', 'System text', 'Narration']],
        [0, false, ['User text', 'Guest: Guest text', 'System text', 'Narration']],
        [0, true, ['User text', 'Guest: Guest text', 'System: System text', 'Narrator: Narration']],
        [1, false, ['User text', 'Guest text', 'System text', 'Narration']],
        [1, true, ['User text', 'Guest text', 'System text', 'Narration']],
        [2, false, ['Reader: User text', 'Guest: Guest text', 'System: System text', 'Narration']],
        [2, true, ['Reader: User text', 'Guest: Guest text', 'System: System text', 'Narration']],
    ])('retains source history identity for names mode %s (group=%s)', async (mode, group, expected) => {
        const f = fixture();
        f.session.settings.oai_settings.names_behavior = mode;
        f.chat.splice(1, f.chat.length - 1,
            { name: 'Reader', is_user: true, mes: 'User text' },
            { name: 'Guest', is_user: false, mes: 'Guest text', force_avatar: 'guest.png' },
            { name: 'System', is_user: false, mes: 'System text' },
            { name: 'Narrator', is_user: false, mes: 'Narration', force_avatar: 'narrator.png', extra: { type: 'narrator' } });
        const groupContext = group ? {
            group: { id: 'team', members: ['Aria.png'], disabled_members: [] },
            characters: [{ ...f.character, avatar: 'Aria.png', data: f.character }], characterIndex: 0,
        } : undefined;
        const original = structuredClone(f.chat);
        const built = await f.build({ ordered_prompts: ['chat_history'] }, { input: '', groupContext });
        expect(built.messages).toEqual(expected.map((content, i) => ({
            role: i === 0 ? 'user' : i === 3 ? 'system' : 'assistant', content,
            ...(mode === 1 ? { name: ['Reader', 'Guest', 'System', 'Narrator'][i] } : {}),
        })));
        expect(built.providerRequest.messages).toEqual(built.messages);
        expect(f.chat).toEqual(original);
    });

    test.each([
        ['explicit input', ['chat_history', 'user_input'], ['Old question', 'Old answer', 'Reader alpha!']],
        ['input folded into history', ['chat_history'], ['Old question', 'Old answer', 'Reader alpha!']],
        ['input appended when history omitted', ['char_description'], ['Description', 'Reader alpha!']],
    ])('%s transforms staged input exactly once', async (_label, ordered_prompts, expected) => {
        const f = fixture();
        f.session.extensionSettings.regex = [{ placement: [1], findRegex: '/alpha/g', replaceString: 'alpha!', trimStrings: [], substituteRegex: 0 }];
        const input = '{{user}} alpha';
        f.chat.push({ name: 'Reader', is_user: true, mes: input });
        const original = structuredClone(f.chat);
        const built = await f.build({ ordered_prompts }, { input, stageUserInput: true });
        expect(contents(built)).toEqual(expected);
        expect(built.stagedMessage).toMatchObject({ mes: 'Reader alpha!', is_user: true, swipes: ['Reader alpha!'] });
        expect(f.chat).toEqual(original);
    });
    test.each([false, true])('keeps storage regex separate from prompt-only input at depth zero (staged: %s)', async stageUserInput => {
        const f = fixture();
        f.session.extensionSettings.regex = [
            { placement: [1], findRegex: '/alpha/g', replaceString: 'stored', trimStrings: [], substituteRegex: 0 },
            { placement: [1], findRegex: '/(alpha|stored)/g', replaceString: 'prompt-$1', trimStrings: [], substituteRegex: 0, promptOnly: true, minDepth: 0, maxDepth: 0 },
            { placement: [1], findRegex: '/depth/g', replaceString: 'too-deep', trimStrings: [], substituteRegex: 0, promptOnly: true, minDepth: 1 },
        ];
        const input = '{{user}} alpha depth';
        if (stageUserInput) f.chat.push({ name: 'Reader', is_user: true, mes: input });
        const original = structuredClone(f.chat);
        const built = await f.build({ ordered_prompts: ['user_input'] }, { input, stageUserInput });
        expect(contents(built)).toEqual([`Reader prompt-${stageUserInput ? 'stored' : 'alpha'} depth`]);
        expect(built.stagedMessage?.mes).toBe(stageUserInput ? 'Reader stored depth' : undefined);
        expect(f.chat).toEqual(original);
    });
    test('raw group frames use real member cards and group macros', async () => {
        const f = fixture();
        f.character.description = 'Aria card {{group}}';
        const bob = { name: 'Bob', description: 'Bob card {{user}}', personality: 'Bob personality', scenario: 'Bob scenario', mes_example: '', avatar: 'Bob.png' };
        const groupContext = {
            group: { id: 'team', members: ['Aria.png', 'Bob.png'], disabled_members: [], generation_mode: 1, generation_mode_join_prefix: '<FIELDNAME> {{char}}: ', generation_mode_join_suffix: '' },
            characters: [
                { ...f.character, avatar: 'Aria.png', data: f.character },
                { ...bob, data: bob },
            ],
            characterIndex: 0,
        };
        const built = await f.build({ ordered_prompts: ['char_description', 'char_personality', 'scenario'] }, { input: '', groupContext });
        expect(contents(built)).toEqual([
            'Description Aria: Aria card Aria, Bob\nDescription Bob: Bob card Reader',
            'Personality Aria: Personality\nPersonality Bob: Bob personality',
            'Scenario Aria: Scenario\nScenario Bob: Bob scenario',
        ]);
        expect(built.warnings.groupChats).toBe(true);
    });

    test('raw group members consume staged input once and preserve the committed user row', async () => {
        const f = fixture();
        f.session.settings.oai_settings.send_if_empty = 'fallback';
        f.chat[1].mes = 'Old {{char}} question';
        f.session.extensionSettings.regex = [
            { placement: [1], findRegex: '/alpha/g', replaceString: 'stored', trimStrings: [], substituteRegex: 0 },
            { placement: [1], findRegex: '/stored/g', replaceString: 'prompt-stored', trimStrings: [], substituteRegex: 0, promptOnly: true, minDepth: 0, maxDepth: 0 },
            { placement: [1], findRegex: '/Old /g', replaceString: 'History ', trimStrings: [], substituteRegex: 0, promptOnly: true },
        ];
        const groupContext = { group: { id: 'team', members: ['Aria.png', 'Bob.png'], disabled_members: [] }, characters: [{ ...f.character, avatar: 'Aria.png', data: f.character }, { name: 'Bob', avatar: 'Bob.png', data: { name: 'Bob' } }], characterIndex: 0 };
        f.chat.push({ name: 'Reader', is_user: true, mes: '{{group}} alpha' });
        const first = await f.build({ ordered_prompts: ['chat_history', 'user_input'] }, { input: '{{group}} alpha', stageUserInput: true, groupContext });
        expect(first.stagedMessage).toMatchObject({ mes: 'Aria, Bob stored', is_user: true, swipes: ['Aria, Bob stored'] });
        expect(contents(first).at(-1)).toBe('Aria, Bob prompt-stored');
        expect(contents(first)[0]).toBe('History Aria question');
        f.chat[f.chat.length - 1] = first.stagedMessage;
        const rawUserInputIndex = f.chat.length - 1;
        f.chat.push({ name: 'Aria', is_user: false, mes: 'First member reply' });
        groupContext.characterIndex = 1;
        const second = await f.buildFor(groupContext.characters[1].data, f.chat, { ordered_prompts: ['chat_history', 'user_input'] }, { input: '', skipRawUserInput: true, rawUserInputIndex, groupContext });
        expect(contents(second)).toEqual(['History Bob question', 'Aria: Old answer', 'Aria, Bob stored', 'Aria: First member reply']);
        expect(contents(second)).not.toContain('fallback');
    });
    test('raw group continuation retains the selected stored reply beside replacement history', async () => {
        const f = fixture();
        const groupContext = { group: { id: 'team', members: ['Aria.png', 'Bob.png'], disabled_members: [] }, characters: [{ ...f.character, avatar: 'Aria.png', data: f.character }, { name: 'Bob', avatar: 'Bob.png', data: { name: 'Bob' } }], characterIndex: 0 };
        const built = await f.build({ ordered_prompts: ['chat_history'], max_chat_history: 0, overrides: { chat_history: { prompts: [{ role: 'assistant', content: 'Virtual history' }] } } }, { type: 'continue', input: '', groupContext });
        expect(contents(built)).toContain('Virtual history');
        expect(contents(built)).toContain('Aria: Old answer');
        expect(contents(built)).not.toContain('Input');
    });
    test('caps only automatic history; override histories replace it and are not capped', async () => {
        const f = fixture();
        expect(contents(await f.build({ ordered_prompts: ['chat_history'], max_chat_history: 0 }))).toEqual(['Input']);
        expect(contents(await f.build({ ordered_prompts: ['chat_history'], max_chat_history: 1 }))).toEqual(['Old answer', 'Input']);
        const overrides = { chat_history: { prompts: [{ role: 'system', content: 'Override {{user}}' }, { role: 'assistant', content: 'Replacement' }] } };
        expect(contents(await f.build({ ordered_prompts: ['chat_history'], max_chat_history: 0, overrides }))).toEqual(['Override Reader', 'Replacement', 'Input']);
    });
    test('accepts the source all-history sentinel alongside numeric clipping', async () => {
        const f = fixture();
        expect(contents(await f.build({ ordered_prompts: ['chat_history'], max_chat_history: 'all' }))).toEqual(['Old question', 'Old answer', 'Input']);
        expect(validateRawPromptInput({ max_chat_history: 'all' })).toEqual({ max_chat_history: 'all' });
        expect(contents(await f.build({ ordered_prompts: ['chat_history'] }, { maxChatHistory: 1 }))).toEqual(['Old answer', 'Input']);
        expect(contents(await f.build({ ordered_prompts: ['chat_history'], max_chat_history: 'all' }, { maxChatHistory: 0 }))).toEqual(['Old question', 'Old answer', 'Input']);
    });
    test('repeated history and input slots use their first source position only', async () => {
        const f = fixture();
        const built = await f.build({ ordered_prompts: ['user_input', 'chat_history', 'user_input', 'chat_history'] });
        expect(contents(built)).toEqual(['Input', 'Old question', 'Old answer']);
    });
    test('empty overrides suppress fields, examples and history injections without dropping input', async () => {
        const f = fixture();
        f.character.mes_example = '<START>\nReader: Example\nAria: Reply';
        f.character.extensions = { depth_prompt: { prompt: 'Character depth', depth: 0, role: 'system' } };
        const built = await f.build({ overrides: { char_description: '', char_personality: '', scenario: '', dialogue_examples: '', chat_history: { prompts: [] } } });
        expect(built.messages).toEqual([{ role: 'user', content: 'Input' }]);
    });
    test('finite depth extension injections preserve roles and history-relative placement', async () => {
        const f = fixture();
        const built = await f.build({ ordered_prompts: ['chat_history', 'user_input'] }, { extensionPrompts: {
            newest: { value: 'Newest {{char}}', position: 1, depth: 0, role: 2 },
            older: { value: 'Older injection', position: 1, depth: 1, role: 1 },
        } });
        expect(built.messages).toEqual([
            { role: 'user', content: 'Old question' }, { role: 'user', content: 'Older injection' },
            { role: 'assistant', content: 'Old answer' }, { role: 'assistant', content: 'Newest Aria' }, { role: 'user', content: 'Input' },
        ]);
    });
    test('keeps unknown before/in-prompt entries after caller injections in source insertion order', async () => {
        const f = fixture();
        const built = await f.build({ ordered_prompts: ['chat_history', 'user_input'] }, { extensionPrompts: {
            z_entry: { value: ' Z ENTRY ', position: 0, depth: 0, role: 0 },
            z_chat: { value: ' Z CHAT ', position: 1, depth: 0, role: 0 },
            a_entry: { value: ' A ENTRY ', position: 2, depth: 0, role: 0 },
            a_chat: { value: ' A CHAT ', position: 1, depth: 0, role: 0 },
            m_chat: { value: ' ', position: 1, depth: 0, role: 0 },
            [`${NATIVE_REQUEST_INJECTION_PREFIX}test`]: { value: 'CALL ', position: 1, depth: 0, role: 0 },
            '1_memory': { value: 'IGNORED', position: 0, depth: 0, role: 0 },
        } });
        expect(built.providerRequest.messages).toEqual([
            { role: 'user', content: 'Old question' }, { role: 'assistant', content: 'Old answer' },
            { role: 'system', content: 'CALL \n Z ENTRY \n A ENTRY\nA CHAT\n\nZ CHAT' },
            { role: 'user', content: 'Input' },
        ]);
    });
    test.each(['stored', 'override'])('runs depth-role getters before final %s history macros and after the new-chat boundary', async origin => {
        const f = fixture();
        f.session.settings.oai_settings.new_chat_prompt = '{{setvar::raw_phase::new}}BOUNDARY';
        const history = [{ role: 'user', content: '{{getvar::raw_phase}}' }, { role: 'assistant', content: '{{getvar::raw_order}}' }];
        if (origin === 'stored') {
            f.chat[1].mes = history[0].content;
            f.chat[2].mes = history[1].content;
        }
        const built = await f.build({ ordered_prompts: ['chat_history', 'user_input'], ...(origin === 'override' ? { overrides: { chat_history: { prompts: history } } } : {}) }, { extensionPrompts: {
            [`${NATIVE_REQUEST_INJECTION_PREFIX}phase`]: { value: '{{getvar::raw_phase}}', position: 1, depth: 0, role: 0 },
            [`${NATIVE_REQUEST_INJECTION_PREFIX}write`]: { value: '{{setvar::raw_order::deep}}', position: 1, depth: 1, role: 0 },
            [`${NATIVE_REQUEST_INJECTION_PREFIX}read`]: { value: '{{getvar::raw_order}}', position: 1, depth: 0, role: 0 },
            shallow: { value: '{{setvar::raw_phase::zero}}ZERO', position: 1, depth: 0, role: 0 },
            deep: { value: '{{setvar::raw_phase::one}}ONE', position: 1, depth: 1, role: 0 },
            user: { value: '{{setvar::raw_phase::user}}USER', position: 1, depth: 1, role: 1 },
        } });
        expect(built.providerRequest.messages).toEqual([
            { role: 'system', content: 'BOUNDARY' }, { role: 'user', content: 'user' },
            { role: 'user', content: 'USER' }, { role: 'system', content: '\nONE' },
            { role: 'assistant', content: 'deep' },
            { role: 'system', content: 'user\ndeep\nZERO' }, { role: 'user', content: 'Input' },
        ]);
        expect(built.macroEffects).toMatchObject({ localDirty: true, metadata: { variables: { raw_phase: 'user', raw_order: 'deep' } } });
        expect(f.chat[0].chat_metadata).toEqual({});
    });
    test('input participates in native World Info scanning, and depth entries can be disabled independently', async () => {
        const f = fixture();
        f.save([{ uid: 1, content: 'Lore before' }, { uid: 2, content: 'Lore after', position: 1 }, { uid: 3, content: 'Lore depth', position: 4, depth: 0, role: 1 }]);
        const built = await f.build({}, { input: 'alpha' });
        expect(contents(built)).toContain('Lore before');
        expect(contents(built)).toContain('Lore after');
        expect(built.messages).toContainEqual({ role: 'user', content: 'Lore depth' });
        expect(built.warnings.worldInfoActivated.sort()).toEqual(['Book:1', 'Book:2', 'Book:3']);
        const withoutDepth = await f.build({ overrides: { chat_history: { with_depth_entries: false } } }, { input: 'alpha' });
        expect(contents(withoutDepth)).not.toContain('Lore depth');
        expect(contents(withoutDepth)).toContain('Lore before');
    });
    test('author note overrides use native placement, including explicit empty suppression', async () => {
        const f = fixture();
        f.chat[0].chat_metadata = { note_prompt: 'Stored note', note_interval: 1, note_depth: 0, note_position: 1, note_role: 0 };
        const built = await f.build({ ordered_prompts: ['chat_history'], overrides: { chat_history: { author_note: 'Override {{setvar::raw_note_seen::yes}}note' } } });
        expect(contents(built)).toContain('Override note');
        expect(contents(built)).not.toContain('Stored note');
        expect(built.macroEffects).toMatchObject({ localDirty: true, metadata: { note_prompt: 'Stored note', variables: { raw_note_seen: 'yes' } } });
        const suppressed = await f.build({ ordered_prompts: ['chat_history'], overrides: { chat_history: { author_note: '' } } });
        expect(contents(suppressed)).not.toContain('Stored note');
        expect(contents(suppressed)).not.toContain('Override note');
    });
    test('reconstructs tool call/result history; disabled or corrupt stored tools reject before dispatch', async () => {
        const f = fixture();
        f.session.settings.oai_settings.function_calling = true;
        const tool = { is_system: true, mes: 'Tool call', extra: { tool_invocations: [{ id: 'call_1', name: 'lookup', parameters: '{}', result: 'Found' }] } };
        f.chat.push(tool);
        const built = await f.build({ ordered_prompts: ['chat_history'] });
        expect(built.messages).toContainEqual({ role: 'assistant', content: '', tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '{}' } }] });
        expect(built.messages).toContainEqual({ role: 'tool', content: 'Found', tool_call_id: 'call_1' });
        f.session.settings.oai_settings.function_calling = false;
        await expect(f.build({ ordered_prompts: ['chat_history'] })).rejects.toThrow('stored tool invocation is invalid');
        f.session.settings.oai_settings.function_calling = true;
        tool.extra.tool_invocations.push({ ...tool.extra.tool_invocations[0] });
        await expect(f.build({ ordered_prompts: ['chat_history'] })).rejects.toThrow('stored tool invocation is invalid');
    });
    test('raw keeps selected rows even at tiny context and preview never publishes macro state', async () => {
        const f = fixture();
        f.session.settings.oai_settings.openai_max_context = 64;
        f.session.settings.oai_settings.openai_max_tokens = 32;
        f.chat[1].mes = 'word '.repeat(500);
        const original = structuredClone(f.chat);
        const built = await f.build({ ordered_prompts: ['char_description', 'chat_history'] }, { input: '{{setglobalvar::rawPreview::yes}}Input' });
        expect(contents(built)).toContain(f.chat[1].mes);
        expect(built.macroEffects.globalDirty).toBe(true);
        expect(fs.existsSync(path.join(f.root, 'settings.json'))).toBe(false);
        expect(f.chat).toEqual(original);
    });
    test.each([false, true])('continue retains the actual selected reply beyond clipping and caller order (prefill: %s)', async prefill => {
        const f = fixture();
        f.session.settings.oai_settings.continue_prefill = prefill;
        f.session.settings.oai_settings.continue_nudge_prompt = 'Continue {{lastChatMessage}} for {{user}}';
        f.session.settings.oai_settings.send_if_empty = 'Do not insert this filler';
        f.chat.at(-1).mes = 'Selected reply';
        const original = structuredClone(f.chat);
        const built = await f.build({ ordered_prompts: ['chat_history', 'user_input', { role: 'system', content: 'Caller tail' }], max_chat_history: 0 }, { type: 'continue', input: '' });
        expect(built.messages).toEqual([
            { role: 'system', content: 'Caller tail' }, { role: 'assistant', content: 'Selected reply' },
            ...(prefill ? [] : [{ role: 'system', content: 'Continue Selected reply for Reader' }]),
        ]);
        expect(f.chat).toEqual(original);
    });
    test('continue replacement history cannot replace the actual transcript seed', async () => {
        const f = fixture();
        const built = await f.build({ ordered_prompts: ['chat_history'], overrides: { chat_history: { prompts: [{ role: 'assistant', content: 'Virtual history' }] } } }, { type: 'continue', input: '' });
        expect(built.messages.slice(0, 2)).toEqual([{ role: 'assistant', content: 'Virtual history' }, { role: 'assistant', content: 'Old answer' }]);
        expect(built.messages.at(-1).role).toBe('system');
    });
    test('continue applies prompt-only regex to its seed without changing the selected stored reply', async () => {
        const f = fixture();
        f.session.settings.oai_settings.continue_prefill = true;
        f.session.extensionSettings.regex = [{ placement: [2], findRegex: '/Old/g', replaceString: 'Prompt', trimStrings: [], substituteRegex: 0, promptOnly: true }];
        const built = await f.build({ ordered_prompts: [] }, { type: 'continue', input: '' });
        expect(built.messages).toEqual([{ role: 'assistant', content: 'Prompt answer' }]);
        expect(f.chat.at(-1).mes).toBe('Old answer');
    });
    test('continue rejects a missing or non-assistant target even when history is replaced', async () => {
        const f = fixture();
        f.chat.pop();
        await expect(f.build({ overrides: { chat_history: { prompts: [] } } }, { type: 'continue', input: '' })).rejects.toMatchObject({ code: 'conflict' });
    });
    test('raw replacement histories scan conversation roles without activating World Info from system prompts', async () => {
        const f = fixture();
        f.save([{ uid: 1, content: 'Replacement lore' }]);
        const prompts = [{ role: 'system', content: 'alpha' }, { role: 'assistant', content: 'No trigger' }];
        expect(contents(await f.build({ overrides: { chat_history: { prompts } } }))).not.toContain('Replacement lore');
        prompts[1] = { role: 'user', content: 'alpha' };
        expect(contents(await f.build({ overrides: { chat_history: { prompts } } }))).toContain('Replacement lore');
    });
    test('rejects raw history replacements over the shared row limit', () => {
        expect(() => validateRawPromptInput({ overrides: { chat_history: { prompts: Array.from({ length: 10_001 }, () => ({ role: 'user', content: '' })) } } })).toThrow('Invalid rawPrompt');
    });
    test.each([
        null,
        { unknown: true },
        { ordered_prompts: ['main'] },
        { ordered_prompts: [{ role: 'tool', content: 'no' }] },
        { ordered_prompts: Array(129).fill('user_input') },
        { overrides: { chat_history: { prompts: [{ role: 'user', content: 'x', image: 42 }] } } },
        { max_chat_history: -1 },
        { max_chat_history: 'recent' },
        { overrides: { scenario: 'x'.repeat(262145) } },
    ])('rejects invalid raw plans %#', plan => {
        expect(() => validateRawPromptInput(plan)).toThrow('Invalid rawPrompt');
    });
    test('accepts nested literal objects from a native script realm while rejecting class instances', async () => {
        const f = fixture();
        const plan = vm.runInNewContext(`({
            ordered_prompts: ['char_description', 'chat_history', { role: 'user', content: 'VM tail' }],
            overrides: { char_description: 'VM description', chat_history: { with_depth_entries: false, prompts: [{ role: 'assistant', content: 'VM history' }] } },
        })`);
        const normalized = validateRawPromptInput(plan);
        expect(contents(await f.build(normalized))).toEqual(['VM description', 'VM history', 'Input', 'VM tail']);
        expect(validateRawPromptInput(vm.runInNewContext('({ overrides: { scenario: undefined, chat_history: { author_note: undefined, with_depth_entries: undefined, prompts: undefined } } })'))).toEqual({ overrides: { chat_history: {} } });
        expect(() => validateRawPromptInput(vm.runInNewContext('new (class Plan {})()'))).toThrow('Invalid rawPrompt');
        expect(() => validateRawPromptInput({ ordered_prompts: [vm.runInNewContext('new (class Prompt { role = "user"; content = "not literal"; })()')] })).toThrow('Invalid rawPrompt');
    });
    test('rejects accessors without evaluating them and arrays with hidden data', () => {
        let evaluated = false;
        const input = Object.defineProperty({}, 'overrides', { enumerable: true, get() { evaluated = true; return {}; } });
        expect(() => validateRawPromptInput(input)).toThrow('Invalid rawPrompt');
        expect(evaluated).toBe(false);
        const ordered_prompts = ['user_input']; ordered_prompts.hidden = 'no';
        expect(() => validateRawPromptInput({ ordered_prompts })).toThrow('Invalid rawPrompt');
    });
    test('invalid raw plans do not fall through to preset assembly', async () => {
        const f = fixture();
        await expect(f.build(null)).rejects.toThrow('Invalid rawPrompt');
        await expect(f.build({ ordered_prompts: ['not_a_slot'] })).rejects.toThrow('Invalid rawPrompt');
    });
});
