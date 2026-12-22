import { describe, expect, test } from '@jest/globals';
import { createMacroContext } from '../dist/src/headless/macros.js';
import { nativeRegex } from '../dist/src/headless/regex-runtime.js';
import { upstreamMacroScript } from '../dist/src/headless/macro-runtime/index.js';
import { assembleSourceTextPrompt, sourceTextStoppingStrings, combineSourceTextPrompt, createSourceTextPromptCombiner } from '../dist/src/headless/source-text-prompt.js';

const user = mes => ({ name: 'Reader', mes, is_user: true });
const assistant = mes => ({ name: 'Aria', mes, is_user: false });
function fixture({ power = {}, fields = {}, history = [user('hello'), assistant('welcome')], extensions = {}, groupContext, mainApi = 'kobold', contextSize = 10000, response = 20, metadata = {}, cfg, novel = {} } = {}) {
    const session = { userName: 'Reader', settings: { main_api: mainApi, max_context: contextSize, amount_gen: response, nai_settings: novel, power_user: { tokenizer: 0, token_padding: 0, sysprompt: { enabled: true, content: '', post_history: '' }, context: { story_string: '{{description}}', chat_start: 'CHAT', example_separator: 'EX', names_as_stop_strings: true, use_stop_strings: true }, ...power } }, extensionSettings: { ...(cfg ? { cfg } : {}) } };
    const character = { name: 'Aria', description: 'Card', personality: 'Bright', scenario: 'Room' };
    const chat = [{ chat_metadata: metadata }, ...history];
    const context = createMacroContext(session, character, chat, { characterId: 'Aria', extensionPrompts: extensions, groupContext });
    const preparedFields = { description: 'Card', personality: '', scenario: '', persona: '', system: '', jailbreak: '', wiBefore: '', wiAfter: '', ...fields };
    const regex = nativeRegex(session, context, 'Aria');
    return { session, context, fields: preparedFields, history, async build(options = {}, exampleText = '') {
        const blocks = context.run(() => upstreamMacroScript.parseMesExamples(exampleText, !!context.frame.powerUser.instruct.enabled));
        return assembleSourceTextPrompt(session, context, preparedFields, history, blocks, regex, options);
    } };
}

