import { ApiError } from '../contract.js';
import { describePromptMessages } from '../prompt-messages.js';
import { promptManagerConfiguration, PROMPT_MARKERS, validatePromptManager } from '../prompt-manager.js';
import { configurePromptRuntime, getChatCompletionModel, oai_settings, IGNORE_SYMBOL, HELPER_IMAGE_ARRAY_MARKER, sourceHelperImageParts } from './platform.js';
import { prepareOpenAIMessages, nativeChatDefaults, openai_messages_count } from './compat/engine.js';
import { setOpenAIMessages, lastContextMessageId } from './compat/history.js';
import { defaultReasoningSettings, applyPromptReasoning, PromptReasoning } from './compat/reasoning.js';
import { providerModel, providerProfile } from '../provider-connections.js';
import { migrateSourceMessageMedia } from '../source-media.js';

const builtin = new Set([...PROMPT_MARKERS, 'main', 'nsfw', 'jailbreak', 'enhanceDefinitions', 'impersonate', 'quietPrompt', 'groupNudge', 'bias']);
function settingsForContext(session: any, context: any) {
    const config = promptManagerConfiguration(session.settings);
    validatePromptManager(config);
    const settings = { ...nativeChatDefaults, ...session.settings.oai_settings };
    settings.prompts = config.prompts.map(prompt => ({ ...prompt, system_prompt: prompt.system_prompt ?? builtin.has(prompt.identifier), injection_position: prompt.injection_position ?? 0 }));
    settings.prompt_order = [{ character_id: 100001, order: config.order }];
    settings.openai_max_context = context.frame.maxContext;
    settings.openai_max_tokens = context.frame.maxResponse;
    settings[providerProfile(settings.chat_completion_source ?? 'openai').modelField] = context.frame.model;
    if (!Number.isSafeInteger(settings.openai_max_context) || !Number.isSafeInteger(settings.openai_max_tokens) || settings.openai_max_tokens < 1 || settings.openai_max_context <= settings.openai_max_tokens) throw new ApiError(422, 'validation', 'Context tokens must exceed the positive reserved response budget.');
    return settings;
}

