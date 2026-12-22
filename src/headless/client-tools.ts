import crypto from 'node:crypto';
import { ApiError, requireObject } from './contract.js';
import { emit, fail, persistGeneration, shouldStopGeneration } from './generation-store.js';
import { providerProfile } from './provider-connections.js';

// ToolManager.RECURSE_LIMIT in compat-source/upstream/scripts/tool-calling.js.
export const DEFAULT_CLIENT_TOOL_ROUNDS = 5;
export const MIN_CLIENT_TOOL_ROUNDS = 1;
export const MAX_CLIENT_TOOL_ROUNDS = DEFAULT_CLIENT_TOOL_ROUNDS;
export const MAX_CONFIGURED_CLIENT_TOOL_ROUNDS = 50;

/** Reads the source tool_call_recurse_limit setting without allowing malformed persisted settings to widen the bound. */
export function clientToolRecursionLimit(settings: any): number {
    const value = settings?.oai_settings?.tool_call_recurse_limit;
    return Number.isSafeInteger(value) && value >= MIN_CLIENT_TOOL_ROUNDS && value <= MAX_CONFIGURED_CLIENT_TOOL_ROUNDS ? value : DEFAULT_CLIENT_TOOL_ROUNDS;
}

const MAX_TOOL_BYTES = 262_144;
const MAX_RESULT_BYTES = 1_048_576;
const activeBatches = new WeakMap();
const digest = (value: any) => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');

/** ECMAScript JSON.stringify order for parsed JSON data, independent of hidden metadata. */
function canonicalJson(value: any): any {
    if (Array.isArray(value)) return `[${value.map((item: any) => canonicalJson(item) ?? 'null').join(',')}]`;
    if (value && typeof value === 'object') {
        const entries: string[] = [];
        for (const key of Object.keys(value)) {
            const serialized = canonicalJson(value[key]);
            if (serialized !== undefined) entries.push(`${JSON.stringify(key)}:${serialized}`);
        }
        return `{${entries.join(',')}}`;
    }
    return JSON.stringify(value);
}

export function clientToolCatalogDigest(value: any) {
    return crypto.createHash('sha256').update(canonicalJson(value)).digest('hex');
}

/** A supplied catalog describes callable functions. Each invocation needs its own claim. */
export function validateClientTools(value: any) {
    if (!Array.isArray(value) || value.length > 32) {
        throw new ApiError(400, 'validation', 'tools must contain at most 32 function definitions within 256 KiB.');
    }
    const names = new Set();
    for (const tool of value) {
        const definition = tool?.function;
        if (tool?.type !== 'function' || !definition || !/^[a-zA-Z0-9_-]{1,64}$/.test(definition.name ?? '') || names.has(definition.name)
            || (definition.description !== undefined && typeof definition.description !== 'string')
            || !definition.parameters || typeof definition.parameters !== 'object' || Array.isArray(definition.parameters)) {
            throw new ApiError(400, 'validation', 'Each tool needs a unique function name, optional text description and parameter schema object.');
        }
        names.add(definition.name);
    }
    const catalog = structuredClone(value);
    if (Buffer.byteLength(canonicalJson(catalog)) > MAX_TOOL_BYTES) {
        throw new ApiError(400, 'validation', 'tools must contain at most 32 function definitions within 256 KiB.');
    }
    return catalog;
}

export function assertClientToolsProfile(session: any, input: any, helperExecution = false) {
    if (!input.tools?.length) return;
    const source = session.settings.oai_settings?.chat_completion_source ?? 'openai';
    if (providerProfile(source).format !== 'chat-completions' || source === 'perplexity') {
        throw new ApiError(422, 'unsupported', 'Client tools require a supported OpenAI-compatible Chat Completion provider.');
    }
    if (helperExecution) {
        if (input.type !== 'normal' || session.settings.main_api !== 'openai') {
            throw new ApiError(422, 'unsupported', 'Helper client tools require normal Chat Completion generation.');
        }
        return;
    }
    if (!['normal', 'regenerate'].includes(input.type) || session.settings.main_api !== 'openai'
        || session.settings.oai_settings?.function_calling !== true) {
        throw new ApiError(422, 'unsupported', 'Client tools require enabled Chat Completion function calling and normal or regenerate generation.');
    }
}

