import crypto from 'node:crypto';
import fs from 'node:fs';
import { stagePromptMessages } from './prompt-messages.js';
import { isDeepStrictEqual } from 'node:util';
import type { Request } from 'express';
import { applyTavernHelperMacros, captureTavernHelperIgnoredMessages, captureTavernHelperWorldInfoListeners, emitTavernHelperNativeEvent } from './tavern-helper-runtime.js';
import { cancel, complete, fail, isTerminal, persistGeneration, recordPluginEvents, beginGeneration, endGeneration, shouldStopGeneration, setFinalText, setFinalReasoning, setUsage, stage, withChatLock, registerGenerationMacroVariables, captureGenerationMacroVariables } from './generation-store.js';
import type { GenerationRecord } from './generation-store.js';
import type { HeadlessSession, ChatMessage } from './session.js';
import { chatSampling } from './chat-sampling.js';
import { assertClientToolsProfile, formatToolInvocationMessage, resolveClientToolCalls, runCompletionWithClientTools } from './client-tools.js';
import { canUseSourceFunctionTools, omitsRegisteredTools, validateSourceFunctionTools, type SourceFunctionTools } from './source-function-tools.js';
import { ApiError, getUserKey } from './contract.js';
import { buildPrompt, countSourceTokens, runNativeText } from './prompt.js';
import type { BuiltPrompt } from './prompt.js';
import { applyProviderStoppingStrings } from './prompt-settings.js';
import { persistMacroEffects } from './macros.js';
import type { GenerationInput } from './generation-input.js';
import { collectNativeHelperExtensionPrompts, finishNativeHelperPromptGeneration } from './tavern-helper-generation.js';
import { registerProviderSettingsReady, runSessionCompletion } from './provider.js';
import { prepareProviderMacros } from './provider-custom-macros.js';
import { readHelperMacroConversation } from './tavern-helper-context.js';
import { validateSourceQuietMessages } from './source-quiet-messages.js';
import { extractSourceQuietReasoning, sourceCompletionJson } from './source-response.js';
import { readTranscriptSnapshot } from './chat-snapshot.js';
import type { WorldInfoListeners, WorldInfoMacroChanges } from './world-info-runtime/loaded-callback.js';
import { resolveSourceQuietFilePrefixes } from './tavern-helper-files.js';
import { sourceStreamEvents } from './source-stream-events.js';
import type { SourceOrdinaryTranscriptPublication, SourceStreamCallback, SourceStreamResult } from './source-stream-types.js';
import { attachGeneratedImages, assertGeneratedImagePublication, persistGeneratedImages } from './provider-google-images.js';
import { textProviderModel } from './provider-text-settings.js';
import { createSourceTextPromptCombiner, type SourceTextPromptPacket } from './source-text-prompt.js';
import {
    applyHeadlessHooks,
    applyHeadlessOutputHooks,
    emitHeadlessEvent,
    mergeEffects,
    persistPluginSettings,
} from './plugin-runtime.js';
import {
    createCharacterMessage,
    createUserMessage,
    readCharacter,
    listCharactersSync,
    readCharacterSync,
    readChat,
    readSettings,
    resolveChatPath,
    writeChat,
} from './session.js';

export type HelperStreamCallbacks = {
    prepare(cleanup: (text: string, final: boolean) => Promise<string>): void;
    drain(): Promise<void>;
    finish(text: string, reasoning: string): Promise<void>;
};

/** Trusted source adapters retain ownership of callbacks and final publication. */
export type SourceGroupTurn = {
    file: string;
    chat: Record<string, any>[];
    character: { name: string; data: Record<string, any> };
    groupContext: Record<string, any>;
    avatar: string;
    generationId: number;
    replacesGroupBatch?: true;
    /** HTTP group regeneration must retain the prior batch until a replacement reply exists. */
    deferReplacement?: boolean;
    onResult(snapshot: Record<string, any>, committed: boolean): void;
};

export type SourceGenerationHooks = {
    sourceLifecycleStarted?: boolean;
    /** Trusted live transient source marks, never accepted from generation JSON. */
    readSourceIgnoredMessages?: () => number[];
    sourceOrdinary?: { input: string; files?: Array<{ url: string; size: number; name: string; created: number }>; quietImage?: unknown; recursive?: boolean; depth?: number; eventOptions?: Record<string, unknown> };
    sourceFunctionTools?: (depth: number) => Promise<unknown>;
    onSourceToolBatch?: (batch: unknown, catalog: Record<string, any>[]) => Promise<void>;
    onSourceToolRound?: (depth: number) => Promise<void>;
    sourceToolLiveTranscript?: boolean;
    sourceJsonSchema?: { returnInvalid?: boolean };
    sourceGroupTurn?: SourceGroupTurn;
    /** Private /ask prompt speaker. The selected character still owns the chat and journal. */
    sourceSpeaker?: ReturnType<typeof readCharacterSync>;
    emitSourceEvent?: (event: string, args: unknown[]) => Promise<void>;
    onHelperInputPrepared?: () => Promise<void>;
    onSourceControls?: () => Promise<void>;
    onSourceResult?: (text: string, type: 'normal' | 'regenerate' | 'continue' | 'swipe' | 'impersonate', reasoning?: string, swipeStream?: boolean, streamFinal?: true) => Promise<string | { text: string; reasoning: string }>;
    onSourceStream?: (payload: SourceStreamCallback) => Promise<void | SourceStreamResult>;
    withTranscriptEffects?: (publish: () => SourceOrdinaryTranscriptPublication) => Promise<void>;
    /** Synchronous acknowledgement after an approved action saves local variables. */
    onLocalVariablesSaved?: () => void;
    onImpersonateInput?: (text: string) => Promise<void>;
};
/** Apply native substitutions and awaited prompt listeners before final provider settings. */
export async function prepareNativeHelperPrompt(session: HeadlessSession, built: BuiltPrompt, stopped: () => boolean, emit?: SourceGenerationHooks['emitSourceEvent'], dryRun = false): Promise<void> {
    if (typeof built.prompt === 'string') {
        if (built.sourceTextPrompts) {
            const combine = async (packet: SourceTextPromptPacket) => {
                const data = packet.data;
                const flatten = createSourceTextPromptCombiner(packet);
                if (emit) await emit('generate_before_combine_prompts', [data]);
                else await emitTavernHelperNativeEvent(session, 'generate_before_combine_prompts', data);
                if (stopped()) return '';
                const value = data.combinedPrompt || flatten();
                if (typeof value !== 'string' || Buffer.byteLength(value) > 32 * 1024 * 1024) throw new ApiError(422, 'validation', 'Combined text prompt must be bounded text.');
                return value;
            };
            const event = { prompt: await combine(built.sourceTextPrompts.positive), dryRun };
            if (stopped()) return;
            if (emit) await emit('generate_after_combine_prompts', [event]);
            else await emitTavernHelperNativeEvent(session, 'generate_after_combine_prompts', event);
            if (stopped()) return;
            if (typeof event.prompt !== 'string' || Buffer.byteLength(event.prompt) > 32 * 1024 * 1024) throw new ApiError(422, 'validation', 'Combined text prompt must be bounded text.');
            built.prompt = event.prompt;
            if (built.sourceTextPrompts.negative) {
                built.providerRequest.negative_prompt = await combine(built.sourceTextPrompts.negative);
                if (stopped()) return;
            }
        }
        const original = typeof built.providerRequest.input === 'string' ? built.providerRequest.input : undefined;
        const previous = built.providerRequest.prompt ?? built.sourceTextOriginalPrompt ?? '';
        built.prompt = applyTavernHelperMacros(session, built.prompt, {});
        if (original !== undefined) {
            if (!original.endsWith(previous)) throw new ApiError(409, 'conflict', 'The admitted text prompt changed before source preparation.');
            built.providerRequest.input = original.slice(0, original.length - previous.length) + built.prompt;
        } else built.providerRequest.prompt = built.prompt;
    } else {
        for (const message of built.messages) {
            const role = message.role === 'user' || message.role === 'assistant' || message.role === 'system' ? message.role : undefined;
            if (typeof message.content === 'string') message.content = applyTavernHelperMacros(session, message.content, { role });
            else if (Array.isArray(message.content)) {
                for (const part of message.content) {
                    if (part && typeof part === 'object' && part.type === 'text' && typeof part.text === 'string') part.text = applyTavernHelperMacros(session, part.text, { role });
                }
            }
        }
        const sourceMessages = emit ? JSON.parse(JSON.stringify(built.messages)) : built.messages;
        const admittedTools = emit && sourceMessages.some((message: Record<string, unknown>) => message.role === 'tool' || Object.hasOwn(message, 'tool_calls') || Object.hasOwn(message, 'function_call')) ? JSON.stringify(sourceMessages) : undefined;
        const eventData = { chat: emit && !admittedTools ? validateSourceQuietMessages(sourceMessages) : sourceMessages, dryRun };
        stagePromptMessages(built, eventData);
        if (emit) await emit('chat_completion_prompt_ready', [eventData]);
        else await emitTavernHelperNativeEvent(session, 'chat_completion_prompt_ready', eventData);
        if (stopped()) return;
        if (admittedTools && JSON.stringify(eventData.chat) !== admittedTools) throw new ApiError(400, 'validation', 'Prompt callbacks cannot replace an admitted tool conversation.');
        built.messages = eventData.chat;
        built.providerRequest.messages = built.messages;
    }
}

