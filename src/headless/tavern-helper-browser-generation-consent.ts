import crypto from 'node:crypto';
import { ApiError, requireObject } from './contract.js';
import { admitBrowserExecutionOperation, finishBrowserExecutionOperation, type BrowserExecutionOwnerIdentity } from './tavern-helper-browser-owner.js';
import { shouldStopGeneration, type GenerationRecord } from './generation-store.js';
import { readCharacterSync, type HeadlessSession } from './session.js';
import type { HelperSelection } from './tavern-helper-runtime-types.js';

type Kind = 'normal' | 'regenerate' | 'continue' | 'swipe' | 'impersonate';
type Speaker = Readonly<{ id: string; name: string; avatar: string; revision: string }>;
type Receipt = { state: 'authorized' | 'cancelled'; invocationId: string; callbackId: string; requestId: string; clientRequestId: string };
type Pending = {
    invocationId: string; callbackId: string; record: GenerationRecord; type: Kind; input: string;
    speaker?: Speaker;
    pending(): boolean; resolve(): void; reject(error: unknown): void;
};
type Entry = Pending & { token: string; expiresAt: number; timer: ReturnType<typeof setTimeout>; revision?: string; receipt?: Receipt; decision?: boolean };
const conflict = (message: string) => new ApiError(409, 'conflict', message, { retryable: false });
const invalid = (message: string) => new ApiError(400, 'validation', message, { retryable: false });
const hash = (value: string) => crypto.createHash('sha256').update(value).digest('hex');

