import { chatSampling } from './chat-sampling.js';
import { ApiError } from './contract.js';
import { removeGroupGenerationBatch, selectGroupMembers } from './group-activation.js';
import { loadGroupCharacters, readGroupConversation, resolveGroupChat } from './group-management.js';
import { beginGeneration, complete, endGeneration, fail, isTerminal, persistGeneration, prepareGroupProgress, recordGroupCommit, recordPluginEvents, setFinalReasoning, setFinalText, shouldStopGeneration, stage, withChatLock } from './generation-store.js';
import { persistMacroEffects } from './macros.js';
import { buildPrompt, runNativeText } from './prompt.js';
import { applyHeadlessHooks, applyHeadlessOutputHooks, emitHeadlessEvent, mergeEffects, persistPluginSettings } from './plugin-runtime.js';
import { createCharacterMessage, createUserMessage, writeChat } from './session.js';
import { registerProviderSettingsReady, runSessionCompletion } from './provider.js';
import { prepareProviderMacros } from './provider-custom-macros.js';
import { commitMessages, prepareNativeHelperPrompt, runGeneration } from './runtime.js';
import { captureTavernHelperIgnoredMessages, captureTavernHelperWorldInfoListeners, emitTavernHelperNativeEvent } from './tavern-helper-runtime.js';
import { finishNativeHelperPromptGeneration } from './tavern-helper-generation.js';
import { event_types } from './extension-runtime/events.js';
import { attachGeneratedImages, assertGeneratedImagePublication, persistGeneratedImages } from './provider-google-images.js';
import { textProviderModel } from './provider-text-settings.js';

