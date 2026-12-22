import { createMacroContext } from './macros.js';
import { nativeRegex, messagePlacement, regex_placement } from './regex-runtime.js';
import { ApiError } from './contract.js';
import { renderNativeMarkdown, sanitizeNativeHtml } from './native-markdown.js';
import { installExtensionCleanup } from './extension-runtime/cleanup.js';
import { resolveMessageBias } from './message-bias.js';
import { splitSourceReasoning } from './source-reasoning.js';
import { sourceTextStoppingStrings } from './source-text-prompt.js';

// This factory is serialized into the browser runtime; instantiate only to reuse its pure helpers without host-bound methods or initialization.
const { collapseNewlines, fixMarkdown, trimToEndSentence } = installExtensionCleanup(undefined, undefined);

interface HelperOutputOptions {
    text: string;
    stoppingStrings?: unknown;
    ephemeralStoppingStrings?: readonly string[];
    displayIncompleteSentences?: boolean;
    reasoningPrefix?: string;
}

interface HelperOutputSession { settings: { power_user?: Record<string, unknown> } }
interface HelperOutputFrame {
    characterName: string;
    selectedGroup: unknown;
    groups: Array<{ id: unknown; members?: unknown[] }>;
    characters: Array<{ avatar?: unknown; name?: unknown }>;
}
interface HelperOutputContext { frame: HelperOutputFrame; expand(text: string): string }
interface HelperOutputRegex { apply(text: string, placement: number): string }

function isStringArray(value: unknown): value is string[] {
    return Array.isArray(value) && value.every((item: unknown) => typeof item === 'string');
}

function helperStoppingStrings(session: HelperOutputSession, context: HelperOutputContext, options: Pick<HelperOutputOptions, 'stoppingStrings' | 'ephemeralStoppingStrings'>) {
    if (options.stoppingStrings != null) {
        if (!isStringArray(options.stoppingStrings)) throw new ApiError(422, 'validation', 'Helper output stopping strings must be an array of strings.');
        return options.stoppingStrings;
    }
    const power = session.settings.power_user ?? {};
    let values: unknown;
    try { values = typeof power.custom_stopping_strings === 'string' && power.custom_stopping_strings ? JSON.parse(power.custom_stopping_strings) : []; } catch { values = []; }
    const stops = Array.isArray(values) ? values.filter((value: unknown): value is string => typeof value === 'string' && value.length > 0) : [];
    const permanent = power.custom_stopping_strings_macro !== false ? stops.map(value => context.expand(value)) : stops;
    return options.ephemeralStoppingStrings?.length ? permanent.concat(options.ephemeralStoppingStrings) : permanent;
}

function trimHelperGroupMessage(text: string, context: HelperOutputContext, power: Record<string, unknown>) {
    if (power.disable_group_trimming || !context.frame.selectedGroup) return text;
    const group = context.frame.groups.find(value => value.id == context.frame.selectedGroup);
    if (!Array.isArray(group?.members)) return text;
    for (const member of group.members) {
        const character = context.frame.characters.find(value => value.avatar == member);
        const name = character?.name;
        if (typeof name !== 'string' || name === context.frame.characterName) continue;
        const escapedName = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const match = text.match(new RegExp(`(^|\\n)${escapedName}:`));
        if (match) text = text.substring(0, match.index);
    }
    return text;
}

function evaluateHelperOutput(session: HelperOutputSession, context: HelperOutputContext, regex: HelperOutputRegex, options: HelperOutputOptions) {
    let text = options.text;
    if (!text) return '';
    for (const stop of helperStoppingStrings(session, context, options)) {
        if (!stop.length) continue;
        for (let length = stop.length; length > 0; length--) {
            if (text.slice(-length) === stop.slice(0, length)) {
                text = text.slice(0, -length);
                break;
            }
        }
    }
    text = regex.apply(text, regex_placement.AI_OUTPUT);
    const power = session.settings.power_user ?? {};
    if (power.collapse_newlines) text = collapseNewlines(text);
    text = text.replace(/[^\S\r\n]+$/gm, '');
    const endOfText = text.indexOf('<|endoftext|>');
    if (endOfText !== -1) text = text.substring(0, endOfText);
    text = trimHelperGroupMessage(text, context, power);
    if (!power.allow_name2_display) {
        const name = String(context.frame.characterName ?? '');
        if (name) {
            const escapedName = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            text = text.replace(new RegExp(`(^|\\n)${escapedName}:\\s*`, 'g'), '$1');
        }
    }
    if (power.auto_fix_generated_markdown !== false) text = fixMarkdown(text, false);
    if (!options.displayIncompleteSentences && power.trim_sentences) text = trimToEndSentence(text);
    if (power.trim_spaces !== false && !options.reasoningPrefix) text = text.trim();
    return text;
}