function publishBatch(record: any, batch: any) {
    const previous = record.toolBatches ?? [];
    const next = previous.some((item: any) => item.id === batch.id)
        ? previous.map((item: any) => item.id === batch.id ? batch : item) : [...previous, batch];
    record.toolBatches = next;
    try {
        if (record.directories) persistGeneration(record.directories, record);
    } catch (error) {
        record.toolBatches = previous;
        fail(record, 'unknown', 'The tool execution journal could not be synchronized. Inspect this request before taking another action.');
        record.controller.abort();
        throw error;
    }
    emit(record, 'tool_batch', batch);
}

function batchFor(record: any, batchId: any, input: any) {
    requireObject(input, 'tool batch action');
    const batch = record.toolBatches?.find((item: any) => item.id === batchId);
    if (!batch) throw new ApiError(404, 'not_found', 'Tool batch not found.');
    if (input.expectedRevision !== batch.revision) throw new ApiError(409, 'conflict', 'Tool proposal changed. Inspect the complete batch before acting.');
    return batch;
}

function liveBatch(record: any, batch: any) {
    const active = activeBatches.get(record);
    if (shouldStopGeneration(record) || !record.workerActive || !active || active.id !== batch.id) {
        throw new ApiError(409, 'conflict', 'This tool batch has no live generation worker. Inspect its outcome before taking another action.');
    }
    return active;
}

function executionId(value: any) {
    if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{1,200}$/.test(value)) throw new ApiError(400, 'validation', 'A caller-owned executionId is required.');
    return value;
}

/** Claims the inspected batch; each tool call needs a separate dispatch claim. */
export function claimClientToolBatch(record: any, batchId: any, input: any) {
    const batch = batchFor(record, batchId, input);
    const catalogRevision = input.catalogRevision;
    if (typeof catalogRevision !== 'string' || !/^[a-f0-9]{64}$/.test(catalogRevision)) {
        throw new ApiError(400, 'validation', 'catalogRevision must be the current tool catalog SHA-256 digest.');
    }
    if (catalogRevision !== batch.catalogRevision) {
        throw new ApiError(409, 'conflict', 'The executor tool catalog changed. Inspect the batch and verify the current catalog before execution.');
    }
    const id = executionId(input.executionId);
    if (batch.executionId === id && ['executing', 'completed'].includes(batch.status)) return { batch, idempotent: true, batchAuthorized: true, dispatchAuthorized: false };
    liveBatch(record, batch);
    if (batch.status !== 'awaiting_approval') throw new ApiError(409, 'conflict', 'This tool batch was already claimed or declined.');
    if (record.toolBatches.some((item: any) => item.executionId === id)) throw new ApiError(409, 'conflict', 'executionId belongs to a different tool batch.');
    const claimed = { ...batch, executionId: id, status: 'executing' };
    publishBatch(record, claimed);
    return { batch: claimed, idempotent: false, batchAuthorized: true, dispatchAuthorized: false };
}

function toolCallIndex(batch: any, callId: any) {
    if (typeof callId !== 'string' || !callId) throw new ApiError(400, 'validation', 'callId is required.');
    const index = batch.calls.findIndex((call: any) => call.id === callId);
    if (index < 0) throw new ApiError(404, 'not_found', 'Tool call not found in this batch.');
    return index;
}

function attemptId(value: any) {
    if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{1,200}$/.test(value)) throw new ApiError(400, 'validation', 'A caller-owned attemptId is required.');
    return value;
}

function assertExecutionId(batch: any, input: any) {
    if (executionId(input.executionId) !== batch.executionId) throw new ApiError(409, 'conflict', 'Tool execution identity changed.');
}

