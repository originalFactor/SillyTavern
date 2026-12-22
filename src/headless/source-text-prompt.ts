import Handlebars from 'handlebars';
import { ApiError } from './contract.js';
import { countTextCompletionTokens } from './tokenizer-runtime.js';
import { sourceTextTokenizer } from './source-text-tokenizer.js';
import { formatInstructModeExamples } from './macro-runtime/compat/instruct.js';
import { upstreamMacroScript } from './macro-runtime/index.js';
import { regex_placement } from './regex-runtime.js';
type SourceSession = { settings: { main_api?: string; nai_settings?: { model_novel?: string; preamble?: string }; extension_settings?: { cfg?: CfgSettings } }; extensionSettings?: { cfg?: CfgSettings } };
type SourceFields = Record<string, string | undefined>;
type SourceRegex = { apply(text: string, placement: number, options: { isPrompt: boolean; depth: number }): string };
type SourcePower = {
    context?: Partial<typeof defaultContext>; instruct?: Partial<Instruct>; tokenizer?: number; token_padding?: number;
    reasoning?: { add_to_prompts?: boolean; max_additions?: number; prefix?: string; suffix?: string; separator?: string };
    sysprompt?: { enabled?: boolean; content?: string; post_history?: string };
    prefer_character_prompt?: boolean; prefer_character_jailbreak?: boolean; persona_description_position?: number;
    custom_stopping_strings?: string; custom_stopping_strings_macro?: boolean; single_line?: boolean;
    media_display?: string; always_force_name2?: boolean; strip_examples?: boolean; pin_examples?: boolean; collapse_newlines?: boolean;
};
type SourceMetadata = { lastInContextMessageId?: number; cfg_groupchat_individual_chars?: boolean; cfg_guidance_scale?: number; cfg_prompt_separator?: string; cfg_prompt_insertion_depth?: number; cfg_prompt_combine?: number[]; cfg_positive_prompt?: string; cfg_negative_prompt?: string };
export type SourceTextPromptContext = {
    frame: { powerUser: SourcePower; userName: string; characterName: string; characterId: string; model: string; maxContext: number; maxResponse: number; chat: Row[]; metadata: SourceMetadata; extensionPrompts: Record<string, ExtensionPrompt>; promptFieldMacros?: Record<string, unknown>; selectedGroup: string | number | null; groups: Array<{ id: string | number; members: string[] }>; characters: SourceMember[] };
    expand(text: unknown, options?: { dynamicMacros?: Record<string, unknown> }): string;
    run<T>(callback: () => T): T;
};
type MacroContext = SourceTextPromptContext;
type Instruct = Partial<Record<'input_sequence' | 'output_sequence' | 'system_sequence' | 'input_suffix' | 'output_suffix' | 'system_suffix' | 'first_input_sequence' | 'first_output_sequence' | 'last_input_sequence' | 'last_output_sequence' | 'last_system_sequence' | 'story_string_prefix' | 'story_string_suffix' | 'stop_sequence' | 'user_alignment_message', string>> & { enabled: boolean; wrap: boolean; macro: boolean; names_behavior: string; system_same_as_user?: boolean; sequences_as_stop_strings: boolean };
type ExtensionPrompt = { value: string; position?: number; depth?: number; role?: number; filter?: () => boolean | Promise<boolean> };
type SourceGeneration = { quietImage?: string; quietToLoud?: boolean; quietName?: string; force_name2?: boolean };
type SourceMember = { avatar: string; name: string };
type CfgEntry = { name?: string; guidance_scale?: number; positive_prompt?: string; negative_prompt?: string };
type CfgSettings = { chara?: CfgEntry[]; global?: CfgEntry };