/**
 * Runs a generation asynchronously and updates its event journal.
 *
 * The chat file is written ONCE, atomically, at successful completion. The
 * in-memory chat used for prompt assembly includes the new user message, but a
 * failure or cancellation must never leave an unanswered user row on disk.
 * Concurrent generations for the same chat are serialized with withChatLock.
 *
 * @param {import('express').Request} sourceRequest Authenticated source request
 * @param {import('./session.js').HeadlessSession} session Headless session
 * @param {import('./generation-store.js').GenerationRecord} record Generation record
 * @param {object} input Generation input
 * @param {string} input.characterId Character identifier
 * @param {string} input.chatId Chat identifier
 * @param {string} input.type Generation type
 * @param {string} input.input User input or quiet prompt
 * @param {Record<string, any>} input.overrides Per-request provider overrides
 * @returns {Promise<string | undefined>} Ephemeral Helper completion text; its streamed Promise/journal retain raw provider text.
 */
export async function runGeneration(sourceRequest: Request, session: HeadlessSession, record: GenerationRecord, input: Omit<GenerationInput, 'type'> & { type: GenerationInput['type'] | 'swipe' | 'impersonate' } & SourceGenerationHooks & { expectedTranscriptRevision?: string; groupId?: string; transient?: boolean; helperGroupPreset?: boolean; helperImage?: string | readonly string[]; helperClientToolExecution?: boolean; helperClientToolChoice?: string | { type: 'function'; function: { name: string } }; helperClientToolMetadata?: Record<string, { displayName: string; stealth: boolean }>; onClientToolBatch?: (batch: unknown) => Promise<void>; helperEphemeralStoppingStrings?: readonly string[]; sourceQuietPrompt?: string; sourceSkipWIAN?: boolean; assertActive?: () => void; onPrepared?: () => Promise<void>; onSettingsReady?: (settings: Record<string, unknown>) => Promise<void>; helperStream?: HelperStreamCallbacks; worldInfoListeners?: WorldInfoListeners; withMacroEffects?: (publish: () => void, metadata?: Record<string, unknown>, expectedGlobals?: unknown) => Promise<void> }) {
    const sourceGroupTurn = input.sourceGroupTurn;
    let deferReplacement = sourceGroupTurn?.deferReplacement === true;
    // Recursive source rounds retain one admission, chat lock and provider connection.
    input = { ...input, ...(input.sourceOrdinary ? { sourceOrdinary: { ...input.sourceOrdinary } } : {}) };
    let nextSourceToolRound = false;
    if (!sourceGroupTurn && !beginGeneration(record)) return;
    const startedAt = Date.now();
    const schemaSource = session.settings.oai_settings?.chat_completion_source ?? 'openai';
    const sourceShowThoughts = Boolean(session.settings.oai_settings?.show_thoughts);
    const schemaPowerUser = input.sourceJsonSchema && schemaSource === 'perplexity' ? {
        trim_spaces: session.settings.power_user?.trim_spaces,
        reasoning: { ...session.settings.power_user?.reasoning },
    } : undefined;
    const effects = { events: [], settingsPatch: {}, extensionPrompts: [], quietPrompts: [], warnings: [] };
    let releaseMacroVariables: (() => void) | undefined;
    const stopped = () => {
        if (shouldStopGeneration(record)) return true;
        try { input.assertActive?.(); } catch { cancel(record); }
        return shouldStopGeneration(record);
    };
    const emitSource = (event: string, ...args: unknown[]) => input.emitSourceEvent ? input.emitSourceEvent(event, args) : emitTavernHelperNativeEvent(session, event, ...args);
    console.info('[api-v1] generation_started', JSON.stringify({
        requestId: record.requestId,
        userKey: getUserKey(session.handle),
        type: input.type,
    }));
    try {
        assertClientToolsProfile(session, input, input.helperClientToolExecution === true);
        if (stopped()) return;
        if (!input.sourceLifecycleStarted) await emitSource('generation_started', input.type, {}, false);
        if (stopped()) return;
        mergeEffects(effects, await emitHeadlessEvent(session, 'generation_started', { type: input.type, requestId: record.requestId }));
        if (stopped()) return;
        stage(record, 'loading');
        const groupConversation = !sourceGroupTurn && input.groupId ? readHelperMacroConversation(session, { groupId: input.groupId, chatId: input.chatId }) : undefined;
        const character = sourceGroupTurn?.character ?? input.sourceSpeaker ?? (groupConversation ? { name: '', data: groupConversation.character } : await readCharacter(session, input.characterId));
        if (stopped()) return;
        const chatPath = sourceGroupTurn?.file ?? groupConversation?.file ?? resolveChatPath(session, input.characterId, input.chatId);
        // The transcript belongs to the group, but World Info binds extra books by avatar stem.
        const nativeOptions = {
            characterId: groupConversation ? '' : input.sourceSpeaker?.id ?? input.characterId,
            chatId: input.chatId, nativeContext: input.nativeContext,
            ...(sourceGroupTurn ? { groupContext: sourceGroupTurn.groupContext } : groupConversation ? { groupContext: groupConversation.options.groupContext } : {}),
        };
        // JSR uses Array.at(undefined) for depth/creator notes, but indexed
        // getCharacterCardFields for the remaining fields. Do not draft a speaker.
        const firstGlobalCard = groupConversation && input.helperGroupPreset ? listCharactersSync(session)[0] : undefined;
        const helperGroupCharacter = groupConversation && input.helperGroupPreset ? firstGlobalCard ? readCharacterSync(session, firstGlobalCard.id).data : {} : undefined;

        const work = async () => {
            if (stopped()) return;
            const guarded = input.expectedTranscriptRevision ? readTranscriptSnapshot(input.groupId || sourceGroupTurn ? session.directories.groupChats : session.directories.chats, chatPath, Boolean(input.groupId || sourceGroupTurn), true) : undefined;
            if (guarded && guarded.revision !== input.expectedTranscriptRevision) throw new ApiError(409, 'conflict', 'The prepared send transcript changed before generation acquired its chat lock. No provider request was sent.');
            let chat: ChatMessage[] = guarded ? [...(guarded.header ? [guarded.header] : [{ chat_metadata: guarded.chatMetadata }]), ...guarded.messages] : sourceGroupTurn?.chat ?? groupConversation?.chat ?? readChat(chatPath);
            const ordinaryPublicationFrom = Math.max(0, chat.length - 2);
            const newChat = !chat.length && !sourceGroupTurn && !input.groupId && !fs.lstatSync(chatPath, { throwIfNoEntry: false });
            if (chat.length === 0 && !sourceGroupTurn) {
                chat = [{ chat_metadata: {} }, createCharacterMessage(character.name, character.data.first_mes ?? '')];
            }
            if (input.withMacroEffects || input.sourceFunctionTools || input.helperClientToolExecution) releaseMacroVariables = registerGenerationMacroVariables(record, variables => {
                chat[0].chat_metadata ??= {};
                chat[0].chat_metadata.variables = variables;
                input.onLocalVariablesSaved?.();
            });
            const publishEffects = (macroEffects: any) => {
                if (input.withMacroEffects && (macroEffects?.localDirty || macroEffects?.globalDirty)) {
                    return input.withMacroEffects(() => { if (!stopped()) persistMacroEffects(session, chatPath, chat, macroEffects); }, macroEffects.localDirty ? macroEffects.metadata : undefined, macroEffects.globalDirty ? macroEffects.globals : undefined);
                }
                persistMacroEffects(session, chatPath, chat, macroEffects);
            };
            await input.onSourceControls?.();
            if (stopped()) return;

            // Keep saved rows intact until success. Source swipe filters only
            // prompt history; native swipe removes its assistant target here.
            // Source regenerate removes only a non-user tail unless recursive.
            // Source continue retains its target's role, including user/system.
            let previousReply: ChatMessage | null = null;
            if (input.type === 'continue' || input.type === 'swipe' || (input.type === 'regenerate' && !input.sourceOrdinary?.recursive)) {
                const last = chat.at(-1);
                if (chat.length <= 1 || !last || (!input.sourceOrdinary && (last.is_user || last.is_system)) || typeof last.mes !== 'string') {
                    throw new ApiError(409, 'conflict', 'The last message must be an assistant reply.');
                }
                if (input.type === 'swipe' && !input.sourceOrdinary || input.type === 'regenerate' && (!input.sourceOrdinary || !last.is_user)) previousReply = chat.pop() ?? null;
            }
            const stageUserInput = !input.transient && (Boolean(input.input) || Boolean(input.sourceOrdinary?.files?.length)) && (input.type === 'normal' || Boolean(input.sourceOrdinary && input.type === 'continue'));
            if (stageUserInput) {
                chat.push(createUserMessage(session, input.input));
                if (input.sourceOrdinary?.files?.length) chat.at(-1)!.extra = { ...chat.at(-1)!.extra, files: input.sourceOrdinary.files };
            }
            const stagedUserIndex = stageUserInput ? chat.length - 1 : undefined;

            stage(record, 'prompt');
            const macroChat = previousReply && input.type === 'swipe' ? [...chat, previousReply]
                : previousReply && !input.sourceLifecycleStarted ? [...chat, { ...previousReply, swipe_id: previousReply.swipes?.length ?? 1 }] : chat;
            const helperPrompts = await collectNativeHelperExtensionPrompts(session, input, record.controller.signal, newChat);
            if (stopped()) return;
            const assertWorldInfoActive = () => {
                if (stopped()) throw new ApiError(409, 'conflict', 'Generation stopped during World Info listeners.');
            };
            const worldInfoListeners = input.worldInfoListeners ?? captureTavernHelperWorldInfoListeners(session, assertWorldInfoActive);
            const guardWorldInfoListener = <Args extends unknown[], Result>(listener: ((...args: Args) => Promise<Result>) | undefined) => listener && (async (...args: Args) => {
                assertWorldInfoActive();
                const result = await listener(...args);
                assertWorldInfoActive();
                return result;
            });
            const onHelperInputPrepared = input.onHelperInputPrepared && (async (): Promise<WorldInfoMacroChanges | void> => {
                assertWorldInfoActive();
                if (input.withMacroEffects) return captureGenerationMacroVariables(record, input.onHelperInputPrepared!);
                // Native global variable APIs are permitted during preparation;
                // chat writes retain their existing active-generation fence.
                const before = readSettings(session.directories).extension_settings?.variables?.global ?? {};
                await input.onHelperInputPrepared!();
                assertWorldInfoActive();
                const after = readSettings(session.directories).extension_settings?.variables?.global ?? {};
                const global = new Map<string, unknown[]>();
                for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
                    if (Object.hasOwn(before, key) !== Object.hasOwn(after, key) || !isDeepStrictEqual(before[key], after[key])) global.set(key, Object.hasOwn(after, key) ? [after[key]] : []);
                }
                if (global.size) return { global, globalsBaseline: after, globalsOriginalDigest: crypto.createHash('sha256').update(JSON.stringify(before)).digest('hex') };
            });
            let built = await buildPrompt(session, character.data, chat, {
                type: input.type, input: input.input, overrides: { ...chatSampling(chat), ...(input.overrides ?? {}) },
                ...nativeOptions, extensionPrompts: { ...helperPrompts, ...input.extensionPrompts },
                rawPrompt: input.rawPrompt,
                readSourceIgnoredMessages: input.readSourceIgnoredMessages ?? captureTavernHelperIgnoredMessages(session, input.groupId ? { groupId: input.groupId, chatId: input.chatId } : input),
                promptOverrides: input.promptOverrides,
                helperGroupCharacter,
                helperImage: input.helperImage,
                sourceQuietPrompt: input.sourceQuietPrompt,
                sourceSkipWIAN: input.sourceSkipWIAN,
                sourceOrdinary: input.sourceOrdinary ? { ...input.sourceOrdinary, filePrefixes: resolveSourceQuietFilePrefixes(session, chat, input.type === 'swipe') } : undefined,
                sourceUserAvatar: input.sourceOrdinary && typeof session.settings.user_avatar === 'string' && Object.hasOwn(session.settings.power_user?.personas ?? {}, session.settings.user_avatar)
                    ? `/thumbnail?type=persona&file=${encodeURIComponent(session.settings.user_avatar)}` : undefined,
                onSourceUserInputTokens: input.sourceOrdinary && stageUserInput ? async (text: string, signal: AbortSignal) => {
                    assertWorldInfoActive();
                    const count = await countSourceTokens(session, { text, padding: 0 }, signal);
                    assertWorldInfoActive();
                    return count;
                } : undefined,
                maxChatHistory: input.maxChatHistory,
                macroChat,
                stageUserInput,
                temporaryUserInput: input.type === 'normal' && input.transient === true,
                onHelperInputPrepared,
                onWorldInfoEntriesLoaded: guardWorldInfoListener(worldInfoListeners?.onWorldInfoEntriesLoaded),
                onWorldInfoScanDone: guardWorldInfoListener(worldInfoListeners?.onWorldInfoScanDone),
                onWorldInfoActivated: guardWorldInfoListener(worldInfoListeners?.onWorldInfoActivated),
                onWorldInfoExternalReset: guardWorldInfoListener(worldInfoListeners?.onWorldInfoExternalReset),
                publishWorldInfoMacroEffects: async (effects: Parameters<typeof persistMacroEffects>[3]) => { assertWorldInfoActive(); await publishEffects(effects); assertWorldInfoActive(); },
                worldInfoSignal: record.controller.signal,
            });
            if (stopped()) return;
            if (built.stagedMessage !== undefined) {
                if (!chat.at(-1)) throw new ApiError(500, 'internal', 'Staged message is missing from the prepared chat.');
                chat[chat.length - 1] = built.stagedMessage;
            }
            // Upstream variable macros run during preparation. Publish their
            // metadata effects before the first awaited hook/provider dispatch,
            // preserving the saved transcript until successful completion.
            const preparedEffects = publishEffects(built.macroEffects);
            if (preparedEffects) await preparedEffects;
            if (stopped()) return;
            const hooked = await applyHeadlessHooks(session, built, {
                ...(input.groupId ? { groupId: input.groupId } : { characterId: input.characterId }),
                chatId: input.chatId,
                characterName: character.name,
                chat,
                chatMetadata: chat[0]?.chat_metadata ?? {},
                generation: { requestId: record.requestId, type: input.type, phase: 'prompt' },
            });
            if (stopped()) return;
            built = hooked.prompt;
            mergeEffects(effects, hooked.effects);
            recordPluginEvents(record, effects.events);
            await prepareNativeHelperPrompt(session, built, stopped, input.emitSourceEvent);
            if (stopped()) return;
            if (input.emitSourceEvent) {
                const textCompletion = session.settings.main_api !== 'openai';
                const data = textCompletion ? built.providerRequest : { prompt: built.messages };
                const admittedTools = built.messages.some(message => message.role === 'tool' || Object.hasOwn(message, 'tool_calls') || Object.hasOwn(message, 'function_call')) ? JSON.stringify(built.messages) : undefined;
                await emitSource('generate_after_data', data, false);
                if (stopped()) return;
                if (!textCompletion) {
                    if (admittedTools && JSON.stringify(data.prompt) !== admittedTools) throw new ApiError(400, 'validation', 'Prompt callbacks cannot replace an admitted tool conversation.');
                    built.messages = input.sourceOrdinary && !admittedTools ? validateSourceQuietMessages(data.prompt) : data.prompt;
                    built.providerRequest.messages = built.messages;
                }
            }

            if (input.transient) {
                built.providerRequest.include_reasoning = true;
                const stops: any = await runNativeText(session, character.data, chat, { ...nativeOptions, mode: 'helperStops', ephemeralStoppingStrings: input.helperEphemeralStoppingStrings, type: input.type });
                if (stopped()) return;
                const published = publishEffects(stops.macroEffects);
                if (published) await published;
                if (stopped()) return;
                applyProviderStoppingStrings(built.providerRequest, stops.stoppingStrings);
                built.warnings.macroWarnings = [...(built.warnings.macroWarnings ?? []), ...stops.warnings.macroWarnings];
            }

            await input.onPrepared?.();
            let sourceTools: SourceFunctionTools | undefined;
            const depth = input.sourceOrdinary?.depth ?? 0;
            if (input.sourceOrdinary && input.sourceFunctionTools && canUseSourceFunctionTools(session, input.type, depth)) {
                sourceTools = validateSourceFunctionTools(await input.sourceFunctionTools(depth));
                if (stopped()) return;
                // Start per-call usage tracking before the first tool-capable dispatch.
                if (sourceTools.tools.length && omitsRegisteredTools(session)) sourceTools = undefined;
                else if (sourceTools.tools.length) record.clientTools = true;
            }
            if (stopped()) return;

            stage(record, 'budget');
            if (stopped()) return;
            const helperStream = input.transient && input.stream ? input.helperStream : undefined;
            helperStream?.prepare(async (text, final) => {
                if (stopped()) throw new ApiError(409, 'conflict', 'Helper streaming stopped before local cleanup.');
                const cleaned: any = await runNativeText(session, character.data, chat, { ...nativeOptions, mode: 'helperOutput', text, ephemeralStoppingStrings: input.helperEphemeralStoppingStrings, displayIncompleteSentences: !final, reasoningPrefix: built.helperReasoningPrefix ?? '', type: input.type });
                if (stopped()) throw new ApiError(409, 'conflict', 'Helper streaming stopped during local cleanup.');
                const published = publishEffects(cleaned.macroEffects);
                if (published) await published;
                if (stopped()) throw new ApiError(409, 'conflict', 'Helper streaming stopped while publishing local cleanup.');
                return cleaned.text;
            });
            stage(record, 'provider');
            if (session.settings.main_api === 'openai') built.providerRequest.assistant_prefill = await prepareProviderMacros(session, character.data, chat, { ...nativeOptions, type: input.type, input: input.input }, publishEffects, stopped);
            if (stopped()) return;
            let result: any;
            let liveSourceStream = false;
            let sourceStreamTarget: Record<string, any> | undefined;
            const releaseSettingsReady = registerProviderSettingsReady(record, async settings => {
                if (input.onSettingsReady) await input.onSettingsReady(settings);
                else if (session.settings.main_api === 'openai') await emitTavernHelperNativeEvent(session, 'chat_completion_settings_ready', settings);
                if (stopped()) return;
                if (input.type === 'impersonate' && settings.stream === true) {
                    await input.onImpersonateInput!('');
                    if (stopped()) return;
                }
                if (input.sourceOrdinary && input.type !== 'impersonate' && !input.transient && settings.stream === true && input.onSourceStream) {
                    const createdAt = Date.now();
                    // Source indices omit the JSONL header. The last staged row
                    // and saveReply's new/changed target are the only mutable suffix.
                    const from = Math.max(0, chat.length - 2);
                    // Staged rows may contain optional undefined fields; browser
                    // messages use the same JSON representation as JSONL storage.
                    const messages: Record<string, any>[] = JSON.parse(JSON.stringify(chat.slice(from + 1)));
                    const last = messages.at(-1);
                    if (last) {
                        last.extra ??= {};
                        if (!last.extra.reasoning) last.extra.reasoning = '';
                    }
                    const now = new Date().toISOString();
                    const defaults = { api: session.settings.main_api === 'openai' ? settings.chat_completion_source ?? session.settings.oai_settings?.chat_completion_source ?? 'openai' : session.settings.main_api, model: String(settings.model ?? built.providerRequest.model ?? textProviderModel(session.settings)), reasoning: '', reasoning_duration: null, reasoning_signature: null };
                    const metadata = { title: '', gen_started: new Date(startedAt).toISOString(), gen_finished: now, send_date: now };
                    if (input.type === 'continue') {
                        Object.assign(last!, metadata, { mes: `${built.sourceOrdinaryContinuationPrefix ?? ''}...`, extra: { ...last!.extra, ...defaults } });
                    } else if (input.type === 'swipe' && last && !last.is_user && last.swipe_id !== undefined) {
                        last.swipes.push(null);
                        // Source direct Generate reserves a swipe slot but only
                        // resets metadata if that newly reserved slot is selected.
                        if (last.swipe_id === last.swipes.length - 1) Object.assign(last, metadata, { extra: { ...last.extra, ...defaults } });
                        last.mes = '...';
                    } else {
                        messages.push({ ...createCharacterMessage(character.name, '...'), ...metadata, extra: { ...defaults } });
                    }
                    sourceStreamTarget = messages.at(-1)!;
                    sourceStreamTarget.swipe_info ??= [];
                    if (sourceStreamTarget.swipe_id === undefined) {
                        sourceStreamTarget.swipe_id = 0;
                        sourceStreamTarget.swipes = [sourceStreamTarget.mes];
                    }
                    sourceStreamTarget.swipes[sourceStreamTarget.swipe_id] = sourceStreamTarget.mes;
                    while (sourceStreamTarget.swipe_info.length < sourceStreamTarget.swipe_id) sourceStreamTarget.swipe_info.push(null);
                    const swipeInfo: Record<string, any> = { extra: { ...sourceStreamTarget.extra } };
                    for (const key of ['send_date', 'gen_started', 'gen_finished']) if (sourceStreamTarget[key] !== undefined) swipeInfo[key] = sourceStreamTarget[key];
                    sourceStreamTarget.swipe_info[sourceStreamTarget.swipe_id] = swipeInfo;
                    await input.onSourceStream({ phase: 'start', type: input.type as 'normal' | 'regenerate' | 'continue' | 'swipe', from, messages,
                        timeStarted: startedAt, createdAt, continuationPrefix: built.sourceOrdinaryContinuationPrefix ?? '', promptReasoning: { ...built.sourcePromptReasoning } });
                    if (stopped()) return;
                    liveSourceStream = true;
                }
            }, input.helperImage || input.sourceOrdinary ? validateSourceQuietMessages : undefined);
            const sourceStream = input.sourceOrdinary && !input.transient && built.providerRequest.stream === true
                ? sourceStreamEvents(record, async (text, packet) => {
                    if (stopped()) return;
                    if (input.type === 'impersonate') {
                        await emitSource('stream_token_received', text);
                        if (stopped()) return;
                        const cleaned = await input.onSourceResult!(text, 'impersonate', undefined, true) as string;
                        if (stopped()) return;
                        let balanced = cleaned;
                        for (const marker of ['*', '"', '```', '~~~']) {
                            let count = 0, offset = 0;
                            while ((offset = balanced.indexOf(marker, offset)) !== -1) { count++; offset += marker.length; }
                            if (count % 2) balanced = balanced.trimEnd() + (marker.length > 1 ? '\n' : '') + marker;
                        }
                        await input.onImpersonateInput!(balanced);
                        if (stopped()) return;
                    } else if (liveSourceStream) await input.onSourceStream!(packet);
                    else await emitSource('stream_token_received', text);
                    stopped();
                }) : undefined;
            try {
                const providerRequest = input.helperClientToolExecution ? { ...built.providerRequest, tool_choice: input.helperClientToolChoice ?? 'auto' } : built.providerRequest;
                result = sourceTools
                    ? { ...await runSessionCompletion(sourceRequest, providerRequest, record, session, sourceTools.tools), toolRows: [] }
                    : await runCompletionWithClientTools(sourceRequest, providerRequest, record, session, input.tools ?? [], input.helperClientToolMetadata, input.onClientToolBatch);
            } finally {
                releaseSettingsReady();
                await sourceStream?.drain();
                // Cleanup jobs and callbacks must settle before releasing the chat lock,
                // including when the provider terminates with a partial/unknown result.
                await helperStream?.drain();
            }
            if (stopped()) return;
            setUsage(record, result.usage);
            // Source nonstream schema output returns before cleanup, reasoning
            // formatting, output hooks and durable reply publication.
            if (input.sourceJsonSchema && built.providerRequest.stream === false) {
                if (!result.response) throw new ApiError(502, 'unknown', 'The provider did not return a complete source ordinary response envelope. No request was replayed.');
                const text = sourceCompletionJson(result.response, schemaSource, result.text, input.sourceJsonSchema.returnInvalid ?? false, schemaPowerUser);
                setFinalText(record, text);
                const receipt = {
                    ...(sourceGroupTurn ? { groupId: input.groupId } : { characterId: input.characterId }),
                    chatId: input.chatId,
                    messageIndex: null,
                    text,
                    reasoning: record.reasoning,
                    sourceRawResult: text,
                    warnings: built.warnings,
                    pluginEffects: summarizeEffects(effects),
                };
                if (sourceGroupTurn) sourceGroupTurn.onResult(receipt, false);
                else complete(record, receipt, { committed: false });
                return text;
            }
            let sourceOrdinaryResult: { text: string; messageChunk: string; fromStream?: true } | undefined;
            let sourceProcessedReasoning: string | undefined;
            let sourceProcessedText: string | undefined;
            let sourceSwipes: string[] | undefined;
            let sourceStreamResult: SourceStreamResult | undefined;
            // HTTP tool turns retain native output processing; a source realm
            // supplies its own cleanup callback only for its browser-owned path.
            if (input.sourceOrdinary && input.onSourceResult && !input.transient) {
                const sourceType = input.type as 'normal' | 'regenerate' | 'continue' | 'swipe' | 'impersonate';
                const streamed = built.providerRequest.stream === true;
                if (!streamed && !result.response) throw new ApiError(502, 'unknown', 'Source ordinary generation did not retain a complete one-shot response. Inspect its journal; do not replay it.');
                const streamedChunk = streamed ? await input.onSourceResult!(result.text, sourceType) as string : undefined;
                if (stopped()) return;
                if (!liveSourceStream && input.type !== 'continue' && result.additionalTexts?.length) {
                    sourceSwipes = [];
                    let bytes = 0;
                    for (const raw of result.additionalTexts) {
                        const text = await input.onSourceResult!(raw, sourceType, undefined, streamed) as string;
                        if (stopped()) return;
                        bytes += Buffer.byteLength(text);
                        if (bytes > 8_388_608) throw new ApiError(502, 'unknown', 'Source alternate cleanup exceeded its aggregate output limit. Inspect the retained choices; do not replay it.');
                        sourceSwipes.push(text);
                    }
                }
                const messageChunk = streamedChunk ?? await input.onSourceResult!(result.text, sourceType) as string;
                if (stopped()) return;
                const fullText = `${built.sourceOrdinaryContinuationPrefix ?? ''}${result.text}`;
                let finalText: string;
                if (liveSourceStream) {
                    const final = await input.onSourceStream!({ phase: 'finish', text: result.text, swipes: result.additionalTexts ?? [], ...(record.reasoningSignature ? { reasoningSignature: record.reasoningSignature } : {}), ...(sourceTools?.tools.length && result.toolCalls?.length ? { intermediate: true } : {}) });
                    if (stopped()) return;
                    if (!final) throw new ApiError(502, 'unknown', 'Source streaming finished without its processed result. Inspect the retained raw generation; no request was replayed.');
                    sourceStreamResult = final;
                    finalText = final.text;
                    sourceProcessedReasoning = final.reasoning;
                } else if (streamed) {
                    finalText = await input.onSourceResult!(fullText, sourceType, undefined, undefined, true) as string;
                } else {
                    const reasoning = session.settings.main_api === 'openai' ? extractSourceQuietReasoning(result.response!, schemaSource, sourceShowThoughts) : '';
                    const final = await input.onSourceResult!(fullText, sourceType, reasoning) as { text: string; reasoning: string };
                    finalText = final.text;
                    sourceProcessedReasoning = final.reasoning;
                }
                if (stopped()) return;
                sourceProcessedText = finalText;
                sourceOrdinaryResult = { text: streamed ? fullText : finalText, messageChunk, ...(streamed ? { fromStream: true as const } : {}) };
            }
            await helperStream?.finish(result.text, result.reasoning);
            if (stopped()) return;

            let formatted: any;
            try {
                // A live source processor already owns final cleanup, reasoning
                // parsing and alternate-swipe formatting. Never regex them twice.
                formatted = sourceStreamResult
                    ? { text: sourceStreamResult.text, reasoning: sourceStreamResult.reasoning, swipes: sourceStreamResult.swipes, warnings: { regexWarnings: [], macroWarnings: [] } }
                    : input.transient
                    ? input.stream
                        ? await runNativeText(session, character.data, chat, { ...nativeOptions, mode: 'helperOutput', text: result.text, ephemeralStoppingStrings: input.helperEphemeralStoppingStrings, displayIncompleteSentences: false, reasoningPrefix: built.helperReasoningPrefix ?? '', type: input.type })
                        : { text: result.text, warnings: { regexWarnings: [], macroWarnings: [] } }
                    : await runNativeText(session, character.data, chat, { ...nativeOptions, mode: 'output', text: result.text, reasoning: result.reasoning, sourceProcessedText, sourceProcessedReasoning, sourceSwipes, type: input.type });
            } catch {
                throw new ApiError(500, 'unknown', 'The provider completed but local regex formatting failed. The request may have been billed; inspect the retained raw generation before sending again.');
            }
            if (stopped()) return;
            let output = formatted.text;
            const reasoning = input.transient ? result.reasoning : formatted.reasoning;
            if (!sourceStreamResult && reasoning !== result.reasoning) record.reasoningSignature = null;
            built.warnings.regexWarnings = [...(built.warnings.regexWarnings ?? []), ...formatted.warnings.regexWarnings];
            built.warnings.macroWarnings = [...(built.warnings.macroWarnings ?? []), ...formatted.warnings.macroWarnings];
            const outputHooks = await applyHeadlessOutputHooks(session, output, {
                ...(input.groupId ? { groupId: input.groupId } : { characterId: input.characterId }),
                chatId: input.chatId,
                generation: { requestId: record.requestId, type: input.type, phase: 'afterGeneration' },
            });
            if (stopped()) return;
            output = outputHooks.text;
            mergeEffects(effects, outputHooks.effects);
            setFinalText(record, output);
            // Validate the cleaned completion with the existing output limit, but
            // recover the raw, already-bounded provider result after a lost reply.
            if (input.transient && input.stream) record.text = result.text;
            setFinalReasoning(record, reasoning);
            mergeEffects(effects, await emitHeadlessEvent(session, 'generation_completed', { requestId: record.requestId, status: 'done' }));
            if (stopped()) return;
            recordPluginEvents(record, effects.events);
            try {
                const published = publishEffects(formatted.macroEffects);
                if (published) await published;
            } catch {
                throw new ApiError(500, 'unknown', 'The provider completed but output variable effects could not be confirmed. Inspect the retained generation before sending again; no request was replayed.');
            }
            // Final settings and transcript publication share the trusted source
            // boundary. The publisher decides review retirement synchronously.
            if (stopped()) return;
            const publishImpersonation = async () => {
                await input.onImpersonateInput!(output);
                if (stopped()) return;
                await emitSource('impersonate_ready', sourceOrdinaryResult?.text ?? output);
            };
            if (input.type === 'impersonate' && built.providerRequest.stream !== true) {
                await publishImpersonation();
                if (stopped()) return;
            }
            if (sourceTools?.tools.length && result.toolCalls?.length && input.sourceOrdinary) {
                // A group admission spans members. Never let a prior member's
                // reply or message index stand in for this tool-only response.
                const target = sourceGroupTurn ? { groupId: input.groupId, chatId: input.chatId, messageIndex: null as number | null } : undefined;
                const partial = async (save: () => void, phase: string) => {
                    const from = phase === 'reply' ? ordinaryPublicationFrom : Math.max(0, chat.length - 2);
                    let published = false;
                    const publish = (): SourceOrdinaryTranscriptPublication => {
                        if (published || stopped()) throw new ApiError(409, 'conflict', 'Source tool publication no longer owns its live turn.');
                        published = true;
                        record.snapshot = { ...(target ?? record.snapshot ?? {}), sourceToolRound: { depth, phase }, text: record.text, reasoning: record.reasoning };
                        persistGeneration(session.directories, record);
                        save();
                        if (target && phase === 'reply' && keepReply) {
                            // Later tool rows have their own publication cursor, not a member reply.
                            target.messageIndex = chat.length - 1;
                            record.snapshot.messageIndex = target.messageIndex;
                        }
                        record.committed = true;
                        persistGeneration(session.directories, record);
                        const saved = readTranscriptSnapshot(sourceGroupTurn ? session.directories.groupChats : session.directories.chats, chatPath, Boolean(sourceGroupTurn));
                        return { from, messages: saved.messages.slice(from), metadata: saved.chatMetadata, messageIndex: saved.messages.length - 1,
                            type: input.type as SourceOrdinaryTranscriptPublication['type'], fromStream: Boolean(sourceStreamResult) && phase === 'reply' && keepReply, intermediate: true };
                    };
                    if (input.withTranscriptEffects) await input.withTranscriptEffects(publish); else publish();
                    if (!published) throw new ApiError(500, 'internal', 'Source tool transcript publisher did not publish.');
                    if (stopped()) return;
                    if (!input.onSourceToolBatch) throw new ApiError(422, 'unsupported', 'Source function tools require their owned tool executor.');
                };
                const keepReply = input.type === 'swipe' || !['', '...'].includes(output) || Boolean(reasoning) || Boolean(result.generatedImages?.length);
                if (keepReply) deferReplacement = false;
                if (deferReplacement) {
                    record.snapshot = { ...target, sourceToolRound: { depth, phase: 'reply' }, text: record.text, reasoning: record.reasoning };
                    persistGeneration(session.directories, record);
                } else {
                    await partial(() => {
                        persistPluginSettings(session, effects.settingsPatch);
                        const generatedMedia = keepReply ? persistGeneratedImages(session, result.generatedImages, character.name, record.requestId, () => assertGeneratedImagePublication(stopped())) : [];
                        if (keepReply) commitMessages(chatPath, chat, character.name, output, reasoning, input.type, null, formatted.warnings.regexWarnings, {
                            api: session.settings.oai_settings?.chat_completion_source ?? 'openai', model: String(built.providerRequest.model ?? ''),
                            reasoningSignature: record.reasoningSignature, sourceOrdinary: true, sourceFullText: true,
                            sourceStreamResult, sourceStreamTarget, sourceStreamStartedAt: startedAt, sourceSwipes: formatted.swipes,
                            generatedMedia,
                            ...(sourceGroupTurn ? { groupAvatar: sourceGroupTurn.avatar, generationId: sourceGroupTurn.generationId } : {}),
                        });
                        else writeChat(chatPath, chat);
                    }, 'reply');
                }
                if (input.sourceToolLiveTranscript !== true) {
                    const snapshot = { ...record.snapshot, requiresReview: true, sourceOrdinaryUndefined: true };
                    if (sourceGroupTurn) sourceGroupTurn.onResult(snapshot, record.committed); else complete(record, snapshot, { committed: record.committed });
                    return;
                }
                if (stopped()) return;
                if (stageUserInput) {
                    await emitSource('message_sent', stagedUserIndex! - 1);
                    if (stopped()) return;
                    await emitSource('user_message_rendered', stagedUserIndex! - 1);
                    if (stopped()) return;
                }
                if (keepReply && !liveSourceStream) {
                    await emitSource('message_received', chat.length - 2, input.type);
                    if (stopped()) return;
                    await emitSource('character_message_rendered', chat.length - 2, input.type);
                    if (stopped()) return;
                }
                const calls = await resolveClientToolCalls(record, result, sourceTools.tools, sourceTools.metadata,
                    batch => input.onSourceToolBatch!(batch, sourceTools!.tools));
                if (stopped()) return;
                if (calls.stealth) {
                    const snapshot = { ...record.snapshot, sourceOrdinaryUndefined: true, text: record.text, reasoning: record.reasoning };
                    if (sourceGroupTurn) sourceGroupTurn.onResult(snapshot, record.committed); else complete(record, snapshot, { committed: record.committed });
                    return;
                }
                const appendTools = () => {
                    chat.push({ name: 'SillyTavern System', force_avatar: 'img/five.png', is_system: true, is_user: false,
                        mes: formatToolInvocationMessage(calls.invocations),
                        extra: { isSmallSys: true, tool_invocations: calls.invocations, api: session.settings.oai_settings?.chat_completion_source ?? 'openai', model: built.providerRequest.model } });
                    if (!deferReplacement) writeChat(chatPath, chat);
                };
                if (deferReplacement) appendTools();
                else await partial(appendTools, 'tools');
                if (stopped()) return;
                await emitSource('tool_calls_performed', calls.invocations);
                if (stopped()) return;
                await emitSource('tool_calls_rendered', calls.invocations);
                if (stopped()) return;
                nextSourceToolRound = true;
                return;
            }
            if (input.type === 'impersonate') {
                if (built.providerRequest.stream === true) {
                    await publishImpersonation();
                    if (stopped()) return;
                }
                await emitSource('generation_ended', chat.length - 1);
                if (stopped()) return;
                persistPluginSettings(session, effects.settingsPatch);
                const snapshot = {
                    ...(sourceGroupTurn ? { groupId: input.groupId } : { characterId: input.characterId }),
                    chatId: input.chatId, messageIndex: null, text: record.text, reasoning,
                    sourceOrdinaryResult, warnings: built.warnings, pluginEffects: summarizeEffects(effects),
                };
                if (sourceGroupTurn) sourceGroupTurn.onResult(snapshot, false);
                else complete(record, snapshot, { committed: false });
            } else if (input.type === 'quiet' || input.transient) {
                persistPluginSettings(session, effects.settingsPatch);
                complete(record, {
                    ...(input.groupId ? { groupId: input.groupId } : { characterId: input.characterId }),
                    chatId: input.chatId,
                    messageIndex: null,
                    text: record.text,
                    reasoning,
                    ...(record.reasoningSignature ? { reasoningSignature: record.reasoningSignature } : {}),
                    warnings: built.warnings,
                    pluginEffects: summarizeEffects(effects),
                }, { committed: false });
            } else {
                const replyType = input.sourceOrdinary && input.type === 'swipe' && !sourceOrdinaryResult?.fromStream && (chat.at(-1)?.is_user || chat.at(-1)?.swipe_id === undefined) ? 'normal' : input.type;
                let messageIndex!: number;
                let published = false;
                const publish = () => {
                    if (published) throw new ApiError(409, 'conflict', 'Transcript publication was already performed.');
                    if (stopped()) throw new ApiError(409, 'conflict', 'Generation stopped before transcript publication.');
                    published = true;
                    persistPluginSettings(session, effects.settingsPatch);
                    chat.push(...result.toolRows);
                    const generatedMedia = persistGeneratedImages(session, result.generatedImages, character.name, record.requestId, () => assertGeneratedImagePublication(stopped()));
                    messageIndex = commitMessages(chatPath, chat, character.name, output, reasoning, input.type, input.sourceLifecycleStarted && input.type !== 'swipe' ? null : previousReply, formatted.warnings.regexWarnings, {
                        api: session.settings.main_api === 'openai' ? session.settings.oai_settings?.chat_completion_source ?? 'openai' : session.settings.main_api,
                        model: String(built.providerRequest.model ?? textProviderModel(session.settings)),
                        reasoningSignature: record.reasoningSignature,
                        sourceOrdinary: Boolean(input.sourceOrdinary),
                        sourceFullText: Boolean(input.sourceOrdinary),
                        sourceStreamResult,
                        sourceStreamTarget,
                        sourceStreamStartedAt: startedAt,
                        sourceSwipes: formatted.swipes,
                        generatedMedia,
                        ...(sourceGroupTurn ? { groupAvatar: sourceGroupTurn.avatar, generationId: sourceGroupTurn.generationId } : {}),
                    });
                    const receipt = {
                        ...(sourceGroupTurn ? { groupId: input.groupId } : { characterId: input.characterId }),
                        chatId: input.chatId,
                        messageIndex,
                        message: sourceStreamResult ? { ...chat[messageIndex], extra: { ...chat[messageIndex].extra } } : { name: input.sourceOrdinary ? chat[messageIndex].name : character.name, is_user: input.sourceOrdinary ? Boolean(chat[messageIndex].is_user) : false, ...(input.sourceOrdinary ? { is_system: Boolean(chat[messageIndex].is_system) } : {}), mes: output, extra: { ...(reasoning ? { reasoning } : {}), ...(record.reasoningSignature ? { reasoning_signature: record.reasoningSignature } : {}), ...(chat[messageIndex].extra?.media?.length ? { media: chat[messageIndex].extra.media, inline_image: chat[messageIndex].extra.inline_image } : {}) } },
                        ...(sourceOrdinaryResult ? { sourceOrdinaryResult } : {}),
                        ...(formatted.swipes?.length ? { sourceSwipes: { swipes: chat[messageIndex].swipes, swipe_info: chat[messageIndex].swipe_info, swipe_id: chat[messageIndex].swipe_id } } : {}),
                        warnings: built.warnings,
                        pluginEffects: summarizeEffects(effects),
                    };
                    if (sourceGroupTurn) sourceGroupTurn.onResult(receipt, true);
                    else complete(record, receipt);
                };
                if (input.withTranscriptEffects) await input.withTranscriptEffects(() => {
                    publish();
                    const saved = readTranscriptSnapshot(sourceGroupTurn ? session.directories.groupChats : session.directories.chats, chatPath, Boolean(sourceGroupTurn));
                    return { from: ordinaryPublicationFrom, messages: saved.messages.slice(ordinaryPublicationFrom), metadata: saved.chatMetadata,
                        messageIndex: messageIndex - 1, type: replyType as SourceOrdinaryTranscriptPublication['type'], fromStream: Boolean(sourceStreamResult), ...(sourceGroupTurn?.replacesGroupBatch ? { replacesGroupBatch: true as const } : {}) };
                });
                else publish();
                if (!published) {
                    if (stopped()) return;
                    throw new ApiError(500, 'internal', 'The trusted transcript publisher did not publish the completed generation.');
                }
                if (stageUserInput) {
                    const index = input.sourceOrdinary ? stagedUserIndex! - 1 : input.type === 'continue' ? messageIndex : messageIndex - 1;
                    await emitSource('message_sent', index);
                    input.assertActive?.();
                    if (input.sourceOrdinary) await emitSource('user_message_rendered', index);
                    input.assertActive?.();
                }
                const index = input.sourceOrdinary ? messageIndex - 1 : messageIndex;
                if (!liveSourceStream) {
                    await emitSource('message_received', index, replyType);
                    input.assertActive?.();
                    if (input.sourceOrdinary) await emitSource('character_message_rendered', index, replyType);
                }
                input.assertActive?.();
                await emitSource('generation_ended', input.sourceOrdinary ? chat.length - 1 : messageIndex);
                input.assertActive?.();
            }
            console.info('[api-v1] generation_finished', JSON.stringify({
                requestId: record.requestId,
                userKey: getUserKey(session.handle),
                status: record.status,
                durationMs: Date.now() - startedAt,
            }));
            if (input.transient) return output;
        };

        const runRounds = async () => {
            let value;
            do {
                nextSourceToolRound = false;
                value = await work();
                if (!nextSourceToolRound || stopped()) break;
                const ordinary = input.sourceOrdinary!;
                input = { ...input, type: 'normal', input: '', sourceJsonSchema: undefined,
                    sourceOrdinary: { ...ordinary, input: '', files: undefined, recursive: true, depth: (ordinary.depth ?? 0) + 1 },
                    nativeContext: { ...input.nativeContext, input: '', lastGenerationType: 'normal' } };
                Object.assign(nativeOptions, { nativeContext: input.nativeContext });
                record.snapshot = { ...(record.snapshot ?? {}), sourceToolRound: { depth: input.sourceOrdinary!.depth, phase: 'recursive' } };
                persistGeneration(session.directories, record);
                await input.onSourceToolRound?.(input.sourceOrdinary!.depth!);
                if (stopped()) break;
                await emitSource('generation_started', 'normal', { ...ordinary.eventOptions }, false);
                if (stopped()) break;
                await emitSource('generation_after_commands', 'normal', { ...ordinary.eventOptions }, false);
                if (stopped()) break;
                setFinalText(record, ''); setFinalReasoning(record, '');
                delete record.toolCalls;
            } while (nextSourceToolRound);
            return value;
        };
        return sourceGroupTurn ? await runRounds() : await withChatLock(chatPath, runRounds);
    } catch (error) {
        if (record.status === 'done' && record.committed && record.snapshot) record.snapshot.requiresReview = true;
        if (shouldStopGeneration(record)) return;
        const apiError = error instanceof ApiError ? error
            : new ApiError(500, record.providerDispatched ? 'unknown' : 'internal', record.providerDispatched ? 'Local processing failed after provider dispatch. The request may have been billed; inspect the chat before sending again.' : 'Generation failed.');
        console.warn('[api-v1] generation_failed', JSON.stringify({
            requestId: record.requestId,
            userKey: getUserKey(session.handle),
            code: apiError.code,
            category: error instanceof ApiError ? 'expected' : 'unexpected',
            errorMessage: error instanceof Error ? error.message : String(error),
            durationMs: Date.now() - startedAt,
        }));
        fail(record, apiError.code === 'storage' && record.providerDispatched ? 'unknown' : apiError.code, apiError.message, apiError.retryable);
    } finally {
        releaseMacroVariables?.();
        if (!sourceGroupTurn) endGeneration(record);
        if (!sourceGroupTurn && isTerminal(record.status)) finishNativeHelperPromptGeneration(session, input, record.status === 'done' || record.status === 'cancelled' && record.cancelOutcome !== 'unknown');
        if (!sourceGroupTurn && !input.transient && record.status === 'cancelled') {
            try { await emitSource('generation_stopped'); }
            catch { console.warn('[api-v1] native_generation_stop_event_failed'); }
        }
    }
}

