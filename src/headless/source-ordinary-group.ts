import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { ApiError } from './contract.js';
import { assertChatIdle, beginGeneration, complete, endGeneration, isTerminal, persistGeneration, prepareGroupProgress, recordGroupCommit, setFinalReasoning, setFinalText, shouldStopGeneration, stage, withChatLock, type GenerationRecord } from './generation-store.js';
import { loadGroupCharactersSync, readGroupConversation } from './group-management.js';
import { removeGroupGenerationBatch, selectGroupMembers } from './group-activation.js';
import { listCharactersSync, writeChat, type HeadlessSession } from './session.js';
import { finishNativeHelperPromptGeneration } from './tavern-helper-generation.js';
import type { NativeHelperHost } from './tavern-helper-host-types.js';
import type { SourceOrdinaryGenerationOptions } from './source-ordinary-generation.js';
import type { SourceGenerationHooks } from './runtime.js';
import { event_types } from './extension-runtime/events.js';
import { sourceAttachmentFiles, type SourceTextAttachment } from './source-text-attachments.js';

export type SourceGroupAdmission = { conversation: ReturnType<typeof readGroupConversation>; catalog: ReturnType<typeof listCharactersSync>; input: string; members: string[] };

/** Selection consumes randomness once, before capturing the admitted connection. */
export function prepareSourceGroupAdmission(session: HeadlessSession, groupId: string, chatId: string, type: string, input: string, forcedCharacterIndex?: number | null, replaceGroupBatch = false): SourceGroupAdmission {
    const conversation = readGroupConversation(session, groupId, chatId);
    const catalog = listCharactersSync(session);
    if (conversation.group.members.length && forcedCharacterIndex != null && !catalog[forcedCharacterIndex]) throw new ApiError(422, 'validation', 'Source group force_chid dereferences a missing character. No provider request was sent.');
    const chat = replaceGroupBatch ? [...conversation.snapshot.messages] : conversation.snapshot.messages;
    if (replaceGroupBatch) removeGroupGenerationBatch(chat);
    let characters: Array<(typeof catalog)[number] & { talkativeness?: unknown }> = catalog;
    if (Number(conversation.group.activation_strategy ?? 0) === 0 && forcedCharacterIndex == null && (type === 'normal' || type === 'regenerate')) {
        const memberAvatars = new Set(conversation.group.members);
        const cards = new Map(loadGroupCharactersSync(session, { members: catalog.filter(card => memberAvatars.has(card.avatar)).map(card => card.avatar) }).map(card => [card.avatar, card.talkativeness] as const));
        characters = catalog.map(card => cards.has(card.avatar) ? { ...card, talkativeness: cards.get(card.avatar) } : card);
    }
    const members = conversation.group.members.length ? selectGroupMembers({ group: conversation.group, characters, chat, type: type === 'regenerate' ? 'normal' : type, input, forcedCharacterIndex }) : [];
    return { conversation, catalog, input, members };
}

const preparedUser = z.object({ input: z.string().max(1_048_576), text: z.string().max(1_048_576), messageBias: z.string().max(1_048_576), sendDate: z.string().max(100), tokenCount: z.number().int().nonnegative().optional(), files: z.unknown().optional() }).strict();