/** Durably admits one tool call before its executor performs an external side effect. */
export function claimClientToolCall(record: any, batchId: any, input: any) {
    const batch = batchFor(record, batchId, input);
    assertExecutionId(batch, input);
    const index = toolCallIndex(batch, input.callId);
    const id = attemptId(input.attemptId);
    const call = batch.calls[index];
    if (call.attemptId === id) return { batch, idempotent: true, dispatchAuthorized: false };
    if (call.attemptId) throw new ApiError(409, 'conflict', 'This tool call already has a durable attempt. Do not execute it again.');
    if (record.toolBatches.some((item: any) => item.calls?.some((candidate: any) => candidate.attemptId === id))) {
        throw new ApiError(409, 'conflict', 'attemptId belongs to a different tool call.');
    }
    if (batch.status !== 'executing') throw new ApiError(409, 'conflict', 'Tool attempts require a claimed batch.');
    liveBatch(record, batch);
    const calls = batch.calls.slice();
    calls[index] = { ...call, attemptId: id, status: 'executing' };
    const claimed = { ...batch, calls };
    publishBatch(record, claimed);
    return { batch: claimed, idempotent: false, dispatchAuthorized: true };
}

function toolResultFingerprint(result: string, isError: boolean, displayMessage?: string) {
    return digest({ result, isError, ...(displayMessage === undefined ? {} : { displayMessage }) });
}

function batchResults(calls: any[]) {
    return calls.map(call => ({ id: call.id, result: call.result, isError: call.isError, ...(call.displayMessage === undefined ? {} : { displayMessage: call.displayMessage }) }));
}

function finishToolBatch(record: any, batch: any, calls: any[], active: any) {
    const results = batchResults(calls);
    if (Buffer.byteLength(JSON.stringify(results)) > MAX_RESULT_BYTES) {
        throw new ApiError(400, 'validation', 'The complete ordered tool result set must fit within 1 MiB.');
    }
    const completed = { ...batch, calls, status: 'completed', resultFingerprint: digest(calls.map(call => call.resultFingerprint)), results };
    publishBatch(record, completed);
    active.resolve(results);
    return completed;
}

type ClientToolBatchCallback = (batch: unknown) => Promise<void>;

/** Stores one protected result receipt. The provider resumes only after every call completes. */
export function submitClientToolCallResult(record: any, batchId: any, input: any) {
    const batch = batchFor(record, batchId, input);
    assertExecutionId(batch, input);
    const index = toolCallIndex(batch, input.callId);
    const call = batch.calls[index];
    const id = attemptId(input.attemptId);
    if (typeof input.result !== 'string' || typeof input.isError !== 'boolean' || input.displayMessage !== undefined && (typeof input.displayMessage !== 'string' || Buffer.byteLength(input.displayMessage) > 4096)) {
        throw new ApiError(400, 'validation', 'A tool result must include bounded text, an explicit isError flag and an optional display message.');
    }
    const displayMessage = input.displayMessage as string | undefined;
    const fingerprint = toolResultFingerprint(input.result, input.isError, displayMessage);
    if (call.status === 'completed') {
        if (call.attemptId === id && call.resultFingerprint === fingerprint) return { batch, idempotent: true };
        throw new ApiError(409, 'conflict', 'A different result is already recorded for this tool call.');
    }
    if (call.status !== 'executing' || call.attemptId !== id) throw new ApiError(409, 'conflict', 'Tool result has no matching durable call attempt.');
    const active = liveBatch(record, batch);
    const calls = batch.calls.slice();
    calls[index] = { ...call, status: 'completed', result: active.protect(input.result), isError: input.isError,
        ...(displayMessage === undefined ? {} : { displayMessage: active.protect(displayMessage) }), resultFingerprint: fingerprint };
    if (Buffer.byteLength(JSON.stringify(batchResults(calls.filter((item: any) => item.status === 'completed')))) > MAX_RESULT_BYTES) {
        throw new ApiError(400, 'validation', 'Tool result receipts must fit within 1 MiB.');
    }
    if (calls.every((item: any) => item.status === 'completed')) {
        return { batch: finishToolBatch(record, batch, calls, active), idempotent: false, batchCompleted: true };
    }
    const updated = { ...batch, calls };
    publishBatch(record, updated);
    return { batch: updated, idempotent: false, batchCompleted: false };
}
export function declineClientToolBatch(record: any, batchId: any, input: any) {
    const batch = batchFor(record, batchId, input);
    if (batch.status === 'declined') return { batch, idempotent: true };
    const active = liveBatch(record, batch);
    if (batch.status !== 'awaiting_approval') throw new ApiError(409, 'conflict', 'An executing batch requires cancellation and outcome inspection.');
    const declined = { ...batch, status: 'declined' };
    publishBatch(record, declined);
    active.reject(new ApiError(422, 'confirmation_required', 'Tool execution was declined. Inspect the retained generation before submitting another request.'));
    return { batch: declined, idempotent: false };
}