const defaultStory = "{{#if system}}{{system}}\n{{/if}}{{#if description}}{{description}}\n{{/if}}{{#if personality}}{{char}}'s personality: {{personality}}\n{{/if}}{{#if scenario}}Scenario: {{scenario}}\n{{/if}}{{#if persona}}{{persona}}\n{{/if}}";
const defaultContext = { story_string: defaultStory, chat_start: '***', example_separator: '***', use_stop_strings: true, names_as_stop_strings: true, story_string_position: 0, story_string_depth: 1, story_string_role: 0 };
const defaultInstruct = { enabled: false, input_sequence: '### Instruction:', output_sequence: '### Response:', wrap: true, macro: true, names_behavior: 'force', sequences_as_stop_strings: true };
type Row = { name?: string; mes: string; is_user?: boolean; is_system?: boolean; force_avatar?: string; extra?: { [key: string | symbol]: unknown; type?: string | null; reasoning?: string; reasoning_duration?: number }; injected?: boolean };
export type SourceTextPromptOptions = {
    type?: string; input?: string; bias?: string; preview?: boolean; requireNewestUser?: boolean;
    sourceOrdinary?: SourceGeneration | true; sourceQuiet?: SourceGeneration | true; sourceQuietPrompt?: string;
    helperImage?: string | readonly string[]; groupContext?: unknown; ephemeralStops?: readonly string[];
    countTokens?: (text: string, padding?: number) => number | Promise<number>;
};

export type SourceTextPromptMessage = { message: string; extensionPrompts: string[]; injected: boolean };
export type SourceTextPromptData = {
    api: string; combinedPrompt: string | null;
    description: string; personality: string; persona: string; scenario: string; char: string; user: string;
    worldInfoBefore: string; worldInfoAfter: string; beforeScenarioAnchor: string; afterScenarioAnchor: string;
    storyString: string; mesExmString: string; mesSendString: string;
    finalMesSend: SourceTextPromptMessage[]; generatedPromptCache: string; main: string; jailbreak: string; naiPreamble: string;
};
/** Serializable captured source closure pieces, kept outside the public event object. */
export type SourceTextPromptPacket = {
    data: SourceTextPromptData;
    parts: { combinedStoryString: string; mesExmString: string; chatSeparator: string; chatPreamble: string; generatedPromptCache: string; collapseNewlines: boolean };
};

/** Capture before emitting GENERATE_BEFORE_COMBINE_PROMPTS, then call after all listeners return. */
export function createSourceTextPromptCombiner(packet: SourceTextPromptPacket) {
    const data = packet.data;
    const finalMesSend = data.finalMesSend;
    const { combinedStoryString, mesExmString, chatSeparator, chatPreamble, generatedPromptCache, collapseNewlines } = packet.parts;
    return () => {
        if (data.combinedPrompt) return data.combinedPrompt;
        const messages = finalMesSend.map(entry => entry.extensionPrompts.join('') + entry.message).join('');
        let prompt = (combinedStoryString + mesExmString + chatPreamble + chatSeparator + messages + generatedPromptCache).replace(/\r/g, '');
        if (collapseNewlines) prompt = prompt.replace(/\n+/g, '\n');
        return prompt;
    };
}

/** Flatten an unmodified packet; event hosts use the factory to retain pre-event references. */
export function combineSourceTextPrompt(packet: SourceTextPromptPacket) {
    return createSourceTextPromptCombiner(packet)();
}

function settings(context: MacroContext) {
    const power = context.frame.powerUser;
    return { power, layout: { ...defaultContext, ...power.context }, instruct: { ...defaultInstruct, ...power.instruct } as Instruct };
}
function expand(context: MacroContext, text: unknown, extra: { dynamicMacros?: Record<string, unknown> } = {}) {
    return context.expand(text ?? '', { ...extra, dynamicMacros: { ...context.frame.promptFieldMacros, ...extra.dynamicMacros } });
}