/** One durable admission/worker owns the entire nested source group wrapper. */
export async function runSourceOrdinaryGroup(args: {
    host: NativeHelperHost; session: HeadlessSession; record: GenerationRecord;
    groupId: string; chatId: string; type: 'normal' | 'regenerate' | 'continue' | 'swipe' | 'impersonate'; sourceType?: string;
    source: Record<string, unknown>; admission: SourceGroupAdmission; options: SourceOrdinaryGenerationOptions;
    assertActive(): void;
    runTurn(turn: { type: 'normal' | 'continue' | 'swipe' | 'impersonate'; input: string; sourceInput: string; files?: SourceTextAttachment[]; assertTranscript(): void; acceptTranscript(): void; sourceGroupTurn: NonNullable<SourceGenerationHooks['sourceGroupTurn']> }): Promise<string | undefined>;
}): Promise<string | undefined> {
    const { host, session, record, groupId, chatId, admission, options, source } = args;
    const active = () => {
        args.assertActive();
        if (shouldStopGeneration(record)) throw new ApiError(409, record.status === 'unknown' || record.cancelOutcome === 'unknown' ? 'unknown' : 'conflict', record.error?.message ?? 'The source group wrapper stopped. Inspect its partial commits; do not replay it.');
    };
    const emit = async (event: string, values: unknown[]) => { active(); await host.emit(event, values); active(); };
    let wrapperStarted = false;
    let lastResult: string | undefined;
    let lastSnapshot: Record<string, any> | undefined;
    let replaceBatch = options.replaceGroupBatch === true;
    if (!beginGeneration(record)) { active(); return undefined; }
    try {
        await withChatLock(admission.conversation.file, async () => {
            active();
            const current = readGroupConversation(session, groupId, chatId);
            if (!isDeepStrictEqual(current, admission.conversation) || !isDeepStrictEqual(listCharactersSync(session), admission.catalog)) throw new ApiError(409, 'conflict', 'The source group or character catalog changed before activation. No provider request was sent.');
            stage(record, 'loading');
            if (!current.group.members.length) {
                if (!options.onEmptyGroup) throw new ApiError(422, 'unsupported', 'Source empty groups require their actual system-message renderer.');
                record.snapshot = { groupId, chatId, messageIndex: null, text: '', sourceGroupEmpty: { state: 'attempted' } };
                persistGeneration(session.directories, record);
                lastResult = await options.onEmptyGroup();
                active();
                setFinalText(record, lastResult ?? '');
                complete(record, { ...record.snapshot, text: lastResult ?? '', sourceGroupEmpty: { state: 'rendered' }, ...(lastResult === undefined ? { sourceGroupReturnedUndefined: true } : { sourceRawResult: lastResult }) }, { committed: false });
                return;
            }
            const characters = loadGroupCharactersSync(session, { members: admission.catalog.map(card => card.avatar) });
            if ((args.type === 'swipe' || args.type === 'continue') && !admission.members.length) throw new ApiError(409, 'conflict', 'No eligible source group speaker is available for swipe/continue.');
            prepareGroupProgress(record, admission.members, current.snapshot.messages.map(row => row.extra?.gen_id).filter(Number.isFinite));
            record.groupProgress.sourceSelectedMembers = [...admission.members];
            record.groupProgress.sourceSkippedMembers = [];
            persistGeneration(session.directories, record);
            // No replacement may erase the saved batch unless a reply commits.
            if (replaceBatch && !admission.members.length) {
                setFinalText(record, '');
                complete(record, { groupId, chatId, text: '', sourceRawResult: '' }, { committed: false });
                lastResult = '';
                return;
            }
            if (!admission.members.length) {
                if (!options.prepareGroupUserInput || !options.withGroupUserEffects) throw new ApiError(422, 'unsupported', 'Source empty activation requires its private input and transcript publisher.');
                const prepared = preparedUser.parse(await options.prepareGroupUserInput());
                const files = sourceAttachmentFiles(prepared.files ?? []);
                active();
                let publication!: { message: Record<string, unknown>; metadata: Record<string, unknown> };
                const messageIndex = current.snapshot.messages.length;
                await options.withGroupUserEffects(() => {
                    active();
                    assertChatIdle(session.handle, groupId, chatId, session.directories, 'group', record);
                    const latest = readGroupConversation(session, groupId, chatId);
                    const withoutVariables = (value: typeof latest) => {
                        const metadata = { ...value.snapshot.chatMetadata }; delete metadata.variables;
                        return { groupRevision: value.groupRevision, header: { ...(value.snapshot.header ?? {}), chat_metadata: metadata }, messages: value.snapshot.messages };
                    };
                    if (!isDeepStrictEqual(withoutVariables(latest), withoutVariables(current))) throw new ApiError(409, 'conflict', 'The source empty-activation transcript changed before publication.');
                    const message: Record<string, unknown> = { name: session.userName, is_user: true, is_system: false, send_date: prepared.sendDate, mes: prepared.text, extra: { isSmallSys: false, ...(prepared.messageBias ? { bias: prepared.messageBias } : {}), ...(prepared.tokenCount === undefined ? {} : { token_count: prepared.tokenCount }), ...(files.length ? { files } : {}) } };
                    const avatar = session.settings.user_avatar;
                    if (typeof avatar === 'string' && Object.hasOwn(session.settings.power_user?.personas ?? {}, avatar)) message.force_avatar = `/thumbnail?type=persona&file=${encodeURIComponent(avatar)}`;
                    const header = { ...(latest.snapshot.header ?? {}), chat_metadata: { ...latest.snapshot.chatMetadata, tainted: true } };
                    record.snapshot = { groupId, chatId, messageIndex, text: '', sourceRawResult: '', sourceGroupUserMessage: { state: 'attempted' }, ...(options.allowLiveTranscript === true ? {} : { requiresReview: true }) };
                    persistGeneration(session.directories, record);
                    writeChat(current.file, [header, ...latest.snapshot.messages, message]);
                    record.committed = true;
                    record.snapshot.sourceGroupUserMessage = { state: 'committed' };
                    persistGeneration(session.directories, record);
                    return publication = { message, metadata: header.chat_metadata };
                });
                if (options.allowLiveTranscript !== true) {
                    setFinalText(record, '');
                    complete(record, { ...record.snapshot, sourceRawResult: '' }, { committed: true });
                    lastResult = '';
                    return;
                }
                active();
                if (options.allowLiveTranscript === true) {
                    await options.onGroupUserMessage?.({ ...publication, messageIndex });
                    active();
                }
                wrapperStarted = true;
                await emit('group_wrapper_started', [{ selected_group: groupId, type: args.sourceType ?? null }]);
                await emit('group_wrapper_finished', [{ selected_group: groupId, type: args.sourceType ?? null }]);
                wrapperStarted = false;
                setFinalText(record, '');
                complete(record, { ...record.snapshot, sourceRawResult: '' }, { committed: true });
                lastResult = '';
                return;
            }
            wrapperStarted = true;
            await emit('group_wrapper_started', [{ selected_group: groupId, type: args.sourceType ?? null }]);
            const nestedOptions = { automatic_trigger: false, ...Object.fromEntries(Object.entries(source).filter(([key]) => ['quiet_prompt', 'force_chid', 'quietImage'].includes(key))) };
            const skipMember = (member: string) => {
                record.groupProgress.members.splice(record.groupProgress.completed.length, 1);
                record.groupProgress.sourceSkippedMembers.push(member);
                persistGeneration(session.directories, record);
            };
            for (const member of admission.members) {
                active();
                const characterIndex = characters.findIndex(card => card.avatar === member);
                if (characterIndex < 0) throw new ApiError(409, 'conflict', 'The drafted source group member is unavailable.');
                const character = characters[characterIndex];
                await emit('group_member_drafted', [characterIndex]);
                let type: 'normal' | 'continue' | 'swipe' | 'impersonate' = args.type === 'continue' || args.type === 'swipe' || args.type === 'impersonate' ? args.type : 'normal';
                let first = true;
                do {
                    // Each nested Generate replaces the wrapper return, even if it
                    // exits before dispatch. Keep the last durable snapshot intact.
                    lastResult = undefined;
                    await emit(event_types.GENERATION_STARTED, [type, { ...nestedOptions }, false]);
                    if (type === 'normal' || type === 'continue' || type === 'impersonate') {
                        if (options.processCommands) {
                            const interrupted = await options.processCommands(); active();
                            if (typeof interrupted !== 'boolean') throw new ApiError(400, 'validation', 'Nested source command processing must return a boolean.');
                            if (interrupted) {
                                options.onUnblocked?.();
                                if (first) skipMember(member);
                                break;
                            }
                        }
                    }
                    await emit(event_types.GENERATION_AFTER_COMMANDS, [type, { ...nestedOptions }, false]);
                    if (options.hasBackendConnection) {
                        const connected = await options.hasBackendConnection(); active();
                        if (typeof connected !== 'boolean') throw new ApiError(400, 'validation', 'Source connection observation must return a boolean.');
                        if (!connected) {
                            if (first) skipMember(member);
                            break;
                        }
                    }
                    let sourceInput = '';
                    let files: SourceTextAttachment[] = [];
                    if (type === 'normal' || type === 'continue') {
                        const handoff = options.takeInput ? await options.takeInput(type) : first && record.groupProgress.completed.length === 0 ? admission.input : '';
                        active();
                        if (typeof handoff === 'string') sourceInput = handoff;
                        else if (handoff && typeof handoff === 'object' && !Array.isArray(handoff)) {
                            const receipt = handoff as Record<string, unknown>;
                            const value = receipt.input;
                            if (typeof value !== 'string' || value.length > 1_048_576 || Object.keys(receipt).some(key => !['input', 'files'].includes(key))) throw new ApiError(400, 'validation', 'Nested source input handoff is invalid.');
                            sourceInput = value;
                            files = sourceAttachmentFiles(receipt.files);
                        } else throw new ApiError(400, 'validation', 'Nested source input handoff is invalid.');
                        if (sourceInput.length > 1_048_576) throw new ApiError(400, 'validation', 'Nested source input must be a bounded literal string.');
                        if (!options.processCommands && sourceInput.trimStart().startsWith('/')) throw new ApiError(422, 'unsupported', 'Nested source slash commands require the actual command processor.');
                    }
                    let before = readGroupConversation(session, groupId, chatId);
                    if (before.groupRevision !== admission.conversation.groupRevision || !isDeepStrictEqual(listCharactersSync(session), admission.catalog)) throw new ApiError(409, 'conflict', 'Source group membership or character definitions changed during its wrapper.');
                    const chat = [{ ...(before.snapshot.header ?? {}), chat_metadata: { ...before.snapshot.chatMetadata, tainted: true } }, ...before.snapshot.messages];
                    if (replaceBatch) removeGroupGenerationBatch(chat);
                    let produced = false;
                    setFinalText(record, ''); setFinalReasoning(record, '');
                    await args.runTurn({ type, sourceInput, input: type === 'normal' ? sourceInput || (files.length || session.settings.main_api !== 'openai' ? '' : String(session.settings.oai_settings?.send_if_empty ?? '').trim()) : sourceInput, ...(files.length ? { files } : {}),
                        assertTranscript() {
                            active();
                            const latest = readGroupConversation(session, groupId, chatId);
                            if (latest.groupRevision !== before.groupRevision || !isDeepStrictEqual(latest.snapshot.messages, before.snapshot.messages)
                                || !isDeepStrictEqual(listCharactersSync(session), admission.catalog)) throw new ApiError(409, 'conflict', 'The source group descriptor, catalog or saved rows changed before publication. No replacement was written.');
                        },
                        acceptTranscript() { before = readGroupConversation(session, groupId, chatId); },
                        sourceGroupTurn: { file: before.file, chat, character: { name: character.name, data: character.data }, avatar: member, groupContext: { group: before.group, characters, characterIndex }, generationId: record.groupProgress.generationId,
                            ...(replaceBatch ? { replacesGroupBatch: true as const } : {}),
                            onResult(snapshot, committed) {
                                active(); produced = true;
                                if (committed) replaceBatch = false;
                                if (committed && first) {
                                    if (snapshot.sourceOrdinaryUndefined && snapshot.messageIndex === null) skipMember(member);
                                    else recordGroupCommit(record, member, snapshot.messageIndex);
                                }
                                lastSnapshot = snapshot; record.snapshot = snapshot;
                                persistGeneration(session.directories, record);
                            } },
                    });
                    active();
                    if (!produced) throw new ApiError(500, 'internal', 'The source member returned without a durable result.');
                    const ordinary = lastSnapshot?.sourceOrdinaryResult;
                    lastResult = lastSnapshot?.sourceOrdinaryUndefined === true ? undefined : ordinary?.text ?? record.text;
                    const messageChunk = typeof ordinary?.messageChunk === 'string' ? ordinary.messageChunk : '';
                    const more = args.type === 'impersonate' || lastSnapshot?.sourceOrdinaryUndefined === true || lastSnapshot?.requiresReview === true || first && !messageChunk ? false : options.shouldAutoContinue ? await options.shouldAutoContinue(messageChunk) : false;
                    active();
                    if (typeof more !== 'boolean') throw new ApiError(400, 'validation', 'Source group auto-continue requires a boolean decision.');
                    first = false;
                    if (!more) break;
                    type = 'continue';
                } while (true);
                if (lastSnapshot?.requiresReview === true) break;
            }
            await emit('group_wrapper_finished', [{ selected_group: groupId, type: args.sourceType ?? null }]);
            wrapperStarted = false;
            complete(record, { ...(lastSnapshot ?? { groupId, chatId, text: '', sourceRawResult: '' }), ...(lastResult === undefined ? { sourceGroupReturnedUndefined: true } : {}) }, { committed: record.committed });
        });
        return lastResult;
    } finally {
        if (wrapperStarted) {
            try { await host.emit('group_wrapper_finished', [{ selected_group: groupId, type: args.sourceType ?? null }]); }
            catch { /* The owning browser releases drafted state on failure. */ }
        }
        endGeneration(record);
        if (isTerminal(record.status)) finishNativeHelperPromptGeneration(session, { groupId, chatId }, record.status === 'done' || record.status === 'cancelled' && record.cancelOutcome !== 'unknown');
    }
}
