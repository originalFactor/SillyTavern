import { AsyncLocalStorage } from 'node:async_hooks';
import { ApiError, requireObject } from './contract.js';
import { NATIVE_QUICK_REPLY_AUTOMATIC_TRIGGERS, type NativeQuickReplyAutomaticOccurrence, type NativeQuickReplyAutomaticTrigger } from './tavern-helper-quick-replies.js';

export type NativeQuickReplyStartupPlan = {
    enabled: boolean;
    revision: string;
    replies: NativeQuickReplyAutomaticOccurrence[];
    events?: { [Trigger in NativeQuickReplyAutomaticTrigger]: NativeQuickReplyAutomaticOccurrence[] };
};
export type NativeQuickReplyAutomationController = {
    activationId: string;
    status: 'running' | 'listening' | 'done' | 'cancelled' | 'error';
    startedAt: number;
    finishedAt?: number;
    completed: number;
    total: number;
    diagnostics: string[];
    events?: NativeQuickReplyAutomaticTrigger[];
};
export type NativeExecutionOwner = {
    readonly key?: string;
    assertActive(): void;
    own(dispose: () => void): unknown;
};
type ArmInput = { executionId: string; activationId: string; previousActivationId: string | null; expectedRevision: string; confirmExecution: true; events: NativeQuickReplyAutomaticTrigger[] };
type Record = { snapshot: NativeQuickReplyAutomationController; dispose(): void; accepts(trigger: NativeQuickReplyAutomaticTrigger): boolean; emit(trigger: NativeQuickReplyAutomaticTrigger, entries?: unknown): Promise<void> };
type ExecutionFrame = { record: Record; active: boolean; prevent: boolean; depth: number; flow: { work: number } };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SHA256 = /^[0-9a-f]{64}$/;
const MAX_ACTIVATIONS = 128;
const MAX_EVENT_WORK = 4096;
const MAX_PENDING_EVENTS = 128;
const MAX_EVENT_DEPTH = 32;

/** Explicit, bounded admissions for one native runtime lifetime and its reviewed event definitions. */
export class NativeQuickReplyAutomation {
    private readonly records = new Map<string, ArmInput>();
    private current?: Record;
    private readonly execution = new AsyncLocalStorage<ExecutionFrame>();

    snapshot(): NativeQuickReplyAutomationController | null { return this.current ? structuredClone(this.current.snapshot) : null; }

    input(value: unknown): ArmInput {
        const input = requireObject(value, 'Quick Reply startup authorization');
        if (Object.keys(input).some(key => !['executionId', 'activationId', 'previousActivationId', 'expectedRevision', 'confirmExecution', 'events'].includes(key))
            || typeof input.executionId !== 'string' || !UUID.test(input.executionId)
            || typeof input.activationId !== 'string' || !UUID.test(input.activationId)
            || input.previousActivationId !== null && (typeof input.previousActivationId !== 'string' || !UUID.test(input.previousActivationId))
            || typeof input.expectedRevision !== 'string' || !SHA256.test(input.expectedRevision) || input.confirmExecution !== true
            || input.events !== undefined && (!Array.isArray(input.events)
                || input.events.some(event => !NATIVE_QUICK_REPLY_AUTOMATIC_TRIGGERS.includes(event))
                || input.events.includes(undefined)
                || new Set(input.events).size !== input.events.length)) {
            throw new ApiError(400, 'validation', 'Startup authorization requires executionId, activationId, previousActivationId (UUID or null), expectedRevision (SHA256), confirmExecution: true, and optionally distinct supported events, with no other fields.');
        }
        return { executionId: input.executionId, activationId: input.activationId.toLowerCase(), previousActivationId: typeof input.previousActivationId === 'string' ? input.previousActivationId.toLowerCase() : null, expectedRevision: input.expectedRevision, confirmExecution: true, events: input.events === undefined ? [] : [...input.events] } as ArmInput;
    }

