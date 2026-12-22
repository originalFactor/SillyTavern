import { ApiError } from './contract.js';
import { shouldStopGeneration, subscribeGenerationProgress, type GenerationRecord } from './generation-store.js';
import type { SourceStreamCallback } from './source-stream-types.js';

/** Source listeners receive every cumulative packet, including empty/repeated text. */
export function sourceStreamEvents(record: GenerationRecord, emit: (text: string, packet: Extract<SourceStreamCallback, { phase: 'packet' }>) => Promise<void>): { drain(): Promise<void> } {
    let queue = Promise.resolve();
    let pending = 0, characters = 0;
    let failure: { error: unknown } | undefined;
    const abort = (error: unknown) => {
        failure ??= { error };
        record.controller.abort();
    };
    const unsubscribe = subscribeGenerationProgress(record, (text, reasoning) => {
        if (failure || shouldStopGeneration(record)) return;
        const receivedAt = Date.now();
        // Choices are mutable provider observations. Capture their strings now,
        // not when the preceding asynchronous browser callback finally settles.
        const choices = record.snapshot?.sourceOrdinaryChoices;
        const swipes: string[] = [];
        if (choices?.length) for (const choice of choices) {
            while (swipes.length < choice.index) swipes.push('');
            swipes[choice.index - 1] = choice.text;
        }
        const size = text.length + reasoning.length + swipes.reduce((sum, value) => sum + value.length, 0);
        if (pending >= 1024 || characters + size > 32 * 1024 * 1024) {
            abort(new ApiError(502, 'unknown', 'Source streaming event backlog exceeded its bounded budget. Inspect the retained generation; no request was replayed.'));
            return;
        }
        pending++;
        characters += size;
        const packet: Extract<SourceStreamCallback, { phase: 'packet' }> = { phase: 'packet', text, reasoning, swipes, receivedAt };
        queue = queue.then(async () => {
            try {
                if (!failure && !shouldStopGeneration(record)) await emit(text, packet);
            } catch (error) {
                abort(error);
            } finally {
                pending--;
                characters -= size;
            }
        });
    });
    return { async drain() {
        unsubscribe();
        await queue;
        if (failure) throw failure.error;
    } };
}
