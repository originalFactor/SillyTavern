import { ApiError } from './contract.js';

export type RawPromptPlaceholder = 'world_info_before' | 'persona_description' | 'char_description' | 'char_personality' | 'scenario' | 'world_info_after' | 'dialogue_examples' | 'chat_history' | 'user_input';
export type RawPromptRole = 'system' | 'user' | 'assistant';
export type RawPromptRolePrompt = { role: RawPromptRole; content: string; image?: string | string[] };
export type NativePromptOverrides = Partial<Record<Exclude<RawPromptPlaceholder, 'chat_history' | 'user_input'>, string>> & {
    chat_history?: { with_depth_entries?: boolean; author_note?: string; prompts?: RawPromptRolePrompt[] };
};
export type RawPromptOverrides = NativePromptOverrides;
export type NativeRawPrompt = { ordered_prompts?: Array<RawPromptPlaceholder | RawPromptRolePrompt>; max_chat_history?: 'all' | number; overrides?: RawPromptOverrides };
export const NATIVE_RAW_PROMPT_DEFAULT_ORDER: readonly RawPromptPlaceholder[] = ['world_info_before', 'persona_description', 'char_description', 'char_personality', 'scenario', 'world_info_after', 'dialogue_examples', 'chat_history', 'user_input'];
export const NATIVE_REQUEST_INJECTION_PREFIX = 'TH-RequestInjects-';
const TEXT_FIELDS = ['world_info_before', 'persona_description', 'char_description', 'char_personality', 'scenario', 'world_info_after', 'dialogue_examples'] as const;
const ROLES: Record<string, true> = { system: true, user: true, assistant: true };
const MAX_PLAN_BYTES = 1_048_576;
function invalid(field: string): never { throw new ApiError(400, 'validation', `Invalid ${field === 'promptOverrides' || field.startsWith('promptOverrides.') ? field : `rawPrompt.${field}`}.`); }
function object(value: unknown, field: string, keys: readonly string[]): Record<string, unknown> {
    if (!value || typeof value !== 'object' || Array.isArray(value)) invalid(field);
    const prototype = Object.getPrototypeOf(value);
    // Literal objects from native script VMs have a different Object.prototype.
    if (prototype !== null && Object.getPrototypeOf(prototype) !== null) invalid(field);
    const result: Record<string, unknown> = {};
    for (const key of Reflect.ownKeys(value)) {
        if (typeof key !== 'string' || !keys.includes(key)) invalid(field);
        const descriptor = Object.getOwnPropertyDescriptor(value, key);
        if (!descriptor?.enumerable || !Object.hasOwn(descriptor, 'value')) invalid(field);
        result[key] = descriptor.value;
    }
    return result;
}
function array(value: unknown, field: string): unknown[] {
    if (!Array.isArray(value)) invalid(field);
    let count = 0;
    for (const key of Reflect.ownKeys(value)) {
        if (key === 'length') continue;
        if (typeof key !== 'string' || !/^(0|[1-9]\d*)$/.test(key) || Number(key) >= value.length) invalid(field);
        const descriptor = Object.getOwnPropertyDescriptor(value, key);
        if (!descriptor?.enumerable || !Object.hasOwn(descriptor, 'value')) invalid(field);
        count++;
    }
    if (count !== value.length) invalid(field);
    return value;
}
function text(value: unknown, field: string, budget: { bytes: number }): string {
    if (typeof value !== 'string') invalid(field);
    const bytes = Buffer.byteLength(value, 'utf8');
    if (bytes > 262_144 || (budget.bytes += bytes) > MAX_PLAN_BYTES) invalid(field);
    return value;
}
function prompt(value: unknown, field: string, budget: { bytes: number }, imageBudget?: { bytes: number; count: number }): RawPromptRolePrompt {
    const item = object(value, field, imageBudget ? ['role', 'content', 'image'] : ['role', 'content']);
    if (typeof item.role !== 'string' || !Object.hasOwn(ROLES, item.role)) invalid(field);
    const result: RawPromptRolePrompt = { role: item.role as RawPromptRole, content: text(item.content, field, budget) };
    if (imageBudget && Object.hasOwn(item, 'image') && item.image !== undefined) {
        const images = Array.isArray(item.image) ? array(item.image, `${field}.image`) : [item.image];
        if (images.length > 128) invalid(`${field}.image`);
        const normalized = images.map(image => {
            if (typeof image !== 'string' || !image || Buffer.byteLength(image, 'utf8') > 6 * 1024 * 1024) invalid(`${field}.image`);
            imageBudget.bytes += Buffer.byteLength(image, 'utf8');
            if (imageBudget.bytes > 6 * 1024 * 1024 || ++imageBudget.count > 128) invalid(`${field}.image`);
            return image;
        });
        result.image = Array.isArray(item.image) ? normalized : normalized[0];
    }
    return result;
}
function overrideFields(value: unknown, field: string, budget: { bytes: number }, imageBudget: { bytes: number; count: number }): NativePromptOverrides {
    const values = object(value, field, [...TEXT_FIELDS, 'chat_history']);
    const result: NativePromptOverrides = {};
    for (const key of TEXT_FIELDS) if (Object.hasOwn(values, key) && values[key] !== undefined) result[key] = text(values[key], `${field}.${key}`, budget);
    if (Object.hasOwn(values, 'chat_history') && values.chat_history !== undefined) {
        const historyField = `${field}.chat_history`;
        const history = object(values.chat_history, historyField, ['with_depth_entries', 'author_note', 'prompts']);
        const normalized: NonNullable<NativePromptOverrides['chat_history']> = {};
        if (Object.hasOwn(history, 'with_depth_entries') && history.with_depth_entries !== undefined) {
            if (typeof history.with_depth_entries !== 'boolean') invalid(`${historyField}.with_depth_entries`);
            normalized.with_depth_entries = history.with_depth_entries;
        }
        if (Object.hasOwn(history, 'author_note') && history.author_note !== undefined) normalized.author_note = text(history.author_note, `${historyField}.author_note`, budget);
        if (Object.hasOwn(history, 'prompts') && history.prompts !== undefined) {
            const prompts = array(history.prompts, `${historyField}.prompts`);
            if (prompts.length > 10_000) invalid(`${historyField}.prompts`);
            normalized.prompts = prompts.map((item, index) => prompt(item, `${historyField}.prompts[${index}]`, budget, imageBudget));
        }
        result.chat_history = normalized;
    }
    return result;
}

