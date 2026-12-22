import { createMacroContext } from './macros.js';
import { upstreamMacroScript } from './macro-runtime/index.js';
import { ApiError } from './contract.js';
import { nativeRegex, messagePlacement, regex_placement } from './regex-runtime.js';
import { listExtensions } from './prompt-settings.js';
import { scanWorldInfo } from './world-info-runtime/index.js';
import { assembleSourcePrompt } from './prompt-runtime/index.js';
import { validatePromptOverrides, validateRawPromptInput } from './raw-prompt-input.js';
import { assembleNativeRawPrompt } from './tavern-helper-raw-prompt.js';
import { PromptReasoning } from './prompt-runtime/compat/reasoning.js';
import { resolveMessageBias } from './message-bias.js';
import { providerProfile } from './provider-connections.js';
import { migrateSourceMessageMedia } from './source-media.js';
import { HELPER_IMAGE_ARRAY_MARKER } from './prompt-runtime/platform.js';
import { assembleSourceTextPrompt } from './source-text-prompt.js';

function limitPromptHistory<T extends { mes: string; is_system?: boolean; is_user?: boolean; extra?: Record<string, unknown> }>(history: T[], limit: number | undefined, preserveNewestInput: boolean): T[] {
    if (limit === undefined) return history;
    const hasStagedInput = preserveNewestInput && history.at(-1)?.is_user === true;
    const historyEnd = history.length - (hasStagedInput ? 1 : 0);
    if (limit === 0) return hasStagedInput ? [history.at(-1)!] : [];
    let start = historyEnd;
    let retained = 0;
    for (let index = historyEnd - 1; index >= 0; index--) {
        if (history[index].is_system) continue;
        retained++;
        start = index;
        if (retained === limit) break;
    }
    if (retained < limit) start = 0;
    while (start > 0 && history[start - 1].is_system && Array.isArray(history[start - 1].extra?.tool_invocations)) start--;
    return [...history.slice(start, historyEnd), ...(hasStagedInput ? [history.at(-1)!] : [])];
}
/** One source-derived preparation pipeline for preview and admitted generation. */
export async function buildPromptInline(session: any, character: any, chat: any, { type, input = '', overrides = {}, ...options }: any) {
    // The warm worker serves independent prompts; never inherit another job's prefix.
    PromptReasoning.clearLatest();
    const promptOverrides = options.promptOverrides === undefined ? undefined : validatePromptOverrides(options.promptOverrides);
    if (promptOverrides !== undefined && options.rawPrompt !== undefined) throw new ApiError(400, 'validation', 'rawPrompt and promptOverrides cannot be combined.');
    const historyOverride = promptOverrides?.chat_history;
    if (historyOverride !== undefined && type !== 'normal') throw new ApiError(422, 'unsupported', 'Prompt history overrides require normal character generation.');
    const replacementHistory = historyOverride?.prompts;
    const omitHistory = replacementHistory?.length === 0;
    const settings = session.settings;
    const textCompletion = settings.main_api !== 'openai';
    if (!textCompletion) providerProfile(settings.oai_settings?.chat_completion_source ?? 'openai');
    const personaPosition = Number(settings.power_user?.persona_description_position ?? 0);
    if (![0, 1, 2, 3, 4, 9].includes(personaPosition) && settings.power_user?.persona_description) throw new ApiError(422, 'unsupported', 'Unknown Persona placement.');
    const context: any = createMacroContext(session, character, chat, { type, input, overrides, extensions: options.extensions ?? listExtensions(session), ...options });
    const regex = nativeRegex(session, context, options.characterId);
    // Source selects bias before appending the current user row. Quiet-prompt
    // macros also see that pre-input history, not our atomic staging placeholder.
    if (options.sourceOrdinary && options.stageUserInput) context.frame.chat.pop();
    // Source Generate expands its quiet instruction before fields and WI scanning.
    if (options.sourceQuiet && type === 'quiet') input = context.expand(input);
    if (options.sourceQuietPrompt) options.sourceQuietPrompt = context.expand(options.sourceQuietPrompt);
    const sourceBias = options.sourceOrdinary || options.sourceQuiet ? resolveMessageBias(options.sourceOrdinary?.input ?? '', context.frame.chat, settings.power_user ?? {}, context.expand, type) : undefined;
    if (options.temporaryUserInput) {
        input = context.expand(input);
        if (input === '') input = String(settings.oai_settings?.send_if_empty ?? '').trim();
        input = regex.apply(input, regex_placement.USER_INPUT, { isPrompt: true, depth: 0 });
    }
    // Helper input regex/macros precede AFTER_COMMANDS, while card fields and
    // World Info must observe that callback's acknowledged variable changes.
    await options.onHelperInputPrepared?.(context);
    if (Array.isArray(options.helperImage) && options.rawPrompt === undefined) input += HELPER_IMAGE_ARRAY_MARKER;
    if (options.rawPrompt !== undefined) {
        const plan = validateRawPromptInput(options.rawPrompt);
        return assembleNativeRawPrompt(session, character, chat, context, regex, plan, { type, input, ...options });
    }
    let stagedMessage;
    if (options.stageUserInput) {
        const last = chat.at(-1);
        if (!last?.is_user || last.mes !== input) throw new ApiError(409, 'conflict', 'Staged user message changed before preparation.');
        if (!options.sourceOrdinary) context.frame.chat.pop();
        const messageBias = sourceBias?.messageBias;
        if (messageBias && !options.sourceOrdinary.input.replace(/\{\{[\s\S]*?\}\}/gm, '').trim()) {
            stagedMessage = { name: 'SillyTavern System', force_avatar: 'img/five.png', is_user: false, is_system: true,
                send_date: last.send_date, mes: ' ', extra: { swipeable: false, type: 'generic', bias: messageBias } };
            chat[chat.length - 1] = context.rememberSourceMessage(last, stagedMessage);
        } else {
            let text = context.expand(regex.apply(input, regex_placement.USER_INPUT));
            if (options.sourceOrdinary) {
                last.extra = { ...last.extra, isSmallSys: false };
                // Source counts substituted storage text before stripping bias macros or attaching files.
                if (settings.power_user?.message_token_count_enabled) last.extra.token_count = await options.onSourceUserInputTokens(text);
                if (options.sourceUserAvatar !== undefined) last.force_avatar = options.sourceUserAvatar;
                if (messageBias) last.extra.bias = messageBias;
            }
            if (messageBias) text = text.replace(/\{\{[\s\S]*?\}\}/gm, '').trim();
            last.mes = text; last.swipes = [text];
            stagedMessage = last;
        }
        context.frame.chat.push(structuredClone(stagedMessage));
    }
    let helperGroupFields;
    if (options.helperGroupCharacter) {
        const source = options.helperGroupCharacter;
        // Source calls handleCharDepthPrompt, then resolves the same depth text
        // and creator notes for WI, before getCharacterCardFields (Persona).
        if (!omitHistory) {
            const value = context.run(() => upstreamMacroScript.baseChatReplace(source.extensions?.depth_prompt?.prompt?.trim())) || '';
            const depth = source.extensions?.depth_prompt?.depth ?? 4;
            if (!Number.isInteger(depth) || depth < 0 || depth > 10000) throw new ApiError(422, 'validation', 'Character depth prompt must have an integer depth in 0..10000.');
            const roleValue = source.extensions?.depth_prompt?.role;
            const role = typeof roleValue === 'number' && [0, 1, 2].includes(roleValue) ? roleValue : Math.max(0, ['system', 'user', 'assistant'].indexOf(roleValue ?? 'system'));
            context.frame.extensionPrompts.DEPTH_PROMPT = { value, position: 1, depth, scan: !!session.extensionSettings?.note?.allowWIScan, role };
        }
        helperGroupFields = {
            charDepthPrompt: context.run(() => upstreamMacroScript.baseChatReplace(source.extensions?.depth_prompt?.prompt?.trim())) || '',
            creatorNotes: context.run(() => upstreamMacroScript.baseChatReplace(source.creator_notes?.trim())) || '',
        };
    }
    const fields = context.fields();
    if (helperGroupFields) Object.assign(fields, helperGroupFields);
    if (promptOverrides) {
        fields.description = promptOverrides.char_description ?? fields.description;
        fields.personality = promptOverrides.char_personality ?? fields.personality;
        fields.persona = promptOverrides.persona_description ?? fields.persona;
        fields.scenario = promptOverrides.scenario ?? fields.scenario;
        fields.mesExamples = promptOverrides.dialogue_examples ?? fields.mesExamples;
        if (promptOverrides.persona_description !== undefined) context.frame.powerUser.persona_description = promptOverrides.persona_description;
        // Source format templates resolve these macros again during prompt assembly.
        const fieldMacros: Record<string, unknown> = {};
        if (promptOverrides.scenario !== undefined) fieldMacros.scenario = () => context.expand(promptOverrides.scenario);
        if (promptOverrides.char_personality !== undefined) fieldMacros.personality = () => context.expand(promptOverrides.char_personality);
        context.frame.promptFieldMacros = fieldMacros;
    }
    let hasGroupDepth = false;
    if ((options.sourceQuiet || options.sourceOrdinary) && options.groupContext?.group.generation_mode) {
        const { group, characters, characterIndex } = options.groupContext;
        for (const avatar of group.members) {
            const index = characters.findIndex((card: { avatar: string }) => card.avatar === avatar);
            if (index < 0 || group.disabled_members.includes(avatar) && index !== characterIndex) continue;
            const card = characters[index], prompt = card.data?.extensions?.depth_prompt;
            const value = context.run(() => upstreamMacroScript.baseChatReplace(prompt?.prompt?.trim(), null, card.name)) || '';
            if (!value) continue;
            const depth = prompt?.depth ?? 4;
            if (!Number.isInteger(depth) || depth < 0 || depth > 10000) throw new ApiError(422, 'validation', 'Character depth prompt must have an integer depth in 0..10000.');
            const role = typeof prompt?.role === 'number' ? prompt.role : Math.max(0, ['system', 'user', 'assistant'].indexOf(prompt?.role ?? 'system'));
            context.frame.extensionPrompts[`DEPTH_PROMPT_${index}`] = { value, position: 1, depth, scan: !!session.extensionSettings?.note?.allowWIScan, role };
            hasGroupDepth = true;
        }
    }
    if (fields.charDepthPrompt && !omitHistory && !hasGroupDepth && !options.helperGroupCharacter) {
        const depth = character.extensions?.depth_prompt?.depth ?? 4;
        if (!Number.isInteger(depth) || depth < 0 || depth > 10000) throw new ApiError(422, 'validation', 'Character depth prompt must have an integer depth in 0..10000.');
        const role = Math.max(0, ['system', 'user', 'assistant'].indexOf(character.extensions?.depth_prompt?.role ?? 'system'));
        context.frame.extensionPrompts.DEPTH_PROMPT = { value: fields.charDepthPrompt, position: 1, depth, scan: !!session.extensionSettings?.note?.allowWIScan, role };
    }
    const bias = sourceBias?.promptBias ?? (options.temporaryUserInput ? resolveMessageBias(input, chat, settings.power_user ?? {}, context.expand).promptBias : '');
    const includeToolHistory = !textCompletion && settings.oai_settings?.function_calling === true;
    const filePrefixes: Record<string, string> | undefined = options.sourceQuiet?.filePrefixes ?? options.sourceOrdinary?.filePrefixes;
    const transcriptFilePrefixes: Array<string | undefined> | undefined = filePrefixes ? [] : undefined;
    const transcript = replacementHistory === undefined ? chat.filter((message: { mes?: unknown; is_system?: boolean; extra?: { tool_invocations?: unknown } } | null, index: number) => {
        if (typeof message?.mes !== 'string' || (message.is_system && !(includeToolHistory && Array.isArray(message.extra?.tool_invocations)))) return false;
        transcriptFilePrefixes?.push(filePrefixes![index]);
        return true;
    }) : [];
    if (options.sourceOrdinary && type === 'swipe') {
        transcript.pop();
        transcriptFilePrefixes?.pop();
    }
    const stagedInput = options.stageUserInput ? chat.at(-1) : undefined;
    const temporaryInput = options.temporaryUserInput && (input || typeof options.helperImage === 'string') ? { name: context.frame.userName, is_user: true, mes: input } : undefined;
    const prepareHistory = () => transcript.map((message: any, index: any) => {
        const text = index === 0 && !options.temporaryUserInput ? context.expand(message.mes) : message.mes;
        const placement = options.temporaryUserInput ? (message.is_user ? regex_placement.USER_INPUT : regex_placement.AI_OUTPUT) : messagePlacement(message);
        const processed = regex.apply(text, placement, { isPrompt: true, depth: transcript.length - index - (type === 'continue' ? 2 : 1) });
        const prepared = { ...message, mes: options.temporaryUserInput ? processed.replace(/\r/g, '') : processed };
        if (options.sourceQuiet || options.sourceOrdinary) {
            const prefix = transcriptFilePrefixes?.[index];
            if (prefix !== undefined) {
                prepared.mes = prefix + prepared.mes;
                prepared.extra = { ...message.extra, fileLength: prefix.length };
            } else if (message.extra?.fileLength >= 0) {
                prepared.extra = { ...message.extra };
                delete prepared.extra.fileLength;
            }
        }
        if (options.sourceQuiet || options.sourceOrdinary) {
            const extra = message.extra;
            let titles: unknown[] | undefined;
            if (extra?.append_title && extra.title) (titles ??= []).push(extra.title);
            if (Array.isArray(extra?.media)) for (const media of extra.media) {
                if (media?.append_title && media.title) (titles ??= []).push(media.title);
            }
            if (titles) prepared.mes += `\n\n${titles.join('\n\n')}`;
            if (prepared.extra) prepared.extra = migrateSourceMessageMedia(prepared.extra);
        }
        return context.rememberSourceMessage(message, prepared);
    });
    const preparedTranscript = options.temporaryUserInput || options.sourceQuiet || options.sourceOrdinary ? prepareHistory() : undefined;
    // Helper converts through setOpenAIMessages before clipping history and WI.
    // Source Generate instead scans every coreChat row, including ignored rows.
    const selectHistory = (rows: typeof transcript) => limitPromptHistory(options.temporaryUserInput ? rows.filter((message: { extra?: Record<symbol, unknown> }) => !context.isIgnoredMessage(message)) : rows, options.maxChatHistory, !!options.stageUserInput);
    const selectedTranscript = replacementHistory === undefined ? selectHistory(preparedTranscript ?? transcript) : [
        ...replacementHistory.filter(row => row.role !== 'system').map(row => ({ mes: row.content, is_user: row.role === 'user', name: row.role === 'user' ? context.frame.userName : context.frame.characterName })),
        ...(stagedInput ? [stagedInput] : []),
    ];
    const worldInfo = await scanWorldInfo(session, character, selectedTranscript, context, fields, { type, input, ...options, promptHistoryOverride: historyOverride });
    // An explicit row limit clips stored history, never a caller replacement.
    const history = selectHistory(preparedTranscript ?? prepareHistory());
    if (temporaryInput) history.push(temporaryInput);
    const parseExamples = (text: string) => textCompletion
        ? context.run(() => upstreamMacroScript.parseMesExamples(text, Boolean(context.frame.powerUser.instruct.enabled)))
        : context.examples(text);
    const blocks = parseExamples(fields.mesExamples ?? '');
    if (promptOverrides?.dialogue_examples !== '') for (const entry of worldInfo.examples) {
        const parsed = parseExamples(context.expand(entry.content));
        if (entry.position === 0) blocks.unshift(...parsed); else blocks.push(...parsed);
    }
    const examples = textCompletion ? blocks : blocks.map((example: any) => context.run(() => context.frame.exampleParser(upstreamMacroScript.substituteParams(example))));
    const assemblyFields = { ...fields, wiBefore: promptOverrides?.world_info_before ?? worldInfo.before, wiAfter: promptOverrides?.world_info_after ?? worldInfo.after };
    const preparedHistory = replacementHistory?.map(row => ({
        role: row.role, content: context.expand(row.content),
        ...(row.image === undefined ? {} : { media: (Array.isArray(row.image) ? row.image : [row.image]).map(url => ({ url, type: 'image' })), mediaDisplay: 'list' }),
    }));
    if (preparedHistory && stagedInput) preparedHistory.push({ role: 'user', content: regex.apply(stagedInput.mes, regex_placement.USER_INPUT, { isPrompt: true, depth: 0 }) });
    if (preparedHistory && temporaryInput) preparedHistory.push({ role: 'user', content: temporaryInput.mes });
    // Source textarea text is a staged history row, not a second quiet instruction.
    const sourceContinue = options.sourceOrdinary && type === 'continue';
    const assemblyOptions = { type, input: sourceContinue ? '' : input, bias, preview: !!options.preview, requireNewestUser: !sourceContinue && (!!stagedInput?.is_user || !!temporaryInput), preparedHistory, sourceQuiet: options.sourceQuiet, sourceOrdinary: options.sourceOrdinary, sourceQuietPrompt: options.sourceQuietPrompt, helperImage: options.helperImage, helperHistoryImages: !!replacementHistory?.some(row => row.image !== undefined), sourceMediaModels: options.sourceMediaModels };
    // Only provider conversion sees the transient flag. WI and macro history
    // retain every source row and the original source numbering.
    const ignore = Symbol.for('ignore');
    const providerHistory = history.map((message: { mes: string; extra?: Record<string | symbol, unknown> }) => {
        const ignored = context.isIgnoredMessage(message);
        return ignored === !!message.extra?.[ignore] ? message : { ...message, extra: { ...message.extra, [ignore]: ignored } };
    });
    const built: any = textCompletion
        ? await assembleSourceTextPrompt(session, context, assemblyFields, providerHistory, examples, regex, { ...assemblyOptions, countTokens: options.countTokens })
        : await assembleSourcePrompt(session, context, assemblyFields, providerHistory, examples, regex, assemblyOptions);
    return {
        messages: built.messages, prompt: built.prompt, sampler: built.sampler, stops: built.stops, negativePrompt: built.negativePrompt, guidanceScale: built.guidanceScale, segments: built.segments, stagedMessage,
        promptLayout: built.promptLayout,
        sourceTextPrompts: built.sourceTextPrompts,
        sourceTextOriginalPrompt: textCompletion ? built.prompt : undefined,
        helperReasoningPrefix: options.temporaryUserInput ? PromptReasoning.getLatestPrefix() : undefined,
        sourceOrdinaryContinuationPrefix: built.sourceOrdinaryContinuationPrefix,
        sourcePromptReasoning: built.sourcePromptReasoning,
        macroEffects: context.effects(),
        warnings: {
            worldInfoActivated: worldInfo.activated, worldInfoScanner: true, worldInfoWarnings: worldInfo.warnings,
            macroWarnings: context.frame.warnings, regexWarnings: regex.warnings,
            macroStateChanges: { local: context.frame.localDirty, global: context.frame.globalDirty },
            promptAssemblyWarnings: built.warnings,
            promptManagerOrdering: !textCompletion, sourcePromptAssembly: true, sourceStringAssembly: textCompletion,
            promptManagerPresets: false, instructMode: false, advancedMacros: false, upstreamMacroEngine: true,
            extensionPrompts: false, groupChats: false, swipes: true,
        },
    };
}