/** Source cleanup shares its browser implementation, but runs only in this bounded worker. */
async function evaluateSourceOutput(
    session: { settings: { main_api?: string; power_user?: Record<string, unknown> } },
    context: ReturnType<typeof createMacroContext>,
    regex: { apply(text: string, placement: number): string; warnings: unknown },
    options: { text: string; reasoning?: string; sourceRaw?: boolean; sourceOrdinary?: boolean; sourceType?: string; swipeStream?: boolean; streamFinal?: boolean; trimNames?: boolean; quietToLoud?: boolean; ephemeralStoppingStrings?: readonly string[] },
) {
    const power = session.settings.power_user ?? {};
    const cleanup = installExtensionCleanup(undefined, {
        unsupported(message: string): never { throw new ApiError(422, 'unsupported', message); },
        request: async () => ({ ...power, mainApi: session.settings.main_api, instruct: { enabled: false, ...power.instruct as Record<string, unknown> }, customStoppingStrings: power.custom_stopping_strings ?? '', customStoppingStringsMacro: power.custom_stopping_strings_macro !== false }),
        reasoning: { getMainApi: () => session.settings.main_api },
        getContext: () => ({ name1: context.frame.userName, name2: context.frame.characterName, powerUserSettings: power }),
        getTextStoppingStrings: (impersonate: boolean, continuing: boolean) => sourceTextStoppingStrings(session, context, { type: impersonate ? 'impersonate' : continuing ? 'continue' : 'normal' }),
        browserMacros: { substituteParams: (text: string) => context.expand(text), getUserPromptBias: () => power.user_prompt_bias ?? '' },
        regex: { regex_placement, getRegexedString: (text: string, placement: number) => regex.apply(text, placement) },
    });
    await (cleanup as typeof cleanup & { initialize(): Promise<void> }).initialize();
    for (const stop of options.ephemeralStoppingStrings ?? []) cleanup.addEphemeralStoppingString(stop);
    const clean = (displayIncompleteSentences: boolean, raw = false) => cleanup.cleanUpMessage({
        getMessage: options.text, isImpersonate: false, isContinue: false, displayIncompleteSentences,
        ...(raw ? { includeUserPromptBias: false, trimNames: options.trimNames, trimWrongNames: options.trimNames } : {}),
    });
    let text: string;
    let reasoning: string | undefined;
    if (options.sourceOrdinary) {
        // Browser ordinary processes reasoning before the sole output cleanup.
        // Streaming callbacks omit reasoning and explicitly capture stops first.
        if (options.reasoning !== undefined) {
            reasoning = regex.apply(options.reasoning, regex_placement.REASONING);
            if (power.trim_spaces) reasoning = reasoning.trim();
        }
        text = cleanup.cleanUpMessage({
            getMessage: options.text, isImpersonate: options.sourceType === 'impersonate', isContinue: options.sourceType === 'continue', displayIncompleteSentences: options.swipeStream === true,
            ...(options.swipeStream === true || options.streamFinal === true ? { stoppingStrings: cleanup.getStoppingStrings(options.sourceType === 'impersonate', options.sourceType === 'continue') } : {}),
        });
    } else if (options.sourceRaw) text = clean(true, true);
    else {
        // Generate discards the first cleanup and processed reasoning, but their
        // regex/macro side effects still precede the wrapper's second cleanup.
        clean(false);
        regex.apply(options.reasoning ?? '', regex_placement.REASONING);
        text = clean(!options.quietToLoud);
    }
    return { text, ...(reasoning === undefined ? {} : { reasoning }), macroEffects: context.effects(), warnings: { macroWarnings: context.frame.warnings, regexWarnings: regex.warnings } };
}