/** Accepts a complete result set only after every call has an individual attempt. */
export function submitClientToolResults(record: any, batchId: any, input: any) {
    const batch = batchFor(record, batchId, input);
    assertExecutionId(batch, input);
    const results = input.results;
    if (!Array.isArray(results) || results.length !== batch.calls.length || Buffer.byteLength(JSON.stringify(results)) > MAX_RESULT_BYTES
        || results.some((item, index) => !item || item.id !== batch.calls[index].id || typeof item.attemptId !== 'string' || typeof item.result !== 'string' || typeof item.isError !== 'boolean')) {
        throw new ApiError(400, 'validation', 'A bounded ordered result, attemptId and explicit isError value are required for every claimed call.');
    }
    const fingerprints = results.map(item => toolResultFingerprint(item.result, item.isError));
    if (batch.status === 'completed' && batch.calls.every((call: any, index: number) => call.attemptId === results[index].attemptId && call.resultFingerprint === fingerprints[index])) return { batch, idempotent: true };
    const active = liveBatch(record, batch);
    if (batch.status !== 'executing') throw new ApiError(409, 'conflict', 'Tool results require an outstanding claimed batch.');
    if (batch.calls.some((call: any, index: number) => !call.attemptId || call.attemptId !== results[index].attemptId || (call.status === 'completed' && call.resultFingerprint !== fingerprints[index]))) {
        throw new ApiError(409, 'conflict', 'Every tool call needs an individual durable attempt and matching result receipt.');
    }
    const calls = batch.calls.map((call: any, index: number) => call.status === 'completed' ? call : {
        ...call, status: 'completed', result: active.protect(results[index].result), isError: results[index].isError, resultFingerprint: fingerprints[index],
    });
    return { batch: finishToolBatch(record, batch, calls, active), idempotent: false };
}

async function awaitClientToolResults(record: any, calls: any, tools: any, protect: any, onBatch?: ClientToolBatchCallback) {
    const names = new Set(tools.map((tool: any) => tool.function.name));
    if (calls.some((call: any) => !names.has(call.function?.name))) throw new ApiError(422, 'unsupported', 'The provider requested a function absent from the submitted tool definitions. Inspect the retained proposal.');
    if (shouldStopGeneration(record)) throw new ApiError(409, 'conflict', 'Generation stopped before tool approval.');
    const batch = { id: crypto.randomUUID(), revision: digest({ requestId: record.requestId, calls, tools }), catalogRevision: clientToolCatalogDigest(tools),
        status: 'awaiting_approval', calls: calls.map((call: any) => ({ id: call.id, name: call.function.name, arguments: call.function.arguments })) };
    let resolve, reject: any;
    const pending = new Promise((done, failed) => { resolve = done; reject = failed; });
    pending.catch(() => {});
    const active = { id: batch.id, protect, resolve, reject };
    activeBatches.set(record, active);
    const abort = () => reject(new ApiError(409, 'unknown', 'Tool approval or execution was interrupted. Inspect the retained outcome.'));
    record.controller.signal.addEventListener('abort', abort, { once: true });
    const timeout = setTimeout(() => reject(new ApiError(408, 'unknown', 'Tool approval or execution timed out. Inspect the retained outcome before trying another request.')), 300_000);
    timeout.unref?.();
    try {
        publishBatch(record, batch);
        if (record.controller.signal.aborted) abort();
        if (onBatch) {
            // Cancellation and the deadline must also release a suspended browser callback.
            await Promise.race([onBatch(batch), pending.then(() => new Promise<never>(() => {}))]);
        }
        return await pending;
    } finally {
        clearTimeout(timeout);
        record.controller.signal.removeEventListener('abort', abort);
        if (activeBatches.get(record) === active) activeBatches.delete(record);
    }
}

