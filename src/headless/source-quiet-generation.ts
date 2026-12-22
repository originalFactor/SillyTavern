import { isDeepStrictEqual } from 'node:util';
import type { Request } from 'express';
import { stagePromptMessages } from './prompt-messages.js';
import { z } from 'zod';
import { ApiError, requireObject } from './contract.js';
import { assertChatIdle, beginGeneration, cancel, complete, createGeneration, endGeneration, fail, generationUrls, isTerminal, persistGeneration, registerGenerationMacroVariables, setFinalText, shouldStopGeneration, stage, withChatLock, type GenerationRecord } from './generation-store.js';
import { prepareProviderSession, registerProviderSettingsReady, runSessionCompletion, type ProviderCallOptions } from './provider.js';
import { prepareProviderMacros } from './provider-custom-macros.js';
import { applyProviderStoppingStrings } from './prompt-settings.js';
import { buildPrompt, runNativeText } from './prompt.js';
import { persistMacroEffects } from './macros.js';
import { readCharacterChatSnapshot } from './chat-snapshot.js';
import { createSession, listCharactersSync, readCharacter, resolveChatPath, writeChat } from './session.js';
import { collectNativeHelperExtensionPrompts, finishNativeHelperPromptGeneration, type NativeGenerationOptions } from './tavern-helper-generation.js';
import { validateSourceQuietMessages } from './source-quiet-messages.js';
import type { NativeHelperHost } from './tavern-helper-host-types.js';
import { readHelperMacroConversation } from './tavern-helper-context.js';
import { loadGroupCharactersSync, readGroupConversation } from './group-management.js';
import { selectGroupMembers } from './group-activation.js';
import { resolveSourceQuietFilePrefixes } from './tavern-helper-files.js';
import { extractSourceQuietReasoning, sourceCompletionJson, sourceCompletionText } from './source-response.js';
import { event_types } from './extension-runtime/events.js';
import { sourceAttachmentFiles } from './source-text-attachments.js';
import { prepareNativeHelperPrompt } from './runtime.js';

const jsonSchema = z.object({ name: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/), description: z.string().max(4096).optional(), value: z.record(z.string(), z.unknown()), strict: z.boolean().optional(), returnInvalid: z.boolean().optional() }).strict();
const configSchema = z.object({
    quietPrompt: z.string().max(1_048_576).default(''), quietToLoud: z.boolean().default(false), skipWIAN: z.boolean().default(false),
    quietImage: z.unknown().optional(), quietName: z.string().max(200).nullable().default(null), forceChId: z.number().nullable().default(null),
    responseLength: z.number().int().positive().safe().optional(), jsonSchema: jsonSchema.optional(),
    removeReasoning: z.boolean().default(true), trimToSentence: z.boolean().default(false),
}).strict();
const directConfigSchema = z.object({
    type: z.literal('quiet'), input: z.string().max(1_048_576), dryRun: z.literal(false),
    options: z.object({
        automatic_trigger: z.boolean().optional(), force_name2: z.boolean().optional(),
        quiet_prompt: z.string().max(1_048_576).optional(), quietToLoud: z.boolean().optional(),
        skipWIAN: z.boolean().optional(), force_chid: z.number().int().nonnegative().safe().nullable().optional(),
        quietImage: z.unknown().optional(), quietName: z.string().max(200).nullable().optional(),
        jsonSchema: jsonSchema.nullable().optional(), depth: z.number().int().nonnegative().safe().optional(),
    }).strict().optional(),
}).strict();

type QuietOutput = { sourceQuiet: true; text: string; reasoning: string; quietToLoud: boolean; trimToSentence: boolean; removeReasoning: boolean; schema?: true; sourceGroup?: true; sourceNoActivation?: true };
type MacroEffects = { localDirty?: boolean; globalDirty?: boolean; metadata?: Record<string, unknown>; globals?: Record<string, unknown> };
export type SourceQuietGeneration = { generate(value: unknown): Promise<string | undefined>; generateQuietPrompt(value: unknown): Promise<string | undefined>; dispose(): void };
export type SourceQuietTranscriptPublication = { message: Record<string, unknown>; metadata: Record<string, unknown> };