    observe(input: ArmInput): boolean {
        const previous = this.records.get(input.activationId);
        if (!previous) return false;
        if (JSON.stringify(previous) !== JSON.stringify(input)) throw new ApiError(409, 'conflict', 'activationId was already used with different startup authorization. No startup was replayed.');
        return true;
    }

    arm(input: ArmInput, plan: NativeQuickReplyStartupPlan, assertLifetime: () => void,
        createExecutor: (owner: NativeExecutionOwner) => (reply: NativeQuickReplyAutomaticOccurrence) => Promise<string>): void {
        assertLifetime();
        if (this.observe(input)) return;
        if (input.previousActivationId !== (this.current?.snapshot.activationId ?? null)) throw new ApiError(409, 'conflict', 'The Quick Reply controller changed. Review the current controller before authorizing another startup.');
        if (plan.revision !== input.expectedRevision) throw new ApiError(409, 'conflict', 'The Quick Reply startup plan changed. Review it again before authorizing execution.');
        if (!plan.enabled) throw new ApiError(409, 'conflict', 'Source Quick Reply settings are disabled. Enable them and review the startup plan before authorizing execution.');
        if (this.records.size >= MAX_ACTIVATIONS) throw new ApiError(409, 'conflict', 'The startup authorization budget is full. Explicitly restart the native runtime before authorizing more controllers.');
        if (input.events.some(event => !Array.isArray(plan.events?.[event]))) throw new ApiError(409, 'conflict', 'The selected automatic events are missing from the reviewed Quick Reply plan.');
        const startup = structuredClone(plan.replies);
        const events = new Map(input.events.map(event => [event, structuredClone(plan.events![event])]));
        this.cancel();
        let disposed = false;
        let pendingWork = 0;
        let pendingEvents = 0;
        let execute: (reply: NativeQuickReplyAutomaticOccurrence) => Promise<string>;
        let queue: Promise<void>;
        const disposers = new Set<() => void>();
        const snapshot: NativeQuickReplyAutomationController = { activationId: input.activationId, status: 'running', startedAt: Date.now(), completed: 0, total: startup.length, diagnostics: [], ...(input.events.length ? { events: [...input.events] } : {}) };
        const report = (error: unknown, reply?: NativeQuickReplyAutomaticOccurrence) => {
            if (snapshot.diagnostics.length >= 100) return;
            const prefix = reply ? `${reply.scope}[${reply.linkIndex}].${reply.setName}[${reply.replyIndex}]: ` : '';
            snapshot.diagnostics.push(`${prefix}${error instanceof Error ? error.message : String(error)}`.slice(0, 4096));
        };
        const active = () => !disposed && this.current === record && (snapshot.status === 'running' || snapshot.status === 'listening');
        const assertActive = () => {
            assertLifetime();
            if (!active()) throw new ApiError(409, 'conflict', 'The authorized Quick Reply owner stopped or was replaced.');
        };
        const fail = (error: unknown) => {
            if (!active()) return;
            snapshot.status = 'error';
            snapshot.finishedAt = Date.now();
            report(error);
            record.dispose();
        };
        const perform = async (replies: NativeQuickReplyAutomaticOccurrence[], flow: { work: number }, depth: number) => {
            for (const reply of replies) {
                assertActive();
                const frame: ExecutionFrame = { record, active: true, prevent: reply.preventAutoExecute, depth, flow };
                try {
                    await this.execution.run(frame, async () => { assertActive(); await execute(reply); assertActive(); });
                } catch (error) {
                    assertActive();
                    report(error, reply);
                } finally {
                    frame.active = false;
                }
                assertActive();
                snapshot.completed++;
            }
        };
        const record: Record = {
            snapshot,
            accepts: trigger => active() && events.has(trigger),
            dispose: () => {
                if (disposed) return;
                disposed = true;
                for (const dispose of disposers) {
                    try { dispose(); } catch (error) { report(error); }
                }
                disposers.clear();
            },
            emit: async (trigger, entries) => {
                if (!active()) return;
                const parent = this.execution.getStore();
                // A detached callback cannot borrow a replacement owner or outlive its occurrence.
                if (parent && (parent.record !== record || !parent.active || parent.prevent)) return;
                let replies = events.get(trigger);
                if (!replies) return;
                try { assertActive(); } catch (error) { fail(error); return; }
                if (trigger === 'worldInfo') {
                    if (!Array.isArray(entries)) return;
                    const ids = new Set(entries.map(entry => entry && typeof entry === 'object' ? entry.automationId : undefined).filter(Boolean));
                    replies = replies.filter(reply => reply.automationId && ids.has(reply.automationId));
                }
                if (!replies.length) return;
                if (!Number.isSafeInteger(snapshot.total + replies.length)) {
                    fail(new ApiError(413, 'validation', 'Automatic Quick Reply cumulative work limit reached.'));
                    return;
                }
                if (parent) {
                    if (parent.depth >= MAX_EVENT_DEPTH || parent.flow.work + replies.length > MAX_EVENT_WORK) {
                        fail(new ApiError(413, 'validation', 'Automatic Quick Reply nesting or work limit reached.'));
                        return;
                    }
                    parent.flow.work += replies.length;
                    snapshot.total += replies.length;
                    try { await perform(replies, parent.flow, parent.depth + 1); } catch (error) { fail(error); }
                    return;
                }
                if (pendingEvents >= MAX_PENDING_EVENTS || pendingWork + replies.length > MAX_EVENT_WORK) {
                    fail(new ApiError(413, 'validation', 'Automatic Quick Reply pending work limit reached.'));
                    return;
                }
                pendingEvents++;
                pendingWork += replies.length;
                snapshot.total += replies.length;
                const work = replies;
                // Independent emissions serialize; awaited nested emissions execute in their own
                // async-context frame instead of waiting behind the callback that awaits them.
                const job = queue.then(async () => {
                    if (!active()) return;
                    await perform(work, { work: work.length }, 1);
                }).catch(fail).finally(() => { pendingEvents--; pendingWork -= work.length; });
                queue = job;
                await job;
            },
        };
        const owner: NativeExecutionOwner = { assertActive, own: dispose => { if (disposed) dispose(); else disposers.add(dispose); } };
        this.records.set(input.activationId, structuredClone(input));
        this.current = record;
        // Admission is durable before any macro, Slash callback or display effect. No runtime
        // lifecycle serializer is held while executing user code or awaiting consent.
        queue = Promise.resolve().then(async () => {
            assertActive();
            execute = createExecutor(owner);
            await perform(startup, { work: 0 }, 1);
            assertActive();
            if (events.size) snapshot.status = 'listening';
            else {
                snapshot.status = 'done';
                snapshot.finishedAt = Date.now();
                record.dispose();
            }
        }).catch(fail);
    }

    accepts(trigger: NativeQuickReplyAutomaticTrigger): boolean {
        return this.current?.accepts(trigger) ?? false;
    }

    async emit(trigger: NativeQuickReplyAutomaticTrigger, entries?: unknown): Promise<void> {
        await this.current?.emit(trigger, entries);
    }

    cancel(): void {
        const record = this.current;
        if (!record || record.snapshot.status !== 'running' && record.snapshot.status !== 'listening') return;
        record.snapshot.status = 'cancelled';
        record.snapshot.finishedAt = Date.now();
        record.dispose();
    }

    stop(value: unknown, executionId: string): void {
        const input = requireObject(value, 'Quick Reply startup stop input');
        if (Object.keys(input).some(key => !['executionId', 'activationId'].includes(key)) || typeof input.executionId !== 'string' || !UUID.test(input.executionId) || typeof input.activationId !== 'string' || !UUID.test(input.activationId)) throw new ApiError(400, 'validation', 'Startup stop accepts only executionId and activationId UUIDs.');
        if (input.executionId !== executionId || input.activationId.toLowerCase() !== this.current?.snapshot.activationId) throw new ApiError(409, 'conflict', 'The native runtime or Quick Reply controller changed. No current work was stopped.');
        this.cancel();
    }
}
