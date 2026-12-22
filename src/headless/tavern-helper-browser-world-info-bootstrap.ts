import type { createWorldInfoGraphCodec } from './world-info-runtime/callback-graph.js';
import type { WorldInfoTimedEffects } from './world-info-runtime/compat/engine.js';

type EventSource = {
    emit(event: string, ...args: any[]): Promise<unknown>;
    on(event: string, listener: (...args: any[]) => void): unknown;
    removeListener(event: string, listener: (...args: any[]) => void): unknown;
};

/** Serialized with the source realm. The queue owns references, never authorization. */
export function installBrowserWorldInfo(events: EventSource, createCodec: typeof createWorldInfoGraphCodec, TimedEffects: typeof WorldInfoTimedEffects, assertEnabled: () => void) {
    const codec = createCodec();
    type Entry = { value: any };
    type Frame = { invocationId: string; external?: Map<string, any>; claim: Map<string, Entry>; assertActive(): void };
    const pending = new Map<string, Entry>();
    const claims = new Map<string, Map<string, Entry>>();
    const cancelled = new Set<Frame>();
    let frame: Frame | undefined;
    let disposed = false;
    const assertQueue = () => {
        assertEnabled();
        if (disposed || cancelled.size) throw new Error('World Info callback ownership was cancelled. No late force activation was accepted.');
        frame?.assertActive();
    };
    const force = (entries: unknown) => {
        assertQueue();
        if (!Array.isArray(entries) || entries.length > 20000) throw new TypeError('World Info force activation requires at most 20000 entries.');
        codec.capture(entries);
        const next = new Map(pending);
        const additions = new Map<string, Entry>();
        for (const value of entries) {
            if (!value || typeof value !== 'object') throw new TypeError('World Info force activation entries must be objects.');
            if (!Object.hasOwn(value, 'world') || !Object.hasOwn(value, 'uid')) continue;
            const key = `${value.world}.${value.uid}`;
            const entry = { value };
            next.set(key, entry);
            additions.set(key, entry);
            if (next.size > 20000) throw new RangeError('World Info force activation exceeds 20000 pending entries.');
        }
        if (!additions.size) return;
        // Recheck mutable queued values as well as the entire new batch before admission.
        codec.capture([...next.values()].map(entry => entry.value));
        assertQueue();
        for (const [key, entry] of additions) {
            pending.set(key, entry);
            if (frame?.external) {
                frame.external.set(key, entry.value);
                frame.claim.set(key, entry);
            }
        }
    };
    events.on('worldinfo_force_activate', force);
    return {
        async handle(invocationId: string, event: string, graph: string, signal: AbortSignal, assertActive: () => void): Promise<string> {
            assertQueue();
            assertActive();
            if (signal.aborted) throw new Error('World Info callback was cancelled.');
            if (!['worldinfo_entries_loaded', 'worldinfo_scan_done', 'world_info_activated'].includes(event)) throw new TypeError('Unknown World Info callback event.');
            const opened = codec.open(JSON.parse(graph));
            const packet = opened.value as { value: any; externalActivations: Map<string, any> };
            if (!packet || typeof packet !== 'object' || !(packet.externalActivations instanceof Map)) throw new TypeError('Invalid World Info callback roots.');
            let claim = claims.get(invocationId);
            if (event === 'worldinfo_entries_loaded') {
                if (claim) throw new Error('World Info scan already owns a force activation snapshot.');
                codec.capture([...pending.values()].map(entry => entry.value));
                claim = new Map(pending);
                claims.set(invocationId, claim);
                for (const [key, entry] of claim) packet.externalActivations.set(key, entry.value);
            }
            if (!claim) throw new Error('World Info scan has no activation snapshot.');
            const current: Frame = { invocationId, external: event === 'world_info_activated' ? undefined : packet.externalActivations, claim, assertActive() {
                assertActive();
                if (signal.aborted) throw new Error('World Info callback was cancelled.');
            } };
            const previous = frame;
            frame = current;
            const abort = () => { cancelled.add(current); };
            signal.addEventListener('abort', abort, { once: true });
            let timedState: any;
            try {
                if (event === 'worldinfo_scan_done') {
                    timedState = packet.value.timedEffects;
                    packet.value.timedEffects = TimedEffects.fromCallbackState(timedState);
                }
                await events.emit(event, packet.value);
                current.assertActive();
            } finally {
                if (event === 'worldinfo_scan_done') packet.value.timedEffects = timedState;
                signal.removeEventListener('abort', abort);
                cancelled.delete(current);
                if (frame === current) frame = previous;
            }
            current.assertActive();
            return JSON.stringify(opened.reply());
        },
        reset(invocationId: string) {
            assertQueue();
            const claim = claims.get(invocationId);
            if (!claim) throw new Error('World Info reset has no admitted activation snapshot.');
            for (const [key, entry] of claim) if (pending.get(key) === entry) pending.delete(key);
            claim.clear();
        },
        release(invocationId: string) { claims.delete(invocationId); },
        dispose() {
            if (disposed) return;
            disposed = true;
            events.removeListener('worldinfo_force_activate', force);
            pending.clear();
            claims.clear();
        },
    };
}