/** Source Generate('quiet'): native context and explicitly approved live group publication. */
export function createSourceQuietGeneration(host: NativeHelperHost, request: Request, options: {
    callerKey: string;
    onAdmission(record: GenerationRecord): void;
    onOutput(value: QuietOutput): Promise<string>;
    onUnblocked(): void;
    onControlsActivated(): Promise<void>;
    withMacroEffects?: NativeGenerationOptions['withMacroEffects'];
    worldInfoListeners?: NativeGenerationOptions['worldInfoListeners'];
    hasBackendConnection?(): Promise<boolean>;
    prepareGroupUserInput?(): Promise<unknown>;
    onEmptyGroup?(): Promise<string | undefined>;
    allowLiveTranscript?: boolean;
    onUserMessage(value: SourceQuietTranscriptPublication & { messageIndex: number }): Promise<void>;
    withTranscriptEffects?(publish: () => SourceQuietTranscriptPublication): Promise<void>;
    getEphemeralStoppingStrings(): readonly string[];
}): SourceQuietGeneration {
    const original = host.session(), selection = { ...host.selection() };
    let disposed = false, record: GenerationRecord | undefined;
    function assertActive() {
        if (disposed) throw new ApiError(409, 'conflict', 'Source quiet generation owner was disposed. No automatic replay is permitted.');
        host.assertActive();
        const current = host.session(), selected = host.selection();
        if (current.handle !== original.handle || current.directories.root !== original.directories.root || selected.characterId !== selection.characterId || selected.groupId !== selection.groupId || selected.chatId !== selection.chatId) throw new ApiError(409, 'conflict', 'Source quiet generation account or conversation changed.');
    }
    function outcome(current: GenerationRecord): ApiError {
        return new ApiError(409, current.status === 'unknown' || current.cancelOutcome === 'unknown' ? 'unknown' : 'conflict', current.error?.message ?? 'Source quiet generation stopped or did not complete. Inspect its durable observation; do not replay automatically.', { retryable: false, details: { requestId: current.requestId, clientRequestId: current.clientRequestId, ...generationUrls(current.requestId) } });
    }
    async function generate(value: unknown): Promise<string | undefined> {
        assertActive();
        const parsed = directConfigSchema.safeParse(value);
        if (!parsed.success) throw new ApiError(400, 'validation', 'Invalid source Generate quiet configuration.');
        const source = parsed.data.options ?? {};
        if (Buffer.byteLength(JSON.stringify(parsed.data)) > 6 * 1024 * 1024 || source.jsonSchema && Buffer.byteLength(JSON.stringify(source.jsonSchema.value)) > 1_048_576) throw new ApiError(413, 'validation', 'Source quiet generation configuration exceeds its bound.');
        const config = configSchema.parse({
            quietPrompt: source.quiet_prompt, quietToLoud: source.quietToLoud, skipWIAN: source.skipWIAN,
            quietImage: source.quietImage, quietName: source.quietName, forceChId: source.force_chid,
            jsonSchema: source.jsonSchema ?? undefined, removeReasoning: false, trimToSentence: false,
        });
        const eventOptions = Object.fromEntries(Object.entries(source).filter(([key]) => !['quietName', 'jsonSchema', 'depth'].includes(key)));
        return runQuiet(config, eventOptions, { sourceMethod: 'Generate', ...parsed.data });
    }
    async function generateQuietPrompt(value: unknown): Promise<string | undefined> {
        assertActive();
        const input = requireObject(value, 'Source quiet generation configuration');
        const parsed = configSchema.safeParse(input);
        if (!parsed.success) throw new ApiError(400, 'validation', 'Invalid source quiet generation configuration.');
        const config = parsed.data;
        if (Buffer.byteLength(JSON.stringify(config)) > 6 * 1024 * 1024 || config.jsonSchema && Buffer.byteLength(JSON.stringify(config.jsonSchema.value)) > 1_048_576) throw new ApiError(413, 'validation', 'Source quiet generation configuration exceeds its bound.');
        // The wrapper supplies defaults and force_name2 before calling Generate.
        const eventOptions = { force_name2: true, quiet_prompt: config.quietPrompt, quietToLoud: config.quietToLoud, skipWIAN: config.skipWIAN, force_chid: config.forceChId, quietImage: config.quietImage ?? null };
        return runQuiet(config, eventOptions, { sourceMethod: 'generateQuietPrompt', ...config });
    }
    async function runQuiet(config: z.infer<typeof configSchema>, eventOptions: Record<string, unknown>, requestIdentity: Record<string, unknown>): Promise<string | undefined> {
        const targetId = selection.groupId ?? selection.characterId;
        if (!targetId || !selection.chatId) throw new ApiError(409, 'conflict', 'Select a native conversation before source quiet generation.');
        await host.emit('generation_started', ['quiet', { ...eventOptions }, false]);
        assertActive();
        await host.emit(event_types.GENERATION_AFTER_COMMANDS, ['quiet', { ...eventOptions }, false]);
        assertActive();
        if (options.hasBackendConnection) {
            const connected = await options.hasBackendConnection(); assertActive();
            if (typeof connected !== 'boolean') throw new ApiError(400, 'validation', 'Source connection observation must return a boolean.');
            if (!connected) return undefined;
        }
        const providerOptions: ProviderCallOptions = { stream: false, retainResponse: true, ...(config.jsonSchema ? { jsonSchema: { name: config.jsonSchema.name, value: config.jsonSchema.value, ...(config.jsonSchema.description === undefined ? {} : { description: config.jsonSchema.description }), ...(config.jsonSchema.strict === undefined ? {} : { strict: config.jsonSchema.strict }) } } : {}) };
        const admissionGroup = selection.groupId ? readGroupConversation(original, selection.groupId, selection.chatId) : undefined;
        const admissionCatalog = admissionGroup?.group.members.length ? listCharactersSync(original) : undefined;
        // Select once: source quiet can shuffle members when the last row is a
        // user/narrator. Preparing a connection must not consume a second draw.
        const admissionMember = admissionCatalog ? selectGroupMembers({ group: admissionGroup!.group, characters: admissionCatalog, chat: admissionGroup!.snapshot.messages, type: 'quiet', forcedCharacterIndex: config.forceChId })[0] : undefined;
        const providerFreeGroup = admissionGroup !== undefined && admissionMember === undefined;
        const session = providerFreeGroup ? createSession(request) : await prepareProviderSession(request, providerOptions);
        assertActive();
        if (session.handle !== original.handle || session.directories.root !== original.directories.root) throw new ApiError(409, 'conflict', 'The authenticated source generation account changed before admission.');
        const schemaSource = session.settings.oai_settings?.chat_completion_source ?? 'openai';
        const schemaPowerUser = config.jsonSchema && schemaSource === 'perplexity' ? {
            trim_spaces: session.settings.power_user?.trim_spaces,
            reasoning: { ...session.settings.power_user?.reasoning },
        } : undefined;
        const created = createGeneration({ handle: session.handle, clientRequestId: options.callerKey, characterId: targetId, chatId: selection.chatId, type: 'quiet', targetKind: selection.groupId ? 'group' : 'character', directories: session.directories, requestIdentity });
        if (created.existing) {
            options.onAdmission(created.record);
            throw new ApiError(409, 'conflict', 'The source quiet caller key is already admitted; observe its journal instead of dispatching again.', { retryable: false, details: { requestId: created.record.requestId, ...generationUrls(created.record.requestId) } });
        }
        const current = created.record as GenerationRecord;
        record = current;
        const stopped = () => {
            if (!shouldStopGeneration(current)) try { assertActive(); } catch { cancel(current); }
            return shouldStopGeneration(current);
        };
        let result: string | undefined, releaseVariables: (() => void) | undefined, transcriptAttempted = false, presentationAttempted = false, returnedUndefined = false;
        let wrapperNeedsFinish = false;
        const finishWrapper = async () => {
            if (!wrapperNeedsFinish || stopped()) return;
            wrapperNeedsFinish = false;
            await host.emit('group_wrapper_finished', [{ selected_group: selection.groupId, type: 'quiet' }]);
            if (stopped()) throw outcome(current);
        };
        try {
            options.onAdmission(current);
            if (!beginGeneration(current) || stopped()) throw outcome(current);
            stage(current, 'loading');
            const conversation = selection.groupId ? readHelperMacroConversation(session, selection) : undefined;
            const selectedCharacter = conversation ? undefined : await readCharacter(session, selection.characterId!);
            if (stopped()) throw outcome(current);
            const chatPath = conversation?.file ?? resolveChatPath(session, selection.characterId!, selection.chatId!);
            await withChatLock(chatPath, async () => {
                if (stopped()) throw outcome(current);
                const snapshot = conversation ? undefined : readCharacterChatSnapshot(session, selection.characterId!, selection.chatId!);
                const chat = conversation?.chat ?? [{ chat_metadata: snapshot!.chatMetadata }, ...snapshot!.messages];
                let character: Pick<NonNullable<typeof selectedCharacter>, 'name' | 'data'> = selectedCharacter!;
                let nativeOptions: { characterId?: string; chatId: string; groupContext?: Record<string, unknown> } = { characterId: selection.characterId, chatId: selection.chatId! };
                releaseVariables = registerGenerationMacroVariables(current, variables => { chat[0].chat_metadata.variables = variables; });
                if (conversation) {
                    const initialGroup = readGroupConversation(session, selection.groupId!, selection.chatId!);
                    const group = initialGroup.group;
                    if (!isDeepStrictEqual(initialGroup, admissionGroup)) throw new ApiError(409, 'conflict', 'The source group descriptor or transcript changed before quiet activation.');
                    if (group.members.length === 0) {
                        if (!options.onEmptyGroup) throw new ApiError(422, 'unsupported', 'Source empty groups require an actual browser system-message renderer. No transcript or provider request was written.');
                        current.snapshot = { groupId: selection.groupId, chatId: selection.chatId, messageIndex: null, text: '', sourceQuietEmptyGroup: { state: 'attempted' }, sourceUiLifecycle: { performed: false, reason: 'awaiting-browser', events: [] } };
                        presentationAttempted = true;
                        persistGeneration(session.directories, current);
                        result = await options.onEmptyGroup();
                        if (stopped()) throw outcome(current);
                        returnedUndefined = result === undefined;
                        setFinalText(current, result ?? '');
                        complete(current, { ...current.snapshot, text: result ?? '', ...(returnedUndefined ? { sourceQuietReturnedUndefined: true } : { sourceRawResult: result }), sourceQuietEmptyGroup: { state: 'rendered' }, sourceUiLifecycle: { performed: true, events: [] } }, { committed: false });
                        return;
                    }
                    wrapperNeedsFinish = true;
                    const catalog = listCharactersSync(session);
                    if (!isDeepStrictEqual(catalog, admissionCatalog)) throw new ApiError(409, 'conflict', 'The source character catalog changed before quiet activation.');
                    const characters = loadGroupCharactersSync(session, { members: catalog.map(card => card.avatar) });
                    // A numeric override is dereferenced by source, not an empty activation.
                    if (config.forceChId !== null && !characters[config.forceChId]) throw new ApiError(422, 'validation', 'Source group quiet forceChId dereferences a missing character. No user message or provider request was sent.');
                    const member = admissionMember;
                    const characterIndex = characters.findIndex(card => card.avatar === member);
                    if (characterIndex < 0) {
                        if (!options.prepareGroupUserInput || !options.withTranscriptEffects) throw new ApiError(422, 'unsupported', 'Source group quiet empty activation requires a private textarea adapter and review-retiring transcript publisher. No user message or provider request was sent.');
                        const prepared = z.object({ input: z.string().max(1_048_576), text: z.string().max(1_048_576), messageBias: z.string().max(1_048_576), sendDate: z.string().max(100), tokenCount: z.number().int().nonnegative().optional(), files: z.unknown().optional() }).strict().parse(await options.prepareGroupUserInput());
                        const files = sourceAttachmentFiles(prepared.files ?? []);
                        if (stopped()) throw outcome(current);
                        const live = options.allowLiveTranscript === true;
                        const output = () => options.onOutput({ sourceQuiet: true, sourceNoActivation: true, text: '', reasoning: '', quietToLoud: false, trimToSentence: config.trimToSentence, removeReasoning: config.removeReasoning, ...(config.jsonSchema ? { schema: true } : {}) });
                        if (!live) {
                            result = await output();
                            if (stopped()) throw outcome(current);
                            if (result !== '') throw new ApiError(409, 'conflict', 'Source empty-activation cleanup must retain the empty result.');
                        }
                        // The trusted publisher executes this synchronous closure once.
                        let publication!: SourceQuietTranscriptPublication;
                        let messageIndex!: number;
                        await options.withTranscriptEffects(() => {
                            if (stopped()) throw outcome(current);
                            assertChatIdle(session.handle, selection.groupId!, selection.chatId!, session.directories, 'group', current);
                            const latest = readGroupConversation(session, selection.groupId!, selection.chatId!);
                            const content = (snapshot: typeof latest.snapshot) => {
                                const metadata = { ...snapshot.chatMetadata }; delete metadata.variables;
                                return { header: { ...(snapshot.header ?? {}), chat_metadata: metadata }, messages: snapshot.messages };
                            };
                            // Owned callback macro variables may have saved a header. No
                            // descriptor, message, or unrelated metadata drift is admitted.
                            if (latest.groupRevision !== initialGroup.groupRevision || !isDeepStrictEqual(content(latest.snapshot), content(initialGroup.snapshot))) throw new ApiError(409, 'conflict', 'Source group descriptor or transcript changed before empty-activation publication.');
                            const message: Record<string, unknown> = { name: session.userName, is_user: true, is_system: false, send_date: prepared.sendDate, mes: prepared.text, extra: { isSmallSys: false, ...(prepared.messageBias ? { bias: prepared.messageBias } : {}), ...(prepared.tokenCount === undefined ? {} : { token_count: prepared.tokenCount }), ...(files.length ? { files } : {}) } };
                            const avatar = session.settings.user_avatar;
                            if (typeof avatar === 'string' && Object.hasOwn(session.settings.power_user?.personas ?? {}, avatar)) message.force_avatar = `/thumbnail?type=persona&file=${encodeURIComponent(avatar)}`;
                            const header = { ...(latest.snapshot.header ?? {}), chat_metadata: { ...latest.snapshot.chatMetadata, tainted: true } };
                            const lifecycle = { performed: false, reason: live ? 'awaiting-browser' : 'approval-required', events: ['message_sent', 'user_message_rendered', 'group_wrapper_started', 'group_wrapper_finished'] };
                            messageIndex = latest.snapshot.messages.length;
                            current.snapshot = { groupId: selection.groupId, chatId: selection.chatId, messageIndex, text: '', sourceRawResult: '', sourceQuietUserMessage: { state: 'attempted' }, ...(live ? {} : { requiresReview: true }), sourceUiLifecycle: lifecycle };
                            transcriptAttempted = true;
                            // Persist intent before the atomic write. A crash or failed
                            // receipt can never become a replayable predispatch failure.
                            persistGeneration(session.directories, current);
                            writeChat(chatPath, [header, ...latest.snapshot.messages, message]);
                            current.committed = true;
                            current.snapshot.sourceQuietUserMessage = { state: 'committed' };
                            persistGeneration(session.directories, current);
                            publication = { message, metadata: header.chat_metadata };
                            return publication;
                        });
                        if (stopped()) throw outcome(current);
                        if (live) {
                            await options.onUserMessage({ ...publication, messageIndex });
                            if (stopped()) throw outcome(current);
                            current.snapshot!.sourceQuietUserMessage = { state: 'committed', rendered: true };
                            persistGeneration(session.directories, current);
                            await host.emit('group_wrapper_started', [{ selected_group: selection.groupId, type: 'quiet' }]);
                            if (stopped()) throw outcome(current);
                            await finishWrapper();
                            current.snapshot!.sourceUiLifecycle = { performed: true, events: ['message_sent', 'user_message_rendered', 'group_wrapper_started', 'group_wrapper_finished'] };
                            persistGeneration(session.directories, current);
                            result = await output();
                            if (stopped()) throw outcome(current);
                            if (result !== '') throw new ApiError(409, 'conflict', 'Source empty-activation cleanup must retain the empty result.');
                        }
                        setFinalText(current, '');
                        complete(current, current.snapshot!, { committed: true });
                        return;
                    }
                    const card = characters[characterIndex];
                    character = { name: card.name, data: card.data };
                    nativeOptions = { characterId: card.avatar.slice(0, -4), chatId: selection.chatId!, groupContext: { group, characters, characterIndex } };
                    await host.emit('group_wrapper_started', [{ selected_group: selection.groupId, type: 'quiet' }]);
                    if (stopped()) throw outcome(current);
                    await host.emit('group_member_drafted', [characterIndex]);
                    if (stopped()) throw outcome(current);
                    // Generate's group delegation intentionally drops quietToLoud,
                    // skipWIAN, quietName and force_name2 before the nested call.
                    const nestedOptions = { automatic_trigger: false, ...Object.fromEntries(Object.entries(eventOptions).filter(([key]) => ['quiet_prompt', 'force_chid', 'quietImage'].includes(key))) };
                    await host.emit('generation_started', ['quiet', { ...nestedOptions }, false]);
                    if (stopped()) throw outcome(current);
                    await host.emit(event_types.GENERATION_AFTER_COMMANDS, ['quiet', { ...nestedOptions }, false]);
                    if (stopped()) throw outcome(current);
                    if (options.hasBackendConnection) {
                        const connected = await options.hasBackendConnection();
                        if (stopped()) throw outcome(current);
                        if (typeof connected !== 'boolean') throw new ApiError(400, 'validation', 'Source connection observation must return a boolean.');
                        if (!connected) {
                            returnedUndefined = true;
                            await finishWrapper();
                            complete(current, { groupId: selection.groupId, chatId: selection.chatId, messageIndex: null, text: '', sourceGroupReturnedUndefined: true }, { committed: false });
                            return;
                        }
                    }
                }
                if (!conversation) {
                    await options.onControlsActivated();
                    if (stopped()) throw outcome(current);
                }
                const filePrefixes = resolveSourceQuietFilePrefixes(session, chat);
                const publishEffects = async (effects: MacroEffects | undefined) => {
                    if (stopped()) throw outcome(current);
                    const publish = () => { if (stopped()) throw outcome(current); persistMacroEffects(session, chatPath, chat, effects); };
                    if (options.withMacroEffects && (effects?.localDirty || effects?.globalDirty)) await options.withMacroEffects(publish, effects.localDirty ? effects.metadata : undefined, effects.globalDirty ? effects.globals : undefined);
                    else publish();
                    if (stopped()) throw outcome(current);
                };
                stage(current, 'prompt');
                const extensionPrompts = await collectNativeHelperExtensionPrompts(session, selection, current.controller.signal);
                if (stopped()) throw outcome(current);
                const assertWorldInfoActive = () => { if (stopped()) throw outcome(current); };
                const worldInfoListeners = options.worldInfoListeners?.(current, assertWorldInfoActive);
                assertWorldInfoActive();
                const guardWorldInfoListener = <Args extends unknown[], Result>(listener: ((...args: Args) => Promise<Result>) | undefined) => listener && (async (...args: Args) => {
                    assertWorldInfoActive();
                    const result = await listener(...args);
                    assertWorldInfoActive();
                    return result;
                });
                const built = await buildPrompt(session, character.data, chat, {
                    type: 'quiet', input: config.quietPrompt, overrides: config.responseLength === undefined ? {} : { maxTokens: config.responseLength },
                    readSourceIgnoredMessages: host.readIgnoredMessages && (() => host.readIgnoredMessages!()),
                    ...nativeOptions, sourceQuiet: { skipWIAN: conversation ? false : config.skipWIAN, filePrefixes, quietImage: config.quietImage, ...(conversation ? {} : { quietToLoud: config.quietToLoud, quietName: config.quietName, force_name2: true }) }, extensionPrompts,
                    ...(worldInfoListeners ? {
                        onWorldInfoEntriesLoaded: guardWorldInfoListener(worldInfoListeners.onWorldInfoEntriesLoaded),
                        onWorldInfoScanDone: guardWorldInfoListener(worldInfoListeners.onWorldInfoScanDone),
                        onWorldInfoActivated: guardWorldInfoListener(worldInfoListeners.onWorldInfoActivated),
                        onWorldInfoExternalReset: guardWorldInfoListener(worldInfoListeners.onWorldInfoExternalReset),
                    } : {}),
                    publishWorldInfoMacroEffects: publishEffects,
                    worldInfoSignal: current.controller.signal,
                });
                if (stopped()) throw outcome(current);
                const textCompletion = session.settings.main_api !== 'openai';
                await publishEffects(built.macroEffects);
                if (textCompletion) {
                    await prepareNativeHelperPrompt(session, built, stopped, (event, args) => host.emit(event, args));
                    if (stopped()) throw outcome(current);
                    await host.emit(event_types.GENERATE_AFTER_DATA, [built.providerRequest, false]);
                } else {
                    const messages = validateSourceQuietMessages(built.messages);
                    const event = { chat: messages, dryRun: false };
                    stagePromptMessages(built, event);
                    await host.emit('chat_completion_prompt_ready', [event]);
                    if (stopped()) throw outcome(current);
                    const data = { prompt: validateSourceQuietMessages(event.chat) };
                    await host.emit(event_types.GENERATE_AFTER_DATA, [data, false]);
                    if (stopped()) throw outcome(current);
                    built.providerRequest.messages = validateSourceQuietMessages(data.prompt);
                }
                if (stopped()) throw outcome(current);
                built.providerRequest.stream = false;
                const stops = await runNativeText(session, character.data, chat, { ...nativeOptions, mode: 'helperStops', type: 'quiet', ephemeralStoppingStrings: options.getEphemeralStoppingStrings() }) as { stoppingStrings: string[]; macroEffects: MacroEffects };
                await publishEffects(stops.macroEffects);
                if (textCompletion) {
                    if (session.settings.main_api === 'kobold' || session.settings.main_api === 'koboldhorde') built.providerRequest.stop_sequence = stops.stoppingStrings;
                    else if (session.settings.main_api === 'textgenerationwebui') built.providerRequest.stop = built.providerRequest.stopping_strings = stops.stoppingStrings;
                    else built.providerRequest.stop = stops.stoppingStrings;
                } else applyProviderStoppingStrings(built.providerRequest, stops.stoppingStrings);
                stage(current, 'provider');
                if (!textCompletion) built.providerRequest.assistant_prefill = await prepareProviderMacros(session, character.data, chat, { ...nativeOptions, type: 'quiet', input: config.quietPrompt }, publishEffects, stopped);
                if (stopped()) throw outcome(current);
                const release = textCompletion ? undefined : registerProviderSettingsReady(current, settings => host.emit('chat_completion_settings_ready', [settings]), validateSourceQuietMessages);
                let completion;
                try { completion = await runSessionCompletion(request, built.providerRequest, current, session); }
                catch (error) {
                    if (current.providerDispatched && !stopped()) options.onUnblocked();
                    throw error;
                } finally { release?.(); }
                if (stopped()) throw outcome(current);
                if (!completion.response) throw new ApiError(502, 'unknown', 'The provider did not return a complete source quiet response envelope. No request was replayed.');
                const source = textCompletion ? session.settings.main_api : session.settings.oai_settings?.chat_completion_source ?? 'openai';
                const text = config.jsonSchema ? sourceCompletionJson(completion.response, schemaSource, completion.text, config.jsonSchema.returnInvalid ?? false, schemaPowerUser) : sourceCompletionText(completion.response, source, completion.text);
                const reasoning = config.jsonSchema || textCompletion ? '' : extractSourceQuietReasoning(completion.response, source, !!session.settings.oai_settings?.show_thoughts);
                result = await options.onOutput({ sourceQuiet: true, text, reasoning, quietToLoud: conversation ? false : config.quietToLoud, trimToSentence: config.trimToSentence, removeReasoning: config.removeReasoning, ...(conversation ? { sourceGroup: true } : {}), ...(config.jsonSchema ? { schema: true } : {}) });
                if (stopped()) throw outcome(current);
                if (typeof result !== 'string') throw new ApiError(502, 'unknown', 'Source quiet output acknowledgement must return a string.');
                await finishWrapper();
                setFinalText(current, result);
                complete(current, { ...(selection.groupId ? { groupId: selection.groupId } : { characterId: selection.characterId }), chatId: selection.chatId, messageIndex: null, text: result, reasoning: current.reasoning, sourceRawResult: result }, { committed: false });
            });
        } catch (error) {
            try { await finishWrapper(); } catch (finishError) { error = finishError; }
            if (!shouldStopGeneration(current)) {
                const known = error instanceof ApiError ? error : undefined;
                fail(current, transcriptAttempted || presentationAttempted || current.providerDispatched && known?.code !== 'provider' && known?.code !== 'unsupported' ? 'unknown' : known?.code ?? 'internal', known?.message ?? 'Source quiet generation failed before completion. Inspect the journal; no request was replayed.', false);
            }
        } finally {
            releaseVariables?.();
            if (!isTerminal(current.status) && !current.cancelRequested) cancel(current);
            endGeneration(current);
            finishNativeHelperPromptGeneration(session, selection, current.status === 'done' || current.status === 'cancelled' && current.cancelOutcome !== 'unknown');
        }
        if (current.status !== 'done' || result === undefined && !returnedUndefined) throw outcome(current);
        if (!transcriptAttempted || options.allowLiveTranscript) assertActive();
        return result;
    }
    return { generate, generateQuietPrompt, dispose() { if (disposed) return; disposed = true; if (record && !isTerminal(record.status)) cancel(record); } };
}