/** Tokens exist only between the authenticated trusted parent and this owner. */
export function createBrowserGenerationConsent(options: {
    session: HeadlessSession; identity: BrowserExecutionOwnerIdentity; selection: HelperSelection;
    assertActive(): void; assertSend(): void; checkPlan(): Promise<void>; transcriptRevision(): string;
}) {
    const entries = new Map<string, Entry>();
    const receipt = (entry: Entry, approve: boolean): Receipt => ({ state: approve ? 'authorized' : 'cancelled', invocationId: entry.invocationId,
        callbackId: entry.callbackId, requestId: entry.record.requestId, clientRequestId: entry.record.clientRequestId });
    const expire = (entry: Entry) => {
        if (entry.receipt) return;
        clearTimeout(entry.timer);
        entry.decision = false;
        entry.receipt = receipt(entry, false);
        entry.reject(conflict('Source provider confirmation expired or was cancelled. No provider request was authorized.'));
    };
    const find = (input: unknown, decision: boolean) => {
        const args = requireObject(input, 'Source provider confirmation');
        const allowed = decision ? ['invocationId', 'callbackId', 'approvalToken', 'approve'] : ['invocationId', 'callbackId'];
        if (Object.keys(args).some(key => !allowed.includes(key)) || typeof args.invocationId !== 'string' || typeof args.callbackId !== 'string') throw invalid('Invalid source provider confirmation identity.');
        const entry = entries.get(args.callbackId);
        if (!entry || entry.invocationId !== args.invocationId) throw conflict('This source provider confirmation does not belong to the pending invocation.');
        return { args, entry };
    };
    const live = (entry: Entry) => {
        options.assertActive();
        options.assertSend();
        if (!entry.receipt && Date.now() >= entry.expiresAt) expire(entry);
        if (entry.receipt || !entry.pending() || shouldStopGeneration(entry.record) || !entry.record.workerActive) throw conflict('The source provider confirmation is no longer pending. No late dispatch is permitted.');
    };
    // Check at the two consent boundaries, not on every generation activity check.
    const checkSpeaker = (entry: Entry) => {
        const { speaker } = entry;
        if (!speaker) return;
        try {
            const card = readCharacterSync(options.session, speaker.id);
            if (card.revision !== speaker.revision || card.name !== speaker.name || card.avatar !== speaker.avatar) {
                throw conflict('The source generation speaker changed. Inspect the character before asking again.');
            }
        } catch (error) {
            expire(entry);
            throw error;
        }
    };
    return {
        register(pending: Pending) {
            options.assertActive();
            if (entries.size >= 16384 || entries.has(pending.callbackId)) throw conflict('Source provider confirmation budget is full. No request was authorized.');
            if (pending.record.sourceSpeakerId !== pending.speaker?.id || (pending.speaker && (pending.type !== 'normal' || !options.selection.characterId || options.selection.groupId))) {
                throw conflict('The source generation speaker does not match the pending character request.');
            }
            const entry = { ...pending, token: crypto.randomBytes(32).toString('hex'), expiresAt: Date.now() + 20_000 } as Entry;
            if (pending.speaker) {
                const { id, name, avatar, revision } = pending.speaker;
                entry.speaker = Object.freeze({ id, name, avatar, revision });
            }
            entry.timer = setTimeout(() => expire(entry), 20_000);
            entry.timer.unref();
            entries.set(entry.callbackId, entry);
        },
        async prepare(input: unknown) {
            const { entry } = find(input, false);
            live(entry);
            await options.checkPlan();
            live(entry);
            checkSpeaker(entry);
            entry.revision ??= options.transcriptRevision();
            const { selection } = options;
            const id = selection.groupId ?? selection.characterId;
            if (!id || !selection.chatId) throw conflict('A source provider confirmation requires the selected conversation.');
            return { invocationId: entry.invocationId, callbackId: entry.callbackId, approvalToken: entry.token,
                clientRequestId: entry.record.clientRequestId, requestId: entry.record.requestId, type: entry.type, text: entry.input,
                target: { kind: selection.groupId ? 'group' : 'character', id, chatId: selection.chatId },
                ...(entry.speaker ? { speaker: entry.speaker } : {}),
                expiresAt: entry.expiresAt, transcriptRevision: entry.revision };
        },
        async decide(input: unknown) {
            const { args, entry } = find(input, true);
            options.assertActive();
            options.assertSend();
            if (typeof args.approve !== 'boolean' || typeof args.approvalToken !== 'string' || !/^[a-f0-9]{64}$/.test(args.approvalToken)
                || !crypto.timingSafeEqual(Buffer.from(args.approvalToken), Buffer.from(entry.token))) throw invalid('Invalid source provider confirmation decision.');
            if (entry.receipt) {
                if (entry.decision !== args.approve) throw conflict('This source provider confirmation already has a different decision.');
                return entry.receipt;
            }
            live(entry);
            await options.checkPlan();
            live(entry);
            checkSpeaker(entry);
            if (!entry.revision || options.transcriptRevision() !== entry.revision) throw conflict('The source confirmation transcript changed. Inspect it before another action.');
            const operation = { requestId: `generation-consent:${entry.callbackId}`, operation: 'generation.consent',
                args: { invocationId: entry.invocationId, callbackId: entry.callbackId, approvalDigest: hash(entry.token), approve: args.approve,
                    ...(entry.speaker ? { speaker: entry.speaker } : {}),
                    requestId: entry.record.requestId, clientRequestId: entry.record.clientRequestId, transcriptRevision: entry.revision } };
            try {
                const admitted = admitBrowserExecutionOperation(options.session, options.identity, operation);
                if (!admitted.dispatchAuthorized) throw conflict('This source confirmation was already admitted. It cannot dispatch another provider request.');
                const result = receipt(entry, args.approve);
                finishBrowserExecutionOperation(options.session, options.identity, { requestId: operation.requestId, result });
                // Persist the receipt first; cancellation can still win before the provider call.
                live(entry);
                clearTimeout(entry.timer);
                entry.decision = args.approve;
                entry.receipt = result;
                if (args.approve) entry.resolve();
                else entry.reject(conflict('Source provider request declined. No provider request was authorized.'));
                return result;
            } catch (error) {
                expire(entry);
                throw error;
            }
        },
        cancel(callbackId: string) { const entry = entries.get(callbackId); if (entry) expire(entry); },
        dispose() { for (const entry of entries.values()) expire(entry); },
    };
}