/** Native transport bindings around actual source classes and packing routines. */
export async function assembleSourcePrompt(session: any, context: any, fields: any, history: any, examples: any, regex: any, { type = 'normal', input = '', bias = '', preview = false, requireNewestUser = false, preparedHistory, sourceQuiet, sourceOrdinary, sourceQuietPrompt, helperImage, helperHistoryImages = false, sourceMediaModels }: Record<string, any> = {}) {
    context.frame.powerUser.reasoning = { ...defaultReasoningSettings, ...context.frame.powerUser.reasoning };
    if (Number(context.frame.powerUser.persona_description_position) === 1) context.frame.powerUser.persona_description_position = 0;
    const warnings: any[] = [];
    const configuredModel = providerModel(session.settings.oai_settings ?? {});
    const frame: Record<string, any> = { context, oai: settingsForContext(session, context), reasoningOriginModel: configuredModel, warnings, regex };
    frame.sourceQuiet = !!sourceQuiet;
    const hasHistoryImages = !!helperHistoryImages || preparedHistory?.some((message: any) => Array.isArray(message.media) && message.media.length > 0);
    frame.sourceImages = !!sourceQuiet || !!sourceOrdinary || !!helperImage || !!hasHistoryImages;
    frame.sourceImageInlining = !!sourceOrdinary || typeof helperImage === 'string' || !!hasHistoryImages;
    context.frame.sourceMediaModels = sourceMediaModels;
    const manager = configurePromptRuntime(frame);
    const currentApi = String(session.settings.oai_settings?.chat_completion_source ?? 'openai');
    const currentModel = String(getChatCompletionModel());
    const rows = applyPromptReasoning(history.map((message: any) => {
        const copy = { ...message };
        const originApi = copy.extra?.api;
        const originModel = copy.extra?.model;
        if (originApi !== currentApi || originModel !== currentModel) {
            if (copy.extra?.reasoning || copy.extra?.reasoning_signature) {
                copy.extra = { ...copy.extra, reasoning: '', reasoning_signature: null };
            }
            return copy;
        }
        return copy;
    }), type);
    const sourcePromptReasoning = sourceOrdinary ? PromptReasoning.getLatestState() : undefined;
    if (frame.oai.function_calling === true) {
        for (const row of rows) {
            if (row.extra?.[IGNORE_SYMBOL] || !Array.isArray(row.extra?.tool_invocations)) continue;
            if (row.extra.tool_invocations.length === 0) throw new ApiError(422, 'validation', 'A stored tool invocation is invalid. No model request was sent.');
            const ids = new Set();
            for (const invocation of row.extra.tool_invocations) {
                if (!invocation || typeof invocation.id !== 'string' || !invocation.id || ids.has(invocation.id) || typeof invocation.name !== 'string' || !invocation.name || typeof invocation.parameters !== 'string' || typeof invocation.result !== 'string') throw new ApiError(422, 'validation', 'A stored tool invocation is invalid. No model request was sent.');
                ids.add(invocation.id);
            }
        }
    }
    // Source ignore flags leave sparse slots in setOpenAIMessages. Packing uses
    // findLastIndex, which visits those slots; omit them before assembly.
    const messages = preparedHistory === undefined ? setOpenAIMessages(rows).filter(Boolean) : preparedHistory.slice().reverse();
    if (typeof helperImage === 'string') {
        // The installed Helper supplies a legacy image only on its temporary
        // user input. Project it into the retained engine's modern media shape,
        // without enabling attachments from stored history or mutating rows.
        for (const message of messages) delete message.media;
        messages[0] = { ...messages[0], media: migrateSourceMessageMedia({ image: helperImage }).media, mediaDisplay: 'list', mediaIndex: 0 };
    }
    try {
        const [chat] = await prepareOpenAIMessages({
            name2: context.frame.characterName,
            charDescription: fields.description, charPersonality: fields.personality, scenario: fields.scenario,
            worldInfoBefore: fields.wiBefore, worldInfoAfter: fields.wiAfter,
            bias, type, quietPrompt: sourceQuietPrompt ?? (['quiet', 'continue'].includes(type) ? input : ''), quietImage: sourceQuiet?.quietImage ?? sourceOrdinary?.quietImage ?? null,
            extensionPrompts: context.frame.extensionPrompts, cyclePrompt: type === 'continue' ? rows.at(-1)?.mes : null,
            systemPromptOverride: fields.system, jailbreakPromptOverride: fields.jailbreak,
            messages, messageExamples: examples,
        }, !!preview);
        if (Array.isArray(helperImage)) {
            const target = chat.findLast((message: any) => message.role === 'user' && typeof message.content === 'string' && message.content.includes(HELPER_IMAGE_ARRAY_MARKER));
            if (!target) throw new ApiError(422, 'validation', 'The source Helper image-array input marker was not retained. No provider request was sent.');
            target.content = [{ type: 'text', text: target.content.replace(HELPER_IMAGE_ARRAY_MARKER, '') }, ...await sourceHelperImageParts(helperImage)];
        }
        if (frame.mediaError) throw frame.mediaError;
        if (requireNewestUser && history.at(-1)?.mes && manager.messages.hasItemWithIdentifier('chatHistory')) {
            const latest = messages.findLastIndex((message: any) => !message.injected);
            const retained = manager.messages.flatten().some((message: any) => message.identifier === `chatHistory-${latest + 1}`);
            if (!retained) throw new ApiError(422, 'validation', 'The newest input cannot fit in the configured context after mandatory prompts. Increase context or reduce prompt/response tokens; no model request was sent.');
        }
        if (preparedHistory === undefined) context.frame.metadata.lastInContextMessageId = lastContextMessageId(context.frame.chat.length, openai_messages_count, type);
        const completion = manager.messages;
        const segments = completion.getCollection().filter(Boolean).map((item: any) => ({
            name: item.identifier, role: item.role ?? 'system',
            content: ['chatHistory', 'dialogueExamples'].includes(item.identifier) ? String(item.collection?.length ?? 0) : typeof item.content === 'string' ? item.content : item.getChat().map((message: any) => message.content).join('\n'),
        }));
        return {
            messages: chat, segments,
            promptLayout: !preview || sourceOrdinary ? describePromptMessages(completion) : undefined,
            // continue_mag removes only reasoning added above, leaving the
            // prepared history before later public prompt events can edit it.
            sourceOrdinaryContinuationPrefix: sourceOrdinary && type === 'continue' ? history.at(-1)?.mes ?? '' : undefined,
            sourcePromptReasoning,
            warnings,
        };
    } catch (error: any) {
        if (error instanceof ApiError) throw error;
        if (error.name === 'InvalidCharacterName') throw new ApiError(422, 'validation', 'A prompt message name cannot be represented by the selected Chat Completion format.');
        throw error;
    }
}

