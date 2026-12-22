import type { Request } from 'express';
import { z } from 'zod';
import { ApiError, requireObject } from './contract.js';
import { beginGeneration, cancel, complete, createGeneration, endGeneration, fail, generationUrls, isTerminal, registerGenerationMacroVariables, setFinalText, shouldStopGeneration, stage, withChatLock, type GenerationRecord } from './generation-store.js';
import { prepareProviderSession, registerProviderSettingsReady, runSessionCompletion, type ProviderCallOptions } from './provider.js';
import { prepareProviderMacros } from './provider-custom-macros.js';
import { persistMacroEffects } from './macros.js';
import type { NativeGenerationOptions } from './tavern-helper-generation.js';
import { applyProviderStoppingStrings, buildProviderRequest } from './prompt-settings.js';
import { readCharacterChatSnapshot } from './chat-snapshot.js';
import { readCharacter, resolveChatPath } from './session.js';
import type { NativeHelperHost } from './tavern-helper-host-types.js';
import { sourceCompletionJson, sourceCompletionResponse, sourceCompletionText } from './source-response.js';
import { readGroupConversation } from './group-management.js';
import { readHelperMacroConversation } from './tavern-helper-context.js';
import { prepareProviderLogitBias } from './prompt.js';

export type SourceRawResult = string | Record<string, unknown>;
const message = z.object({ role: z.enum(['system', 'user', 'assistant']), content: z.string().max(1_048_576), name: z.string().max(200).optional() }).passthrough();
const messagesSchema = z.array(message).max(10000);
const schema = z.object({ name: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/), description: z.string().max(4096).optional(), value: z.record(z.string(), z.unknown()), strict: z.boolean().optional(), returnInvalid: z.boolean().optional() }).strict();
const configSchema = z.object({ messages: messagesSchema, responseLength: z.number().int().positive().safe().optional(), jsonSchema: schema.optional(), stoppingStrings: z.array(z.string()).max(1024), trimNames: z.boolean().optional() }).strict();

/** String-only source messages never grant tool, media or provider authority. */
export function validateSourceRawMessages(value: unknown) {
    const parsed = messagesSchema.safeParse(value);
    if (!parsed.success || parsed.data.some(row => ['tool_calls', 'function_call', 'tool_call_id', 'images', 'audio', 'image_url', 'input_audio', 'video_url', 'file'].some(key => Object.hasOwn(row, key)))) throw new ApiError(400, 'validation', 'Source raw messages require bounded text-only system, user or assistant rows without tool/media inputs.');
    if (Buffer.byteLength(JSON.stringify(parsed.data)) > 6 * 1024 * 1024) throw new ApiError(413, 'validation', 'Source raw messages exceed 6 MiB.');
    return parsed.data;
}

