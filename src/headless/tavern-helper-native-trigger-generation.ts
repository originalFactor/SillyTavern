import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { Request } from 'express';
import { ApiError } from './contract.js';
import { assertChatIdle, publishGenerationMacroVariables, shouldStopGeneration, type GenerationRecord } from './generation-store.js';
import { persistMacroEffects } from './macros.js';
import { countSourceTokens, runNativeText } from './prompt.js';
import { listCharactersSync, readCharacterSync, readSettings } from './session.js';
import { publicConfiguration } from './redaction.js';
import { findNativeSlashCharacter } from './slash-character-lookup.js';
import { sendNativeSlashMessage } from './tavern-helper-chat-api.js';
import { loadGroupCharactersSync, readGroupConversation } from './group-management.js';
import { resolveNativeGroupMember } from './slash-group-member.js';
import { createSourceOrdinaryGeneration, type SourceOrdinaryGenerationOptions } from './source-ordinary-generation.js';
import { createSourceQuietGeneration } from './source-quiet-generation.js';
import type { SourceOrdinaryResult, SourceOrdinaryType } from './source-ordinary-generation.js';
import { readHelperMacroConversation } from './tavern-helper-context.js';
import { createNativeDisplayApi } from './tavern-helper-display.js';
import type { NativeDisplaySurfaceHandle } from './tavern-helper-display-transport.js';
import type { NativeGenerationOptions } from './tavern-helper-generation.js';
import type { SourceOrdinaryTranscriptPublication } from './source-stream-types.js';
import type { NativeHelperHost } from './tavern-helper-host-types.js';

export type NativeTriggerGenerationOptions = {
    worldInfoListeners?: NativeGenerationOptions['worldInfoListeners'];
    sourceFunctionTools?: NativeGenerationOptions['sourceFunctionTools'];
    processCommands?(text: string, signal: AbortSignal): Promise<void>;
    onGenerationStopped?(callback: () => void): () => void;
};
type ToolSnapshot = {
    tools: Record<string, any>[];
    metadata: Record<string, { displayName: string; stealth: boolean }>;
    onAdmission(record: GenerationRecord): void;
    dispose(): void;
} | undefined;
type TextResult = {
    text: string;
    reasoning?: string;
    messageBias?: string;
    tokenText?: string;
    macroEffects?: { localDirty?: boolean; globalDirty?: boolean; metadata?: Record<string, unknown>; globals?: Record<string, unknown>; originalGlobalDigest?: string };
};

type SourceGenerateType = SourceOrdinaryType | 'quiet';
type SourceGenerateConfig = { type?: SourceGenerateType; options?: Record<string, unknown>; input: string; dryRun: boolean };
type AskTurn = { name: string; reply?: Record<string, any> };

