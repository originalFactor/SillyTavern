import { ApiError, requireObject, requireSafeId } from './contract.js';
import { validateClientTools } from './client-tools.js';
import { validateExtensionPromptInput } from './extension-prompt-input.js';
import { validatePromptOverrides, validateRawPromptInput, type NativePromptOverrides, type NativeRawPrompt } from './raw-prompt-input.js';

export type NativeExtensionPrompt = {
    value: string;
    position: -1 | 0 | 1 | 2;
    depth: number;
    scan: boolean;
    role: 0 | 1 | 2;
};

export type NativeMacroContext = {
    input?: string;
    firstDisplayedMessageId?: number;
    isMobile?: boolean;
    locale?: string;
    timeZone?: string;
    lastGenerationType?: string;
};

export type GenerationInput = {
    characterId: string;
    chatId: string;
    type: 'normal' | 'quiet' | 'regenerate' | 'continue';
    input: string;
    stream: boolean;
    maxChatHistory?: number;
    overrides: Record<string, unknown>;
    nativeContext: NativeMacroContext;
    extensionPrompts?: Record<string, NativeExtensionPrompt>;
    tools?: unknown[];
    nativeToolRuntimeExecutionId?: string;
    rawPrompt?: NativeRawPrompt;
    promptOverrides?: NativePromptOverrides;
};

/** Shared native admission/preview validation; does not dispatch or reserve a caller key. */
export function validateGenerationInput(value: unknown): GenerationInput {
    const body = requireObject(value, 'Request body');
    const type = String(body.type ?? 'normal');
    if (type !== 'normal' && type !== 'quiet' && type !== 'regenerate' && type !== 'continue') {
        throw new ApiError(400, 'validation', `Unknown generation type "${type}".`);
    }
    if (body.rawPrompt !== undefined && body.promptOverrides !== undefined) throw new ApiError(400, 'validation', 'rawPrompt and promptOverrides cannot be combined.');
    const promptOverrides = body.promptOverrides === undefined ? undefined : validatePromptOverrides(body.promptOverrides);
    if (promptOverrides?.chat_history !== undefined && type !== 'normal') throw new ApiError(422, 'unsupported', 'Prompt history overrides require normal character generation.');
    const overrides = body.overrides && typeof body.overrides === 'object' && !Array.isArray(body.overrides)
        ? body.overrides as Record<string, unknown> : {};
    let maxChatHistory: number | undefined;
    if (body.maxChatHistory !== undefined) {
        if (typeof body.maxChatHistory !== 'number' || !Number.isSafeInteger(body.maxChatHistory) || body.maxChatHistory < 0 || body.maxChatHistory > 10_000) throw new ApiError(400, 'validation', 'maxChatHistory must be an integer in 0..10000.');
        maxChatHistory = body.maxChatHistory;
    }
    let nativeToolRuntimeExecutionId: string | undefined;
    if (body.nativeToolRuntimeExecutionId !== undefined) {
        if (typeof body.nativeToolRuntimeExecutionId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(body.nativeToolRuntimeExecutionId)) throw new ApiError(400, 'validation', 'nativeToolRuntimeExecutionId must be a UUID.');
        if (!['normal', 'regenerate'].includes(type) || body.rawPrompt !== undefined || body.promptOverrides !== undefined || (Array.isArray(body.tools) && body.tools.length > 0)) throw new ApiError(422, 'unsupported', 'Native ordinary tools require normal/regenerate generation without manual tools or prompt replacements.');
        nativeToolRuntimeExecutionId = body.nativeToolRuntimeExecutionId.toLowerCase();
    }
    return {
        characterId: requireSafeId(body.characterId, 'characterId'),
        chatId: requireSafeId(body.chatId, 'chatId'),
        type,
        input: typeof body.input === 'string' ? body.input : '',
        stream: body.stream !== false,
        ...(maxChatHistory !== undefined ? { maxChatHistory } : {}),
        overrides,
        nativeContext: validateNativeMacroContext(body.nativeContext),
        ...(body.extensionPrompts !== undefined ? { extensionPrompts: validateExtensionPromptInput(body.extensionPrompts) as Record<string, NativeExtensionPrompt> } : {}),
        ...(body.tools !== undefined ? { tools: validateClientTools(body.tools) as unknown[] } : {}),
        ...(nativeToolRuntimeExecutionId !== undefined ? { nativeToolRuntimeExecutionId } : {}),
        ...(body.rawPrompt !== undefined ? { rawPrompt: validateRawPromptInput(body.rawPrompt) } : {}),
        ...(promptOverrides !== undefined ? { promptOverrides } : {}),
    };
}

/** Only device/UI facts are accepted; scripts, settings and grants remain host-owned. */
export function validateNativeMacroContext(value: unknown): NativeMacroContext {
    if (value == null) return {};
    const input = requireObject(value, 'nativeContext');
    const allowed: Record<string, true> = { input: true, firstDisplayedMessageId: true, isMobile: true, locale: true, timeZone: true, lastGenerationType: true };
    if (Object.keys(input).some(key => !Object.hasOwn(allowed, key))) throw new ApiError(400, 'validation', 'Unknown nativeContext field.');
    const result: NativeMacroContext = {};
    for (const key of ['input', 'locale', 'timeZone', 'lastGenerationType'] as const) {
        const field = input[key];
        if (field === undefined) continue;
        if (typeof field !== 'string' || field.length > (key === 'input' ? 1_048_576 : 128)) throw new ApiError(400, 'validation', `Invalid nativeContext.${key}.`);
        result[key] = field;
    }
    try {
        if (result.locale) new Intl.Locale(result.locale);
        if (result.timeZone) new Intl.DateTimeFormat('en', { timeZone: result.timeZone });
    } catch { throw new ApiError(400, 'validation', 'Invalid native macro locale or time zone.'); }
    if (result.lastGenerationType && !['normal', 'quiet', 'regenerate', 'continue', 'swipe', 'impersonate'].includes(result.lastGenerationType)) throw new ApiError(400, 'validation', 'Invalid native macro generation type.');
    if (input.isMobile !== undefined) {
        if (typeof input.isMobile !== 'boolean') throw new ApiError(400, 'validation', 'Invalid nativeContext.isMobile.');
        result.isMobile = input.isMobile;
    }
    if (input.firstDisplayedMessageId !== undefined) {
        if (typeof input.firstDisplayedMessageId !== 'number' || !Number.isSafeInteger(input.firstDisplayedMessageId) || input.firstDisplayedMessageId < 0) throw new ApiError(400, 'validation', 'Invalid nativeContext.firstDisplayedMessageId.');
        result.firstDisplayedMessageId = input.firstDisplayedMessageId;
    }
    return result;
}