describe('source text-completion prompt assembly', () => {
    test.each([true, 'hidden', false, 0])('ignore=%j hides only formatted text while retaining source depth and macro history', async flag => {
        const hidden = { ...assistant('hidden'), extra: { [Symbol.for('ignore')]: flag } };
        const f = fixture({ history: [user('old'), hidden, user('new')], fields: { description: '{{lastMessageId}}' }, power: { context: { story_string: '{{description}}', chat_start: '' } }, extensions: { depth: { value: 'DEPTH', position: 1, depth: 1, role: 0 } } });
        const built = await f.build();
        expect(built.prompt.includes('Aria: hidden')).toBe(!flag);
        expect(built.prompt).toContain('Reader: old\n');
        expect(built.prompt).toContain('DEPTH\nReader: new');
        expect(f.context.expand('{{lastMessageId}}|{{lastMessage}}')).toBe('2|new');
        expect(hidden.extra[Symbol.for('ignore')]).toBe(flag);
    });
    test.each(['kobold', 'koboldhorde', 'textgenerationwebui', 'novel'])('uses actual source string layout for %s without a Chat Completion projection', async mainApi => {
        const f = fixture({ mainApi, novel: { model_novel: 'erato', preamble: 'NOVEL' }, power: { context: { story_string: '{{description}}\n{{personality}}\n{{scenario}}\n{{persona}}', chat_start: 'CHAT', example_separator: 'EX' } }, fields: { personality: 'Bright', scenario: 'Room', persona: 'Reader persona' } });
        const built = await f.build();
        expect(built.prompt).toBe(`Card\nBright\nRoom\nReader persona\n${mainApi === 'novel' ? 'NOVEL\n' : ''}CHAT\nReader: hello\nAria: welcome${mainApi === 'novel' ? '\nAria:' : ''}`);
        expect(built.messages).toEqual([]);
    });
    test('renders arbitrary Handlebars context, unescaped fields, WI aliases, anchors and outlet macros', async () => {
        const f = fixture({ history: [user('ready')], fields: { description: '<Card>', personality: 'Bright', wiBefore: 'Before lore', wiAfter: 'After lore' }, power: { context: { story_string: '{{#if description}}{{description}}{{else}}missing{{/if}}|{{#each this}}{{@key}}={{this}};{{/each}}|{{anchorBefore}}|{{anchorAfter}}|{{loreBefore}}|{{loreAfter}}|{{char}}/{{user}}', chat_start: '' } }, extensions: { before: { value: 'Before anchor', position: 2 }, after: { value: 'After anchor {{outlet::secret}}', position: 0 }, customWIOutlet_secret: { value: 'Outlet content' } } });
        const built = await f.build();
        expect(built.prompt).toContain('<Card>|description=<Card>;');
        expect(built.prompt).toContain('|Before anchor|After anchor Outlet content|Before lore|After lore|Aria/Reader\nReader: ready');
        expect(built.prompt).not.toContain('&lt;');
    });
    test('honors system preference, original macro, post-history and disabling the system prompt', async () => {
        const config = { fields: { system: 'Card {{original}}', jailbreak: 'Card PHI {{original}}' }, power: { sysprompt: { enabled: true, content: 'Saved system', post_history: 'Saved PHI' }, context: { story_string: '{{system}}', chat_start: '' } } };
        const preferred = await fixture(config).build();
        expect(preferred.prompt).toBe('Card Saved system\nReader: hello\nAria: welcome\nCard PHI Saved PHI');
        const saved = await fixture({ ...config, power: { ...config.power, prefer_character_prompt: false, prefer_character_jailbreak: false } }).build();
        expect(saved.prompt).toBe('Saved system\nReader: hello\nAria: welcome\nSaved PHI');
        const disabled = await fixture({ ...config, power: { ...config.power, sysprompt: { enabled: false } } }).build();
        expect(disabled.prompt).toBe('Reader: hello\nAria: welcome');
    });
    test('formats instruct first/last input-output sequences, story wrap, names and suffixes', async () => {
        const f = fixture({ history: [assistant('greeting'), user('question'), assistant('answer')], power: { instruct: { enabled: true, wrap: false, macro: true, names_behavior: 'always', input_sequence: '<u>', output_sequence: '<a>', input_suffix: '</u>', output_suffix: '</a>', first_output_sequence: '<first-a>', last_input_sequence: '<last-u>', last_output_sequence: '<last-a>', story_string_prefix: '<s>', story_string_suffix: '</s>' }, context: { story_string: '{{description}}', chat_start: '' } } });
        const built = await f.build({ bias: ' bias' });
        expect(built.prompt).toBe('<s>Card</s><first-a>Aria: greeting</a><last-u>Reader: question</u><a>Aria: answer</a><last-a>Aria: bias');
    });
    test('keeps group history speakers and forces only assistant names with force-name instruct mode', async () => {
        const groupContext = { group: { id: 'ensemble', members: ['Aria.png', 'Bram.png'], disabled_members: [] }, characterIndex: 0, characterName: 'Aria', characters: [{ name: 'Aria', avatar: 'Aria.png' }, { name: 'Bram', avatar: 'Bram.png' }] };
        const f = fixture({ groupContext, history: [user('question'), { name: 'Bram', mes: 'other member', is_user: false }, assistant('answer')], power: { instruct: { enabled: true, wrap: false, macro: true, names_behavior: 'force', input_sequence: '<u>', output_sequence: '<a>', output_suffix: '!' }, context: { story_string: '', chat_start: '', names_as_stop_strings: true } } });
        const built = await f.build();
        expect(built.prompt).toBe('<u>question<a>Bram: other member!<a>Aria: answer!<a>Aria:');
        expect(built.stops).toEqual(expect.arrayContaining(['\nReader:', '\nBram:']));
        expect(built.stops).not.toContain('\nAria:');
    });
    test.each([false, true])('retains source examples and unparseable raw text when skip_examples=%s', async skip_examples => {
        const f = fixture({ history: [user('now')], power: { instruct: { enabled: true, wrap: false, macro: true, names_behavior: 'none', input_sequence: '<u>', output_sequence: '<a>', skip_examples }, context: { story_string: '{{mesExamplesRaw}}', chat_start: '', example_separator: 'EX' }, strip_examples: true } });
        const built = await f.build({}, '<START>\nUnparseable scene paragraph');
        expect(built.prompt).toContain('<START>\nUnparseable scene paragraph\n');
        expect(built.prompt).toContain('<u>now<a>');
    });
    test('formats dialogue examples with the source formatter, separate from history and story', async () => {
        const f = fixture({ history: [user('now')], power: { instruct: { enabled: true, wrap: false, macro: true, names_behavior: 'none', input_sequence: '<u>', output_sequence: '<a>', input_suffix: '</u>', output_suffix: '</a>' }, context: { story_string: 'STORY', chat_start: 'CHAT', example_separator: 'EX' } } });
        const built = await f.build({}, '<START>\nReader: example question\nAria: example answer');
        expect(built.prompt).toBe('STORYEX\n<u>example question</u><a>example answer</a>CHAT\n<u>now</u><a>');
    });
    test('places WI, Persona, role-prioritized depth and story-as-depth using prepared extension prompts', async () => {
        const f = fixture({ history: [user('old'), assistant('middle'), user('new')], fields: { persona: 'Persona must be depth-only', wiBefore: 'BEFORE WI', wiAfter: 'AFTER WI' }, power: { persona_description_position: 4, context: { story_string: '{{wiBefore}}|{{wiAfter}}|{{persona}}', story_string_position: 1, story_string_depth: 2, story_string_role: 0, chat_start: '' } }, extensions: { PERSONA_DESCRIPTION: { value: 'Persona must be depth-only', position: 1, depth: 1, role: 0 }, z_depth: { value: 'Z system', position: 1, depth: 0, role: 0 }, a_depth: { value: 'A system', position: 1, depth: 0, role: 0 }, depth_user: { value: 'Injected user', position: 1, depth: 0, role: 1 }, depth_assistant: { value: 'Injected assistant', position: 1, depth: 0, role: 2 } } });
        const built = await f.build();
        expect(built.prompt).toBe('Reader: old\nBEFORE WI|AFTER WI|\nAria: middle\nPersona must be depth-only\nReader: new\nAria: Injected assistant\nReader: Injected user\nA system\nZ system');
        expect(built.prompt.match(/Persona must be depth-only/g)).toHaveLength(1);
    });
    test('continuation keeps its final raw text prefix, removes only suffix and injects PHI/depth before it', async () => {
        const f = fixture({ history: [user('question'), assistant('partial')], fields: { jailbreak: 'PHI' }, power: { sysprompt: { enabled: true, content: '', post_history: '' }, instruct: { enabled: true, wrap: false, macro: true, names_behavior: 'none', input_sequence: '<u>', output_sequence: '<a>', last_output_sequence: '<last-a>', output_suffix: '</a>' }, context: { story_string: '', chat_start: '' } }, extensions: { depth: { value: 'depth zero', position: 1, depth: 0, role: 0 } } });
        const built = await f.build({ type: 'continue', sourceOrdinary: true });
        expect(built.prompt).toBe('<u>questiondepth zero<u>PHI<last-a>partial');
        expect(built.sourceOrdinaryContinuationPrefix).toBe('partial');
        expect(built.prompt).not.toContain('partial</a>');
    });
    test('quiet and impersonate use source neutral/user prompt sequences and quiet names', async () => {
        const power = { instruct: { enabled: true, wrap: false, macro: true, names_behavior: 'always', input_sequence: '<u>', output_sequence: '<a>', system_sequence: '<s>', system_suffix: '</s>', last_system_sequence: '<quiet>', last_input_sequence: '<last-u>' }, context: { story_string: '', chat_start: '' } };
        expect((await fixture({ power, history: [user('question')] }).build({ type: 'quiet', input: 'summarize', sourceQuiet: {} })).prompt).toBe('<last-u>Reader: question<s>summarize</s><quiet>');
        expect((await fixture({ power, history: [assistant('answer')] }).build({ type: 'impersonate' })).prompt).toBe('<a>Aria: answer<last-u>Reader:');
        expect((await fixture({ history: [user('question')], power: { context: { story_string: '', chat_start: '' } } }).build({ type: 'quiet', input: 'summarize', sourceQuiet: {} })).prompt).toBe('Reader: question\nsummarize');
    });
    test('packs more than 64 chronological rows and evicts oldest real history without truncating message text', async () => {
        const history = Array.from({ length: 100 }, (_, index) => user(`unique row ${index}`));
        const all = await fixture({ history, power: { context: { story_string: '', chat_start: '' } } }).build();
        expect(all.prompt).toContain('Reader: unique row 0\n');
        expect(all.prompt).toContain('Reader: unique row 99');
        const f = fixture({ history: [user('old discarded text'), user('new retained text')], contextSize: 55, response: 20, power: { context: { story_string: '', chat_start: '' } } });
        const packed = await f.build({ countTokens: async (text, padding = 0) => text.length + padding, requireNewestUser: true });
        expect(packed.prompt).toBe('Reader: new retained text');
    });
    test('reserves pinned examples and depth injections before older history, with host tokenizer padding', async () => {
        const f = fixture({ contextSize: 90, response: 10, history: [user('old '.repeat(15)), user('new')], power: { pin_examples: true, token_padding: 5, context: { story_string: '', chat_start: '', example_separator: 'EX' } }, extensions: { depth: { value: 'mandatory depth', position: 1, depth: 0, role: 0 } } });
        const built = await f.build({ countTokens: async (text, padding = 0) => text.length + padding }, '<START>\nReader: example');
        expect(built.prompt).toContain('EX\nReader: example\n');
        expect(built.prompt).toContain('mandatory depth');
        expect(built.prompt).toContain('Reader: new');
        expect(built.prompt).not.toContain('old old');
    });
    test('builds full positive and negative CFG prompts with source depth and metadata precedence', async () => {
        const f = fixture({ history: [user('question')], cfg: { global: { guidance_scale: 2, positive_prompt: 'global positive', negative_prompt: 'global negative' } }, metadata: { cfg_guidance_scale: 3, cfg_positive_prompt: 'chat positive', cfg_negative_prompt: 'chat negative', cfg_prompt_combine: [2], cfg_prompt_separator: '"|"', cfg_prompt_insertion_depth: 0 }, power: { context: { story_string: '', chat_start: '' } } });
        const built = await f.build();
        expect(built.prompt).toBe('Reader: question global positive|chat positive');
        expect(built.negativePrompt).toBe('Reader: question global negative|chat negative');
        expect(built.guidanceScale).toBe(3);
    });
    test('serializes exact combine event metadata and retains original closure pieces across property replacement', async () => {
        const f = fixture({ history: [user('question')], fields: { description: 'Card', personality: 'Bright', persona: 'Reader persona', scenario: 'Room', wiBefore: 'before lore', wiAfter: 'after lore' }, power: { context: { story_string: '{{description}}', chat_start: 'CHAT' } }, extensions: { before: { value: 'before anchor', position: 2 }, after: { value: 'after anchor', position: 0 } } });
        const built = await f.build();
        const packet = structuredClone(built.sourceTextPrompts.positive);
        expect(combineSourceTextPrompt(packet)).toBe(built.prompt);
        expect(packet.data).toMatchObject({ api: 'kobold', combinedPrompt: null, description: 'Card', personality: 'Bright', persona: 'Reader persona', scenario: 'Room', char: 'Aria', user: 'Reader', worldInfoBefore: 'before lore', worldInfoAfter: 'after lore', beforeScenarioAnchor: '\nbefore anchor\n', afterScenarioAnchor: '\nafter anchor\n', storyString: 'Card\n', mesExmString: '', mesSendString: '', generatedPromptCache: '', main: '', jailbreak: '', naiPreamble: '' });
        const originalRows = packet.data.finalMesSend;
        const combine = createSourceTextPromptCombiner(packet);
        packet.data.storyString = 'replacement story';
        packet.data.mesExmString = 'replacement examples';
        packet.data.generatedPromptCache = 'replacement continuation';
        packet.data.finalMesSend = [{ message: 'replacement rows', extensionPrompts: [], injected: false }];
        packet.parts.combinedStoryString = 'replacement closure part';
        originalRows[0].extensionPrompts.push('hook injection\n');
        originalRows[0].message = 'edited original row';
        expect(combine()).toBe('Card\nCHAT\nhook injection\nedited original row');
        packet.data.combinedPrompt = '  hook wire override\r\n\n  ';
        expect(combine()).toBe('  hook wire override\r\n\n  ');
    });
    test('positive and CFG negative packets have isolated mutable rows and source prior mesSendString', async () => {
        const f = fixture({ history: [user('question')], cfg: { global: { guidance_scale: 2, positive_prompt: 'positive', negative_prompt: 'negative' } }, metadata: { cfg_prompt_insertion_depth: 1 }, power: { context: { story_string: '', chat_start: 'CHAT' } } });
        const built = await f.build();
        const { positive, negative } = built.sourceTextPrompts;
        expect(negative.data.mesSendString).toBe('CHAT\npositive\nReader: question');
        expect(combineSourceTextPrompt(positive)).toBe(built.prompt);
        expect(combineSourceTextPrompt(negative)).toBe(built.negativePrompt);
        const combineNegative = createSourceTextPromptCombiner(negative);
        positive.data.finalMesSend[0].message = 'edited positive only';
        expect(combineNegative()).toBe('CHAT\nnegative\nReader: question');
    });
    test('does not swallow a custom-stop macro failure as malformed JSON', () => {
        const f = fixture({ power: { custom_stopping_strings: '["custom"]', context: { names_as_stop_strings: false, use_stop_strings: false } } });
        const failure = new Error('macro failure');
        const context = { ...f.context, expand() { throw failure; } };
        expect(() => sourceTextStoppingStrings(f.session, context)).toThrow(failure);
    });
    test('derives complete stopping strings with names, instruct macros, context, custom and ephemeral stops', () => {
        const f = fixture({ history: [user('last')], power: { single_line: true, custom_stopping_strings: '["STOP {{char}}","",17,"STOP {{char}}"]', custom_stopping_strings_macro: true, instruct: { enabled: true, wrap: true, macro: true, input_sequence: 'USER {{name}}', output_sequence: 'AI {{name}}', stop_sequence: 'END\n  \nEND', last_system_sequence: 'SYSTEM {{name}}', sequences_as_stop_strings: true }, context: { chat_start: 'CHAT', example_separator: 'EX', names_as_stop_strings: true, use_stop_strings: true } } });
        expect(sourceTextStoppingStrings(f.session, f.context, { type: 'continue', ephemeralStops: ['EPHEMERAL'] })).toEqual(['\n', '\nReader:', '\nAria:', '\nEND', '\nUSER Reader', '\nAI Aria', '\nSYSTEM System', '\nCHAT', '\nEX', 'STOP Aria', 'EPHEMERAL']);
    });
    test.each(['normal', 'swipe', 'regenerate'])('%s consumes the caller-prepared transcript without reinserting textarea input or removed candidates', async type => {
        const f = fixture({ history: [user('kept question')], power: { context: { story_string: '', chat_start: '' } } });
        const built = await f.build({ type, sourceOrdinary: true, input: 'already staged by caller' });
        expect(built.prompt).toBe('Reader: kept question');
        expect(built.sourceOrdinaryContinuationPrefix).toBeUndefined();
    });
    test('returns exact continuation reasoning state and excludes another group speaker reasoning', async () => {
        const groupContext = { group: { id: 'ensemble', members: ['Aria.png', 'Bram.png'], disabled_members: [] }, characterIndex: 0, characterName: 'Aria', characters: [{ name: 'Aria', avatar: 'Aria.png' }, { name: 'Bram', avatar: 'Bram.png' }] };
        const f = fixture({ groupContext, history: [{ name: 'Bram', mes: 'other answer', extra: { reasoning: 'must not include' } }, { ...assistant(''), extra: { reasoning: 'unfinished trace', reasoning_duration: 2 } }], power: { reasoning: { add_to_prompts: true, max_additions: 3, prefix: '<r>', suffix: '</r>', separator: '\n' }, context: { story_string: '', chat_start: '' } } });
        const built = await f.build({ type: 'continue', sourceOrdinary: true });
        expect(built.prompt).toBe('Bram: other answer\nAria: <r>unfinished trace');
        expect(built.sourceOrdinaryContinuationPrefix).toBe('');
        expect(built.sourcePromptReasoning).toEqual({ prefixReasoning: 'unfinished trace', prefixReasoningFormatted: '<r>unfinished trace', prefixDuration: 2, prefixIncomplete: true });
    });
    test('fails mandatory budget overflow and explicit binary input without a text-backend adapter', async () => {
        const mandatory = fixture({ contextSize: 30, response: 20, fields: { description: 'mandatory text that does not fit' } });
        await expect(mandatory.build({ countTokens: async text => text.length })).rejects.toMatchObject({ code: 'validation' });
        await expect(fixture().build({ helperImage: 'explicit image' })).rejects.toMatchObject({ code: 'unsupported' });
        for (const key of ['sourceQuiet', 'sourceOrdinary']) {
            expect((await fixture().build({ [key]: { quietImage: { invalid: 'ignored by text source' } } })).prompt).toContain('Reader: hello');
        }
    });
    test.each(['image', 'video', 'audio'].flatMap(type => ['gallery', 'list'].map(display => ({ type, display }))))('formats text without consuming $type history in $display mode', async ({ type, display }) => {
        const history = [{ ...user('look'), extra: { media_display: display, media_index: 0, media: [{ type, url: 'https://must-not-fetch.invalid' }] } }, { ...assistant('legacy'), extra: { image: '/user/files/missing.png' } }];
        const f = fixture({ history, power: { context: { story_string: '', chat_start: '' } } });
        expect((await f.build()).prompt).toBe('Reader: look\nAria: legacy');
        expect(history[0].extra.media).toEqual([{ type, url: 'https://must-not-fetch.invalid' }]);
    });
});
