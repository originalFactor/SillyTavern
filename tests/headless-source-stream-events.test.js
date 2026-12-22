import { expect, test } from '@jest/globals';
import { publishGenerationProgress } from '../dist/src/headless/generation-store.js';
import { sourceStreamEvents } from '../dist/src/headless/source-stream-events.js';

const record = () => ({ status: 'streaming', text: '', reasoning: '', controller: new AbortController() });

test('source stream preserves empty and repeated packet order and awaits listeners before drain', async () => {
    const current = record(), seen = [];
    let release, entered;
    const gate = new Promise(resolve => { release = resolve; });
    const started = new Promise(resolve => { entered = resolve; });
    const stream = sourceStreamEvents(current, async text => { seen.push(text); if (seen.length === 1) { entered(); await gate; } });
    for (const text of ['', 'A', 'A', 'AB']) { current.text = text; publishGenerationProgress(current); }
    await started;
    expect(seen).toEqual(['']);
    let drained = false;
    const end = stream.drain().then(() => { drained = true; });
    await Promise.resolve(); expect(drained).toBe(false);
    release(); await end;
    expect(seen).toEqual(['', 'A', 'A', 'AB']);
    current.text = 'late'; publishGenerationProgress(current); await stream.drain();
    expect(seen).toEqual(['', 'A', 'A', 'AB']);
});

test('source stream cancellation during a listener suppresses every queued later packet', async () => {
    const current = record(), seen = [];
    const stream = sourceStreamEvents(current, async text => { seen.push(text); current.cancelRequested = true; });
    for (const text of ['A', 'AB', 'ABC']) { current.text = text; publishGenerationProgress(current); }
    await stream.drain();
    expect(seen).toEqual(['A']);
});

test('source stream listener failure aborts provider work and never invokes later listeners', async () => {
    const current = record(), seen = [], error = new Error('Listener failed');
    const stream = sourceStreamEvents(current, async text => { seen.push(text); throw error; });
    for (const text of ['A', 'AB']) { current.text = text; publishGenerationProgress(current); }
    await expect(stream.drain()).rejects.toBe(error);
    expect(current.controller.signal.aborted).toBe(true); expect(seen).toEqual(['A']);
});

test.each(['packets', 'characters'])('source stream %s overflow aborts without replaying queued listeners or losing raw text', async limit => {
    const current = record(), seen = [];
    const stream = sourceStreamEvents(current, async text => { seen.push(text); });
    current.text = limit === 'packets' ? '' : 'x'.repeat(8 * 1024 * 1024);
    for (let index = 0; index < (limit === 'packets' ? 1025 : 5); index++) publishGenerationProgress(current);
    await expect(stream.drain()).rejects.toMatchObject({ code: 'unknown', retryable: false });
    expect(current.controller.signal.aborted).toBe(true); expect(seen).toEqual([]);
    expect(current.text).toBe(limit === 'packets' ? '' : 'x'.repeat(8 * 1024 * 1024));
});

test('source stream captures cumulative reasoning and mutable alternative choices at enqueue time', async () => {
    const current = record(), seen = [];
    let release, entered;
    const gate = new Promise(resolve => { release = resolve; });
    const started = new Promise(resolve => { entered = resolve; });
    const stream = sourceStreamEvents(current, async (_text, packet) => {
        seen.push(packet);
        if (seen.length === 1) { entered(); await gate; }
    });
    current.snapshot = { sourceOrdinaryChoices: [{ index: 2, text: 'Second' }] };
    current.reasoning = 'First thought'; publishGenerationProgress(current);
    current.text = 'A'; current.reasoning = 'More thought';
    current.snapshot.sourceOrdinaryChoices.unshift({ index: 1, text: 'First' });
    current.snapshot.sourceOrdinaryChoices[1].text = 'Second more'; publishGenerationProgress(current);
    await started;
    current.reasoning = 'Too late'; current.snapshot.sourceOrdinaryChoices[0].text = 'Too late';
    release(); await stream.drain();
    expect(seen).toEqual([
        { phase: 'packet', text: '', reasoning: 'First thought', swipes: ['', 'Second'], receivedAt: expect.any(Number) },
        { phase: 'packet', text: 'A', reasoning: 'More thought', swipes: ['First', 'Second more'], receivedAt: expect.any(Number) },
    ]);
    expect(seen[1].receivedAt).toBeGreaterThanOrEqual(seen[0].receivedAt);
});

test.each(['reasoning', 'alternatives'])('source stream includes %s in the cumulative backlog bound', async field => {
    const current = record(), emit = async () => {};
    const stream = sourceStreamEvents(current, emit), value = 'x'.repeat(8 * 1024 * 1024);
    if (field === 'reasoning') current.reasoning = value;
    else current.snapshot = { sourceOrdinaryChoices: [{ index: 1, text: value }] };
    for (let index = 0; index < 5; index++) publishGenerationProgress(current);
    await expect(stream.drain()).rejects.toMatchObject({ code: 'unknown' });
    expect(current.controller.signal.aborted).toBe(true);
    expect(current.reasoning || current.snapshot.sourceOrdinaryChoices[0].text).toBe(value);
});
