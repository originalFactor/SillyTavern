import { randomUUID } from 'node:crypto';
import type { Request } from 'express';
import { ApiError } from './contract.js';
import { assertChatIdle, publishGenerationMacroVariables, shouldStopGeneration, type GenerationRecord } from './generation-store.js';
import { persistMacroEffects } from './macros.js';
import { runNativeText } from './prompt.js';
import { readSettings, listCharactersSync } from './session.js';
import { readHelperMacroConversation } from './tavern-helper-context.js';
import { createSourceQuietGeneration } from './source-quiet-generation.js';
import { createSourceRawGeneration } from './source-raw-generation.js';
import { createNativeDisplayApi } from './tavern-helper-display.js';
import { findNativeSlashCharacter } from './slash-character-lookup.js';
import { readGroupConversation, loadGroupCharactersSync } from './group-management.js';
import { installExtensionCleanup } from './extension-runtime/cleanup.js';
import type { NativeHelperHost } from './tavern-helper-host-types.js';
import { createNativeTriggerGeneration, type NativeTriggerGenerationOptions } from './tavern-helper-native-trigger-generation.js';
import type { SourceOrdinaryResult } from './source-ordinary-generation.js';

export interface NativeSourceGeneration {
    readonly busy: boolean;
    ask(name: string, prompt: string, signal: AbortSignal): Promise<Record<string, any> | undefined>;
    run(command: 'gen' | 'genraw' | 'sysgen' | 'autobg' | 'trigger' | 'continue' | 'regenerate' | 'impersonate', args: Record<string, unknown>, value: string, signal: AbortSignal): Promise<string>;
    generate(type?: unknown, options?: unknown, dryRun?: unknown): Promise<string | SourceOrdinaryResult | undefined>;
    dispose(): void;
}
interface MacroEffects {
    localDirty?: boolean;
    globalDirty?: boolean;
    metadata?: Record<string, unknown>;
    globals?: Record<string, unknown>;
    originalGlobalDigest?: string;
}
interface TextResult { text: string; macroEffects?: MacroEffects }
interface RawPromptResult { messages: Array<{ role: string; content: string }>; macroEffects?: MacroEffects }
const trueBoolean = (value: unknown) => ['on', 'true', '1'].includes(String(value).trim().toLowerCase());
const falseBoolean = (value: unknown) => ['off', 'false', '0'].includes(String(value).trim().toLowerCase());
const { trimToEndSentence } = installExtensionCleanup(undefined, undefined);