/** Source getStoppingStrings, without any transport or Chat Completion settings. */
export function sourceTextStoppingStrings(_session: SourceSession, context: MacroContext, { type = 'normal', ephemeralStops = [] }: { type?: string; ephemeralStops?: readonly string[] } = {}): string[] {
    const { power, layout, instruct } = settings(context), frame = context.frame;
    const user = frame.userName, char = frame.characterName, result: string[] = [];
    if (layout.names_as_stop_strings) {
        result.push(`\n${type === 'impersonate' ? char : user}:`, `\n${user}:`);
        if (type === 'continue' && frame.chat.at(-1)?.is_user) result.push(`\n${char}:`);
        if (frame.selectedGroup && (char || type === 'impersonate')) {
            const group = frame.groups.find(value => value.id === frame.selectedGroup);
            for (const avatar of group?.members ?? []) {
                const member = frame.characters.find(value => value.avatar === avatar);
                if (member?.name && member.name !== char) result.push(`\n${member.name}:`);
            }
        }
    }
    if (instruct.enabled) {
        const sequences = [instruct.stop_sequence || ''];
        if (instruct.sequences_as_stop_strings) for (const [key, name] of [['input_sequence', user], ['output_sequence', char], ['first_output_sequence', char], ['last_output_sequence', char], ['system_sequence', 'System'], ['last_system_sequence', 'System']] as const) sequences.push(String(instruct[key] ?? '').replace(/{{name}}/gi, name));
        for (const line of new Set(sequences.join('\n').split('\n'))) {
            if (!line.trim()) continue;
            const value = `${instruct.wrap ? '\n' : ''}${line}`;
            result.push(instruct.macro ? expand(context, value) : value);
        }
    }
    if (layout.use_stop_strings) for (const value of [layout.chat_start, layout.example_separator]) if (value) result.push(`\n${expand(context, value)}`);
    let customStops: unknown;
    try { customStops = JSON.parse(power.custom_stopping_strings || '[]'); }
    catch { customStops = []; /* Source ignores malformed custom stop JSON. */ }
    if (Array.isArray(customStops)) for (const value of customStops) if (typeof value === 'string' && value) result.push(power.custom_stopping_strings_macro === false ? value : expand(context, value));
    result.push(...ephemeralStops);
    if (power.single_line) result.unshift('\n');
    return [...new Set(result.filter(Boolean))];
}

async function localCount(session: SourceSession, text: string, padding = 0): Promise<number> {
    if (!text) return 0;
    const model = sourceTextTokenizer(session.settings);
    if (model === 'api') throw new ApiError(422, 'unsupported', 'This source text tokenizer requires the host token-count binding; no model request was sent.');
    if (model === 'none') return Math.ceil(Buffer.byteLength(text) / 3.35) + padding;
    return await countTextCompletionTokens(model, text) + padding;
}

function formatChat(context: MacroContext, instruct: Instruct, row: Row, force = 0): string {
    if (row.extra?.[Symbol.for('ignore')]) return '';
    const narrator = row.extra?.type === 'narrator';
    const name = row.name || (row.is_user ? row.name : context.frame.characterName);
    if (!instruct.enabled) return row.name && !narrator ? `${name}: ${row.mes}\n` : `${row.mes}\n`;
    const userRole = narrator ? instruct.system_same_as_user : row.is_user;
    let prefix = narrator && !userRole ? instruct.system_sequence : userRole ? instruct.input_sequence : instruct.output_sequence;
    if (!narrator && force) prefix = instruct[`${force === 1 ? 'first' : 'last'}_${row.is_user ? 'input' : 'output'}_sequence`] || prefix;
    let suffix = narrator && !userRole ? instruct.system_suffix : userRole ? instruct.input_suffix : instruct.output_suffix;
    prefix ||= ''; suffix ||= '';
    if (instruct.macro) {
        prefix = expand(context, prefix).replace(/{{name}}/gi, name || 'System');
        suffix = expand(context, suffix).replace(/{{name}}/gi, name || 'System');
    }
    if (!suffix && instruct.wrap) suffix = '\n';
    const include = !narrator && (instruct.names_behavior === 'always' || instruct.names_behavior === 'force' && (context.frame.selectedGroup || row.force_avatar) && name !== context.frame.userName);
    return [prefix, `${include && name ? `${name}: ` : ''}${row.mes}${suffix}`].filter(Boolean).join(instruct.wrap ? '\n' : '');
}
function formatPrompt(context: MacroContext, instruct: Instruct, name: string, impersonate: boolean, bias: string, quiet: boolean, loud: boolean) {
    const include = name && (instruct.names_behavior === 'always' || context.frame.selectedGroup && instruct.names_behavior === 'force') && !(quiet && !loud);
    let sequence = (impersonate ? instruct.last_input_sequence || instruct.input_sequence : quiet && !loud ? instruct.last_system_sequence || instruct.output_sequence : instruct.last_output_sequence || instruct.output_sequence) || '';
    const filler = include && instruct.last_output_sequence && instruct.output_sequence && sequence === instruct.last_output_sequence && /\s$/.test(instruct.output_sequence) && !/\s$/.test(instruct.last_output_sequence) ? instruct.output_sequence.slice(-1) : '';
    if (instruct.macro) sequence = expand(context, sequence).replace(/{{name}}/gi, name || 'System');
    const separator = instruct.wrap ? '\n' : '';
    let text = include ? `${separator}${sequence}${separator}${filler}${name}:` : separator + sequence;
    if (quiet && separator) text = text.slice(separator.length);
    if (!impersonate && bias) text += include ? bias : separator + bias.trimStart();
    return (instruct.wrap ? text.trimEnd() : text) + (include ? '' : separator);
}