/** Execute an admitted group turn in speaker order. */
export async function runGroupGeneration(request: any, session: any, record: any, input: any) {
    if (!beginGeneration(record)) return;
    let transcriptWriteAttempted = false;
    try {
        const type = input.type ?? 'normal';
        if (!['normal', 'regenerate', 'continue'].includes(type)) throw new ApiError(422, 'unsupported', 'Unsupported group generation type.');
        const generationType = type === 'regenerate' ? 'normal' : type;
        input.groupTools?.assertCurrent();
        const effects = { events: [], settingsPatch: {}, extensionPrompts: [], quietPrompts: [], warnings: [] };
        if (!input.groupTools) mergeEffects(effects, await emitHeadlessEvent(session, 'generation_started', { type: generationType, requestId: record.requestId }));
        if (shouldStopGeneration(record)) return;
        const initial = await resolveGroupChat(session, input.groupId, input.chatId);
        await withChatLock(initial.file, async () => {
            if (shouldStopGeneration(record)) return;
            const guarded = input.expectedTranscriptRevision ? readGroupConversation(session, input.groupId, input.chatId) : undefined;
            if (guarded && guarded.snapshot.revision !== input.expectedTranscriptRevision) throw new ApiError(409, 'conflict', 'The prepared send transcript changed before generation acquired its chat lock. No provider request was sent.');
            const { group, chat, file } = guarded ? { group: guarded.group, file: guarded.file,
                chat: [guarded.snapshot.header ?? { chat_metadata: guarded.snapshot.chatMetadata }, ...guarded.snapshot.messages] } : await resolveGroupChat(session, input.groupId, input.chatId);
            const characters = await loadGroupCharacters(session, group);
            if (shouldStopGeneration(record)) return;
            input.groupTools?.assertCurrent();
            if (type !== 'normal' && (chat.length <= 1 || chat.at(-1).is_user || chat.at(-1).is_system || typeof chat.at(-1).mes !== 'string')) {
                throw new ApiError(409, 'conflict', 'The last message must be an assistant reply.');
            }
            const previousGenerationIds = chat.map(message => message.extra?.gen_id);
            if (type === 'regenerate') removeGroupGenerationBatch(chat);
            const members = selectGroupMembers({ group, characters, chat, input: type === 'regenerate' ? '' : input.input ?? '', type: generationType });
            if (type === 'continue' && members.length !== 1) throw new ApiError(409, 'conflict', 'The last speaker is not available in this group.');
            prepareGroupProgress(record, members, previousGenerationIds);
            if (input.groupTools && members.length) {
                await runRegisteredGroupTurns(request, session, record, input, { group, chat, file, members, characters });
                return;
            }
            if (input.groupTools) {
                mergeEffects(effects, await emitHeadlessEvent(session, 'generation_started', { type: generationType, requestId: record.requestId }));
                if (shouldStopGeneration(record)) return;
                input.groupTools.assertCurrent();
            }
            const rawUserInputIndex = input.rawPrompt && type === 'normal' && input.input ? chat.length : undefined;
            if (type === 'normal' && input.input) chat.push(createUserMessage(session, input.input));
            if (!members.length) {
                let macroEffects;
                if (type === 'normal' && input.input) {
                    const character = characters[0];
                    const formatted: any = await runNativeText(session, character?.data ?? {}, chat.slice(0, -1), {
                        mode: 'input', text: input.input, input: input.input, type,
                        characterId: character?.avatar.slice(0, -4) ?? '', chatId: input.chatId,
                        nativeContext: input.nativeContext, extensionPrompts: input.extensionPrompts, groupContext: { group, characters, characterIndex: 0 },
                    });
                    if (shouldStopGeneration(record)) return;
                    chat.at(-1).mes = formatted.text;
                    chat.at(-1).swipes = [formatted.text];
                    macroEffects = formatted.macroEffects;
                }
                mergeEffects(effects, await emitHeadlessEvent(session, 'generation_completed', { requestId: record.requestId, status: 'done' }));
                if (shouldStopGeneration(record)) return;
                input.groupTools?.assertCurrent();
                recordPluginEvents(record, effects.events.splice(0));
                persistPluginSettings(session, effects.settingsPatch);
                if (type === 'normal' && input.input) {
                    transcriptWriteAttempted = true;
                    persistMacroEffects(session, file, chat, macroEffects);
                    writeChat(file, chat);
                }
                complete(record, { groupId: input.groupId, chatId: input.chatId }, { committed: type === 'normal' && Boolean(input.input) });
                return;
            }
            for (const member of members) {
                if (shouldStopGeneration(record)) return;
                const characterIndex = characters.findIndex(character => character.avatar === member);
                const character = characters[characterIndex];
                const characterId = member.slice(0, -4);
                const groupContext = { group, characters, characterIndex };
                const skipRawUserInput = Boolean(input.rawPrompt) && record.groupProgress.completed.length > 0;
                stage(record, 'prompt');
                let built = await buildPrompt(session, character.data, chat, {
                    type: generationType, input: type === 'regenerate' || skipRawUserInput ? '' : input.input, overrides: { ...chatSampling(chat), ...(input.overrides ?? {}) },
                    characterId, chatId: input.chatId, nativeContext: input.nativeContext, extensionPrompts: input.extensionPrompts,
                    groupContext, rawPrompt: input.rawPrompt, skipRawUserInput, rawUserInputIndex,
                    maxChatHistory: input.maxChatHistory,
                    readSourceIgnoredMessages: input.readSourceIgnoredMessages ?? captureTavernHelperIgnoredMessages(session, { groupId: input.groupId, chatId: input.chatId }),
                    stageUserInput: type === 'normal' && Boolean(input.input) && record.groupProgress.completed.length === 0,
                    ...captureTavernHelperWorldInfoListeners(session, () => {
                        if (shouldStopGeneration(record)) throw new ApiError(409, 'conflict', 'Group generation stopped during World Info listeners.');
                    }),
                    worldInfoSignal: record.controller.signal,
                });
                if (shouldStopGeneration(record)) return;
                if (built.stagedMessage !== undefined) chat[chat.length - 1] = built.stagedMessage;
                persistMacroEffects(session, file, chat, built.macroEffects);
                const hooked = await applyHeadlessHooks(session, built, {
                    characterId, chatId: input.chatId, characterName: character.name, chat,
                    chatMetadata: chat[0]?.chat_metadata ?? {},
                    generation: { requestId: record.requestId, type: generationType, phase: 'prompt' },
                });
                if (shouldStopGeneration(record)) return;
                built = hooked.prompt;
                mergeEffects(effects, hooked.effects);
                recordPluginEvents(record, effects.events.splice(0));
                if (shouldStopGeneration(record)) return;
                await prepareNativeHelperPrompt(session, built, () => shouldStopGeneration(record));
                if (shouldStopGeneration(record)) return;
                stage(record, 'provider');
                if (session.settings.main_api === 'openai') built.providerRequest.assistant_prefill = await prepareProviderMacros(session, character.data, chat, { type: generationType, input: input.input, characterId, chatId: input.chatId, nativeContext: input.nativeContext, groupContext }, effects => persistMacroEffects(session, file, chat, effects), () => shouldStopGeneration(record));
                if (shouldStopGeneration(record)) return;
                const releaseSettingsReady = session.settings.main_api === 'openai' ? registerProviderSettingsReady(record, settings => emitTavernHelperNativeEvent(session, 'chat_completion_settings_ready', settings)) : () => {};
                let result: Awaited<ReturnType<typeof runSessionCompletion>>;
                try {
                    result = await runSessionCompletion(request, built.providerRequest, record, session);
                } finally {
                    releaseSettingsReady();
                }
                if (shouldStopGeneration(record)) return;
                const formatted: any = await runNativeText(session, character.data, chat, {
                    mode: 'output', text: result.text, reasoning: result.reasoning, type: generationType,
                    characterId, chatId: input.chatId, nativeContext: input.nativeContext, extensionPrompts: input.extensionPrompts, groupContext,
                });
                if (shouldStopGeneration(record)) return;
                const output = await applyHeadlessOutputHooks(session, formatted.text, {
                    characterId, chatId: input.chatId,
                    generation: { requestId: record.requestId, type: generationType, phase: 'afterGeneration' },
                });
                if (shouldStopGeneration(record)) return;
                mergeEffects(effects, output.effects);
                if (record.groupProgress.completed.length === members.length - 1) {
                    mergeEffects(effects, await emitHeadlessEvent(session, 'generation_completed', { requestId: record.requestId, status: 'done' }));
                    if (shouldStopGeneration(record)) return;
                }
                recordPluginEvents(record, effects.events.splice(0));
                persistMacroEffects(session, file, chat, formatted.macroEffects);
                persistPluginSettings(session, effects.settingsPatch);
                effects.settingsPatch = {};
                let messageIndex;
                const generatedMedia = persistGeneratedImages(session, result.generatedImages, character.name, record.requestId, () => assertGeneratedImagePublication(shouldStopGeneration(record)));
                if (generationType === 'normal') {
                    const message = createCharacterMessage(character.name, output.text, formatted.reasoning);
                    message.original_avatar = member;
                    message.extra.gen_id = record.groupProgress.generationId;
                    if (formatted.reasoning || result.reasoningSignature) {
                        message.extra.api = session.settings.main_api === 'openai' ? session.settings.oai_settings?.chat_completion_source ?? 'openai' : session.settings.main_api;
                        message.extra.model = String(built.providerRequest.model ?? textProviderModel(session.settings));
                        if (formatted.reasoning === result.reasoning && result.reasoningSignature) message.extra.reasoning_signature = result.reasoningSignature;
                    }
                    if (formatted.warnings.regexWarnings.length) {
                        message.extra.native_regex_warnings = [...new Set(formatted.warnings.regexWarnings)].slice(0, 32);
                    }
                    attachGeneratedImages(message, generatedMedia);
                    chat.push(message);
                    transcriptWriteAttempted = true;
                    writeChat(file, chat);
                    messageIndex = chat.length - 1;
                } else {
                    transcriptWriteAttempted = true;
                    messageIndex = commitMessages(file, chat, character.name, output.text, formatted.reasoning, type, null, formatted.warnings.regexWarnings, {
                        api: session.settings.main_api === 'openai' ? session.settings.oai_settings?.chat_completion_source ?? 'openai' : session.settings.main_api,
                        model: String(built.providerRequest.model ?? textProviderModel(session.settings)),
                        reasoningSignature: formatted.reasoning === result.reasoning ? result.reasoningSignature : undefined,
                        generatedMedia,
                    });
                }
                recordGroupCommit(record, member, messageIndex);
            }
            complete(record, { groupId: input.groupId, chatId: input.chatId, groupProgress: record.groupProgress });
        });
    } catch (error) {
        if (shouldStopGeneration(record)) return;
        const code = record.providerDispatched || transcriptWriteAttempted ? 'unknown' : error instanceof ApiError ? error.code : 'internal';
        const message = error instanceof ApiError ? error.message : 'Group generation failed. Inspect the chat before sending again.';
        fail(record, code, message, false);
    } finally {
        endGeneration(record);
        if (input.groupTools && isTerminal(record.status)) finishNativeHelperPromptGeneration(session, input, record.status === 'done' || record.status === 'cancelled' && record.cancelOutcome !== 'unknown');
    }
}