/** Shared greeting/storage/edit/display semantics, isolated from provider secrets. */
export function evaluateNativeText(session: any, character: any, chat: any, options: any) {
    const mode = options.mode;
    if (mode === 'helperOutput' && session.settings.main_api !== 'openai') throw new ApiError(422, 'unsupported', 'Helper output processing supports Chat Completion only.');
    const context = createMacroContext(session, character, chat, { ...options, preview: mode === 'format' || mode === 'display' || mode === 'edit' || mode === 'append' });
    if (mode === 'helperStops') {
        const stoppingStrings = session.settings.main_api === 'openai' ? helperStoppingStrings(session, context, options) : sourceTextStoppingStrings(session, context, { type: options.type, ephemeralStops: options.ephemeralStoppingStrings });
        return { stoppingStrings, macroEffects: context.effects(), warnings: { macroWarnings: context.frame.warnings, regexWarnings: [] } };
    }
    if (mode === 'macro') {
        const text = context.expand(options.text, options.characterOverride === undefined ? {} : { name2Override: options.characterOverride });
        return { text, macroEffects: context.effects(), warnings: { macroWarnings: context.frame.warnings, regexWarnings: [] } };
    }
    if (mode === 'sourceRawPrompt') {
        if (session.settings.main_api !== 'openai') throw new ApiError(422, 'unsupported', 'Source raw prompt construction supports Chat Completion only.');
        // Source createRawPrompt evaluates prefill before the prompt, then system.
        const prefill = context.expand(options.prefill ?? '');
        const messages = [{ role: 'user', content: context.expand(options.text.trim()) }];
        if (options.systemPrompt) messages.unshift({ role: 'system', content: context.expand(options.systemPrompt).trim() });
        if (prefill) messages.push({ role: 'assistant', content: prefill });
        return { messages, macroEffects: context.effects() };
    }
    const regex = nativeRegex(session, context, options.characterId);
    if (mode === 'sourceGroupInput') {
        const bias = resolveMessageBias(options.text, context.frame.chat, session.settings.power_user ?? {}, text => context.expand(text), 'quiet');
        const tokenText = context.expand(regex.apply(options.text, regex_placement.USER_INPUT));
        const text = bias.messageBias ? tokenText.replace(/\{\{[\s\S]*?\}\}/gm, '').trim() : tokenText;
        return { text, tokenText, messageBias: bias.messageBias, macroEffects: context.effects(), warnings: { macroWarnings: context.frame.warnings, regexWarnings: regex.warnings } };
    }
    if (mode === 'sourceOutput') return evaluateSourceOutput(session, context, regex, options);
    let text, reasoning;
    let swipes;
    if (mode === 'regexScript') {
        if (typeof options.text !== 'string' || Buffer.byteLength(options.text, 'utf8') > 1_048_576) throw new ApiError(413, 'validation', 'Named regex input exceeds the 1 MiB UTF-8 bound.');
        text = regex.runScript(options.script, options.text);
        if (Buffer.byteLength(text, 'utf8') > 1_048_576) throw new ApiError(413, 'validation', 'Named regex output exceeds the 1 MiB UTF-8 bound. Nothing has been truncated.');
    } else if (mode === 'reasoningParse') {
        const template = session.settings.power_user?.reasoning;
        const prefix = template?.prefix ?? '<think>', suffix = template?.suffix ?? '</think>';
        const { reasoning: thought, content } = splitSourceReasoning(options.text, prefix, suffix, options.strict, session.settings.power_user?.trim_spaces);
        text = options.returnContent ? content : options.regex ? regex.apply(thought, regex_placement.REASONING) : thought;
    } else if (mode === 'helperOutput') {
        text = evaluateHelperOutput(session, context, regex, options);
    } else if (mode === 'input' || mode === 'askInput') {
        const input = mode === 'askInput' ? regex.apply(options.text, regex_placement.SLASH_COMMAND) : options.text;
        text = context.expand(regex.apply(input, regex_placement.USER_INPUT));
    } else if (mode === 'slash') {
        // /sendas extracts bias after storage regex but before the final macro pass.
        text = regex.apply(options.text, regex_placement.SLASH_COMMAND, { characterOverride: options.characterOverride });
    } else if (mode === 'greeting') {
        const expand = (value: string) => regex.apply(context.expand(value), regex_placement.AI_OUTPUT);
        text = expand(options.text);
        // A new card chat has no intermediate listeners. Keep every candidate
        // in one bounded worker job and one unpublished variable frame.
        if (options.cardGreetings) {
            const alternates = character.data?.alternate_greetings ?? character.alternate_greetings;
            if (Array.isArray(alternates) && alternates.length) {
                swipes = text ? [text] : [];
                for (const value of alternates) {
                    if (typeof value !== 'string') throw new ApiError(422, 'validation', 'Character alternate greetings must be text.');
                    swipes.push(expand(value));
                }
                text = swipes[0];
            }
        }
    } else if (mode === 'output') {
        text = options.sourceProcessedText ?? regex.apply(options.text, regex_placement.AI_OUTPUT);
        reasoning = options.sourceProcessedReasoning ?? regex.apply(options.reasoning ?? '', regex_placement.REASONING);
        if (options.sourceSwipes?.length) {
            const template = session.settings.power_user?.reasoning;
            const parse = template?.auto_parse && template.prefix && template.suffix;
            const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const pattern = parse ? new RegExp(`^\\s*?${escape(template.prefix)}(.*?)${escape(template.suffix)}`, 's') : undefined;
            swipes = options.sourceSwipes.map((value: string) => {
                if (!pattern) return { text: value };
                let thought = '', matched = false;
                let content = value.replace(pattern, (_match: string, capture: string) => { matched = true; thought = capture; return ''; });
                if (matched && session.settings.power_user?.trim_spaces) { thought = thought.trim(); content = content.trim(); }
                // Source parseReasoningInSwipes intentionally applies REASONING
                // placement to the remaining content, not the captured thought.
                return { text: regex.apply(content, regex_placement.REASONING), extra: { reasoning: thought, reasoning_duration: null, reasoning_type: 'parsed' } };
            });
        }
    } else if (mode === 'edit' || mode === 'append') {
        const message = options.message ?? {};
        text = regex.apply(message.mes, messagePlacement(message), { isEdit: mode === 'edit', characterOverride: message.extra?.type === 'narrator' ? undefined : message.name });
        text = context.expand(text);
    } else if (mode === 'format') {
        const placement = ({ user_input: regex_placement.USER_INPUT, ai_output: regex_placement.AI_OUTPUT, slash_command: regex_placement.SLASH_COMMAND, world_info: regex_placement.WORLD_INFO, reasoning: regex_placement.REASONING } as Record<string, number>)[options.source];
        if (placement === undefined || !['display', 'prompt'].includes(options.destination)) throw new ApiError(400, 'validation', 'Invalid Tavern Regex formatting source or destination.');
        text = regex.apply(options.text, placement, { characterOverride: options.characterOverride, isMarkdown: options.destination === 'display', isPrompt: options.destination === 'prompt', depth: options.depth });
        text = context.expand(text, options.characterOverride === undefined ? {} : { name2Override: options.characterOverride });
    } else if (mode === 'display') {
        const usable = chat.map((message: any, index: any) => ({ message, index })).filter((row: any) => !row.message.is_system);
        const messages = options.messages.map((message: any) => {
            const offset = usable.findIndex((row: any) => row.index === message.index);
            const depth = offset < 0 ? undefined : usable.length - offset - 1;
            if (options.sourceDisplay) {
                const { system, reasoning } = options.sourceDisplay;
                const power = session.settings.power_user ?? {};
                const { name, is_user: user } = message;
                const systemHtml = system && name === 'SillyTavern System';
                let text = message.mes;
                // Worker indices include the metadata header. Never rewrite a stored greeting.
                if (message.index === 1 && !system && !user && !reasoning) text = context.expand(text, { name2Override: name });
                const bias = power.user_prompt_bias && context.expand(power.user_prompt_bias);
                if (!power.show_user_prompt_bias && name && !user && !systemHtml && bias && text.startsWith(bias)) text = text.slice(bias.length);
                if (!systemHtml) {
                    const placement = reasoning ? regex_placement.REASONING : messagePlacement(message);
                    text = regex.apply(text, placement, { isMarkdown: true, characterOverride: name, depth });
                }
                if (power.auto_fix_generated_markdown) text = fixMarkdown(text, true);
                if (systemHtml) return { html: sanitizeNativeHtml(text) };
                if (power.encode_tags) text = text.replaceAll('<', '&lt;').replace(/(?<!^|\n\s*)>/g, '&gt;');
                if (!power.allow_name2_display && name && !user) {
                    const prefix = name + ':';
                    if (text.startsWith(prefix)) text = text.slice(prefix.length);
                    text = text.replaceAll('\n' + prefix, '\n');
                }
                return { html: renderNativeMarkdown(text) };
            }
            const display = regex.apply(message.mes, messagePlacement(message), { isMarkdown: true, characterOverride: message.name, depth });
            const displayReasoning = regex.apply(message.extra?.reasoning ?? '', regex_placement.REASONING, { isMarkdown: true, characterOverride: message.name, depth });
            return {
                index: message.index,
                display,
                displayReasoning,
                html: renderNativeMarkdown(display),
                reasoningHtml: renderNativeMarkdown(displayReasoning),
            };
        });
        return { messages, warnings: regex.warnings, discardedVariableEffects: context.frame.localDirty || context.frame.globalDirty };
    } else throw new ApiError(400, 'validation', 'Unknown native text evaluation operation.');
    return { text, reasoning, ...(swipes ? { swipes } : {}), macroEffects: context.effects(), warnings: { macroWarnings: context.frame.warnings, regexWarnings: regex.warnings } };
}
