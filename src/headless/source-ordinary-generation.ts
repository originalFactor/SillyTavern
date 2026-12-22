import type { Request } from 'express';
import { z } from 'zod';
import { ApiError } from './contract.js';
import { cancel, createGeneration, fail, generationUrls, isTerminal, shouldStopGeneration, type GenerationRecord } from './generation-store.js';
import { prepareProviderSession, singleChoiceProviderSession } from './provider.js';
import { prepareNativeHelperPrompt, runGeneration } from './runtime.js';
import { collectNativeHelperExtensionPrompts, type NativeGenerationOptions } from './tavern-helper-generation.js';
import type { NativeHelperHost } from './tavern-helper-host-types.js';
import { event_types } from './extension-runtime/events.js';
import { createCharacterMessage, listCharactersSync, readCharacter, readChat, resolveChatPath } from './session.js';
import { buildPrompt } from './prompt.js';
import { chatSampling } from './chat-sampling.js';
import { captureTavernHelperWorldInfoListeners } from './tavern-helper-runtime.js';
import type { WorldInfoListeners } from './world-info-runtime/loaded-callback.js';
import { readHelperMacroConversation } from './tavern-helper-context.js';
import { validateSourceQuietMessages } from './source-quiet-messages.js';
import { resolveSourceQuietFilePrefixes } from './tavern-helper-files.js';
import type { SourceGenerationHooks } from './runtime.js';
import type { SourceOrdinaryTranscriptPublication } from './source-stream-types.js';
import { prepareSourceGroupAdmission, runSourceOrdinaryGroup } from './source-ordinary-group.js';
import { createSession } from './session.js';
import type { SourceQuietTranscriptPublication } from './source-quiet-generation.js';
import { sourceAttachmentFiles, type SourceTextAttachment } from './source-text-attachments.js';

const jsonSchema = z.object({ name: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/), description: z.string().max(4096).optional(), value: z.record(z.string(), z.unknown()), strict: z.boolean().optional(), returnInvalid: z.boolean().optional() }).strict();
const sourceOptions = z.object({
    automatic_trigger: z.boolean().optional(), force_name2: z.boolean().optional(),
    quiet_prompt: z.string().max(1_048_576).optional(), quietToLoud: z.boolean().optional(),
    skipWIAN: z.boolean().optional(), force_chid: z.number().int().nonnegative().safe().nullable().optional(),
    quietImage: z.unknown().optional(), quietName: z.string().max(200).nullable().optional(),
    jsonSchema: z.unknown().optional(), depth: z.number().int().nonnegative().safe().optional(),
}).strict();
const sourceConfig = z.object({
    type: z.enum(['normal', 'regenerate', 'continue', 'swipe', 'quiet', 'impersonate']).optional(),
    options: sourceOptions.optional(), input: z.string().max(1_048_576), dryRun: z.boolean(),
}).strict();
export type SourceOrdinaryType = Exclude<NonNullable<z.infer<typeof sourceConfig>['type']>, 'quiet'>;
export type SourceOrdinaryResult = String & { readonly messageChunk: string; readonly fromStream?: true };
export type SourceOrdinaryGenerationOptions = {
    callerKey: string;
    sourceSpeaker?: SourceGenerationHooks['sourceSpeaker'];
    onAdmission(record: GenerationRecord): void;
    authorizeDispatch(value: { record: GenerationRecord; type: SourceOrdinaryType; input: string }): Promise<void>;
    cleanUpMessage(text: string, type: SourceOrdinaryType, reasoning?: string, swipeStream?: boolean, streamFinal?: true): Promise<string | { text: string; reasoning: string }>;
    onSourceStream?: SourceGenerationHooks['onSourceStream'];
    functionTools?(depth: number): Promise<unknown>;
    onClientToolBatch?(batch: unknown, catalog: Record<string, any>[]): Promise<void>;
    onSourceToolRound?(depth: number): Promise<void>;
    withMacroEffects?: NativeGenerationOptions['withMacroEffects'];
    allowLiveTranscript?: boolean;
    peekGroupInput?(): Promise<unknown>;
    prepareGroupUserInput?(): Promise<unknown>;
    onEmptyGroup?(): Promise<string | undefined>;
    onGroupUserMessage?(value: SourceQuietTranscriptPublication & { messageIndex: number }): Promise<void>;
    withGroupUserEffects?(publish: () => SourceQuietTranscriptPublication): Promise<void>;
    shouldAutoContinue?(messageChunk: string): Promise<unknown>;
    worldInfoListeners?: NativeGenerationOptions['worldInfoListeners'];
    dryRunWorldInfoListeners?: (assertActive: () => void) => WorldInfoListeners;
    withTranscriptEffects?: (publish: () => SourceOrdinaryTranscriptPublication) => Promise<void>;
    onControlsActivated?(): Promise<void>;
    onUnblocked?(): void;
    onDryRunGroupSelection?(index: number | null): Promise<void>;
    processCommands?(): Promise<unknown>;
    hasBackendConnection?(): Promise<boolean>;
    takeInput?(type: 'normal' | 'continue'): Promise<unknown>;
    onImpersonateInput?(text: string): Promise<void>;
    /** Native /regenerateGroup projection; direct source Generate keeps its wrapper semantics. */
    replaceGroupBatch?: boolean;
};
export type SourceOrdinaryGeneration = { generate(config: unknown): Promise<string | SourceOrdinaryResult | undefined>; dispose(): void };

