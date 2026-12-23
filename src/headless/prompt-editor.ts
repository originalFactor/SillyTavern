import crypto from 'node:crypto';
import { ApiError } from './contract.js';
import { activePromptOrder, validatePromptManager } from './prompt-manager.js';

type PromptRow = Record<string, unknown>;
type OrderRow = { identifier: string; enabled: boolean; [key: string]: unknown };
export type PromptDocument = { prompts: PromptRow[]; order: OrderRow[] };

const ROLES: Record<string, true> = { system: true, user: true, assistant: true };
const TRIGGERS: Record<string, true> = { normal: true, quiet: true, regenerate: true, continue: true, impersonate: true, swipe: true };
const OPERATION_FIELDS: Record<string, readonly string[]> = {
    edit: ['op', 'identifier', 'content', 'name', 'role', 'enabled', 'injection_position', 'injection_depth', 'injection_order', 'injection_trigger'],
    add: ['op', 'identifier', 'name', 'content', 'role', 'enabled', 'position', 'depth', 'order', 'insertion_index'],
    remove: ['op', 'identifier'],
    reorder: ['op', 'identifier', 'index'],
    toggle: ['op', 'identifier', 'enabled'],
};
const MAX_PROMPT_CONTENT = 131_072;

function invalid(message: string): never {
    throw new ApiError(400, 'validation', message);
}

function readText(input: Record<string, unknown>, key: string, limit: number): string | undefined {
    if (!Object.hasOwn(input, key) || input[key] === undefined) return undefined;
    const value = input[key];
    if (typeof value !== 'string' || value.includes('\0') || value.length > limit) invalid(`Prompt ${key} must be bounded text.`);
    return value;
}

function readInteger(input: Record<string, unknown>, key: string, min: number, max: number): number | undefined {
    if (!Object.hasOwn(input, key) || input[key] === undefined) return undefined;
    const value = input[key];
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) invalid(`Prompt ${key} must be an integer from ${min} to ${max}.`);
    return value;
}

function readEnabled(input: Record<string, unknown>): boolean | undefined {
    if (!Object.hasOwn(input, 'enabled') || input.enabled === undefined) return undefined;
    if (typeof input.enabled !== 'boolean') invalid('Prompt enabled must be a boolean.');
    return input.enabled;
}

function readIdentifier(input: Record<string, unknown>): string {
    const identifier = input.identifier;
    if (typeof identifier !== 'string' || !/^[\w-]{1,128}$/.test(identifier)) invalid('Prompt editor operation requires a valid prompt identifier.');
    return identifier;
}