/** script.js text-completion assembly. History is chronological and already prompt-regex/file prepared; examples are raw parseMesExamples blocks. */
export async function assembleSourceTextPrompt(session: SourceSession, context: MacroContext, fields: SourceFields, history: Row[], examples: string[], regex: SourceRegex, options: SourceTextPromptOptions = {}) {
    const { power, layout, instruct } = settings(context);
    const { type = 'normal', input = '', bias = '', sourceOrdinary, sourceQuiet, sourceQuietPrompt } = options;
    const quietOptions = typeof sourceQuiet === 'object' ? sourceQuiet : undefined;
    const ordinaryOptions = typeof sourceOrdinary === 'object' ? sourceOrdinary : undefined;
    // Retained source formatters consume the same complete macro frame settings.
    power.context = layout;
    power.instruct = instruct;
    const continuing = type === 'continue', impersonate = type === 'impersonate';
    const frame = context.frame, user = frame.userName, char = frame.characterName;
    const warnings: string[] = [];
    if (examples.some(block => typeof block !== 'string')) throw new ApiError(422, 'validation', 'Source text assembly requires raw parseMesExamples blocks, not parsed Chat Completion example rows.');
    const counts = new Map<number, Map<string, Promise<number>>>();
    const count = (text: string, padding = 0) => {
        text = text.replace(/\r/g, '');
        let byText = counts.get(padding);
        if (!byText) counts.set(padding, byText = new Map());
        let pending = byText.get(text);
        if (!pending) {
            pending = options.countTokens ? Promise.resolve(options.countTokens(text, padding)) : localCount(session, text, padding);
            byText.set(text, pending);
        }
        return pending;
    };
    const maxContext = Number(frame.maxContext), response = Number(frame.maxResponse);
    if (!Number.isSafeInteger(maxContext) || !Number.isSafeInteger(response) || response < 1 || maxContext <= response) throw new ApiError(422, 'validation', 'Context tokens must exceed the positive reserved response budget.');
    let budget = maxContext - response;
    const rows = history.filter(row => !row.is_system).map(row => ({ ...row }));
    const newestHistoryRow = rows.at(-1);
    if (options.helperImage) throw new ApiError(422, 'unsupported', 'Helper image inputs require a Chat Completion backend.');
    // The same source reasoning rules, scoped to this prompt rather than the OAI runtime singleton.
    const reasoning = { prefixReasoning: '', prefixReasoningFormatted: '', prefixDuration: null as number | null, prefixIncomplete: false };
    let additions = 0;
    for (let i = rows.length - 1; i >= 0; i--) {
        const row = rows[i], prefix = continuing && i === rows.length - 1, config = { add_to_prompts: false, max_additions: 1, ...power.reasoning };
        if ((!frame.selectedGroup || row.name === char) && (prefix || config.add_to_prompts && additions < config.max_additions)) {
            const trace = regex.apply(String(row.extra?.reasoning ?? ''), regex_placement.REASONING, { isPrompt: true, depth: rows.length - i - (continuing ? 2 : 1) });
            if (trace && trace !== '\u200B') {
                additions++;
                const incomplete = prefix && !row.mes;
                const formatted = expand(context, config.prefix || '') + trace + (incomplete ? '' : expand(context, config.suffix || '') + expand(context, config.separator || ''));
                if (prefix) Object.assign(reasoning, { prefixReasoning: trace, prefixReasoningFormatted: formatted, prefixDuration: row.extra?.reasoning_duration ?? null, prefixIncomplete: incomplete });
                row.mes = formatted + row.mes;
            }
        }
        if (!config.add_to_prompts || additions >= config.max_additions) break;
    }
    const extensionPrompts: Record<string, ExtensionPrompt> = { ...frame.extensionPrompts };
    async function injection(position: number, depth?: number, role?: number, wrap = true) {
        const values: string[] = [];
        for (const key of Object.keys(extensionPrompts).sort()) {
            const entry = extensionPrompts[key];
            if (entry.position !== position || !entry.value || depth !== undefined && entry.depth !== undefined && entry.depth !== depth || role !== undefined && entry.role !== undefined && entry.role !== role) continue;
            if (typeof entry.filter === 'function' && !await entry.filter()) continue;
            values.push(entry.value.trim());
        }
        let value = values.join('\n');
        if (wrap && value && !value.startsWith('\n')) value = '\n' + value;
        if (wrap && value && !value.endsWith('\n')) value += '\n';
        return value ? expand(context, value) : '';
    }
    const sys = power.sysprompt ?? {};
    const base = (text: string | undefined) => context.run(() => upstreamMacroScript.baseChatReplace(text)) || '';
    let system = sys.enabled === false ? '' : power.prefer_character_prompt !== false && fields.system ? expand(context, fields.system, { dynamicMacros: { original: sys.content ?? '' } }) : base(sys.content);
    if (instruct.enabled && sys.enabled !== false) system = expand(context, system, { dynamicMacros: { original: sys.content ?? '' } });
    const rawExamples = examples.slice();
    // The retained upstream example formatter reads the existing macro frame.
    const formattedExamples: string[] = instruct.enabled ? context.run(() => formatInstructModeExamples(rawExamples, user, char)) : rawExamples;
    const beforeScenarioAnchor = await injection(2);
    const afterScenarioAnchor = await injection(0);
    const params: Record<string, string | undefined> = { ...fields, system, persona: Number(power.persona_description_position ?? 0) === 0 ? fields.persona : '', char, user, loreBefore: fields.wiBefore, loreAfter: fields.wiAfter, anchorBefore: beforeScenarioAnchor.trim(), anchorAfter: afterScenarioAnchor.trim(), mesExamples: formattedExamples.join(''), mesExamplesRaw: rawExamples.join('') };
    for (const [key, legacy] of [['description', ''], ['personality', ''], ['persona', ''], ['scenario', ''], ['wiBefore', 'loreBefore'], ['wiAfter', 'loreAfter']] as const) if (params[key] && !layout.story_string.includes(`{{${key}}}`) && !(legacy && layout.story_string.includes(`{{${legacy}}}`))) warnings.push(`The story string does not contain ${key}.`);
    let story = expand(context, Handlebars.compile(layout.story_string, { noEscape: true })(params)).replace(/^\n+/, '');
    if (story && !story.endsWith('\n') && layout.story_string_position !== 1 && (!instruct.enabled || instruct.wrap && !instruct.story_string_suffix)) story += '\n';
    const storyString = story;
    if (instruct.enabled && layout.story_string_position !== 1 && story) {
        if (instruct.story_string_prefix) story = expand(context, instruct.story_string_prefix).replace(/{{name}}/gi, 'System') + (instruct.wrap ? '\n' : '') + story;
        if (instruct.story_string_suffix) story += expand(context, instruct.story_string_suffix);
    }
    if (layout.story_string_position === 1) {
        extensionPrompts.STORY_STRING = { value: story, position: 1, depth: layout.story_string_depth, role: layout.story_string_role };
        story = '';
    }
    // Source depth insertions count real rows, not prior injected rows; system/user/assistant priority is reversed in chronological order.
    rows.reverse();
    let inserted = 0;
    const depths = new Set<number>();
    for (const entry of Object.values(extensionPrompts)) if (entry.position === 1 && entry.value) depths.add(entry.depth ?? 0);
    for (const depth of [...depths].sort((a, b) => a - b)) {
        const injected: Row[] = [];
        for (const role of [0, 1, 2]) {
            const value = (await injection(1, depth, role, false)).trimStart();
            if (value) injected.push({ name: role === 0 ? '' : role === 1 ? user : char, mes: value, is_user: role === 1, extra: { type: role === 0 ? 'narrator' : null }, injected: true });
        }
        rows.splice(Math.min((continuing && depth === 0 ? 1 : depth) + inserted, rows.length), 0, ...injected);
        inserted += injected.length;
    }
    rows.reverse();
    const jailbreak = sys.enabled === false ? '' : power.prefer_character_jailbreak !== false && fields.jailbreak ? expand(context, fields.jailbreak, { dynamicMacros: { original: sys.post_history ?? '' } }) : base(sys.post_history);
    if (jailbreak) rows.splice(continuing ? Math.max(0, rows.length - 1) : rows.length, 0, { mes: jailbreak, is_user: true });
    let quiet = sourceQuietPrompt ?? (type === 'quiet' ? input : '');
    const loud = !!(quietOptions?.quietToLoud ?? ordinaryOptions?.quietToLoud);
    if (quiet && session.settings.main_api === 'novel' && !loud) {
        quiet = quiet.replace(/[[\]]/g, '').trim();
        if (!quiet.includes('{ ')) quiet = `{ ${quiet} }`;
    }
    const forceName = !impersonate && (!!bias || power.always_force_name2 || session.settings.main_api === 'novel' || !!sourceQuiet || ordinaryOptions?.force_name2 === true);
    function lastLine(text: string) {
        if (quiet) {
            text += instruct.enabled ? formatChat(context, instruct, { name: user, mes: quiet, extra: { type: 'narrator' } }) : '\n' + quiet;
            if (!instruct.enabled && !loud) return text;
        }
        if (instruct.enabled && !continuing) text += formatPrompt(context, instruct, quiet && !loud && !impersonate ? quietOptions?.quietName ?? ordinaryOptions?.quietName ?? 'System' : impersonate ? user : char, impersonate, bias, !!quiet && type === 'quiet', loud);
        if (!instruct.enabled && impersonate && !continuing) text += `${text.endsWith('\n') ? '' : '\n'}${user}:`;
        if (!instruct.enabled && forceName && !(continuing && history.length === 1) && (!continuing || !history.at(-1)?.is_user)) text += `${text.endsWith('\n') ? '' : '\n'}${char}:`;
        return text;
    }
    const lastUser = rows.findLastIndex(row => row.is_user);
    const rendered = rows.map((row, index) => {
        if (row.extra?.[Symbol.for('ignore')]) return { row, content: '' };
        let force = index === 0 ? 1 : 0;
        if (index === lastUser && !impersonate) force = 2;
        let content: string;
        if (continuing && index === rows.length - 1) {
            const marker = '\u0000\ufffc\u0000\ufffd';
            const marked = { ...row, mes: row.mes.replaceAll(marker, '') + marker };
            const full = formatChat(context, instruct, marked, 2);
            content = full.slice(0, full.lastIndexOf(marker));
        } else content = formatChat(context, instruct, row, force);
        return { row, content };
    }).reverse();
    if (!rendered.length) rendered.push({ row: { mes: '' }, content: '' });
    const cycle = continuing && rendered.length > 1 ? rendered.shift()!.content : '';
    const chatPreamble = session.settings.main_api === 'novel' ? expand(context, session.settings.nai_settings?.preamble) + '\n' : '';
    const chatSeparator = layout.chat_start ? expand(context, layout.chat_start + '\n') : '';
    const preamble = () => chatPreamble + chatSeparator;
    const usableExamples = power.strip_examples ? [] : formattedExamples;
    const pinned = power.pin_examples ? usableExamples.join('') : '';
    const padding = Number(power.token_padding ?? 64);
    const cfg = cfgPrompts(session, context);
    if (cfg) budget -= Math.max(await count(cfg.positive.value), await count(cfg.negative.value));
    let tokenCount = await count(story + pinned + preamble() + lastLine('') + cycle, padding);
    const retained = new Map<number, typeof rendered[number]>();
    let lastAdded = 0;
    for (const indices of [rendered.flatMap((entry, index) => entry.row.injected ? [index] : []), rendered.map((_, index) => index)]) {
        for (const index of indices) {
            if (retained.has(index)) continue;
            const entry = rendered[index];
            tokenCount += await count(entry.content);
            if (tokenCount >= budget) break;
            retained.set(index, entry); lastAdded = Math.max(lastAdded, index);
        }
    }
    let alignment = '';
    if (instruct.enabled && instruct.user_alignment_message && !rendered[lastAdded]?.row.is_user) alignment = formatChat(context, instruct, { name: user, is_user: true, mes: expand(context, instruct.user_alignment_message) }, 1);
    const packed = [...retained.entries()].sort(([a], [b]) => b - a).map(([, entry]) => entry);
    if (alignment) packed.unshift({ row: { mes: alignment, injected: true }, content: alignment });
    let exampleCount = 0;
    if (!power.pin_examples) {
        tokenCount = await count(story + packed.map(entry => entry.content).reverse().join('') + preamble() + lastLine('') + cycle + alignment, padding);
        for (const example of usableExamples) {
            tokenCount += await count(example);
            if (tokenCount >= budget) break;
            exampleCount++;
        }
    }
    function promptPacket(negative = false): SourceTextPromptPacket {
        const finalMesSend = packed.map(entry => ({ message: entry.content, extensionPrompts: [] as string[], injected: !!entry.row.injected }));
        if (finalMesSend.length) {
            const last = finalMesSend.at(-1)!;
            if (!continuing && (!instruct.enabled || instruct.wrap && type !== 'quiet')) last.message = last.message.replace(/\n?$/, '');
            last.message = lastLine(last.message);
        }
        const selectedCfg = cfg && (negative ? cfg.negative : cfg.positive);
        if (selectedCfg?.value && finalMesSend.length) {
            if (selectedCfg.depth === 0) {
                const last = finalMesSend.at(-1)!;
                last.message += /\s/.test(last.message.slice(-1)) ? selectedCfg.value : ' ' + selectedCfg.value;
            } else {
                const entry = finalMesSend[Math.max(0, finalMesSend.length - selectedCfg.depth)];
                if (entry) entry.extensionPrompts.push(selectedCfg.value + '\n');
            }
        }
        if (!instruct.enabled && !impersonate && bias.trim() && finalMesSend.length) {
            const last = finalMesSend.at(-1)!;
            last.message += (/\s/.test(last.message.slice(-1)) ? '' : ' ') + bias.trimStart();
        }
        const mesExmString = power.pin_examples ? pinned : usableExamples.slice(0, exampleCount).join('');
        return {
            data: {
                api: session.settings.main_api ?? '', combinedPrompt: null,
                description: fields.description ?? '', personality: fields.personality ?? '', persona: fields.persona ?? '', scenario: fields.scenario ?? '', char, user,
                worldInfoBefore: fields.wiBefore ?? '', worldInfoAfter: fields.wiAfter ?? '', beforeScenarioAnchor: beforeScenarioAnchor, afterScenarioAnchor: afterScenarioAnchor,
                storyString, mesExmString, mesSendString: '', finalMesSend, generatedPromptCache: cycle, main: system, jailbreak, naiPreamble: session.settings.nai_settings?.preamble ?? '',
            },
            parts: { combinedStoryString: story, mesExmString, chatSeparator, chatPreamble, generatedPromptCache: cycle, collapseNewlines: !!power.collapse_newlines },
        };
    }
    // Recheck the concrete wire string, removing examples before oldest history. Never clip text or cap row count.
    while (await count(combineSourceTextPrompt(promptPacket()), padding) > budget || cfg && await count(combineSourceTextPrompt(promptPacket(true)), padding) > budget) {
        if (exampleCount > 0) exampleCount--;
        else if (packed.length) packed.shift();
        else throw new ApiError(422, 'validation', 'Mandatory source text prompts and continuation exceed the configured context budget.');
    }
    if (options.requireNewestUser && newestHistoryRow?.is_user && !packed.some(entry => entry.row === newestHistoryRow)) throw new ApiError(422, 'validation', 'The newest input cannot fit in the configured source text context.');
    const positive = promptPacket();
    const negative = cfg ? promptPacket(true) : undefined;
    if (negative) negative.data.mesSendString = positive.parts.chatPreamble + positive.parts.chatSeparator + positive.data.finalMesSend.map(entry => entry.extensionPrompts.join('') + entry.message).join('');
    const prompt = combineSourceTextPrompt(positive);
    frame.metadata.lastInContextMessageId = frame.chat.length - packed.filter(entry => !entry.row.injected).length - (type === 'swipe' ? 1 : 0);
    const segments = [{ name: 'storyString', role: 'system', content: story }, { name: 'dialogueExamples', role: 'system', content: power.pin_examples ? pinned : usableExamples.slice(0, exampleCount).join('') }, { name: 'chatHistory', role: 'system', content: packed.map(entry => entry.content).join('') }, { name: 'continuation', role: 'assistant', content: cycle }];
    return { messages: [], prompt, stops: sourceTextStoppingStrings(session, context, { type, ephemeralStops: options.ephemeralStops }), segments, warnings, negativePrompt: negative ? combineSourceTextPrompt(negative) : undefined, guidanceScale: cfg?.scale, sourceTextPrompts: { positive, negative }, sourceOrdinaryContinuationPrefix: sourceOrdinary && continuing ? history.at(-1)?.mes ?? '' : undefined, sourcePromptReasoning: sourceOrdinary ? reasoning : undefined };
}
function cfgPrompts(session: SourceSession, context: MacroContext) {
    const cfg = session.extensionSettings?.cfg ?? session.settings.extension_settings?.cfg;
    if (!cfg) return undefined;
    const frame = context.frame, metadata = frame.metadata;
    const card = cfg.chara?.find(entry => entry.name === String(frame.characterId).replace(/\.png$/, ''));
    const override = metadata.cfg_groupchat_individual_chars ?? false;
    const scale = metadata.cfg_guidance_scale && metadata.cfg_guidance_scale !== 1 && !override ? { type: 0, value: metadata.cfg_guidance_scale } : (!frame.selectedGroup && card || override) && card?.guidance_scale !== 1 ? { type: 1, value: card?.guidance_scale } : cfg.global && cfg.global.guidance_scale !== 1 ? { type: 2, value: cfg.global.guidance_scale } : undefined;
    if (!scale?.value || scale.value === 1) return undefined;
    let separator = '\n';
    try { if (metadata.cfg_prompt_separator) separator = JSON.parse(metadata.cfg_prompt_separator); } catch { /* Source falls back to newline for malformed separators. */ }
    const prompt = (negative: boolean) => {
        const key = negative ? 'negative_prompt' : 'positive_prompt';
        const values = [metadata[`cfg_${key}`], card?.[key], cfg.global?.[key]];
        return { value: [2, 1, 0].filter(type => scale.type === type || metadata.cfg_prompt_combine?.includes(type)).map(type => expand(context, values[type])).filter(Boolean).join(separator), depth: metadata.cfg_prompt_insertion_depth ?? 1 };
    };
    return { scale: scale.value, positive: prompt(false), negative: prompt(true) };
}