/** Private native Slash adapter. Each execution owns its stops, display and durable caller key. */
export function createNativeSourceGeneration(host: NativeHelperHost, request: Request, options: NativeTriggerGenerationOptions = {}): NativeSourceGeneration {
    let disposed = false;
    const invocations = new Set<() => void>();
    const trigger = createNativeTriggerGeneration(host, request, options);
    return {
        get busy() { return trigger.busy || invocations.size > 0; },
        generate: trigger.generate,
        ask: trigger.ask,
        async run(command, args, value, signal) {
            if (command === 'trigger' || command === 'continue' || command === 'regenerate' || command === 'impersonate') return trigger.run(value, signal, command === 'trigger' ? 'normal' : command);
            // Source /genraw returns before touching the input, controls or provider.
            if (command === 'genraw' && !value) return '';
            const original = host.session(), selection = { ...host.selection() };
            let retired = false, record: GenerationRecord | undefined;
            let generation: { dispose(): void } | undefined;
            let groupCharacterIndex: number | undefined;
            let acquireGroupControls: (() => Promise<void>) | undefined;
            let surfaceId: string | undefined;
            let providerFailureObserved = false;
            let systemOutput: ((text: string) => Promise<string>) | undefined;
            const assertOwner = () => {
                if (disposed || retired || signal.aborted || record?.cancelRequested) throw new ApiError(409, 'conflict', 'Native source generation was cancelled or its owner retired. No automatic replay is permitted.');
                host.assertActive();
                const session = host.session(), selected = host.selection();
                if (session.handle !== original.handle || session.directories.root !== original.directories.root || selected.characterId !== selection.characterId || selected.groupId !== selection.groupId || selected.chatId !== selection.chatId) throw new ApiError(409, 'conflict', 'Native source generation account or selection changed. No automatic replay is permitted.');
            };
            const assertActive = () => {
                assertOwner();
                if (record && record.status !== 'done' && !providerFailureObserved && shouldStopGeneration(record)) throw new ApiError(409, record.status === 'unknown' || record.cancelOutcome === 'unknown' ? 'unknown' : 'conflict', record.error?.message ?? 'Native source generation stopped. Inspect its durable journal; no request was replayed.');
            };
            assertActive();
            const scopedHost: NativeHelperHost = {
                ...host, assertActive,
                async emit(event, eventArgs) {
                    assertActive();
                    if (event === 'group_member_drafted') {
                        groupCharacterIndex = Number(eventArgs[0]);
                        await acquireGroupControls!();
                        assertActive();
                    }
                    await host.emit(event, eventArgs);
                    assertActive();
                },
            };
            const display = createNativeDisplayApi({ ...scopedHost, assertActive: assertOwner });
            const progress = command === 'sysgen' ? createNativeDisplayApi({ ...scopedHost, assertActive: assertOwner }) : undefined;
            const retire = () => { if (retired) return; retired = true; generation?.dispose(); progress?.dispose(); display.dispose(); };
            invocations.add(retire);
            signal.addEventListener('abort', retire, { once: true });
            const stops: string[] = [];
            let stopBytes = 0, outerLock = false, quietLock = false;
            try {
                assertActive();
                const surface = display.api.nativeDisplay.getSurface();
                if (!surface.connected) throw new ApiError(409, 'conflict', `/${command} requires an approved connected native display for generation controls.`);
                surfaceId = surface.handle.surfaceId;
                const setControls = async () => {
                    assertActive();
                    const current = display.api.nativeDisplay.getSurface();
                    if (!current.connected || current.handle.surfaceId !== surface.handle.surfaceId || current.selection.kind !== surface.selection.kind || current.selection.id !== surface.selection.id || current.selection.chatId !== surface.selection.chatId) throw new ApiError(409, 'conflict', 'The native source composer was disconnected or replaced. No control write was replayed.');
                    await display.api.nativeDisplay.setSendButtonsEnabled(current.handle, !(outerLock || quietLock), outerLock || quietLock ? record?.requestId : undefined);
                    assertActive();
                };
                acquireGroupControls = async () => { quietLock = true; await setControls(); };
                // Reject group UI branches before lifecycle events/admission. They
                // require an actual local source system row or user publication.
                let character: { name: string; index: number } | undefined;
                if (command === 'gen' && args.name) {
                    character = await findNativeSlashCharacter(scopedHost, String(args.name));
                    assertActive();
                }
                if (command !== 'genraw' && !(command === 'sysgen' && !value) && selection.groupId && selection.chatId) {
                    const group = readGroupConversation(original, selection.groupId, selection.chatId);
                    const catalog = listCharactersSync(original);
                    const known = new Set(catalog.map(card => card.avatar));
                    // Missing members can make the source shuffle select an empty
                    // activation. Without its user-publication authority reject
                    // this branch, rather than draw twice or invent an activation.
                    if (!group.group.members.length || !character && group.group.members.some((member: string) => !known.has(member))) throw new ApiError(422, 'unsupported', 'Native source group quiet with empty or unresolved members requires actual source empty-group rendering or empty-activation input/publication authority, which this display does not grant. No generation events or provider request were sent.');
                }
                if (command !== 'autobg') await display.api.nativeDisplay.writeInput(surface.handle, '');
                assertActive();
                if (command === 'sysgen') {
                    if (!value) {
                        await display.api.nativeDisplay.showToast(surface.handle, 'You must provide a prompt for the system message', 'text', undefined, 'warning');
                        assertActive();
                        return '';
                    }
                    await progress!.api.nativeDisplay.showToast(surface.handle, 'Please wait', 'text', 'Generating...', 'info', undefined, true);
                    assertActive();
                }
                outerLock = trueBoolean(args.lock);
                if (outerLock) await setControls();
                // Native Slash registration resolves scoped variables before this
                // private adapter; source only recognizes JSON-encoded stop arrays.
                if (typeof args.stop === 'string' && args.stop.length) {
                    let parsed: unknown;
                    try { parsed = JSON.parse(args.stop); } catch { /* Source ignores malformed stop JSON. */ }
                    if (Array.isArray(parsed)) for (const stop of parsed) {
                        if (typeof stop !== 'string') throw new TypeError('Ephemeral stopping strings must be strings.');
                        if (stops.includes(stop)) continue;
                        const bytes = Buffer.byteLength(stop);
                        if (stops.length >= 128 || stopBytes + bytes > 65_536) throw new RangeError('Ephemeral stopping strings exceed 128 entries or 64 KiB UTF-8.');
                        stops.push(stop); stopBytes += bytes;
                    }
                }
                const conversation = () => {
                    assertActive();
                    const session = host.session();
                    const settings = readSettings(session.directories);
                    const fresh = { ...session, settings, extensionSettings: settings.extension_settings, userName: typeof settings.username === 'string' ? settings.username : session.userName };
                    const context = readHelperMacroConversation(fresh, selection);
                    if (selection.groupId && groupCharacterIndex !== undefined) {
                        const catalog = loadGroupCharactersSync(fresh, { members: listCharactersSync(fresh).map(card => card.avatar) });
                        const card = catalog[groupCharacterIndex];
                        if (!card) throw new ApiError(409, 'conflict', 'The drafted native group character is no longer available.');
                        context.character = { ...card.data, name: card.name };
                        context.options.characterId = card.avatar.slice(0, -4);
                        context.options.groupContext = { ...context.options.groupContext, characters: catalog, characterIndex: groupCharacterIndex };
                    }
                    return { session: fresh, ...context };
                };
                const evaluate = async (mode: string, values: Record<string, unknown>): Promise<TextResult | RawPromptResult> => {
                    const context = conversation();
                    // The trusted worker mode determines this internal result shape.
                    const result = await runNativeText(context.session, context.character, context.chat, { ...context.options, nativeContext: host.nativeContext, type: 'quiet', mode, ...values }) as TextResult | RawPromptResult;
                    assertActive();
                    if (result.macroEffects?.localDirty) {
                        const id = selection.groupId ?? selection.characterId;
                        if (!id || !selection.chatId) throw new ApiError(409, 'conflict', 'Source macro publication requires a selected conversation.');
                        assertChatIdle(original.handle, id, selection.chatId, original.directories, selection.groupId ? 'group' : 'character', record?.workerActive ? record : undefined);
                    }
                    persistMacroEffects(context.session, context.file, context.chat, result.macroEffects);
                    if (record && result.macroEffects?.localDirty) publishGenerationMacroVariables(record, result.macroEffects.metadata?.variables as Record<string, unknown>);
                    return result;
                };
                if (command === 'sysgen') systemOutput = async text => {
                    progress!.dispose();
                    const processed = await evaluate('slash', { text });
                    if (!('text' in processed)) throw new ApiError(500, 'internal', 'Invalid native system-message regex result.');
                    return processed.text;
                };
                const cleanup = async (text: string, extra: Record<string, unknown>) => {
                    const result = await evaluate('sourceOutput', { text, ephemeralStoppingStrings: stops, ...extra });
                    if (!('text' in result)) throw new ApiError(500, 'internal', 'Invalid native source cleanup result.');
                    return result.text;
                };
                const length = Number(args.length ?? 0) || 0;
                const callerKey = `native-source:${randomUUID()}`;
                let admissionControls: Promise<void> = Promise.resolve();
                const onAdmission = (current: GenerationRecord) => {
                    assertActive(); record = current;
                    // Capture the exact owned durable generation for the native Stop
                    // button; its ACK is awaited before any lifecycle hook returns.
                    if (outerLock || quietLock) {
                        admissionControls = setControls();
                        void admissionControls.catch(() => {});
                    }
                };
                const generationHost: NativeHelperHost = { ...scopedHost, async emit(event, eventArgs) { await admissionControls; assertActive(); await scopedHost.emit(event, eventArgs); assertActive(); } };
                if (command === 'genraw') {
                    const prepared = await evaluate('sourceRawPrompt', { text: value, systemPrompt: args.system || '', prefill: args.prefill || '' });
                    if (!('messages' in prepared)) throw new ApiError(500, 'internal', 'Invalid native source raw prompt result.');
                    const stopping = await evaluate('helperStops', { ephemeralStoppingStrings: stops });
                    // helperStops is the shared source Chat Completion stop path.
                    const stopResult = stopping as TextResult & { stoppingStrings: string[] };
                    const raw = createSourceRawGeneration(generationHost, request, { callerKey, onAdmission, onOutput: (text, trimNames) => cleanup(text, { sourceRaw: true, trimNames }) });
                    generation = raw;
                    const result = await raw.generateRaw({ messages: prepared.messages, stoppingStrings: stopResult.stoppingStrings, trimNames: !falseBoolean(args.trim), ...(length ? { responseLength: length } : {}) });
                    await admissionControls;
                    assertActive();
                    if (typeof result !== 'string') throw new ApiError(500, 'internal', 'Native source raw generation returned a non-text result.');
                    return result;
                }
                const quiet = createSourceQuietGeneration(generationHost, request, {
                    callerKey, onAdmission,
                    async onControlsActivated() { quietLock = true; await setControls(); },
                    onUnblocked() { quietLock = false; },
                    async onOutput(output) {
                        const text = await cleanup(output.text, { reasoning: output.reasoning, quietToLoud: output.quietToLoud });
                        quietLock = false; await setControls();
                        let result = output.trimToSentence ? trimToEndSentence(text) : text;
                        const power = readSettings(original.directories).power_user;
                        if (output.removeReasoning && power?.reasoning?.auto_parse && power.reasoning.prefix && power.reasoning.suffix) {
                            const parsed = await evaluate('reasoningParse', { text: result, strict: true, returnContent: true });
                            if (!('text' in parsed)) throw new ApiError(500, 'internal', 'Invalid native source reasoning result.');
                            result = parsed.text;
                        }
                        assertActive(); return result;
                    },
                    getEphemeralStoppingStrings: () => stops,
                    worldInfoListeners: options.worldInfoListeners,
                    async onUserMessage() { throw new ApiError(422, 'unsupported', 'Native source empty-activation user-message rendering is not authorized.'); },
                });
                generation = quiet;
                const result = await quiet.generateQuietPrompt({ quietPrompt: value, quietToLoud: command === 'gen' && (args.as || 'system') === 'char', quietName: command === 'gen' ? character?.name ?? args.name ?? null : null, forceChId: character?.index ?? null, trimToSentence: trueBoolean(args.trim), ...(length ? { responseLength: length } : {}) });
                await admissionControls;
                assertActive();
                if (systemOutput) return await systemOutput(result ?? '');
                return result ?? '';
            } catch (error) {
                // Only a durable, definite provider rejection has the source empty
                // pipe fallback. Unknown/cancelled and authority failures still stop.
                if (!record || record.status !== 'error' || record.error?.code !== 'provider' || record.committed) throw error;
                assertOwner();
                const current = display.api.nativeDisplay.getSurface();
                if (!current.connected || current.handle.surfaceId !== surfaceId) throw error;
                await display.api.nativeDisplay.showToast(current.handle, record.error.message, 'text', 'API Error', 'error');
                assertOwner();
                providerFailureObserved = true;
                if (systemOutput) throw error;
                return '';
            } finally {
                signal.removeEventListener('abort', retire);
                stops.length = 0;
                retire();
                invocations.delete(retire);
            }
        },
        dispose() { if (disposed) return; disposed = true; trigger.dispose(); for (const retire of invocations) retire(); invocations.clear(); },
    };
}