/**
 * Writes the user row and assistant row together, once, at successful completion.
 * @param {string} chatPath Chat file path
 * @param {Array<Record<string, any>>} chat In-memory chat including the new user row
 * @param {string} characterName Character name
 * @param {string} output Generated text
 * @param {string} reasoning Reasoning text
 * @param {string} type Generation type
 * @param {Record<string, any>|null} previousReply Previous reply for regeneration
 * @returns {number} Index of the assistant message
 */
export function commitMessages(chatPath: string, chat: Array<Record<string, any>>, characterName: string, output: string, reasoning: string, type: string, previousReply: Record<string, any> | null = null, regexWarnings: any[] = [], origin: Record<string, any> = {}) {
    const originExtra = origin.sourceStreamTarget ? { ...('api' in origin.sourceStreamTarget.extra ? { api: origin.sourceStreamTarget.extra.api } : {}), ...('model' in origin.sourceStreamTarget.extra ? { model: origin.sourceStreamTarget.extra.model } : {}) }
        : (origin.sourceStreamResult || reasoning || origin.reasoningSignature) && origin.api && origin.model ? { api: String(origin.api), model: String(origin.model) } : {};
    const signatureExtra = typeof origin.reasoningSignature === 'string' ? { reasoning_signature: origin.reasoningSignature } : {};
    if (type === 'continue' && chat.length > 1 && (!chat[chat.length - 1].is_user || origin.sourceOrdinary === true)) {
        const last = chat[chat.length - 1];
        last.swipes = Array.isArray(last.swipes) && last.swipes.length ? [...last.swipes] : [String(last.mes ?? '')];
        last.swipe_info = Array.isArray(last.swipe_info) ? [...last.swipe_info] : [];
        last.mes = origin.sourceFullText ? output : `${String(last.mes ?? '')}${output}`;
        const selected = Number.isInteger(last.swipe_id) && last.swipe_id >= 0 && last.swipe_id < last.swipes.length ? last.swipe_id : 0;
        last.swipes[selected] = last.mes;
        last.swipe_id = selected;
        last.extra = { ...last.extra, reasoning: origin.sourceStreamResult ? reasoning : `${String(last.extra?.reasoning ?? '')}${reasoning}`, ...originExtra, ...signatureExtra };
        if (!origin.reasoningSignature) delete last.extra.reasoning_signature;
        last.swipe_info[selected] = { ...last.swipe_info[selected], extra: { ...last.extra } };
    } else if (type === 'swipe' && origin.sourceOrdinary === true && !chat.at(-1)?.is_user && chat.at(-1)?.swipe_id !== undefined) {
        // Direct Generate does not advance swipe_id like the UI swipe action.
        // Source saveReply reserves one slot, then writes the selected one;
        // an unused trailing slot serializes to null, matching ST JSONL.
        const last = chat[chat.length - 1];
        last.swipes = [...last.swipes];
        last.swipes.length++;
        last.swipe_info = Array.isArray(last.swipe_info) ? [...last.swipe_info] : [];
        last.mes = output;
        const selected = last.swipe_id;
        last.extra = { ...last.extra, reasoning: reasoning || '', ...originExtra, ...signatureExtra };
        if (!origin.reasoningSignature) delete last.extra.reasoning_signature;
        last.swipes[selected] = output;
        last.swipe_info[selected] = { send_date: last.send_date, gen_started: last.gen_started, gen_finished: last.gen_finished, extra: { ...last.extra } };
    } else if ((type === 'regenerate' || type === 'swipe') && previousReply) {
        const swipes = Array.isArray(previousReply.swipes) && previousReply.swipes.length
            ? [...previousReply.swipes] : [String(previousReply.mes)];
        const selected = Number.isInteger(previousReply.swipe_id) && previousReply.swipe_id >= 0 && previousReply.swipe_id < swipes.length
            ? previousReply.swipe_id : 0;
        swipes[selected] = String(previousReply.mes);
        const swipeInfo = Array.from({ length: swipes.length }, (_, i) => previousReply.swipe_info?.[i] ?? { extra: {} });
        swipeInfo[selected] = { ...swipeInfo[selected], extra: { ...previousReply.extra } };
        swipes.push(output);
        const extra = { ...previousReply.extra, reasoning: reasoning || '', ...originExtra, ...signatureExtra };
        if (!origin.reasoningSignature) delete extra.reasoning_signature;
        swipeInfo.push({ extra });
        chat.push({ ...previousReply, mes: output, swipes, swipe_info: swipeInfo, swipe_id: swipes.length - 1, extra });
    } else {
        const message = createCharacterMessage(characterName, output, reasoning);
        message.extra = { ...message.extra, ...originExtra, ...signatureExtra };
        chat.push(message);
    }
    if (origin.sourceStreamResult) {
        const message = chat[chat.length - 1], result: SourceStreamResult = origin.sourceStreamResult;
        Object.assign(message, { ...(origin.sourceStreamTarget && 'title' in origin.sourceStreamTarget ? { title: origin.sourceStreamTarget.title } : {}), send_date: origin.sourceStreamTarget?.send_date ?? message.send_date, gen_started: new Date(origin.sourceStreamStartedAt).toISOString(), gen_finished: new Date().toISOString() });
        message.extra = { ...message.extra, reasoning: result.reasoning, reasoning_duration: result.reasoningDuration };
        if (origin.reasoningSignature) message.extra.reasoning_signature = origin.reasoningSignature;
        else if (origin.sourceStreamTarget?.extra && 'reasoning_signature' in origin.sourceStreamTarget.extra) message.extra.reasoning_signature = origin.sourceStreamTarget.extra.reasoning_signature;
        if (result.reasoningType === undefined) delete message.extra.reasoning_type;
        else message.extra.reasoning_type = result.reasoningType;
        if (result.tokenCount === undefined) delete message.extra.token_count;
        else message.extra.token_count = result.tokenCount;
        message.extra.time_to_first_token = result.timeToFirstToken;
        message.swipe_info ??= [];
        const selected = message.swipe_id ?? 0;
        message.swipe_info[selected] = { ...message.swipe_info[selected], send_date: message.send_date, gen_started: message.gen_started, gen_finished: message.gen_finished, extra: structuredClone(message.extra) };
    }
    if (origin.sourceOrdinary && origin.sourceSwipes?.length && type !== 'continue') {
        const message = chat[chat.length - 1];
        message.swipe_info ??= Array.from({ length: message.swipes.length }, (_, index) => index === message.swipe_id ? { extra: { ...message.extra } } : {});
        message.swipe_info.length = message.swipes.length;
        const extra = { ...message.extra };
        delete extra.token_count;
        delete extra.reasoning;
        delete extra.reasoning_duration;
        for (const swipe of origin.sourceSwipes) {
            message.swipes.push(swipe.text);
            message.swipe_info.push({ send_date: message.send_date, gen_started: message.gen_started, gen_finished: message.gen_finished, extra: { ...structuredClone(extra), ...swipe.extra } });
        }
    }
    if (regexWarnings.length) {
        const message = chat.at(-1);
        if (!message) throw new ApiError(500, 'internal', 'Committed message is missing from the prepared chat.');
        message.extra ??= {};
        message.extra.native_regex_warnings = [...new Set([...(message.extra.native_regex_warnings ?? []), ...regexWarnings])].slice(0, 32);
        if (message.swipe_info?.[message.swipe_id]) message.swipe_info[message.swipe_id].extra = { ...message.extra };
    }
    if (typeof origin.groupAvatar === 'string' && typeof origin.generationId === 'number') {
        const message = chat.at(-1);
        if (!message) throw new ApiError(500, 'internal', 'Committed group message is missing from the prepared chat.');
        message.original_avatar = origin.groupAvatar;
        message.extra ??= {};
        message.extra.gen_id = origin.generationId;
        if (message.swipe_info?.[message.swipe_id ?? 0]) message.swipe_info[message.swipe_id ?? 0].extra = { ...message.extra };
    }
    attachGeneratedImages(chat[chat.length - 1], origin.generatedMedia ?? []);
    writeChat(chatPath, chat);
    return chat.length - 1;
}

/**
 * Produces a bounded, non-sensitive summary of plugin effects for the snapshot.
 * @param {Record<string, any>} effects Effect accumulator
 * @returns {Record<string, any>} Summary
 */
function summarizeEffects(effects: Record<string, any>) {
    return {
        events: effects.events.length,
        extensionPrompts: effects.extensionPrompts.length,
        quietPrompts: effects.quietPrompts.length,
        settingsChanged: Object.keys(effects.settingsPatch).length,
        warnings: effects.warnings.slice(0, 16),
    };
}