/** The outer worker owns the admission and lock; each drafted member owns its recursion. */
async function runRegisteredGroupTurns(request: any, session: any, record: any, input: any, turn: any) {
    const { group, chat, file, members, characters } = turn;
    const { groupId, chatId, groupTools } = input;
    const progress = record.groupProgress;
    progress.sourceSelectedMembers = [...members];
    progress.sourceSkippedMembers = [];
    persistGeneration(session.directories, record);
    const wrapper = { selected_group: groupId, type: 'normal' };
    const emit = async (event: string, ...values: unknown[]) => {
        groupTools.assertCurrent();
        await emitTavernHelperNativeEvent(session, event, ...values);
        if (shouldStopGeneration(record)) return false;
        groupTools.assertCurrent();
        return true;
    };
    let userInput = input.type === 'normal' ? input.input : '';
    let replaceBatch = input.type === 'regenerate';
    try {
        if (!await emit(event_types.GROUP_WRAPPER_STARTED, wrapper)) return;
        for (const member of members) {
            if (shouldStopGeneration(record)) return;
            const index = groupTools.catalog.findIndex((card: { avatar: string }) => card.avatar === member);
            const characterIndex = characters.findIndex((card: { avatar: string }) => card.avatar === member);
            if (index < 0 || characterIndex < 0) throw new ApiError(409, 'conflict', 'The selected group member is unavailable.');
            await groupTools.withMember(index, async () => {
                if (!await emit(event_types.GROUP_MEMBER_DRAFTED, index)) return;
                const options = { automatic_trigger: false };
                if (!await emit(event_types.GENERATION_STARTED, 'normal', options, false)) return;
                if (!await emit(event_types.GENERATION_AFTER_COMMANDS, 'normal', options, false)) return;
                setFinalText(record, ''); setFinalReasoning(record, '');
                delete record.toolCalls;
                const initialRows = chat.length;
                let produced = false;
                await runGeneration(request, session, record, {
                    ...input, characterId: member.slice(0, -4), type: 'normal', input: userInput,
                    nativeContext: { ...input.nativeContext, input: userInput, lastGenerationType: 'normal' },
                    sourceLifecycleStarted: true, sourceOrdinary: { input: userInput, eventOptions: options },
                    onSettingsReady: async (settings: Record<string, unknown>) => { await emit(event_types.CHAT_COMPLETION_SETTINGS_READY, settings); },
                    sourceGroupTurn: {
                        file, chat, character: characters[characterIndex], avatar: member, generationId: progress.generationId,
                        groupContext: { group, characters, characterIndex }, deferReplacement: replaceBatch,
                        onResult(snapshot: Record<string, any>) {
                            produced = true;
                            record.snapshot = snapshot;
                            if (snapshot.sourceOrdinaryUndefined && snapshot.messageIndex === null) {
                                if (replaceBatch) chat.length = initialRows;
                                progress.members.splice(progress.completed.length, 1);
                                progress.sourceSkippedMembers.push(member);
                                persistGeneration(session.directories, record);
                            } else {
                                recordGroupCommit(record, member, snapshot.messageIndex);
                                replaceBatch = false;
                            }
                        },
                    },
                });
                if (shouldStopGeneration(record)) return;
                if (!produced) throw new ApiError(500, 'internal', 'Group member ended without a durable result.');
            });
            if (shouldStopGeneration(record)) return;
            userInput = '';
        }
    } finally {
        if (!shouldStopGeneration(record)) {
            await emit(event_types.GROUP_WRAPPER_FINISHED, wrapper);
        } else {
            try {
                groupTools.assertCurrent();
                await emitTavernHelperNativeEvent(session, event_types.GROUP_WRAPPER_FINISHED, wrapper);
            } catch { /* Cancellation must not turn cleanup notification into a late generation callback. */ }
        }
    }
    if (!shouldStopGeneration(record)) complete(record, { ...record.snapshot, groupId, chatId, groupProgress: progress }, { committed: record.committed });
}