/** Source ToolManager's saved details, with dynamic data serialized as literal text. */
export function formatToolInvocationMessage(invocations: Record<string, any>[]): string {
    if (!invocations.length) return '';
    const parse = (value: string) => {
        try { return JSON.parse(value); } catch { return value; }
    };
    const escape = (value: string) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const counts: Record<string, number> = Object.create(null);
    const data = invocations.map(item => {
        const name = item.displayName || item.name;
        counts[name] = (counts[name] ?? 0) + 1;
        return { ...item, parameters: parse(item.parameters), result: parse(item.result) };
    });
    const names = Object.entries(counts).map(([name, count]) => count > 1 ? `${name} (${count})` : name).join(', ');
    return `<details><summary>${escape(`Tool calls: ${names}`)}</summary><pre><code class="language-json">${escape(JSON.stringify(data, null, 2))}</code></pre></details>`;
}

/** Executes one admitted batch only; the ordinary owner rebuilds its next prompt. */
export async function resolveClientToolCalls(record: any, result: any, tools: any[], metadata: Record<string, { displayName: string; stealth: boolean }> | undefined, onBatch?: ClientToolBatchCallback) {
    const results: any = await awaitClientToolResults(record, result.toolCalls, tools, result.protectToolResult, onBatch);
    const invocations = results.map((item: any, index: number) => {
        const call = result.toolCalls[index], name = call.function.name;
        return { id: item.id, name, displayName: metadata?.[name]?.displayName ?? name, parameters: call.function.arguments,
            result: item.result, error: item.isError, ...(result.reasoning === undefined ? {} : { reasoning: result.reasoning }),
            ...(call.thought_signature === undefined ? {} : { signature: call.thought_signature }),
            ...(item.displayMessage === undefined ? {} : { displayMessage: item.displayMessage }) };
    });
    return { results, invocations, stealth: invocations.some((item: any) => metadata?.[item.name]?.stealth === true) };
}

/** Runs a bounded provider/tool-result conversation under the original admitted request. */
export async function runCompletionWithClientTools(request: any, providerRequest: any, record: any, session: any, tools: any, metadata?: Record<string, { displayName: string; stealth: boolean }>, onBatch?: ClientToolBatchCallback) {
    const { runSessionCompletion } = await import('./provider.js');
    const maxRounds = clientToolRecursionLimit(session.settings);
    if (tools.length) record.clientTools = true;
    let next = providerRequest;
    const toolRows = [];
    for (let round = 0; round <= maxRounds; round++) {
        const result = await runSessionCompletion(request, next, record, session, tools);
        const calls = result.toolCalls;
        if (shouldStopGeneration(record) || !calls?.length || !tools.length) return { ...result, toolRows };
        if (round === maxRounds) throw new ApiError(422, 'unsupported', 'The source tool recursion limit was reached. Inspect the retained calls and results.');
        const { results, invocations } = await resolveClientToolCalls(record, result, tools, metadata, onBatch);
        if (shouldStopGeneration(record)) return { ...result, toolRows };
        const visibleInvocations = invocations.filter((item: any) => metadata?.[item.name]?.stealth !== true);
        toolRows.push({ name: 'SillyTavern System', force_avatar: 'img/five.png', is_system: true, is_user: false,
            mes: formatToolInvocationMessage(visibleInvocations),
            extra: { isSmallSys: true, tool_invocations: invocations, api: next.chat_completion_source ?? 'openai', model: next.model } });
        next = { ...next, tool_choice: 'auto', messages: [...next.messages,
            { role: 'assistant', content: result.text || null, tool_calls: calls, ...(result.reasoningSignature ? { reasoning: result.reasoning, reasoning_signature: result.reasoningSignature } : {}) },
            ...results.map((item: any) => ({ role: 'tool', tool_call_id: item.id, content: item.result }))] };
    }
}