/** Data-only overrides for ordinary preset assembly; never provider options. */
export function validatePromptOverrides(value: unknown): NativePromptOverrides {
    const result = overrideFields(value, 'promptOverrides', { bytes: 0 }, { bytes: 0, count: 0 });
    const { chat_history: history, ...textFields } = result;
    const textPlan = history?.prompts
        ? { ...textFields, chat_history: { ...history, prompts: history.prompts.map(({ image: _image, ...item }) => item) } }
        : result;
    if (Buffer.byteLength(JSON.stringify(textPlan), 'utf8') > MAX_PLAN_BYTES
        || Buffer.byteLength(JSON.stringify(result), 'utf8') > MAX_PLAN_BYTES + 7 * 1024 * 1024) invalid('promptOverrides');
    return result;
}

/** Validates the data-only, preset-independent raw assembly contract before dispatch. */
export function validateRawPromptInput(value: unknown): NativeRawPrompt {
    const input = object(value, 'plan', ['ordered_prompts', 'max_chat_history', 'overrides']);
    const budget = { bytes: 0 };
    const imageBudget = { bytes: 0, count: 0 };
    const result: NativeRawPrompt = {};
    if (Object.hasOwn(input, 'ordered_prompts')) {
        const items = array(input.ordered_prompts, 'ordered_prompts');
        if (items.length > 128) invalid('ordered_prompts');
        result.ordered_prompts = items.map((item, index) => {
            if (typeof item !== 'string') return prompt(item, `ordered_prompts[${index}]`, budget, imageBudget);
            if (NATIVE_RAW_PROMPT_DEFAULT_ORDER.includes(item as RawPromptPlaceholder)) return item as RawPromptPlaceholder;
            // Source resolves these three positional slots case-insensitively;
            // ordinary character/WI fields retain their exact source keys.
            if (item.length <= 17) {
                const position = item.toLowerCase();
                if (position === 'chat_history' || position === 'user_input' || position === 'dialogue_examples') return position;
            }
            invalid('ordered_prompts');
        });
    }
    if (Object.hasOwn(input, 'max_chat_history')) {
        if (input.max_chat_history !== 'all' && (typeof input.max_chat_history !== 'number' || !Number.isInteger(input.max_chat_history) || input.max_chat_history < 0 || input.max_chat_history > 10_000)) invalid('max_chat_history');
        result.max_chat_history = input.max_chat_history;
    }
    if (Object.hasOwn(input, 'overrides')) result.overrides = overrideFields(input.overrides, 'overrides', budget, imageBudget);
    if (Buffer.byteLength(JSON.stringify(result), 'utf8') > MAX_PLAN_BYTES + 7 * 1024 * 1024) invalid('plan');
    return result;
}
