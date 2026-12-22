import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, test } from '@jest/globals';
import { buildPrompt } from '../dist/src/headless/prompt.js';
import { buildPromptInline } from '../dist/src/headless/prompt-core.js';
import { writeSettings, readSettings } from '../dist/src/headless/session.js';
import { dataUrl, silentWav, tinyWebm } from './fixtures/source-av.js';

const roots = [];
function fixture({ context = 4096, response = 100, prompts, order, oai = {}, power = {} } = {}) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-source-prompt-')); roots.push(root);
    const settings = { main_api: 'openai', power_user: power, oai_settings: { chat_completion_source: 'openai', openai_model: 'gpt-4', openai_max_context: context, openai_max_tokens: response, new_chat_prompt: '', prompts: prompts ?? [{ identifier: 'main', content: 'Main' }], prompt_order: [{ character_id: 100001, order: (order ?? ['main', 'charDescription', 'personaDescription', 'dialogueExamples', 'chatHistory', 'jailbreak']).map(value => typeof value === 'string' ? { identifier: value, enabled: true } : value) }], ...oai } };
    const session = { handle: 'source-prompt', directories: { root }, settings, extensionSettings: {}, userName: 'Reader' };
    return { session, character: { name: 'Aria', description: 'Character' }, chat: [{ chat_metadata: {} }], build(chat, options = {}) { return buildPrompt(session, this.character, chat, { type: 'normal', characterId: 'Aria', chatId: 'Chat', ...options }); } };
}
afterEach(() => roots.splice(0).forEach(root => fs.rmSync(root, { recursive: true, force: true })));
const rows = (count, content = i => `Line ${i}`) => Array.from({ length: count }, (_, index) => ({ name: index % 2 ? 'Aria' : 'Reader', is_user: index % 2 === 0, mes: content(index) }));
const history = result => result.messages.filter(message => ['user', 'assistant'].includes(message.role));
describe('source-derived Chat Completion packing', () => {
    test.each([true, 'hidden', false, 0])('source ignore=%j retains macro indices and WI while excluding only provider rows', async flag => {
        const f = fixture({ order: ['charDescription', 'worldInfoBefore', 'chatHistory'] });
        f.character.description = '{{lastMessageId}}|{{lastMessage}}';
        f.session.directories.worlds = path.join(f.session.directories.root, 'worlds');
        fs.mkdirSync(f.session.directories.worlds);
        f.session.settings.world_info_settings = { world_info: { globalSelect: ['Ignored'] }, world_info_depth: 2 };
        fs.writeFileSync(path.join(f.session.directories.worlds, 'Ignored.json'), JSON.stringify({ entries: {
            ignored: { uid: 1, key: ['hidden-key'], content: 'Hidden row lore', order: 100, position: 0 },
        } }));
        const chat = [...f.chat, { name: 'Reader', is_user: true, mes: 'visible' }, { name: 'Aria', mes: 'hidden-key', extra: { [Symbol.for('ignore')]: flag } }];
        const built = await f.build(chat);
        expect(built.messages.map(row => row.content)).toContain('1|hidden-key');
        expect(built.messages.map(row => row.content)).toContain('Hidden row lore');
        expect(history(built).map(row => row.content)).toEqual(flag ? ['visible'] : ['visible', 'hidden-key']);
        expect(built.warnings.worldInfoActivated).toContain('Ignored:1');
        expect(Object.keys(chat[2].extra)).toEqual([]);
    });
    test('Helper preset filters ignored rows before its history limit and WI projection', async () => {
        const f = fixture({ order: ['worldInfoBefore', 'chatHistory'] });
        f.session.directories.worlds = path.join(f.session.directories.root, 'worlds');
        fs.mkdirSync(f.session.directories.worlds);
        f.session.settings.world_info_settings = { world_info: { globalSelect: ['Helper'] }, world_info_depth: 2 };
        fs.writeFileSync(path.join(f.session.directories.worlds, 'Helper.json'), JSON.stringify({ entries: {
            visible: { uid: 1, key: ['visible-key'], content: 'Visible lore', order: 100, position: 0 },
            hidden: { uid: 2, key: ['hidden-key'], content: 'Hidden lore', order: 90, position: 0 },
        } }));
        const chat = [...f.chat, { name: 'Reader', is_user: true, mes: 'visible-key' }, { name: 'Aria', mes: 'hidden-key', extra: { [Symbol.for('ignore')]: true } }];
        const built = await f.build(chat, { temporaryUserInput: true, maxChatHistory: 1, input: 'Input' });
        expect(history(built).map(row => row.content)).toEqual(['visible-key', 'Input']);
        expect(built.warnings.worldInfoActivated).toContain('Helper:1');
        expect(built.warnings.worldInfoActivated).not.toContain('Helper:2');
    });
    test('inline private source indices survive filtered rows and regex/file preparation', async () => {
        const f = fixture({ order: ['chatHistory'] });
        const chat = [...f.chat, { name: 'System', is_system: true, mes: 'source zero' }, ...rows(2)];
        const built = await buildPromptInline(f.session, f.character, chat, {
            type: 'normal', sourceOrdinary: true, sourceIgnoredMessages: [1],
            extensionPrompts: {}, _books: {},
        });
        expect(history(built).map(row => row.content)).toEqual(['Line 1']);
        expect(chat.map(row => row.mes)).toEqual([undefined, 'source zero', 'Line 0', 'Line 1']);
    });
    test('a staged user does not inherit a removed source reply ignore index', async () => {
        const f = fixture({ order: ['chatHistory'] });
        const chat = [...f.chat, { name: 'Reader', is_user: true, mes: 'old' }, { name: 'Reader', is_user: true, mes: 'new' }];
        const built = await f.build(chat, { stageUserInput: true, input: 'new', sourceIgnoredMessages: [1] });
        expect(history(built).map(row => row.content)).toEqual(['old', 'new']);
    });
    test('ignored malformed tool rows are skipped before standard tool validation', async () => {
        const f = fixture({ oai: { function_calling: true } });
        const chat = [...f.chat, ...rows(2), { name: 'System', mes: '', is_system: true, extra: { tool_invocations: [{ invalid: true }], [Symbol.for('ignore')]: true } }];
        const built = await f.build(chat);
        expect(history(built).map(row => row.content)).toEqual(['Line 0', 'Line 1']);
        expect(built.messages.some(row => row.role === 'tool' || row.tool_calls)).toBe(false);
    });
    test.each(['standard', 'text'].flatMap(backend => [[], [0]].map(finalIgnored => ({ backend, finalIgnored }))))('refreshes $backend provider history after source and WI callbacks returning undefined ($finalIgnored)', async ({ backend, finalIgnored }) => {
        const f = fixture({ order: ['chatHistory'] });
        if (backend === 'text') {
            f.session.settings.main_api = 'kobold';
            f.session.settings.max_context = 4096;
            f.session.settings.amount_gen = 20;
            f.session.settings.power_user = { tokenizer: 0, token_padding: 0, context: { story_string: '', chat_start: '' } };
        }
        const chat = [...f.chat, ...rows(2)];
        let ignored = [0];
        const built = await f.build(chat, {
            readSourceIgnoredMessages: () => ignored,
            onHelperInputPrepared: async () => { ignored = [1]; },
            onWorldInfoEntriesLoaded: async () => { ignored = finalIgnored; },
        });
        if (backend === 'text') {
            expect(built.prompt.includes('Line 0')).toBe(finalIgnored.length === 0);
            expect(built.prompt).toContain('Line 1');
        } else expect(history(built).map(row => row.content)).toEqual(finalIgnored.length ? ['Line 1'] : ['Line 0', 'Line 1']);
        expect(chat.map(row => row.mes)).toEqual([undefined, 'Line 0', 'Line 1']);
    });
    test.each(['ordinary', 'quiet'].flatMap(mode => ['list', 'gallery', 'legacy'].map(display => ({ mode, display }))))('source $mode packs consumed $display video/audio through the worker without fetching unselected media', async ({ mode, display }) => {
        const f = fixture({ oai: { chat_completion_source: 'makersuite', google_model: 'gemini-2.5-flash', media_inlining: true, inline_image_quality: 'low' } });
        f.session.directories.files = path.join(f.session.directories.root, 'user', 'files'); fs.mkdirSync(f.session.directories.files, { recursive: true });
        fs.writeFileSync(path.join(f.session.directories.files, 'clip.webm'), tinyWebm);
        fs.writeFileSync(path.join(f.session.directories.files, 'voice.wav'), silentWav());
        const video = { type: 'video', url: '/user/files/clip.webm' }, audio = { type: 'audio', url: '/user/files/voice.wav' };
        const extra = display === 'legacy' ? { video: video.url }
            : display === 'gallery' ? { media: [{ type: 'video', url: 'https://ignored.invalid/unused' }, video], media_display: 'gallery', media_index: 1 }
                : { media: [video, audio], media_display: 'list' };
        const chat = [...f.chat, { name: 'Reader', is_user: true, mes: 'Inspect media', extra }], before = structuredClone(chat);
        const built = await f.build(chat, mode === 'quiet' ? { type: 'quiet', sourceQuiet: {}, input: 'Describe' } : { sourceOrdinary: true });
        const parts = built.messages.flatMap(row => Array.isArray(row.content) ? row.content : []);
        expect(parts).toContainEqual({ type: 'video_url', video_url: { url: dataUrl('video/webm', tinyWebm), detail: 'low' } });
        expect(parts.filter(part => part.type === 'audio_url')).toEqual(display === 'list' ? [{ type: 'audio_url', audio_url: { url: dataUrl('audio/wav', silentWav()) } }] : []);
        expect(parts.some(part => part.type === 'image_url')).toBe(false); expect(chat).toEqual(before);
    });
    test('native staged user rows do not inherit source ordinary token or Persona metadata', async () => {
        const f = fixture({ power: { message_token_count_enabled: true, personas: { 'Reader.png': 'Reader' } } });
        f.session.settings.user_avatar = 'Reader.png';
        const input = 'Hello {{char}}';
        const chat = [...f.chat, { name: 'Reader', is_user: true, is_system: false, mes: input, extra: { retained: 'native' } }];
        const built = await f.build(chat, { input, stageUserInput: true });
        expect(built.stagedMessage).toMatchObject({ mes: 'Hello Aria', swipes: ['Hello Aria'], extra: { retained: 'native' } });
        expect(built.stagedMessage.extra).not.toHaveProperty('token_count');
        expect(built.stagedMessage.extra).not.toHaveProperty('isSmallSys');
        expect(built.stagedMessage).not.toHaveProperty('force_avatar');
        expect(history(built)).toEqual([{ role: 'user', content: 'Hello Aria' }]);
    });
    test.each(['normal', 'regenerate', 'continue', 'swipe'].flatMap(type => [true, false].flatMap(sourceSkipWIAN => [true, false].map(experimental_macro_engine => ({ type, sourceSkipWIAN, experimental_macro_engine })))))('ordinary source quiet instructions expand before fields and skip only WI injections: %j', async ({ type, sourceSkipWIAN, experimental_macro_engine }) => {
        const f = fixture({ prompts: [{ identifier: 'main', content: 'Main {{outlet::ordinary}}' }], order: ['main', 'charDescription', 'worldInfoBefore', 'worldInfoAfter', 'chatHistory'], power: { experimental_macro_engine } });
        f.character.description = 'Quiet field {{getvar::ordinary_quiet}}';
        f.character.extensions = { depth_prompt: { prompt: 'Character depth retained', depth: 0, role: 'system' } };
        f.session.directories.worlds = path.join(f.session.directories.root, 'worlds'); fs.mkdirSync(f.session.directories.worlds);
        f.session.settings.world_info_settings = { world_info: { globalSelect: ['Ordinary'] }, world_info_budget: 100 };
        fs.writeFileSync(path.join(f.session.directories.worlds, 'Ordinary.json'), JSON.stringify({ entries: {
            before: { uid: 1, key: ['QUIET_KEY'], content: 'Ordinary before', order: 100, position: 0 },
            after: { uid: 2, key: ['QUIET_KEY'], content: 'Ordinary after', order: 90, position: 1 },
            depth: { uid: 3, key: ['QUIET_KEY'], content: 'Ordinary depth', order: 80, position: 4, depth: 0, role: 0 },
            outlet: { uid: 4, key: ['QUIET_KEY'], content: 'Ordinary outlet', order: 70, position: 7, outletName: 'ordinary' },
        } }));
        const chat = [...f.chat, ...rows(2)], before = structuredClone(chat);
        const built = await f.build(chat, { type, sourceQuietPrompt: '{{incvar::ordinary_quiet}} QUIET_KEY {{char}}', sourceSkipWIAN });
        const text = built.messages.map(row => row.content).join('\n');
        expect(text).toContain('1 QUIET_KEY Aria'); expect(text).toContain('Quiet field 1');
        expect(text).toContain('Ordinary before'); expect(text).toContain('Ordinary after'); expect(text).toContain('Character depth retained');
        expect(text.includes('Ordinary depth')).toBe(!sourceSkipWIAN); expect(text.includes('Ordinary outlet')).toBe(!sourceSkipWIAN);
        expect(built.warnings.worldInfoActivated).toEqual(expect.arrayContaining(['Ordinary:1', 'Ordinary:2', 'Ordinary:3', 'Ordinary:4']));
        expect(built.macroEffects.metadata.variables.ordinary_quiet).toBe(1); expect(chat).toEqual(before);
    });
    test.each([true, false])('source quiet expands its instruction before card fields and WI without staging a user row (engine=%s)', async experimental_macro_engine => {
        const f = fixture({ order: ['main', 'charDescription', 'worldInfoBefore', 'chatHistory'], power: { experimental_macro_engine } });
        f.character.description = 'Quiet field {{getvar::quiet_prepared}}';
        f.session.directories.worlds = path.join(f.session.directories.root, 'worlds');
        fs.mkdirSync(f.session.directories.worlds);
        f.session.settings.world_info_settings = { world_info: { globalSelect: ['Quiet'] }, world_info_depth: 2 };
        fs.writeFileSync(path.join(f.session.directories.worlds, 'Quiet.json'), JSON.stringify({ entries: {
            before: { uid: 1, key: ['expanded-key'], content: 'Quiet lore {{getvar::quiet_prepared}}', order: 10, position: 0 },
        } }));
        const chat = [...f.chat, ...rows(2)], before = structuredClone(chat);
        const built = await f.build(chat, { type: 'quiet', input: '{{incvar::quiet_prepared}} expanded-key', sourceQuiet: { skipWIAN: false } });
        const text = built.messages.map(message => message.content).join('\n');
        expect(text).toContain('Quiet field 1');
        expect(text).toContain('Quiet lore 1');
        expect(built.messages).toContainEqual({ role: 'system', content: '1 expanded-key' });
        expect(history(built).map(message => message.content)).toEqual(['Line 0', 'Line 1']);
        expect(built.macroEffects.metadata.variables.quiet_prepared).toBe(1);
        expect(chat).toEqual(before);
    });
    test.each([true, false].flatMap(experimental_macro_engine => ['user', 'system', 'narrator', 'cleared', 'whitespace', 'configured'].map(source => ({ experimental_macro_engine, source }))))('source quiet resolves bias after its instruction and before card fields without changing history: %j', async ({ experimental_macro_engine, source }) => {
        const f = fixture({ order: ['main', 'charDescription', 'chatHistory'], power: { experimental_macro_engine, user_prompt_bias: 'Configured {{getvar::bias_order}}/{{incvar::bias_count}}/{{char}}' } });
        f.character.description = 'Field sees {{getvar::bias_count}}';
        const selected = { name: 'Reader', is_user: source === 'user', is_system: source === 'system', mes: 'Nearest source row', extra: { bias: source === 'cleared' ? '' : source === 'whitespace' ? '  ' : 'Historical {{getvar::bias_order}}/{{incvar::bias_count}}/{{char}}', ...(source === 'narrator' ? { type: 'narrator' } : {}) } };
        if (['cleared', 'whitespace', 'configured'].includes(source)) selected.is_user = true;
        if (source === 'configured') delete selected.extra.bias;
        const chat = [...f.chat, { name: 'Reader', is_user: true, mes: 'Old user', extra: { bias: 'Must not pass the nearest source row' } }, selected, { name: 'Aria', is_user: false, mes: 'Assistant after source', extra: { bias: 'Must not use assistant bias' } }], before = structuredClone(chat);
        const result = await f.build(chat, { type: 'quiet', input: '{{setvar::bias_order::quiet}}Quiet instruction', sourceQuiet: {} });
        const expected = `${['user', 'system', 'narrator'].includes(source) ? 'Historical' : 'Configured'} quiet/1/Aria`;
        expect(result.messages).toContainEqual({ role: 'assistant', content: expected });
        expect(result.messages.map(row => row.content).join('\n')).toContain('Field sees 1');
        expect(JSON.stringify(result.messages)).not.toContain('Must not');
        expect(result.messages.findIndex(row => row.content === expected)).toBeLessThan(result.messages.findIndex(row => row.content === 'Quiet instruction'));
        expect(result.macroEffects.metadata.variables).toEqual({ bias_order: 'quiet', bias_count: 1 });
        expect(result.stagedMessage).toBeUndefined(); expect(chat).toEqual(before);
    });
    test.each([true, false])('source quiet attaches files after regex, before reasoning and WI, with macros expanded only at final history assembly (engine=%s)', async experimental_macro_engine => {
        const f = fixture({ order: ['main', 'worldInfoBefore', 'chatHistory'], power: {
            experimental_macro_engine, reasoning: { add_to_prompts: true, max_additions: 1, prefix: '<r>', suffix: '</r>', separator: '\n' },
        } });
        f.session.extensionSettings.regex = [
            { placement: [1, 2], findRegex: '/token/g', replaceString: 'rewritten{{incvar::regex_seen}}', trimStrings: [], substituteRegex: 0, promptOnly: true },
            { placement: [6], findRegex: '/trace/g', replaceString: 'reasoned', trimStrings: [], substituteRegex: 0, promptOnly: true },
        ];
        f.session.directories.worlds = path.join(f.session.directories.root, 'worlds');
        fs.mkdirSync(f.session.directories.worlds);
        f.session.settings.world_info_settings = { world_info: { globalSelect: ['Files'] }, world_info_depth: 4 };
        fs.writeFileSync(path.join(f.session.directories.worlds, 'Files.json'), JSON.stringify({ entries: {
            file: { uid: 1, key: ['file-key'], content: 'File lore {{setvar::lore_set::ready}}prepared {{getvar::greeting}}/{{getvar::regex_seen}}', order: 10, position: 0 },
            regex: { uid: 2, key: ['rewritten2'], content: 'Regex lore', order: 10, position: 0 },
        } }));
        const chat = [...f.chat,
            { name: 'System', is_system: true, mes: 'Hidden row' },
            { extra: { note: 'No message' } },
            { name: 'Reader', is_user: true, mes: '{{incvar::greeting}} token {{char}}', extra: { fileLength: 999, retained: 'user metadata' } },
            { name: 'Aria', is_user: false, mes: 'token answer', extra: { fileLength: 999, reasoning: 'trace', api: 'openai', model: 'gpt-4' } },
        ];
        const filePrefixes = {
            0: 'HEADER MUST NOT ATTACH', 1: 'HIDDEN MUST NOT ATTACH', 2: 'NON-MESSAGE MUST NOT ATTACH',
            3: '```txt\n🙂 file-key token {{getvar::lore_set}} {{incvar::file_seen}} {{char}}\n```\n\n',
            4: '\n\n',
        };
        const before = structuredClone({ chat, filePrefixes });
        const built = await f.build(chat, { type: 'quiet', sourceQuiet: { filePrefixes } });
        expect(history(built).map(message => message.content)).toEqual([
            '```txt\n🙂 file-key token ready 1 Aria\n```\n\n1 rewritten1 Aria',
            '<r>reasoned</r>\n\n\nrewritten2 answer',
        ]);
        const text = built.messages.map(message => message.content).join('\n');
        expect(text).toContain('File lore prepared 1/2');
        expect(text).toContain('Regex lore');
        expect(built.warnings.worldInfoActivated).toEqual(expect.arrayContaining(['Files:1', 'Files:2']));
        expect(built.macroEffects.metadata.variables).toMatchObject({ greeting: 1, regex_seen: 2, file_seen: 1, lore_set: 'ready' });
        expect({ chat, filePrefixes }).toEqual(before);
    });
    test('source quiet never removes saved message text using stale file lengths and keeps tool history across filtered rows', async () => {
        const f = fixture({ oai: { function_calling: true } });
        const chat = [...f.chat,
            { name: 'System', is_system: true, mes: 'Hidden' },
            { name: 'Reader', is_user: true, mes: 'Saved text must stay', extra: { fileLength: 1000 } },
            { name: 'System', is_system: true, mes: 'Tool call', extra: { fileLength: 0, tool_invocations: [{ id: 'call_file', name: 'lookup', parameters: '{}', result: 'Found file' }] } },
            { name: 'Aria', is_user: false, mes: 'Answer with old attachment metadata', extra: { fileLength: 20 } },
        ];
        const before = structuredClone(chat);
        const built = await f.build(chat, { type: 'quiet', sourceQuiet: { filePrefixes: { 4: '```txt\nnew attachment\n```\n\n' } } });
        expect(built.messages).toEqual(expect.arrayContaining([
            expect.objectContaining({ role: 'user', content: 'Saved text must stay' }),
            expect.objectContaining({ role: 'assistant', content: '```txt\nnew attachment\n```\n\nAnswer with old attachment metadata' }),
            expect.objectContaining({ role: 'assistant', tool_calls: [{ id: 'call_file', type: 'function', function: { name: 'lookup', arguments: '{}' } }] }),
            expect.objectContaining({ role: 'tool', tool_call_id: 'call_file', content: 'Found file' }),
        ]));
        expect(chat).toEqual(before);
    });
    test.each(['normal', 'quiet', 'regenerate', 'continue'])('%s applies text overrides inside the active prompt order without mutating source data', async type => {
        const f = fixture({
            prompts: [{ identifier: 'main', role: 'system', content: 'ACTIVE MAIN' }, { identifier: 'tail', role: 'assistant', content: 'ACTIVE TAIL' }],
            order: ['main', 'scenario', 'charDescription', 'charPersonality', 'personaDescription', 'worldInfoBefore', 'worldInfoAfter', 'dialogueExamples', 'chatHistory', 'tail'],
            power: { persona_description: 'Saved persona' },
        });
        Object.assign(f.character, { personality: 'Saved personality', scenario: 'Saved scenario', mes_example: '<START>\nReader: Saved example\nAria: Saved response' });
        const chat = [...f.chat, ...rows(2)];
        const before = structuredClone({ settings: f.session.settings, character: f.character, chat });
        const built = await f.build(chat, { type, promptOverrides: {
            char_description: 'OVERRIDE DESCRIPTION', char_personality: 'OVERRIDE PERSONALITY', persona_description: 'OVERRIDE PERSONA', scenario: 'OVERRIDE SCENARIO',
            world_info_before: 'OVERRIDE BEFORE', world_info_after: 'OVERRIDE AFTER', dialogue_examples: '<START>\nReader: OVERRIDE EXAMPLE\nAria: OVERRIDE RESPONSE',
        } });
        const text = built.messages.map(message => message.content).join('\n');
        for (const value of ['DESCRIPTION', 'PERSONALITY', 'PERSONA', 'SCENARIO', 'BEFORE', 'AFTER', 'EXAMPLE', 'RESPONSE']) expect(text).toContain(`OVERRIDE ${value}`);
        expect(built.messages[0]).toMatchObject({ role: 'system', content: 'ACTIVE MAIN' });
        expect(built.messages).toContainEqual({ role: 'assistant', content: 'ACTIVE TAIL' });
        expect(text.indexOf('OVERRIDE SCENARIO')).toBeLessThan(text.indexOf('OVERRIDE DESCRIPTION'));
        expect(text).not.toContain('Saved');
        expect({ settings: f.session.settings, character: f.character, chat }).toEqual(before);
    });
    test('empty text overrides and disabled field markers retain their distinct meanings', async () => {
        const f = fixture({ order: ['main', { identifier: 'charDescription', enabled: false }, 'scenario', 'personaDescription', 'dialogueExamples', 'chatHistory'], power: { persona_description: 'Saved persona' } });
        Object.assign(f.character, { scenario: 'Saved scenario', mes_example: '<START>\nReader: Saved example\nAria: Saved response' });
        const chat = [...f.chat, ...rows(2)];
        const overridden = await f.build(chat, { promptOverrides: { char_description: 'DISABLED OVERRIDE', scenario: '', persona_description: '', dialogue_examples: '' } });
        const text = overridden.messages.map(message => message.content).join('\n');
        expect(text).not.toMatch(/DISABLED OVERRIDE|Saved persona|Saved scenario|Saved example|Saved response/);
        expect(history(overridden).map(message => message.content)).toEqual(['Line 0', 'Line 1']);
        const baseline = (await f.build(chat)).messages.map(message => message.content).join('\n');
        for (const value of ['Saved persona', 'Saved scenario', 'Saved example', 'Saved response']) expect(baseline).toContain(value);
    });
    test.each([true, false])('text overrides resolve configured scenario and personality formats without replacing chat metadata (%s)', async experimental_macro_engine => {
        const f = fixture({
            order: ['main', 'scenario', 'charPersonality', 'chatHistory'],
            oai: { scenario_format: 'SCENE [{{scenario}}]', personality_format: 'TRAIT [{{personality}}]' },
            power: { experimental_macro_engine },
        });
        Object.assign(f.character, { scenario: 'Saved scenario', personality: 'Saved personality' });
        const chat = [{ chat_metadata: { scenario: 'Chat scenario' } }, ...rows(2)];
        const before = structuredClone({ settings: f.session.settings, character: f.character, chat });
        const overridden = await f.build(chat, { promptOverrides: { scenario: '{{setvar::override_seen::yes}}{{user}} scene', char_personality: '{{char}} trait' } });
        const text = overridden.messages.map(message => message.content).join('\n');
        expect(text).toContain('SCENE [Reader scene]');
        expect(text).toContain('TRAIT [Aria trait]');
        expect(text).not.toMatch(/Saved scenario|Chat scenario|Saved personality/);
        expect(overridden.macroEffects).toMatchObject({ localDirty: true, metadata: { scenario: 'Chat scenario', variables: { override_seen: 'yes' } } });
        expect({ settings: f.session.settings, character: f.character, chat }).toEqual(before);
        const baseline = (await f.build(chat)).messages.map(message => message.content).join('\n');
        expect(baseline).toContain('SCENE [Chat scenario]');
        expect(baseline).toContain('TRAIT [Saved personality]');
    });
    test.each([0, 1])('history overrides keep roles and order, bypass stored-row clipping and retain the current input once (%s)', async maxChatHistory => {
        const f = fixture({ order: ['main', 'chatHistory', { identifier: 'charDescription', enabled: false }] });
        const input = '{{incvar::turn_count}} input';
        const chat = [...f.chat, ...rows(2), { name: 'Reader', is_user: true, mes: input }];
        f.session.extensionSettings.regex = [{ findRegex: '/input/g', replaceString: 'visible', placement: [1], promptOnly: true }];
        const built = await f.build(chat, { input, stageUserInput: true, maxChatHistory, promptOverrides: { chat_history: { prompts: [
            { role: 'system', content: 'History system' }, { role: 'user', content: '{{getvar::turn_count}} replacement' }, { role: 'assistant', content: 'Replacement answer' },
        ] } } });
        expect(built.messages).toEqual([
            { role: 'system', content: 'Main' }, { role: 'system', content: 'History system' }, { role: 'user', content: '1 replacement' },
            { role: 'assistant', content: 'Replacement answer' }, { role: 'user', content: '1 visible' },
        ]);
        expect(built.stagedMessage).toMatchObject({ mes: '1 input', is_user: true, swipes: ['1 input'] });
        expect(built.macroEffects.metadata.variables.turn_count).toBe(1);
        expect(chat.at(-1).mes).toBe(input);
    });
    test('history overrides can suppress saved history, character depth, author note and Persona depth without dropping the input', async () => {
        const f = fixture({ order: ['main', 'chatHistory', { identifier: 'charDescription', enabled: false }], power: { persona_description: 'Persona depth', persona_description_position: 4, persona_description_depth: 0 } });
        f.character.extensions = { depth_prompt: { prompt: 'Character depth', depth: 0, role: 'system' } };
        const chat = [{ chat_metadata: { note_prompt: 'Saved note', note_interval: 1, note_position: 1, note_depth: 0 } }, ...rows(2), { name: 'Reader', is_user: true, mes: 'Fresh input' }];
        const built = await f.build(chat, { input: 'Fresh input', stageUserInput: true, promptOverrides: { chat_history: { prompts: [] } } });
        expect(built.messages).toEqual([{ role: 'system', content: 'Main' }, { role: 'user', content: 'Fresh input' }]);
    });
    test.each(['Temporary {{setvar::note_seen::yes}}note', ''])('history overrides use temporary author-note text without changing persistent note metadata (%s)', async author_note => {
        const f = fixture({ order: ['main', 'chatHistory'] });
        const chat = [{ chat_metadata: { note_prompt: 'Saved note', note_interval: 1, note_position: 1, note_depth: 0, note_role: 0 } }, ...rows(2)];
        const before = structuredClone(chat);
        const built = await f.build(chat, { promptOverrides: { chat_history: { author_note } } });
        const text = built.messages.map(message => message.content).join('\n');
        expect(text).not.toContain('Saved note');
        if (author_note) {
            expect(text).toContain('Temporary note');
            expect(built.macroEffects.metadata.variables.note_seen).toBe('yes');
        }
        expect(built.macroEffects.metadata.note_prompt).toBe('Saved note');
        expect(chat).toEqual(before);
        expect((await f.build(chat)).messages.map(message => message.content).join('\n')).toContain('Saved note');
    });
    test('history overrides drive World Info from replacement conversation rows and can disable only depth entries', async () => {
        const f = fixture({ order: ['main', 'worldInfoBefore', 'chatHistory'] });
        f.session.directories.worlds = path.join(f.session.directories.root, 'worlds');
        fs.mkdirSync(f.session.directories.worlds);
        f.session.settings.world_info_settings = { world_info: { globalSelect: ['History'] }, world_info_depth: 2 };
        fs.writeFileSync(path.join(f.session.directories.worlds, 'History.json'), JSON.stringify({ entries: {
            before: { uid: 1, key: ['replacement-key'], content: 'Replacement lore', order: 10, position: 0 },
            depth: { uid: 2, key: ['replacement-key'], content: 'Replacement depth', order: 10, position: 4, depth: 0, role: 1 },
            stored: { uid: 3, key: ['stored-key'], content: 'Stored lore', order: 10, position: 0 },
        } }));
        const chat = [...f.chat, { name: 'Reader', is_user: true, mes: 'stored-key' }, { name: 'Aria', is_user: false, mes: 'Stored answer' }];
        const prompts = [{ role: 'system', content: 'stored-key' }, { role: 'assistant', content: 'replacement-key' }];
        const withoutDepth = await f.build(chat, { maxChatHistory: 0, promptOverrides: { chat_history: { prompts, with_depth_entries: false } } });
        const text = withoutDepth.messages.map(message => message.content).join('\n');
        expect(text).toContain('Replacement lore');
        expect(text).not.toContain('Stored lore');
        expect(text).not.toContain('Replacement depth');
        const withDepth = await f.build(chat, { maxChatHistory: 0, promptOverrides: { chat_history: { prompts } } });
        expect(withDepth.messages.some(message => message.role === 'user' && message.content.includes('Replacement depth'))).toBe(true);
    });
    test('reconstructs stored tool invocations and audits the resulting prompt without executing tools', async () => {
        const f = fixture({ oai: { function_calling: true } });
        const chat = [...f.chat, { name: 'Reader', is_user: true, mes: 'Question' }, {
            name: 'System', is_system: true, mes: 'Tool call',
            extra: { tool_invocations: [{ id: 'call_1', name: 'lookup', parameters: '{"query":"hello"}', result: 'Found' }] },
        }, { name: 'Aria', is_user: false, mes: 'Answer' }];
        const built = await f.build(chat);
        expect(built.messages).toEqual(expect.arrayContaining([
            expect.objectContaining({ role: 'assistant', tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '{"query":"hello"}' } }] }),
            expect.objectContaining({ role: 'tool', tool_call_id: 'call_1', content: 'Found' }),
        ]));
    });
    test('rejects invalid stored tool calls before dispatch and omits system calls when function calling is disabled', async () => {
        const f = fixture({ oai: { function_calling: true } });
        const toolRow = { name: 'System', is_system: true, mes: 'Tool call', extra: { tool_invocations: [{ id: 'same', name: 'lookup', parameters: '{}', result: 'one' }, { id: 'same', name: 'lookup', parameters: '{}', result: 'two' }] } };
        await expect(f.build([...f.chat, toolRow])).rejects.toThrow('stored tool invocation is invalid');
        toolRow.extra.tool_invocations = [];
        await expect(f.build([...f.chat, toolRow])).rejects.toThrow('stored tool invocation is invalid');
        f.session.settings.oai_settings.function_calling = false;
        const built = await f.build([...f.chat, toolRow, ...rows(1)]);
        expect(built.messages.some(message => message.tool_calls || message.role === 'tool')).toBe(false);
    });
    test('group prompt assembly includes the group nudge and speaker names', async () => {
        const f = fixture({ prompts: [{ identifier: 'main', content: 'Members: {{group}}' }], oai: { group_nudge_prompt: 'Speak as {{char}}', new_group_chat_prompt: 'Members: {{group}}' } });
        const groupContext = {
            group: { id: 'group', members: ['first.png', 'second.png'], disabled_members: [], generation_mode: 0 },
            characters: [{ ...f.character, avatar: 'first.png', data: f.character }, { name: 'Bob', avatar: 'second.png', data: { name: 'Bob' } }],
            characterIndex: 0,
        };
        const built = await f.build([...f.chat, { name: 'Bob', is_user: false, mes: 'Hello' }], { groupContext });
        expect(built.messages.some(message => message.content.includes('Bob: Hello'))).toBe(true);
        expect(built.messages.some(message => message.content.includes('Speak as Aria'))).toBe(true);
        expect(built.messages.some(message => message.content.includes('Members: Aria, Bob'))).toBe(true);
    });
    test('retains long history without context trimming', async () => {
        const f = fixture({ context: 8192 }); const all = rows(96);
        const built = await f.build([...f.chat, ...all]);
        expect(history(built)).toHaveLength(96); expect(history(built)[0].content).toBe('Line 0'); expect(history(built).at(-1).content).toBe('Line 95');
        expect(built.macroEffects.metadata.lastInContextMessageId).toBe(0);
    });
    test('limits stored history while retaining the staged user input', async () => {
        const f = fixture({ order: ['main', 'chatHistory'] });
        f.character.character_book = { entries: [{ id: 1, keys: ['alpha'], content: 'Old-history lore', enabled: true, position: 'before_char', insertion_order: 10 }] };
        const chat = [...f.chat, { name: 'Reader', is_user: true, mes: 'Old alpha question' }, { name: 'Aria', is_user: false, mes: 'Recent answer' }, { name: 'Reader', is_user: true, mes: 'Fresh input' }];
        const built = await f.build(chat, { input: 'Fresh input', stageUserInput: true, maxChatHistory: 1 });
        const contents = built.messages.map(message => message.content);
        expect(contents).toContain('Recent answer');
        expect(contents).toContain('Fresh input');
        expect(contents).not.toContain('Old alpha question');
        expect(contents).not.toContain('Old-history lore');
        const unlimited = await f.build(chat, { input: 'Fresh input', stageUserInput: true });
        expect(unlimited.messages.map(message => message.content)).toContain('Old-history lore');
        const noHistory = await f.build(chat, { input: 'Fresh input', stageUserInput: true, maxChatHistory: 0 });
        expect(noHistory.messages.map(message => message.content)).toContain('Fresh input');
        expect(noHistory.messages.map(message => message.content)).not.toContain('Recent answer');
    });
    test('source-supported depths above the former native limit remain represented and ordered', async () => {
        const f = fixture({ prompts: [{ identifier: 'main', content: 'Main' }, { identifier: 'deep', role: 'system', content: 'Deep injection', system_prompt: false, injection_position: 1, injection_depth: 1000, injection_order: 100 }], order: ['main', 'deep', 'chatHistory'] });
        const built = await f.build([...f.chat, ...rows(3)]);
        const contents = built.messages.map(message => message.content);
        expect(contents).toContain('Deep injection'); expect(contents.indexOf('Deep injection')).toBeLessThan(contents.indexOf('Line 0'));
    });
    test('mandatory prompts cannot yield a partial request or publish variables when they exceed context', async () => {
        const f = fixture({ context: 64, response: 32, prompts: [{ identifier: 'main', content: '{{setglobalvar::mustNotPublish::yes}}' + 'token '.repeat(200) }] });
        writeSettings(f.session.directories, { extension_settings: { variables: { global: {} } } });
        await expect(f.build([...f.chat, ...rows(2)])).rejects.toThrow('Mandatory prompts exceed');
        expect(readSettings(f.session.directories).extension_settings.variables.global).toEqual({});
    });
    test('a newly staged user input that cannot fit is an explicit pre-dispatch error, not silently omitted', async () => {
        const f = fixture({ context: 128, response: 32 }); const input = 'input '.repeat(300);
        await expect(f.build([...f.chat, { name: 'Reader', is_user: true, mes: input }], { input, stageUserInput: true })).rejects.toThrow('newest input cannot fit');
    });
    test('pinned examples reserve their source group atomically before history; unpinned history takes priority', async () => {
        const f = fixture({ context: 256, response: 32 }); f.character.mes_example = '<START>\nReader: Example\nAria: Example response';
        const chat = [...f.chat, ...rows(96, i => `Line ${i}: ${'word '.repeat(10)}`)];
        const normal = await f.build(chat); expect(normal.messages.some(message => message.name === 'example_user')).toBe(false);
        f.session.settings.power_user.pin_examples = true;
        const pinned = await f.build(chat); expect(pinned.messages.some(message => message.name === 'example_user' && message.content === 'Example')).toBe(true);
        expect(history(pinned).length).toBeLessThanOrEqual(history(normal).length);
    });
    test('reasoning uses source prefix/suffix, addition limits and prompt-only reasoning regex', async () => {
        const f = fixture({ power: { reasoning: { add_to_prompts: true, max_additions: 1, prefix: '<r>', suffix: '</r>', separator: '\n' } } });
        f.session.extensionSettings.regex = [{ placement: [6], findRegex: '/trace/g', replaceString: 'reasoned', trimStrings: [], substituteRegex: 0, promptOnly: true }];
        const built = await f.build([...f.chat, { mes: 'Older', is_user: false, extra: { reasoning: 'trace old', api: 'openai', model: 'gpt-4' } }, { mes: 'Question', is_user: true }, { mes: 'Latest', is_user: false, extra: { reasoning: 'trace new', api: 'openai', model: 'gpt-4' } }]);
        expect(history(built).map(message => message.content)).toEqual(['Older', 'Question', '<r>reasoned new</r>\nLatest']);
    });
    test('continue nudge and assistant prefill are separately reserved by source packing', async () => {
        const f = fixture({ oai: { continue_nudge_prompt: 'Nudge {{lastChatMessage}}', continue_prefill: false } });
        const chat = [...f.chat, { mes: 'Question', name: 'Reader', is_user: true }, { mes: 'Latest', name: 'Aria', is_user: false }];
        const nudge = await f.build(chat, { type: 'continue' });
        expect(nudge.messages.at(-1).content).toBe('Nudge Latest'); expect(nudge.messages.at(-2)).toMatchObject({ role: 'assistant', content: 'Latest' });
        f.session.settings.oai_settings.continue_prefill = true;
        const prefill = await f.build(chat, { type: 'continue' });
        expect(prefill.messages.at(-1)).toMatchObject({ role: 'assistant', content: 'Latest' });
        expect(prefill.messages.some(message => message.content === 'Nudge Latest')).toBe(false);
    });
    test('source name handling and system squashing preserve named examples', async () => {
        const f = fixture({ oai: { names_behavior: 1, squash_system_messages: true } }); f.character.mes_example = '<START>\nReader: Example\nAria: Response';
        const built = await f.build([...f.chat, { mes: 'Question', name: '读者🙂', is_user: true }]);
        expect(built.messages.some(message => message.role === 'user' && message.name === '____')).toBe(true);
        expect(built.messages.some(message => message.name === 'example_user')).toBe(true);
        expect(built.messages[0].content).toBe('Main\nCharacter');
    });
});