/** Prepared source messages bypass Helper/card/history/WI assembly entirely. */
export function createSourceRawGeneration(host: NativeHelperHost, request: Request, options: {
    callerKey: string;
    onAdmission(record: GenerationRecord): void;
    onOutput(text: string, trimNames: boolean): Promise<string>;
    withMacroEffects?: NativeGenerationOptions['withMacroEffects'];
}) {
    const original = host.session(), selection = { ...host.selection() };
    let disposed = false, record: GenerationRecord | undefined;
    function assertActive() {
        if (disposed) throw new ApiError(409, 'conflict', 'Source raw generation owner was disposed. No automatic replay is permitted.');
        host.assertActive();
        const current = host.session(), selected = host.selection();
        if (current.handle !== original.handle || current.directories.root !== original.directories.root || selected.characterId !== selection.characterId || selected.groupId !== selection.groupId || selected.chatId !== selection.chatId) throw new ApiError(409, 'conflict', 'Source raw generation account or conversation changed.');
    }
    function outcome(current: GenerationRecord): ApiError {
        return new ApiError(409, current.status === 'unknown' || current.cancelOutcome === 'unknown' ? 'unknown' : 'conflict', current.error?.message ?? 'Source raw generation stopped or did not complete. Inspect its durable observation; do not replay automatically.', { retryable: false, details: { requestId: current.requestId, clientRequestId: current.clientRequestId, ...generationUrls(current.requestId) } });
    }
    async function generate(value: unknown, raw: boolean): Promise<SourceRawResult> {
        assertActive();
        const parsed = configSchema.safeParse(requireObject(value, 'Source raw generation configuration'));
        if (!parsed.success) throw new ApiError(400, 'validation', 'Invalid source raw generation configuration.');
        const config = parsed.data;
        const messages = validateSourceRawMessages(config.messages);
        if (Buffer.byteLength(JSON.stringify(config)) > 6 * 1024 * 1024 || config.stoppingStrings.reduce((bytes, value) => bytes + Buffer.byteLength(value), 0) > 1_048_576 || config.jsonSchema && Buffer.byteLength(JSON.stringify(config.jsonSchema.value)) > 1_048_576) throw new ApiError(413, 'validation', 'Source raw generation configuration exceeds its bound.');
        const targetId = selection.groupId ?? selection.characterId;
        if (!targetId || !selection.chatId) throw new ApiError(409, 'conflict', 'Select a native conversation before source raw generation.');
        const providerOptions: ProviderCallOptions = { stream: false, retainResponse: true, ...(config.jsonSchema ? { jsonSchema: { name: config.jsonSchema.name, value: config.jsonSchema.value, ...(config.jsonSchema.description === undefined ? {} : { description: config.jsonSchema.description }), ...(config.jsonSchema.strict === undefined ? {} : { strict: config.jsonSchema.strict }) } } : {}) };
        const session = await prepareProviderSession(request, providerOptions);
        assertActive();
        if (session.handle !== original.handle || session.directories.root !== original.directories.root) throw new ApiError(409, 'conflict', 'The authenticated source generation account changed before admission.');
        const schemaSource = session.settings.oai_settings?.chat_completion_source ?? 'openai';
        const schemaPowerUser = config.jsonSchema && schemaSource === 'perplexity' ? {
            trim_spaces: session.settings.power_user?.trim_spaces,
            reasoning: { ...session.settings.power_user?.reasoning },
        } : undefined;
        const created = createGeneration({ handle: session.handle, clientRequestId: options.callerKey, characterId: targetId, chatId: selection.chatId, type: 'quiet', targetKind: selection.groupId ? 'group' : 'character', directories: session.directories, requestIdentity: { sourceMethod: raw ? 'generateRaw' : 'generateRawData', ...config } });
        if (created.existing) {
            options.onAdmission(created.record);
            throw new ApiError(409, 'conflict', 'The source raw caller key is already admitted; observe its journal instead of dispatching again.', { retryable: false, details: { requestId: created.record.requestId, ...generationUrls(created.record.requestId) } });
        }
        const current = created.record as GenerationRecord;
        record = current;
        const stopped = () => {
            if (!shouldStopGeneration(current)) try { assertActive(); } catch { cancel(current); }
            return shouldStopGeneration(current);
        };
        let result: SourceRawResult | undefined, releaseVariables: (() => void) | undefined;
        try {
            options.onAdmission(current);
            if (!beginGeneration(current)) throw outcome(current);
            if (stopped()) throw outcome(current);
            stage(current, 'loading');
            const group = selection.groupId ? readGroupConversation(session, selection.groupId, selection.chatId) : undefined;
            const character = group ? undefined : await readCharacter(session, selection.characterId!);
            if (stopped()) throw outcome(current);
            const chatPath = group?.file ?? resolveChatPath(session, selection.characterId!, selection.chatId!);
            await withChatLock(chatPath, async () => {
                if (stopped()) throw outcome(current);
                // Re-read the selected attachment under its shared-file lock; an
                // idle group supplies macros and history, never a chosen speaker.
                const conversation = group ? readHelperMacroConversation(session, selection) : undefined;
                const snapshot = conversation ? undefined : readCharacterChatSnapshot(session, selection.characterId!, selection.chatId!);
                const chat = conversation?.chat ?? [{ chat_metadata: snapshot!.chatMetadata }, ...snapshot!.messages];
                const characterData = conversation?.character ?? character!.data;
                const nativeOptions = conversation?.options ?? { characterId: selection.characterId, chatId: selection.chatId };
                releaseVariables = registerGenerationMacroVariables(current, variables => { chat[0].chat_metadata.variables = variables; });
                const publishEffects = async (effects: any) => {
                    if (stopped()) throw outcome(current);
                    const publish = () => { if (stopped()) throw outcome(current); persistMacroEffects(session, chatPath, chat, effects); };
                    if (options.withMacroEffects && (effects?.localDirty || effects?.globalDirty)) await options.withMacroEffects(publish, effects.localDirty ? effects.metadata : undefined, effects.globalDirty ? effects.globals : undefined);
                    else publish();
                    if (stopped()) throw outcome(current);
                };
                stage(current, 'prompt');
                const event = { chat: messages, dryRun: false };
                await host.emit('chat_completion_prompt_ready', [event]);
                if (stopped()) throw outcome(current);
                const outgoing = validateSourceRawMessages(event.chat);
                const providerRequest = buildProviderRequest(session, outgoing, config.responseLength === undefined ? {} : { maxTokens: config.responseLength });
                await prepareProviderLogitBias(session, providerRequest, current.controller.signal);
                if (stopped()) throw outcome(current);
                providerRequest.stream = false;
                providerRequest.user_name = String(session.userName || 'User');
                providerRequest.char_name = conversation ? '' : String(character!.name || 'Character');
                const context = conversation?.options.groupContext;
                providerRequest.group_names = context
                    ? context.group.members.map((avatar: string) => context.characters.find((member: any) => member.avatar === avatar)?.name).filter(Boolean)
                    : [];
                applyProviderStoppingStrings(providerRequest, config.stoppingStrings);
                providerRequest.assistant_prefill = await prepareProviderMacros(session, characterData, chat, { ...nativeOptions, type: 'quiet' }, publishEffects, stopped);
                if (stopped()) throw outcome(current);
                const release = registerProviderSettingsReady(current, settings => host.emit('chat_completion_settings_ready', [settings]));
                let completion;
                try {
                    completion = await runSessionCompletion(request, providerRequest, current, session);
                } finally { release(); }
                if (stopped()) throw outcome(current);
                if (!completion.response) throw new ApiError(502, 'unknown', 'The provider did not return a complete source raw response envelope. No request was replayed.');
                if (config.jsonSchema) {
                    result = sourceCompletionJson(completion.response, schemaSource, completion.text, config.jsonSchema.returnInvalid ?? false, schemaPowerUser);
                    setFinalText(current, result);
                } else {
                    const text = sourceCompletionText(completion.response, session.settings.oai_settings?.chat_completion_source ?? 'openai', completion.text);
                    if (raw) {
                        result = await options.onOutput(text, config.trimNames ?? true);
                        if (stopped()) throw outcome(current);
                        if (typeof result !== 'string' || !result) throw new ApiError(502, 'unknown', 'The provider completed but source raw cleanup produced no message. Inspect the retained raw output before another request.');
                        setFinalText(current, result);
                    } else result = sourceCompletionResponse(completion.response, session.settings.oai_settings?.chat_completion_source ?? 'openai', text);
                }
                if (stopped()) throw outcome(current);
                complete(current, { ...(selection.groupId ? { groupId: selection.groupId } : { characterId: selection.characterId }), chatId: selection.chatId, messageIndex: null, text: current.text, reasoning: current.reasoning, sourceRawResult: result }, { committed: false });
            });
        } catch (error) {
            if (!shouldStopGeneration(current)) {
                const known = error instanceof ApiError ? error : undefined;
                fail(current, current.providerDispatched && known?.code !== 'provider' && known?.code !== 'unsupported' ? 'unknown' : known?.code ?? 'internal', known?.message ?? 'Source raw generation failed before completion. Inspect the journal; no request was replayed.', false);
            }
        } finally {
            releaseVariables?.();
            if (!isTerminal(current.status) && !current.cancelRequested) cancel(current);
            endGeneration(current);
        }
        if (current.status !== 'done' || result === undefined) throw outcome(current);
        assertActive();
        return result;
    }
    return {
        generateRawData: (value: unknown) => generate(value, false),
        generateRaw: (value: unknown) => generate(value, true),
        dispose() { if (disposed) return; disposed = true; if (record && !isTerminal(record.status)) cancel(record); },
    };
}