/** Native source Generate and Slash sends share receipts, never Slash's input preclear or delays. */
export function createNativeTriggerGeneration(host: NativeHelperHost, request: Request, options: NativeTriggerGenerationOptions = {}) {
    let disposed = false;
    const invocations = new Set<() => void>();
    const hints = new Set<ReturnType<typeof createNativeDisplayApi>>();
    async function execute(config: SourceGenerateConfig, signal: AbortSignal, slashValue?: string, ask?: AskTurn): Promise<string | SourceOrdinaryResult | undefined> {
            const type = config.type ?? 'normal', direct = slashValue === undefined;
            const command = ask ? 'ask' : direct ? `Generate(${type})` : type === 'normal' ? 'trigger' : type;
            let speaker: SourceOrdinaryGenerationOptions['sourceSpeaker'];
            for (const hint of hints) hint.dispose();
            hints.clear();
            let localHint: ReturnType<typeof createNativeDisplayApi> | undefined;
            const original = host.session(), selection = { ...host.selection() };
            let retired = false, record: GenerationRecord | undefined;
            let generation: { dispose(): void } | undefined;
            let snapshot: ToolSnapshot;
            let groupCharacterIndex: number | undefined;
            let surfaceId: string | undefined;
            let controlsLocked = false;
            let controlReceipt: Promise<void> = Promise.resolve();
            const assertOwner = () => {
                if (disposed || retired || signal.aborted || record?.cancelRequested) throw new ApiError(409, 'conflict', `Native /${command} was cancelled or its owner retired. No automatic replay is permitted.`);
                host.assertActive();
                const current = host.session(), selected = host.selection();
                if (current.handle !== original.handle || current.directories.root !== original.directories.root || selected.characterId !== selection.characterId || selected.groupId !== selection.groupId || selected.chatId !== selection.chatId) throw new ApiError(409, 'conflict', `Native /${command} account or conversation changed. No automatic replay is permitted.`);
            };
            const checkSpeaker = () => {
                if (speaker && readCharacterSync(original, speaker.id).revision !== speaker.revision) throw new ApiError(409, 'conflict', 'The /ask character changed. Inspect the chat before asking again.');
            };
            const assertActive = () => {
                assertOwner();
                if (record && record.status !== 'done' && shouldStopGeneration(record)) throw new ApiError(409, record.status === 'unknown' || record.cancelOutcome === 'unknown' ? 'unknown' : 'conflict', record.error?.message ?? `Native /${command} stopped. Inspect its durable journal; no request was replayed.`);
            };
            assertActive();
            // Receipt failures and cancellation are never converted to a successful empty pipe.
            const display = createNativeDisplayApi({ ...host, assertActive: assertOwner });
            const api = display.api.nativeDisplay;
            const surface = (ownerOnly = false): NativeDisplaySurfaceHandle => {
                if (ownerOnly) assertOwner(); else assertActive();
                const current = api.getSurface();
                if (!current.connected || current.handle.surfaceId !== surfaceId) throw new ApiError(409, 'conflict', `The native /${command} display disconnected or was replaced. No display operation was replayed.`);
                return current.handle;
            };
            const setControls = async (locked: boolean) => {
                if (locked) assertActive(); else assertOwner();
                await api.setSendButtonsEnabled(surface(!locked), !locked, locked ? record?.requestId : undefined);
                if (locked) assertActive(); else assertOwner();
                controlsLocked = locked;
            };
            const releaseControls = async () => { if (controlsLocked) await setControls(false); };
            const scopedHost: NativeHelperHost = {
                ...host, assertActive,
                async emit(event, args) {
                    await controlReceipt; assertActive();
                    if (event === 'group_member_drafted') {
                        groupCharacterIndex = Number(args[0]);
                        await setControls(true); assertActive();
                    }
                    if (event === 'generation_started' && record) { await setControls(true); assertActive(); }
                    if (event === 'generation_ended' || event === 'group_wrapper_finished') { await releaseControls(); assertActive(); }
                    if (event === 'group_wrapper_finished') groupCharacterIndex = undefined;
                    await host.emit(event, args); assertActive();
                    if (direct && type === 'quiet' && event === 'chat_completion_settings_ready') { await authorizeDispatch(record!, 'quiet', ''); assertActive(); }
                },
            };
            const retire = () => {
                if (retired) return;
                retired = true;
                generation?.dispose();
                snapshot?.dispose();
                snapshot = undefined;
                // Display disposal retires only this bridge's controlId, never a replacement owner.
                display.dispose();
            };
            invocations.add(retire);
            signal.addEventListener('abort', retire, { once: true });
            const conversation = (groupUserInput = false) => {
                assertActive();
                const settings = readSettings(original.directories);
                const session = { ...original, settings, extensionSettings: settings.extension_settings, userName: typeof settings.username === 'string' ? settings.username : original.userName };
                const context = readHelperMacroConversation(session, selection);
                if (speaker) {
                    context.character = speaker.data;
                    context.options.characterId = speaker.id;
                } else if (selection.groupId && groupCharacterIndex !== undefined) {
                    const catalog = loadGroupCharactersSync(session, { members: listCharactersSync(session).map(card => card.avatar) });
                    const card = catalog[groupCharacterIndex];
                    if (!card) throw new ApiError(409, 'conflict', 'The drafted native group character is no longer available.');
                    context.character = { ...card.data, name: card.name };
                    context.options.characterId = card.avatar.slice(0, -4);
                    context.options.groupContext = { ...context.options.groupContext, characters: catalog, characterIndex: groupCharacterIndex };
                } else if (selection.groupId && groupUserInput) {
                    // A submitted user row uses the first available member even
                    // when activation selected nobody; idle Slash APIs still
                    // have no active group speaker.
                    const card = context.options.groupContext?.characters?.[0];
                    if (card) {
                        context.character = { ...card.data, name: card.name };
                        context.options.characterId = card.avatar.slice(0, -4);
                        context.options.groupContext = { ...context.options.groupContext, characterIndex: 0 };
                    }
                }
                return { session, ...context };
            };
            const evaluate = async (mode: string, values: Record<string, unknown>): Promise<TextResult> => {
                const context = conversation(mode === 'sourceGroupInput');
                const result = await runNativeText(context.session, context.character, context.chat, { ...context.options, nativeContext: host.nativeContext, type, mode, ...values }) as TextResult;
                assertActive();
                if (result.macroEffects?.localDirty) {
                    assertChatIdle(original.handle, selection.groupId ?? selection.characterId!, selection.chatId!, original.directories, selection.groupId ? 'group' : 'character', record?.workerActive ? record : undefined);
                }
                persistMacroEffects(context.session, context.file, context.chat, result.macroEffects);
                if (record && result.macroEffects?.localDirty) publishGenerationMacroVariables(record, result.macroEffects.metadata?.variables as Record<string, unknown>);
                if (result.macroEffects?.localDirty) { await refresh(); assertActive(); }
                return result;
            };
            const refresh = async () => {
                await api.refresh(surface()); assertActive();
            };
            const processCommands = async () => {
                const text = await api.readInput(surface()); assertActive();
                if (!text.trimStart().startsWith('/')) return false;
                if (!options.processCommands) throw new ApiError(422, 'unsupported', 'Native source command preprocessing requires its actual owner Slash callback. No provider request was sent.');
                // Consume the rechecked actual composer rather than a stale read. A
                // newer non-command still belongs to Generate's later input handoff.
                const captured = await api.takeSourceInput(surface()); assertActive();
                if (!captured.input.trimStart().startsWith('/')) throw new ApiError(409, 'conflict', 'The source command input changed before preprocessing. No provider request was sent.');
                await options.processCommands(captured.input, signal); assertActive();
                await releaseControls(); assertActive();
                return true;
            };
            const authorizeDispatch = async (admitted: GenerationRecord, generationType: SourceGenerateType, input: string) => {
                assertActive();
                const quietPrompt = config.options?.quiet_prompt;
                const speakerLabel = speaker ? `\nSpeaker: ${speaker.name} (${speaker.avatar})` : '';
                const choice = await api.showDialog(surface(), `Target: ${selection.groupId ? 'group' : 'character'} ${selection.groupId ?? selection.characterId}\nChat: ${selection.chatId}${speakerLabel}\nType: ${generationType}\nInput: ${input}${quietPrompt ? `\nQuiet prompt: ${quietPrompt}` : ''}\nRequest ID: ${admitted.requestId}`, {
                    scroll: true, large: false, wide: false, wider: false, transparent: false,
                    okButton: 'Generate reply', cancelButton: 'Cancel', header: `Native /${command} generation`,
                });
                assertActive();
                if (choice !== 1) throw new ApiError(409, 'conflict', `Native /${command} provider dispatch was not approved. No automatic replay is permitted.`);
                checkSpeaker();
            };
            try {
                const connected = api.getSurface();
                if (!connected.connected) throw new ApiError(409, 'conflict', `/${command} requires an approved connected native display.`);
                surfaceId = connected.handle.surfaceId;
                let forceChId: number | undefined;
                if (!direct) {
                    // These are Slash callback semantics, not public Generate semantics.
                    if (type !== 'regenerate') { await api.writeInput(surface(), ''); assertActive(); }
                    if (ask) {
                        if (selection.groupId || !ask.name) {
                            await api.showToast(surface(), selection.groupId ? 'Cannot run /ask command in a group chat!' : 'You must specify a name of the character to ask.', 'text', '', 'warning');
                            return '';
                        }
                        const found = await findNativeSlashCharacter(scopedHost, ask.name);
                        assertActive();
                        if (!found) {
                            await api.showToast(surface(), 'Character not found.', 'text', '', 'error');
                            return '';
                        }
                        speaker = readCharacterSync(original, found.id);
                        if (speaker.revision !== found.revision) throw new ApiError(409, 'conflict', 'The /ask character changed during lookup.');
                        // The source commits this user message using the original card, even if generation later fails.
                        if (slashValue) {
                            await sendNativeSlashMessage({ ...scopedHost, refreshChatView: expected => display.refreshChatView(expected, surfaceId) },
                                'user', slashValue, { ask: true }, text => text, signal);
                            assertActive(); checkSpeaker();
                        }
                        await api.showToast(surface(), `Asking ${speaker.name} something...`, 'text', '', 'info');
                        assertActive(); checkSpeaker();
                    } else if (type === 'normal' && selection.groupId && selection.chatId && slashValue) {
                        const { group } = readGroupConversation(original, selection.groupId, selection.chatId);
                        const catalog = listCharactersSync(original);
                        const member = slashValue.trim() ? resolveNativeGroupMember(group, catalog, slashValue.trim()) : undefined;
                        if (member) forceChId = catalog.findIndex(card => card.avatar === member.avatar);
                        else host.diagnostic(`No group member found for argument ${slashValue}`);
                    }
                    if (!ask && type === 'normal') { await delay(100, undefined, { signal }); assertActive(); }
                    else if (type === 'regenerate' || type === 'impersonate') { await delay(1, undefined, { signal }); assertActive(); }
                    const quietPrompt = type === 'continue' || type === 'impersonate' ? slashValue!.trim() : '';
                    config = { type, options: { ...(forceChId === undefined ? {} : { force_chid: forceChId }), ...(quietPrompt ? { quiet_prompt: quietPrompt, quietToLoud: true } : {}) }, input: '', dryRun: false };
                }
                const shared = {
                    callerKey: `native-source:${randomUUID()}`,
                    sourceSpeaker: speaker,
                    replaceGroupBatch: !direct && type === 'regenerate' && Boolean(selection.groupId),
                    onAdmission(current: GenerationRecord) {
                        assertActive(); record = current; checkSpeaker();
                        if (controlsLocked) {
                            controlReceipt = setControls(true);
                            void controlReceipt.catch(() => {});
                        }
                    },
                    authorizeDispatch: ({ record, type, input }) => authorizeDispatch(record, type, input),
                    async cleanUpMessage(text: string, type: SourceOrdinaryType, reasoning?: string, swipeStream?: boolean, streamFinal?: true) {
                        const result = await evaluate('sourceOutput', { text, sourceOrdinary: true, sourceType: type, ...(reasoning === undefined ? {} : { reasoning }), swipeStream, streamFinal });
                        assertActive();
                        return reasoning === undefined ? result.text : { text: result.text, reasoning: result.reasoning! };
                    },
                    worldInfoListeners: options.worldInfoListeners,
                    async withMacroEffects(publish: () => void, metadata?: Record<string, unknown>) { assertActive(); publish(); assertActive(); if (metadata) { await refresh(); assertActive(); } },
                    allowLiveTranscript: true,
                    async onImpersonateInput(text: string) { assertActive(); await api.writeInput(surface(), text); assertActive(); },
                    processCommands,
                    async takeInput() { const input = await api.takeSourceInput(surface()); assertActive(); return { ...input, files: input.files ?? [] }; },
                    async peekGroupInput() { const input = await api.readInput(surface()); assertActive(); return input; },
                    async onEmptyGroup() {
                        const approved = surface();
                        localHint = createNativeDisplayApi({ ...host, assertActive() {
                            host.assertActive();
                            const selected = host.selection(), session = host.session();
                            if (disposed || session.handle !== original.handle || session.directories.root !== original.directories.root || selected.characterId !== selection.characterId || selected.groupId !== selection.groupId || selected.chatId !== selection.chatId) throw new ApiError(409, 'conflict', 'The native empty-group display owner retired.');
                        } });
                        hints.add(localHint);
                        await localHint.api.nativeDisplay.showEmptyGroup(approved); assertActive();
                        return undefined;
                    },
                    async prepareGroupUserInput() {
                        groupCharacterIndex = undefined;
                        const captured = await api.takeSourceInput(surface()); assertActive();
                        const result = await evaluate('sourceGroupInput', { text: captured.input }); assertActive();
                        const sendDate = new Date().toISOString();
                        const context = conversation();
                        const tokenCount = context.session.settings.power_user?.message_token_count_enabled
                            ? await countSourceTokens(context.session, { text: result.tokenText!, padding: 0 }, signal) : undefined;
                        assertActive();
                        return { input: captured.input, text: result.text, messageBias: result.messageBias!, sendDate, ...(tokenCount === undefined ? {} : { tokenCount }), ...(captured.files?.length ? { files: captured.files } : {}) };
                    },
                    async withGroupUserEffects(publish) { assertActive(); publish(); assertActive(); await refresh(); assertActive(); },
                    async onGroupUserMessage(value: { messageIndex: number }) {
                        await scopedHost.emit('message_sent', [value.messageIndex]); assertActive();
                        await scopedHost.emit('user_message_rendered', [value.messageIndex]); assertActive();
                    },
                    async withTranscriptEffects(publish: () => SourceOrdinaryTranscriptPublication) {
                        assertActive(); const receipt = publish(); assertActive();
                        if (ask && !receipt.intermediate) {
                            // Never return a later listener's row, a tool invocation, or a stale tail on failure.
                            const reply = receipt.messages[receipt.messageIndex - receipt.from];
                            if (!reply || reply.is_user || reply.is_system || reply.name !== speaker?.name || typeof reply.mes !== 'string') throw new ApiError(409, 'conflict', 'The saved /ask reply could not be identified. Inspect the chat; do not replay.');
                            ask.reply = publicConfiguration(reply);
                        }
                        // Refresh reads the current durable rows; never replay an old
                        // publication suffix over edits saved by a later callback.
                        await refresh(); assertActive();
                        if (!receipt.intermediate) { await releaseControls(); assertActive(); }
                    },
                    async onControlsActivated() { await setControls(true); assertActive(); },
                    onUnblocked() { controlReceipt = releaseControls(); void controlReceipt.catch(() => {}); },
                    async shouldAutoContinue(messageChunk: string) {
                        assertActive();
                        if (type === 'impersonate') return false;
                        const context = conversation(), auto = context.session.settings.power_user?.auto_continue;
                        if (!auto?.enabled || messageChunk.trim().length <= 5 || controlsLocked || auto.target_length <= 0 || context.session.settings.main_api === 'openai' && !auto.allow_chat_completions) return false;
                        const input = await api.readInput(surface()); assertActive();
                        const latest = readHelperMacroConversation(context.session, selection);
                        if (input.length || latest.chat.length <= 1) return false;
                        const count = await countSourceTokens(context.session, { text: latest.chat.at(-1)!.mes, padding: 0 }, signal); assertActive();
                        return count < auto.target_length;
                    },
                    functionTools: options.sourceFunctionTools && (async () => {
                        assertActive();
                        snapshot?.dispose(); snapshot = undefined;
                        const sampled = await options.sourceFunctionTools!(conversation().session);
                        try { assertActive(); } catch (error) { sampled?.dispose(); throw error; }
                        snapshot = sampled;
                        if (snapshot) snapshot.onAdmission(record!);
                        return snapshot ? { tools: snapshot.tools, metadata: snapshot.metadata } : { tools: [], metadata: {} };
                    }),
                    async onClientToolBatch() {
                        assertActive();
                        if (!snapshot || !record) throw new ApiError(409, 'conflict', 'The native source function tool catalog is no longer bound.');
                        // Revalidate the sampled registrations only. Execution stays
                        // behind the existing separately claimed native tool HTTP API.
                        snapshot.onAdmission(record);
                    },
                } satisfies SourceOrdinaryGenerationOptions;
                let result: string | SourceOrdinaryResult | undefined;
                if (direct && type === 'quiet' && !config.dryRun) {
                    const quiet = createSourceQuietGeneration(scopedHost, request, {
                        ...shared,
                        getEphemeralStoppingStrings: () => [],
                        onUserMessage: shared.onGroupUserMessage,
                        async withTranscriptEffects(publish) { assertActive(); publish(); assertActive(); await refresh(); assertActive(); },
                        async onOutput(output) {
                            // Direct quiet does not inherit generateQuietPrompt's reasoning removal
                            // or /gen's sentence trimming. Schema results bypass source cleanup.
                            const text = output.schema || output.sourceNoActivation ? output.text
                                : (await evaluate('sourceOutput', { text: output.text, reasoning: output.reasoning, quietToLoud: output.quietToLoud })).text;
                            assertActive(); await releaseControls(); assertActive(); return text;
                        },
                    });
                    generation = quiet;
                    result = await quiet.generate(config);
                } else {
                    const ordinary = createSourceOrdinaryGeneration(scopedHost, request, shared);
                    generation = ordinary;
                    result = await ordinary.generate(config);
                }
                await controlReceipt; assertActive();
                await releaseControls(); assertActive();
                return direct ? result : '';
            } catch (error) {
                if (localHint) { localHint.dispose(); hints.delete(localHint); }
                if (direct || !record || record.status !== 'error' || record.error?.code !== 'provider' || record.committed) throw error;
                assertOwner();
                await controlReceipt; assertOwner();
                await releaseControls(); assertOwner();
                const current = api.getSurface();
                if (!current.connected || current.handle.surfaceId !== surfaceId) throw error;
                await api.showToast(current.handle, record.error.message, 'text', 'API Error', 'error'); assertOwner();
                // The journal is definitely terminal; only this bridge may release
                // its controls, and display retirement also fences its controlId.
                return '';
            } finally {
                signal.removeEventListener('abort', retire);
                retire();
                invocations.delete(retire);
            }
    }
    return {
        get busy() { return invocations.size > 0; },
        async ask(name: string, prompt: string, signal: AbortSignal) {
            const turn: AskTurn = { name };
            await execute({ type: 'normal', input: '', dryRun: false }, signal, prompt, turn);
            return turn.reply;
        },
        run(value: string, signal: AbortSignal, type: 'normal' | 'continue' | 'regenerate' | 'impersonate' = 'normal'): Promise<string> {
            return execute({ type, input: '', dryRun: false }, signal, value) as Promise<string>;
        },
        async generate(type?: unknown, input: unknown = {}, dryRun: unknown = false): Promise<string | SourceOrdinaryResult | undefined> {
            host.assertActive();
            if (type !== undefined && !['normal', 'regenerate', 'continue', 'swipe', 'quiet', 'impersonate'].includes(type as string) || !input || typeof input !== 'object' || Array.isArray(input) || typeof dryRun !== 'boolean') throw new ApiError(400, 'validation', 'Source Generate requires a supported type, literal options and boolean dryRun.');
            const { signal, ...sourceOptions } = input as Record<string, unknown>;
            if (signal !== undefined && (!(signal instanceof AbortSignal) || signal.aborted)) throw new ApiError(409, 'conflict', 'Source Generate signal is invalid or already aborted.');
            const controller = new AbortController();
            const abort = () => controller.abort();
            (signal as AbortSignal | undefined)?.addEventListener('abort', abort, { once: true });
            const releaseStop = options.onGenerationStopped?.(abort);
            try { return await execute({ type: type as SourceGenerateType | undefined, options: sourceOptions, input: '', dryRun }, controller.signal); }
            finally { (signal as AbortSignal | undefined)?.removeEventListener('abort', abort); releaseStop?.(); }
        },
        dispose() {
            for (const hint of hints) hint.dispose();
            hints.clear();
            if (disposed) return;
            disposed = true;
            for (const retire of invocations) retire();
            invocations.clear();
        },
    };
}