/** Durable source Generate, not Helper's transient quiet generation API. */
export function createSourceOrdinaryGeneration(host: NativeHelperHost, request: Request, options: SourceOrdinaryGenerationOptions): SourceOrdinaryGeneration {
    const original = host.session(), selection = { ...host.selection() };
    let disposed = false, running = false, record: GenerationRecord | undefined;
    const controller = new AbortController();
    function assertActive(): void {
        try {
            if (disposed) throw new ApiError(409, 'conflict', 'The source ordinary generation owner was disposed.');
            host.assertActive();
            const current = host.session(), selected = host.selection();
            if (current.handle !== original.handle || current.directories.root !== original.directories.root || selected.characterId !== selection.characterId || selected.groupId !== selection.groupId || selected.chatId !== selection.chatId) throw new ApiError(409, 'conflict', 'The source ordinary generation account or conversation changed.');
            if (record && (record.cancelRequested || record.status === 'cancelled')) throw new ApiError(409, 'conflict', 'The source ordinary generation was stopped.');
        } catch (error) {
            if (record && !isTerminal(record.status)) cancel(record);
            throw error;
        }
    }
    async function dryRun(config: z.infer<typeof sourceConfig> & { type: SourceOrdinaryType | 'quiet' }): Promise<undefined> {
        const session = host.session();
        const conversation = selection.groupId ? readHelperMacroConversation(session, selection) : undefined;
        const groupContext = conversation?.options.groupContext;
        let characterId = selection.characterId;
        if (groupContext) {
            const member = groupContext.group.members.find((avatar: string) => !groupContext.group.disabled_members.includes(avatar) && groupContext.characters.some((card: any) => card.avatar === avatar));
            if (!member) { await options.onDryRunGroupSelection?.(null); assertActive(); return undefined; }
            groupContext.characterIndex = groupContext.characters.findIndex((card: any) => card.avatar === member);
            groupContext.characterName = '';
            characterId = member.slice(0, -4);
            const catalog = listCharactersSync(session);
            await options.onDryRunGroupSelection?.(catalog.findIndex(card => card.avatar === member));
            assertActive();
        }
        const character = groupContext ? groupContext.characters[groupContext.characterIndex] : await readCharacter(session, characterId!);
        assertActive();
        const chat = conversation?.chat ?? readChat(resolveChatPath(session, characterId!, selection.chatId!));
        if (!conversation && chat.length === 0) chat.push({ chat_metadata: {} }, createCharacterMessage(character.name, character.data.first_mes ?? ''));
        // Regenerate retains saved history in dry-run. Swipe filters only the
        // prompt projection, leaving all rows available to source macros.
        const extensionPrompts = await collectNativeHelperExtensionPrompts(session, selection, controller.signal);
        assertActive();
        const listeners = options.dryRunWorldInfoListeners?.(assertActive) ?? captureTavernHelperWorldInfoListeners(session, assertActive);
        const guard = <Args extends unknown[], Result>(listener: ((...args: Args) => Promise<Result>) | undefined) => listener && (async (...args: Args) => {
            assertActive(); const result = await listener(...args); assertActive(); return result;
        });
        const built = await buildPrompt(session, character.data, chat, {
            type: config.type, input: '', characterId, chatId: selection.chatId, groupContext,
            overrides: chatSampling(chat), extensionPrompts, macroChat: chat, preview: true, sourceDryRun: true,
            readSourceIgnoredMessages: host.readIgnoredMessages && (() => host.readIgnoredMessages!()),
            sourceQuietPrompt: config.options?.quiet_prompt, sourceSkipWIAN: config.options?.skipWIAN,
            sourceOrdinary: { input: '', quietImage: config.options?.quietImage, filePrefixes: resolveSourceQuietFilePrefixes(session, chat, config.type === 'swipe') },
            nativeContext: { ...host.nativeContext, input: config.options?.depth ? '' : config.input, lastGenerationType: config.type },
            onWorldInfoEntriesLoaded: guard(listeners?.onWorldInfoEntriesLoaded),
            onWorldInfoScanDone: guard(listeners?.onWorldInfoScanDone),
            onWorldInfoExternalReset: guard(listeners?.onWorldInfoExternalReset),
            worldInfoSignal: controller.signal,
        });
        assertActive();
        await prepareNativeHelperPrompt(session, built, () => disposed, async (event, args) => {
            assertActive(); await host.emit(event, args); assertActive();
        }, true);
        assertActive();
        const data = session.settings.main_api === 'openai' ? { prompt: built.messages } : built.providerRequest;
        await host.emit(event_types.GENERATE_AFTER_DATA, [data, true]);
        assertActive();
        if (session.settings.main_api === 'openai') validateSourceQuietMessages(data.prompt);
        // Assembly effects are discarded. No provider admission, transcript
        // publication or textarea consumption is performed for this preview.
        return undefined;
    }
    async function generate(value: unknown): Promise<string | SourceOrdinaryResult | undefined> {
        let ranGeneration = false, attachmentFiles: SourceTextAttachment[] = [];
        assertActive();
        if (running) throw new ApiError(409, 'conflict', 'This source ordinary generation owner is already running.');
        const parsed = sourceConfig.safeParse(value);
        if (!parsed.success) throw new ApiError(400, 'validation', 'Invalid or unsupported source ordinary generation configuration.');
        const sourceType = parsed.data.type;
        const config = { ...parsed.data, type: sourceType ?? 'normal' }, source = config.options ?? {};
        if (Buffer.byteLength(JSON.stringify(config)) > 6 * 1024 * 1024) throw new ApiError(413, 'validation', 'Source ordinary generation configuration exceeds its bound.');
        // Quiet is a readonly preview here, never an ordinary send or reply.
        // Its non-dry path belongs to the separate source quiet runtime.
        if (config.type === 'quiet' && !config.dryRun) throw new ApiError(422, 'unsupported', 'Source quiet provider work requires the source quiet generation runtime. No transcript or provider request was written.');
        if (config.type === 'impersonate' && !config.dryRun && !options.onImpersonateInput) throw new ApiError(422, 'unsupported', 'Source impersonation requires its owned composer input adapter. No provider request was sent.');
        // Chat Completion never formats the text-only name/quiet output line.
        // Structured output is consumed only after the dry-run return.
        let schema: z.infer<typeof jsonSchema> | undefined;
        if (!config.dryRun && source.jsonSchema != null) {
            const parsedSchema = jsonSchema.safeParse(source.jsonSchema);
            if (!parsedSchema.success) throw new ApiError(400, 'validation', 'Invalid source ordinary JSON schema.');
            if (Buffer.byteLength(JSON.stringify(parsedSchema.data.value)) > 1_048_576) throw new ApiError(413, 'validation', 'Source ordinary JSON schema exceeds its bound.');
            schema = structuredClone(parsedSchema.data);
            source.jsonSchema = schema;
        }
        const targetId = selection.groupId ?? selection.characterId;
        if (!targetId || !selection.chatId) throw new ApiError(409, 'conflict', 'Select a native conversation before source ordinary generation.');
        const recursive = Boolean(source.depth);
        running = true;
        try {
            // Source excludes quietName, jsonSchema and depth from lifecycle options.
            const eventOptions = Object.fromEntries(Object.entries(source).filter(([key]) => !['quietName', 'jsonSchema', 'depth'].includes(key)));
            await host.emit(event_types.GENERATION_STARTED, [sourceType, { ...eventOptions }, config.dryRun]);
            assertActive();
            if (!config.dryRun && !recursive && (config.type === 'normal' || config.type === 'continue' || config.type === 'impersonate')) {
                if (options.processCommands) {
                    const interrupted = await options.processCommands();
                    assertActive();
                    if (typeof interrupted !== 'boolean') throw new ApiError(400, 'validation', 'Source ordinary command processing must return a boolean.');
                    if (interrupted) { options.onUnblocked?.(); return undefined; }
                } else if (config.input.trimStart().startsWith('/')) {
                    throw new ApiError(422, 'unsupported', 'Source ordinary slash-command processing is not available in the durable runtime. No provider request was sent.');
                }
            }
            await host.emit(event_types.GENERATION_AFTER_COMMANDS, [sourceType, { ...eventOptions }, config.dryRun]);
            assertActive();
            if (config.dryRun) return await dryRun(config);
            if (options.hasBackendConnection) {
                const connected = await options.hasBackendConnection(); assertActive();
                if (typeof connected !== 'boolean') throw new ApiError(400, 'validation', 'Source connection observation must return a boolean.');
                if (!connected) return undefined;
            }
            const type = config.type as SourceOrdinaryType; // Non-dry quiet was rejected before lifecycle callbacks.
            if (!selection.groupId && !recursive && (config.type === 'normal' || config.type === 'continue')) {
                if (options.takeInput) {
                    const handoff = await options.takeInput(config.type);
                    assertActive();
                    if (typeof handoff === 'string') {
                        if (handoff.length > 1_048_576) throw new ApiError(400, 'validation', 'Source ordinary input must be a bounded literal string.');
                        config.input = handoff;
                    } else if (handoff && typeof handoff === 'object' && !Array.isArray(handoff)) {
                        const input = (handoff as Record<string, unknown>).input;
                        if (typeof input !== 'string' || input.length > 1_048_576 || Object.keys(handoff).some(key => !['input', 'files'].includes(key))) throw new ApiError(400, 'validation', 'Source ordinary input handoff is invalid.');
                        config.input = input;
                        attachmentFiles = sourceAttachmentFiles((handoff as Record<string, unknown>).files);
                    } else throw new ApiError(400, 'validation', 'Source ordinary input handoff is invalid.');
                    if (source.automatic_trigger && attachmentFiles.length) throw new ApiError(400, 'validation', 'Automatic source turns cannot consume pending attachments.');
                    if (Buffer.byteLength(JSON.stringify({ config, attachmentFiles })) > 6 * 1024 * 1024) throw new ApiError(413, 'validation', 'Source ordinary generation input exceeds its bound after handoff.');
                }
                if (!options.processCommands && config.input.trimStart().startsWith('/')) throw new ApiError(422, 'unsupported', 'Source ordinary slash-command processing is not available in the durable runtime. No provider request was sent.');
            }
            const groupInput = selection.groupId && options.peekGroupInput ? await options.peekGroupInput() : config.input;
            assertActive();
            if (typeof groupInput !== 'string' || groupInput.length > 1_048_576) throw new ApiError(400, 'validation', 'Source group activation requires bounded literal textarea input.');
            const groupAdmission = selection.groupId ? prepareSourceGroupAdmission(original, selection.groupId, selection.chatId, type, groupInput, source.force_chid, options.replaceGroupBatch === true) : undefined;
            const session = groupAdmission && !groupAdmission.members.length ? createSession(request) : await prepareProviderSession(request, {
                retainResponse: 'one-shot',
                useActiveReplyCount: type !== 'continue' && type !== 'impersonate',
                retainChoices: type !== 'continue' && type !== 'impersonate',
                ...(schema ? { jsonSchema: { name: schema.name, value: schema.value, ...(schema.description === undefined ? {} : { description: schema.description }), ...(schema.strict === undefined ? {} : { strict: schema.strict }) } } : {}),
            });
            assertActive();
            if (session.handle !== original.handle || session.directories.root !== original.directories.root) throw new ApiError(409, 'conflict', 'The authenticated source ordinary generation account changed before admission.');
            const speaker = options.sourceSpeaker;
            const created = createGeneration({ handle: session.handle, clientRequestId: options.callerKey, characterId: targetId, chatId: selection.chatId, type, targetKind: selection.groupId ? 'group' : 'character', directories: session.directories,
                requestIdentity: { sourceMethod: 'Generate', ...parsed.data, input: groupAdmission?.input ?? config.input,
                    ...(speaker ? { speaker: { id: speaker.id, revision: speaker.revision } } : {}),
                    ...(attachmentFiles.length ? { files: attachmentFiles } : {}), ...(groupAdmission ? { sourceGroupMembers: groupAdmission.members, ...(options.replaceGroupBatch ? { replaceGroupBatch: true } : {}) } : {}) } });
            if (created.existing) {
                options.onAdmission(created.record);
                throw new ApiError(409, 'conflict', 'The source ordinary caller key is already admitted; observe its journal instead of dispatching again.', { retryable: false, details: { requestId: created.record.requestId, clientRequestId: created.record.clientRequestId, ...generationUrls(created.record.requestId) } });
            }
            const current = created.record;
            record = current;
            if (speaker) current.sourceSpeakerId = speaker.id;
            options.onAdmission(current);
            assertActive();
            const worldInfoListeners = options.worldInfoListeners?.(current, assertActive);
            const sourceInput = !recursive && (type === 'normal' || type === 'continue') ? config.input : '';
            const input = !recursive && !source.automatic_trigger
                ? type === 'normal' ? config.input || (attachmentFiles.length || session.settings.main_api !== 'openai' ? '' : String(session.settings.oai_settings?.send_if_empty ?? '').trim()) : type === 'continue' ? config.input : ''
                : '';
            const runtimeInput = {
                characterId: targetId, chatId: selection.chatId,
                sourceSpeaker: speaker,
                readSourceIgnoredMessages: host.readIgnoredMessages && (() => host.readIgnoredMessages!()),
                type, input, stream: true, overrides: {},
                sourceQuietPrompt: source.quiet_prompt, sourceSkipWIAN: source.skipWIAN,
                ...(schema ? { sourceJsonSchema: { returnInvalid: schema.returnInvalid } } : {}),
                nativeContext: { ...host.nativeContext, input: sourceInput, lastGenerationType: type },
                assertActive, sourceLifecycleStarted: true,
                sourceOrdinary: { input: sourceInput, ...(attachmentFiles.length ? { files: attachmentFiles } : {}), quietImage: source.quietImage, depth: source.depth ?? 0, eventOptions: Object.fromEntries(Object.entries(source).filter(([key]) => !['quietName', 'jsonSchema', 'depth'].includes(key))), ...(recursive ? { recursive: true } : {}) },
                sourceFunctionTools: options.functionTools,
                onSourceToolBatch: options.onClientToolBatch,
                onSourceToolRound: options.onSourceToolRound,
                sourceToolLiveTranscript: options.allowLiveTranscript === true,
                onSourceResult: async (text: string, sourceType: SourceOrdinaryType, reasoning?: string, swipeStream?: boolean, streamFinal?: true) => {
                    assertActive();
                    const messageChunk = await (streamFinal ? options.cleanUpMessage(text, sourceType, undefined, undefined, streamFinal)
                        : swipeStream !== undefined ? options.cleanUpMessage(text, sourceType, undefined, swipeStream)
                            : reasoning === undefined ? options.cleanUpMessage(text, sourceType) : options.cleanUpMessage(text, sourceType, reasoning));
                    assertActive();
                    return messageChunk;
                },
                onSourceStream: options.onSourceStream && (async (payload: Parameters<NonNullable<SourceGenerationHooks['onSourceStream']>>[0]) => {
                    assertActive();
                    const result = await options.onSourceStream!(payload);
                    assertActive();
                    return result;
                }),
                onSourceControls: options.onControlsActivated,
                onImpersonateInput: options.onImpersonateInput,
                emitSourceEvent: async (event: string, args: unknown[]) => {
                    assertActive();
                    await host.emit(event, args);
                    assertActive();
                },
                onSettingsReady: async (settings: Record<string, unknown>) => {
                    assertActive();
                    if (session.settings.main_api === 'openai') await host.emit(event_types.CHAT_COMPLETION_SETTINGS_READY, [settings]);
                    assertActive();
                    if (shouldStopGeneration(current)) return;
                    const recursiveToolRound = current.snapshot?.sourceToolRound?.phase === 'recursive';
                    await options.authorizeDispatch({ record: current, type: recursiveToolRound ? 'normal' : type, input: recursiveToolRound ? '' : sourceInput });
                    assertActive();
                    // Provider rechecks the journal after this awaited hook too.
                    if (shouldStopGeneration(current)) throw new ApiError(409, 'conflict', 'Source ordinary generation stopped before provider dispatch.');
                },
                withMacroEffects: options.withMacroEffects, worldInfoListeners,
                withTranscriptEffects: options.withTranscriptEffects,
            };
            if (groupAdmission) {
                ranGeneration = true;
                await runSourceOrdinaryGroup({ host, session, record: current, groupId: selection.groupId!, chatId: selection.chatId, type, sourceType, source, admission: groupAdmission, options, assertActive,
                    runTurn: async turn => runGeneration(request, turn.type === 'continue' ? singleChoiceProviderSession(session) : session, current, { ...runtimeInput,
                        characterId: turn.sourceGroupTurn.avatar.slice(0, -4), groupId: selection.groupId,
                        type: turn.type, input: turn.input, sourceSkipWIAN: undefined,
                        sourceOrdinary: { input: turn.sourceInput, ...(turn.files?.length ? { files: turn.files } : {}), quietImage: source.quietImage, depth: 0, eventOptions: Object.fromEntries(Object.entries(source).filter(([key]) => ['quiet_prompt', 'force_chid', 'quietImage'].includes(key))) },
                        nativeContext: { ...host.nativeContext, input: turn.sourceInput, lastGenerationType: turn.type },
                        sourceGroupTurn: turn.sourceGroupTurn,
                        withTranscriptEffects: async publish => {
                            turn.assertTranscript();
                            if (options.withTranscriptEffects) await options.withTranscriptEffects(() => { turn.assertTranscript(); const receipt = publish(); turn.acceptTranscript(); return receipt; });
                            else { publish(); turn.acceptTranscript(); }
                        },
                        onSettingsReady: async settings => {
                            assertActive();
                            if (session.settings.main_api === 'openai') await host.emit(event_types.CHAT_COMPLETION_SETTINGS_READY, [settings]);
                            assertActive();
                            if (shouldStopGeneration(current)) return;
                            turn.assertTranscript();
                            const recursiveToolRound = current.snapshot?.sourceToolRound?.phase === 'recursive';
                            await options.authorizeDispatch({ record: current, type: recursiveToolRound ? 'normal' : turn.type, input: recursiveToolRound ? '' : turn.sourceInput }); assertActive();
                            turn.assertTranscript();
                        },
                    }),
                });
            }
            ranGeneration = true;
            const result = groupAdmission ? undefined : await runGeneration(request, session, current, runtimeInput);
            if (current.status !== 'done') {
                const code = current.status === 'unknown' || current.cancelOutcome === 'unknown' ? 'unknown' : current.error?.code === 'unsupported' || current.error?.code === 'provider' || current.error?.code === 'validation' || current.error?.code === 'storage' ? current.error.code : 'conflict';
                throw new ApiError(409, code, current.error?.message ?? 'Source ordinary generation stopped or did not complete. Inspect the durable observation; no automatic replay was performed.', { retryable: false, details: { requestId: current.requestId, clientRequestId: current.clientRequestId, ...generationUrls(current.requestId) } });
            }
            if (current.snapshot?.sourceOrdinaryUndefined === true || current.snapshot?.sourceGroupReturnedUndefined === true) { options.onUnblocked?.(); return undefined; }
            const ordinary = current.snapshot?.sourceOrdinaryResult;
            if (ordinary && typeof ordinary.text === 'string' && typeof ordinary.messageChunk === 'string') {
                const boxed = new String(ordinary.text) as SourceOrdinaryResult;
                Object.defineProperties(boxed, {
                    messageChunk: { value: ordinary.messageChunk },
                    ...(ordinary.fromStream === true ? { fromStream: { value: true } } : {}),
                });
                options.onUnblocked?.();
                return boxed;
            }
            if (typeof result === 'string') options.onUnblocked?.();
            if (groupAdmission && typeof current.snapshot?.sourceRawResult === 'string') { options.onUnblocked?.(); return current.snapshot.sourceRawResult; }
            return result;
        } catch (error) {
            if (record && !isTerminal(record.status)) {
                const known = error instanceof ApiError ? error : undefined;
                fail(record, record.providerDispatched ? 'unknown' : known?.code ?? 'internal', known?.message ?? 'Source ordinary generation failed. Inspect the durable journal; no automatic replay was performed.', false);
            }
            if (ranGeneration && record?.providerDispatched && !record.cancelRequested && record.status !== 'cancelled' && record.status !== 'done') options.onUnblocked?.();
            throw error;
        } finally {
            running = false;
        }
    }
    return { generate, dispose() { if (disposed) return; disposed = true; controller.abort(); if (record && !isTerminal(record.status)) cancel(record); } };
}