/** Apply bounded source Prompt Manager edit operations to a detached document. Never persists. */
export function applyPromptManagerOperations(config: PromptDocument, operations: unknown): PromptDocument {
    if (!config || !Array.isArray(config.prompts) || !Array.isArray(config.order)) invalid('Prompt configuration must contain prompts and order arrays.');
    if (!Array.isArray(operations) || operations.length === 0 || operations.length > 256) invalid('Prompt editor operations must be a bounded nonempty array.');
    const prompts = structuredClone(config.prompts);
    const order = structuredClone(config.order);
    const findPrompt = (id: string) => prompts.findIndex(prompt => prompt && prompt.identifier === id);
    const findOrder = (id: string) => order.findIndex(entry => entry && entry.identifier === id);
    for (const raw of operations) {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) invalid('Each prompt editor operation must be an object.');
        const input = raw as Record<string, unknown>;
        const op = typeof input.op === 'string' ? input.op : '';
        if (!Object.hasOwn(OPERATION_FIELDS, op)) invalid('Unknown prompt editor operation.');
        const allowed = OPERATION_FIELDS[op];
        for (const key of Object.keys(input)) if (!allowed.includes(key)) invalid(`Unexpected field in prompt editor operation: ${key}.`);
        if (op === 'add') {
            const name = readText(input, 'name', 200);
            if (name === undefined || !name.trim()) invalid('New prompt requires a bounded name.');
            const identifier = readText(input, 'identifier', 128) ?? `prompt-${crypto.randomUUID()}`;
            if (!/^[\w-]{1,128}$/.test(identifier)) invalid('New prompt identifier must be a valid identifier.');
            if (findPrompt(identifier) >= 0) throw new ApiError(409, 'conflict', 'A prompt with this identifier already exists.');
            if (prompts.length >= 128 || order.length >= 128) invalid('Prompt configuration exceeds its limit.');
            const content = readText(input, 'content', MAX_PROMPT_CONTENT) ?? '';
            const role = readText(input, 'role', 16) ?? 'system';
            if (!ROLES[role]) invalid('Prompt role must be system, user or assistant.');
            const position = readText(input, 'position', 16) ?? 'relative';
            if (position !== 'relative' && position !== 'in_chat') invalid('Prompt position must be relative or in_chat.');
            const depth = readInteger(input, 'depth', 0, 10000);
            const priority = readInteger(input, 'order', -10000, 10000);
            const enabled = readEnabled(input) ?? true;
            const insertion = readInteger(input, 'insertion_index', 0, order.length) ?? order.length;
            prompts.push({
                identifier, name, role, content, system_prompt: false,
                ...(position === 'in_chat' ? { injection_position: 1, injection_depth: depth ?? 4, injection_order: priority ?? 100 } : {}),
            });
            order.splice(insertion, 0, { identifier, enabled });
            continue;
        }
        const identifier = readIdentifier(input);
        const promptIndex = findPrompt(identifier);
        const orderIndex = findOrder(identifier);
        if (op === 'edit') {
            if (promptIndex < 0) invalid('Prompt editor target identifier does not exist.');
            const prompt = prompts[promptIndex];
            const content = readText(input, 'content', MAX_PROMPT_CONTENT);
            if (content !== undefined) prompt.content = content;
            const name = readText(input, 'name', 200);
            if (name !== undefined) prompt.name = name;
            const role = readText(input, 'role', 16);
            if (role !== undefined) {
                if (!ROLES[role]) invalid('Prompt role must be system, user or assistant.');
                prompt.role = role;
            }
            const enabled = readEnabled(input);
            if (enabled !== undefined) {
                if (orderIndex < 0) invalid('Prompt editor target has no order entry.');
                order[orderIndex].enabled = enabled;
            }
            const position = readInteger(input, 'injection_position', 0, 1);
            if (position !== undefined) {
                if (position === 1 && ['chatHistory', 'dialogueExamples'].includes(identifier)) invalid('History and example collections cannot be depth-injected.');
                prompt.injection_position = position;
            }
            const depth = readInteger(input, 'injection_depth', 0, 10000);
            if (depth !== undefined) prompt.injection_depth = depth;
            const priority = readInteger(input, 'injection_order', -10000, 10000);
            if (priority !== undefined) prompt.injection_order = priority;
            if (Object.hasOwn(input, 'injection_trigger') && input.injection_trigger !== undefined) {
                const trigger = input.injection_trigger;
                if (!Array.isArray(trigger) || !trigger.every((value): value is string => typeof value === 'string' && Object.hasOwn(TRIGGERS, value))) invalid('Prompt injection trigger contains an unknown trigger.');
                prompt.injection_trigger = trigger.slice();
            }
            continue;
        }
        if (op === 'remove') {
            if (promptIndex < 0 || orderIndex < 0) invalid('Prompt editor target identifier does not exist.');
            if (prompts[promptIndex].marker) invalid('Prompt markers cannot be removed.');
            prompts.splice(promptIndex, 1);
            order.splice(orderIndex, 1);
            continue;
        }
        if (op === 'reorder') {
            if (orderIndex < 0) invalid('Prompt editor target has no order entry.');
            const index = readInteger(input, 'index', 0, order.length - 1);
            if (index === undefined) invalid('Prompt reorder index must be within the current order.');
            const [entry] = order.splice(orderIndex, 1);
            order.splice(index, 0, entry);
            continue;
        }
        const enabled = readEnabled(input);
        if (enabled === undefined) invalid('Prompt enabled must be a boolean.');
        if (orderIndex < 0) invalid('Prompt editor target has no order entry.');
        order[orderIndex].enabled = enabled;
    }
    const next = { prompts, order };
    validatePromptManager(next);
    return next;
}

/** Select the effective Prompt Manager document from settings (source global order). */
export function activePromptDocument(settings: Record<string, unknown>): PromptDocument {
    const oai = (settings.oai_settings ?? {}) as Record<string, unknown>;
    const rawPrompts = Array.isArray(oai.prompts) ? oai.prompts : [];
    const prompts: PromptRow[] = rawPrompts
        .filter((prompt): prompt is PromptRow => !!prompt && typeof prompt === 'object' && !Array.isArray(prompt))
        .map(prompt => structuredClone(prompt));
    const known = new Set(prompts.map(prompt => prompt.identifier));
    const selected = activePromptOrder(oai);
    const order: OrderRow[] = Array.isArray(selected?.order)
        ? selected.order
            .filter((entry: unknown): entry is OrderRow => !!entry && typeof entry === 'object' && !Array.isArray(entry) && known.has(String((entry as OrderRow).identifier)))
            .map((entry: OrderRow) => structuredClone(entry))
        : prompts.map(prompt => ({ identifier: String(prompt.identifier), enabled: prompt.enabled !== false }));
    return { prompts, order };
}

/** Reject prompt-identity or opaque-field drops hidden inside the public operation result. */
export function assertPromptDocumentTransition(current: PromptDocument, next: PromptDocument): void {
    validatePromptManager(next);
    const before = new Map(current.prompts.map(prompt => [String(prompt.identifier), prompt]));
    const seen = new Set<string>();
    for (const prompt of next.prompts) {
        const id = String(prompt.identifier);
        if (seen.has(id)) invalid('Prompt identifiers must be unique.');
        seen.add(id);
        const previous = before.get(id);
        if (!previous) continue;
        for (const key of Object.keys(previous)) if (!Object.hasOwn(prompt, key)) invalid('Prompt editor cannot remove opaque prompt fields.');
        for (const key of ['marker', 'system_prompt', 'forbid_overrides']) {
            if (JSON.stringify(previous[key]) !== JSON.stringify(prompt[key])) invalid('Prompt editor cannot change prompt identity classification.');
        }
    }
    for (const entry of next.order) {
        const previous = current.order.find(old => old.identifier === entry.identifier);
        if (previous) for (const key of Object.keys(previous)) if (!Object.hasOwn(entry, key)) invalid('Prompt editor cannot remove opaque order fields.');
    }
}

export function promptDocumentDigest(document: PromptDocument): string {
    return crypto.createHash('sha256').update(JSON.stringify(document)).digest('hex');
}
