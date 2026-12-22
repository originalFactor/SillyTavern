import crypto from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import Fuse from 'fuse.js';
import { movingUiNames, selectMovingUiPreset, selectTheme, themeNames } from './slash-ui-presets.js';
import { event_types } from './extension-runtime/events.js';
import { listCharacters, listCharactersSync, readCharacter, readCharacterSync, readSettings, writeSettings } from './session.js';
import { editableSettings } from './macro-management.js';
import { providerProfile } from './provider-connections.js';
import { invalidateProviderStatus } from './provider-status.js';
import {
    ARGUMENT_TYPE, SlashCommand, SlashCommandAbortController, SlashCommandArgument, SlashCommandBreakController,
    SlashCommandClosure, SlashCommandEnumValue, SlashCommandNamedArgument, SlashCommandRegistry, SlashCommandScope,
} from './slash-runtime/index.js';
import type { NativeSlashArguments, SlashArgumentProps, SlashNamedArgumentProps } from './slash-runtime/index.js';
import type { NativeHelperHost } from './tavern-helper-host-types.js';
import { chatModelField } from './tavern-helper-context.js';
import { countSourceTokens, listExtensions, runNativeSlashEntrySearch, runNativeSlashRegex, trimSourceTokens } from './prompt.js';
import { findSourceExtension } from './extension-lookup.js';
import { executePersonaSet, listPersonas } from './persona-management.js';
import { addNativeChatSwipe, createNativeSlashCheckpoint, cutNativeSlashMessages, deleteNativeChatMessagesByName, deleteNativeChatSwipe, getNativeSlashMessages, getNativeTokenCounterText, prepareNativeChatMetadataBinding, readNativeChatWorldbook, renameNativeChatMessageSender, rerollNativeChatPick, sendNativeSlashMessage, sendNativeSystemMessage, setNativeChatMessageHidden, setNativeNarratorName, setNativeChatMessageRole, setNativeSlashReasoning, swipeNativeChatMessage, syncNativeSlashPersonaMessages } from './tavern-helper-chat-api.js';
import { ApiError, requireObject } from './contract.js';
import { getWorldBook, getWorldSettings, listWorldBooks } from './world-info-management.js';
import { newWorldInfoEntryDefinition, newWorldInfoEntryTemplate, prepareWorldInfoScanEntry, WorldInfoTimedEffects } from './world-info-runtime/compat/engine.js';
import { createAndBindNativeSlashWorldbook, type NativeSlashWorldbookOptions } from './slash-worldbook-bindings.js';
import { createNativeSlashWorldbookEntry, setNativeSlashWorldbookEntryField } from './slash-worldbook-entries.js';
import { loadNativeHelperPreset } from './tavern-helper-resource-api.js';
import { findNativeSlashCharacter } from './slash-character-lookup.js';
import { getNativePromptEntry, setNativePromptEntry } from './slash-prompt-entry.js';
import { readCharacterChatSnapshot } from './chat-snapshot.js';
import { assertChatIdle, cancelActiveChatGeneration, hasActiveChatGeneration } from './generation-store.js';
import { activePreset, setInstructEnabled, setSystemPromptEnabled } from './presets.js';
import { selectNativeSlashContext } from './slash-context-template.js';
import { selectNativeSlashInstruct } from './slash-instruct-template.js';
import { selectNativeSlashSystemPrompt } from './slash-system-prompt-template.js';
import { nativeSlashPromptPostProcessing, NATIVE_PROMPT_POST_PROCESSING_MODES } from './slash-prompt-post-processing.js';
import { NATIVE_SLASH_CHARACTER_FIELDS, updateNativeSlashCharacter } from './slash-character-update.js';
import { createNativeSlashCharacter } from './slash-character-create.js';
import { deleteSlashPersona, lockSlashPersona, readSlashPersona, saveSlashPersona } from './slash-persona.js';
import { duplicateNativeSlashCharacter } from './slash-character-duplicate.js';
import { deleteNativeSlashCharacter } from './slash-character-delete.js';
import { getGroup, getGroupSync, readGroupConversation } from './group-management.js';
import { resolveNativeGroupMember, runNativeGroupMemberAction } from './slash-group-member.js';
import { formatNativeSlashReasoning, getNativeSlashReasoning, parseNativeSlashReasoning, selectNativeSlashReasoningTemplate } from './slash-reasoning.js';
import { editNativeQuickReply, editNativeQuickReplySet, listNativeQuickReplies, listNativeQuickReplySets, readNativeQuickReplyProperties, resolveNativeQuickReply, resolveNativeQuickReplyByIndex, updateNativeQuickReplyGlobalSet } from './tavern-helper-quick-replies.js';
import { updateNativeQuickReplyChatSet } from './tavern-helper-quick-reply-chat-links.js';
import { createNativeDisplayApi, type NativeDisplayApi } from './tavern-helper-display.js';
import type { createNativeLoader } from './tavern-helper-loader.js';
import { createNativeQuickReplyExecutor, type NativeQuickReplyComposer } from './tavern-helper-quick-reply-execution.js';
import { renderNativeMarkdown, sanitizeNativeHtml } from './native-markdown.js';
import { mutateNativeSlashTag, readNativeSlashTags } from './slash-tags.js';
import { applyNativeTagImport, previewNativeTagImport } from './slash-tag-import.js';
import { nativeSlashTokenizer, NATIVE_SLASH_TOKENIZERS } from './slash-tokenizer.js';
import { dispatchNativeMessageSound } from './tavern-helper-audio-transport.js';
import { removeNativeScriptInjections, saveNativeScriptInjection, type ScriptInjection } from './tavern-helper-script-injections.js';
import { executeNativeAuthorNote } from './slash-author-note.js';
import { executeNativeBackground } from './slash-background.js';
import { generateBackgroundTheme } from './slash-background-theme.js';
import { registerNativeRegexCommands } from './slash-regex-commands.js';
import { changeBrowserAttachment, readBrowserAttachmentCatalog, inspectBrowserAttachments, linkBrowserAttachment } from './tavern-helper-browser-attachments.js';
import { saveChatDisplayMode } from './tavern-helper-browser-display.js';
import { readSourceDisplayFileText } from './tavern-helper-display-media.js';
import { removeSourceFile, validateSourceFileRemoval, writeSourceFile } from './tavern-helper-files.js';
import { readSelectedGallery } from './source-gallery.js';
import { getStringHash } from './macro-runtime/compat/utils.js';
import type { NativeSourceGeneration } from './tavern-helper-native-source-generation.js';
import { helpTopic, nativeHelpText } from './slash-help.js';

type Args = NativeSlashArguments;
type Value = string | SlashCommandClosure | Array<string | SlashCommandClosure>;
type Callback = (args: Args, value: Value) => unknown;
type ComposerInput = NativeQuickReplyComposer;
type NativeSlashFunctionTools = {
    registerFunctionTool(value: unknown): void;
    unregisterFunctionTool(name: unknown): void;
    list(): { type: 'function'; function: { name: string; description: string; parameters: Record<string, unknown> } }[];
    invoke(name: unknown, parameters: unknown, signal?: AbortSignal): Promise<string>;
    signal(): AbortSignal | undefined;
};
type NativeReturnType = 'pipe' | 'object' | 'console' | 'none' | 'chat-html' | 'chat-text' | 'popup-html' | 'popup-text' | 'toast-html' | 'toast-text';
const falseBoolean = (value: unknown) => ['off', 'false', '0'].includes(String(value).trim().toLowerCase());
const trueBoolean = (value: unknown) => ['on', 'true', '1'].includes(String(value).trim().toLowerCase());
const own = (value: object, key: string) => Object.hasOwn(value, key);
const LIST_TEXT_ENTITIES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const scalar = (value: Value): string => {
    if (typeof value !== 'string') throw Error('This command requires text, not a closure.');
    return value;
};

// Source setupConnectAPIMap/getModelOptions: lookup only known public selectors.
// In particular, never form a settings path from an unrecognized saved subtype.
const textSources = new Set('ooba mancer vllm aphrodite tabby koboldcpp togetherai llamacpp ollama infermaticai dreamgen openrouter featherless huggingface generic'.split(' '));
const apiAliases = new Map([['google', 'makersuite'], ['oai', 'openai'], ['kcpp', 'koboldcpp']]);
// Only public, finite source selectors. URLs and free-form regions are private.
const endpointOptions = new Map([
    ['zai', ['common', 'coding']],
    ['siliconflow', ['global', 'cn']],
    ['minimax', ['global', 'cn']],
    ['pollinations', ['authenticated', 'anonymous']],
]);

export function isEndpointTarget(target: string) {
    const colon = target.indexOf(':');
    return colon > 0 && endpointOptions.get(target.slice(0, colon))?.includes(target.slice(colon + 1)) === true;
}

function savedConnectionSelector(settings: ReturnType<typeof readSettings>, command: 'api' | 'model'): string {
    let model: unknown;
    switch (settings.main_api) {
        case 'openai': {
            const oai = settings.oai_settings, source = oai.chat_completion_source;
            const field = chatModelField(source);
            if (!field) return '';
            if (command === 'api') return source === 'makersuite' ? 'google' : source;
            // Azure has no Slash model selector. OR_Website is a control value, not a dispatch model.
            if (source === 'azure_openai') return '';
            model = oai[field];
            break;
        }
        case 'textgenerationwebui': {
            const text = settings.textgenerationwebui_settings, type = text?.type ?? 'ooba';
            if (!textSources.has(type)) return '';
            if (command === 'api') return type === 'openrouter' ? 'openrouter-text' : type;
            if (type === 'koboldcpp' || type === 'huggingface') return '';
            model = text?.[type === 'ooba' ? 'custom_model' : `${type}_model`];
            break;
        }
        case 'novel':
            if (command === 'api') return 'novel';
            model = settings.nai_settings?.model_novel;
            break;
        case 'koboldhorde': {
            if (command === 'api') return 'horde';
            const models = settings.horde_settings?.models;
            model = Array.isArray(models) ? models[0] : undefined;
            break;
        }
        case 'kobold': return command === 'api' ? 'kobold' : '';
        default: return '';
    }
    if (model === undefined) return '';
    if (typeof model !== 'string' || model.length > 8192) throw new ApiError(422, 'validation', 'Invalid or oversized saved model identifier.');
    return model;
}

function safeKey(value: unknown): string {
    if (typeof value !== 'string' || !value || ['__proto__', 'prototype', 'constructor'].includes(value)) throw Error('A valid variable key is required.');
    return value;
}
function convert(value: string, type: unknown): unknown {
    if (typeof type !== 'string') return value;
    switch (type.trim().toLowerCase()) {
        case 'string': case 'str': return String(value);
        case 'null': return null;
        case 'undefined': case 'none': return undefined;
        case 'number': return Number(value);
        case 'int': return parseInt(value, 10);
        case 'float': return parseFloat(value);
        case 'boolean': case 'bool': return trueBoolean(value);
        case 'list': case 'array': {
            try { const parsed = JSON.parse(value); return Array.isArray(parsed) ? parsed : []; } catch { return []; }
        }
        case 'object': case 'dict': case 'dictionary': {
            try { const parsed: unknown = JSON.parse(value); return typeof parsed === 'object' ? parsed : {}; } catch { return {}; }
        }
        default: return value;
    }
}
function trimToEndSentence(input: string): string {
    if (!input) return '';
    const isEmoji = (value: string) => /(\p{Emoji_Presentation}|\p{Extended_Pictographic})/u.test(value);
    const punctuation: Record<string, true> = { '.': true, '!': true, '?': true, '*': true, '"': true, ')': true, '}': true, '`': true, ']': true, '$': true, '。': true, '！': true, '？': true, '”': true, '）': true, '】': true, '’': true, '」': true, '_': true };
    const characters = Array.from(input);
    let last = -1;
    for (let index = characters.length - 1; index >= 0; index--) {
        const char = characters[index];
        const emoji = isEmoji(char);
        if (!punctuation[char] && !emoji) continue;
        last = !emoji && index > 0 && /[\s\n]/.test(characters[index - 1]) ? index - 1 : index;
        break;
    }
    return last === -1 ? input.trimEnd() : characters.slice(0, last + 1).join('').trimEnd();
}
function trimToStartSentence(input: string): string {
    if (!input) return '';
    let first = input.indexOf('.');
    for (const punctuation of ['!', '?']) {
        const index = input.indexOf(punctuation);
        if (index > 0 && index < first) first = index;
    }
    const newline = input.indexOf('\n');
    const skipOne = newline > 0 && newline < first;
    if (skipOne) first = newline;
    return first > 0 ? input.substring(first + (skipOne ? 1 : 2)) : input;
}
function nativeReturnType(command: string, type: unknown, fallback = 'popup-html'): NativeReturnType {
    const selected = type ?? fallback;
    if (selected !== 'pipe' && selected !== 'object' && selected !== 'console' && selected !== 'none' && selected !== 'chat-html' && selected !== 'chat-text' && selected !== 'popup-html' && selected !== 'popup-text' && selected !== 'toast-html' && selected !== 'toast-text') {
        throw Error(`/${command} supports return=pipe, object, console, none, chat-html, chat-text, popup-html, popup-text, toast-html or toast-text in Headless; return=${String(selected)} requires an unavailable output surface or is invalid.`);
    }
    return selected;
}

 

export type ReviewedSlashChange = 'wi-set-timed-effect' | 'stop-strings' | 'start-reply-with' | 'bg' | 'autobg' | 'lockbg' | 'unlockbg' | 'vn' | 'resetpanels' | 'movingui' | 'theme' | 'bgcol';

/** Source-backed non-DOM commands. Persistent writes use revision-fenced native management APIs. */
export function registerNativeSlashCommands(registry: SlashCommandRegistry, host: NativeHelperHost, api: Record<string, unknown>, options: {
    nativeComposer?: boolean;
    chooseBrowserBackground?: (prompt: string) => Promise<string>;
    personaSet?: Pick<Parameters<typeof executePersonaSet>[4], 'select' | 'rename'>;
    publishPersonaLock?: (type: 'chat' | 'character' | 'default', publish: () => boolean) => Promise<string>;
    publishPromptOrder?: (change: (publish: (write: () => void) => void) => void) => Promise<string>;
    publishBrowserChange?: (command: ReviewedSlashChange, publish: () => void) => Promise<void>;
    withQuickReplyComposer?: (operation: (composer: ComposerInput) => Promise<string>) => Promise<string>;
    withQuickReplyChatInput?: (operation: () => Promise<string>) => Promise<string>;
    functionTools?: NativeSlashFunctionTools;
    takeConnectionApproval?: (controller: SlashCommandAbortController, selector: 'api' | 'model' | 'endpoint', target: string) => string | undefined;
    sourceGeneration?: Pick<NativeSourceGeneration, 'run' | 'ask'>;
    macroNames?: () => string[];
    loader?: ReturnType<typeof createNativeLoader>['loader'];
} = {}): void {
    // Registration builds callbacks before the script is published; execution checks ownership below.
    const session = host.session();
    const selection = host.runtimeSelection ?? host.selection();
    const active = () => {
        host.assertActive();
        const current = host.selection();
        if (host.session() !== session || current.characterId !== selection.characterId || current.groupId !== selection.groupId || current.chatId !== selection.chatId) throw Error('Slash command owner selection changed.');
    };
    const commandActive = (args: Args) => {
        active();
        const signal = args._abortController.signal;
        if (signal.aborted) throw Error(signal.reason || 'Slash execution cancelled.');
    };
    type DisplayOwner = ReturnType<typeof createNativeDisplayApi>;
    const withDisplayOwner = async <T>(args: Args, operation: (owner: DisplayOwner) => Promise<T>, assertDisplayActive = () => commandActive(args)) => {
        assertDisplayActive();
        const display = createNativeDisplayApi({ ...host, assertActive: assertDisplayActive });
        const abort = () => display.dispose();
        args._abortController.addEventListener('abort', abort, { once: true });
        try {
            const result = await operation(display);
            assertDisplayActive();
            return result;
        } finally {
            args._abortController.removeEventListener('abort', abort);
            display.dispose();
        }
    };
    const withDisplay = (args: Args, purpose: string, operation: (display: NativeDisplayApi, surface: { surfaceId: string; epoch: string }, owner: DisplayOwner) => Promise<string>, assertDisplayActive = () => commandActive(args)) => {
        if (options.nativeComposer === false) throw new ApiError(422, 'unsupported', `${purpose} execution in an isolated browser realm requires its reviewed source callback, not the native client display.`);
        return withDisplayOwner(args, owner => {
            const display = owner.api.nativeDisplay;
            const surface = display.getSurface();
            if (!surface.connected) throw new ApiError(409, 'conflict', `${purpose} execution requires a connected native display.`);
            return operation(display, surface.handle, owner);
        }, assertDisplayActive);
    };
    const messageHost = (args: Args, owner?: DisplayOwner, surfaceId?: string): NativeHelperHost => ({
        ...host, assertActive: () => commandActive(args),
        refreshChatView: owner && surfaceId ? expected => owner.refreshChatView(expected, surfaceId) : undefined,
    });
    const withMessageHost = <T>(args: Args, operation: (chat: NativeHelperHost) => Promise<T>) => {
        if (options.nativeComposer === false) return operation(messageHost(args));
        return withDisplayOwner(args, owner => {
            const surface = owner.api.nativeDisplay.getSurface();
            return operation(messageHost(args, owner, surface.connected ? surface.handle.surfaceId : undefined));
        });
    };
    const returnValue = async (args: Args, type: NativeReturnType, value: unknown, toString: (value: unknown) => string): Promise<string> => {
        commandActive(args);
        // Source ReturnHelper converts before choosing any sink, even object/none.
        const text = typeof value === 'string' ? value : toString(value);
        switch (type) {
            case 'pipe': return text ?? '';
            case 'object': return JSON.stringify(value) ?? '';
            case 'none': return '';
            case 'console': host.diagnostic(typeof value === 'string' ? value : JSON.stringify(value) ?? String(value)); return '';
            // Text output is escaped once, without another Markdown, macro or regex pass.
            case 'chat-text': sendNativeSystemMessage({ ...host, assertActive: () => commandActive(args) }, (text ?? '').replace(/[&<>"']/g, character => LIST_TEXT_ENTITIES[character]!)); return '';
            // Native HTML follows the existing fixed tag-only policy, never browser settings/hooks.
            case 'chat-html': sendNativeSystemMessage({ ...host, assertActive: () => commandActive(args) }, renderNativeMarkdown(text ?? '')); return '';
            case 'popup-html':
            case 'popup-text': return withDisplay(args, 'Popup', async (display, surface) => {
                await display.showPopup(surface, text ?? '', type === 'popup-html' ? 'markdown' : 'text');
                return '';
            });
            case 'toast-html':
            case 'toast-text': return withDisplay(args, 'Toast', async (display, surface) => {
                await display.showToast(surface, text ?? '', type === 'toast-html' ? 'markdown' : 'text');
                return '';
            });
        }
    };
    const promptActive = (args: Args, expectedPreset: unknown) => {
        commandActive(args);
        if (host.selection().presetName !== expectedPreset) throw Error('Slash command active preset changed.');
    };
    const createAndBindBook = (args: Args, options: NativeSlashWorldbookOptions) => createAndBindNativeSlashWorldbook({
        ...host,
        assertActive: () => commandActive(args),
    }, options);
    const named = (name: string, props: SlashNamedArgumentProps = {}) => SlashCommandNamedArgument.fromProps({ name, typeList: [ARGUMENT_TYPE.STRING], ...props });
    const argument = (description: string, props: SlashArgumentProps = {}) => SlashCommandArgument.fromProps({ description, typeList: [ARGUMENT_TYPE.STRING], ...props });
    const add = (name: string, callback: Callback, props: Partial<SlashCommand> = {}) => registry.addCommandObject(SlashCommand.fromProps({
        name,
        callback: async (args: Args, value: Value) => { active(); const result = await callback(args, value); active(); return result; },
        ...props,
    }));
    if (options.nativeComposer !== false) add('?', (args, value) => withMessageHost(args, async chat => {
        const type = helpTopic(scalar(value));
        const text = nativeHelpText(type, registry.commands, options.macroNames);
        let raw: string | undefined;
        sendNativeSystemMessage(chat, text, type, {}, saved => { raw = saved; });
        if (raw !== undefined) await chat.refreshChatView?.({ raw });
        return '';
    }), {
        aliases: ['help'], unnamedArgumentList: [argument('help topic', { enumList: ['slash', 'macros', 'format', 'hotkeys'] })],
        helpString: 'Get help on macros, chat formatting and commands.',
    });
    const audioCall = (name: string, args: unknown[]) => {
        const operation = api[name];
        if (typeof operation !== 'function') throw new ApiError(422, 'unsupported', `/${name} is unavailable in this native runtime.`);
        return Reflect.apply(operation, api, args);
    };
    const readSelectedChatSnapshot = () => {
        if (!selection.chatId) return undefined;
        if (selection.groupId) return readGroupConversation(session, selection.groupId, selection.chatId).snapshot;
        if (selection.characterId) return readCharacterChatSnapshot(session, selection.characterId, selection.chatId);
        return undefined;
    };
    const functionTools = () => {
        active();
        if (!options.functionTools) throw new ApiError(422, 'unsupported', 'Function tool commands require a live native tool registry.');
        return options.functionTools;
    };
    const assignToolVariables = (scope: SlashCommandScope, value: Record<string, unknown>, prefix: string) => {
        for (const [key, item] of Object.entries(value)) {
            const name = `${prefix}.${key}`;
            if (item !== null && typeof item === 'object') {
                if (Array.isArray(item)) scope.letVariable(name, JSON.stringify(item));
                assignToolVariables(scope, item as Record<string, unknown>, name);
            } else scope.letVariable(name, item);
        }
    };
    const toolClosure = (value: unknown, convert: (pipe: string | undefined) => string | boolean) => {
        if (!(value instanceof SlashCommandClosure)) throw Error('Function tool callbacks must be Slash closures.');
        return async (parameters?: Record<string, unknown>) => {
            active();
            const local = value.getCopy();
            local.onProgress = undefined;
            local.debugController = undefined;
            local.breakController = undefined;
            local.abortController = new SlashCommandAbortController();
            if (parameters) assignToolVariables(local.scope, parameters, 'arg');
            const signal = functionTools().signal();
            const cancel = () => local.abortController.abort('Function tool invocation cancelled.');
            const release = host.own?.(cancel);
            signal?.addEventListener('abort', cancel, { once: true });
            if (signal?.aborted) cancel();
            try {
                const result = await local.executeFresh();
                active();
                if (result.isAborted || signal?.aborted) throw Error(result.abortReason || 'Function tool invocation cancelled.');
                if (result.isError) throw Error(result.errorMessage || 'Function tool closure failed.');
                return convert(result.pipe);
            } finally {
                signal?.removeEventListener('abort', cancel);
                if (typeof release === 'function') release();
            }
        };
    };
    add('tools-list', args => {
        commandActive(args);
        const tools = functionTools().list();
        return returnValue(args, nativeReturnType('tools-list', String(args.return ?? 'none').trim().toLowerCase()), tools, () => tools.map(tool =>
            `### ${tool.function.name}\n\n${tool.function.description}\n\n\`\`\`json\n${JSON.stringify(tool.function.parameters, null, 2)}\n\`\`\``).join('\n\n'));
    }, { aliases: ['tool-list'], namedArgumentList: [named('return', { defaultValue: 'none', enumList: ['pipe', 'object', 'toast-html', 'toast-text', 'console', 'none'] })] });
    add('tools-invoke', async (args, value) => {
        commandActive(args);
        const controller = new AbortController();
        const cancel = () => controller.abort('Slash execution cancelled.');
        args._abortController.addEventListener('abort', cancel, { once: true });
        if (args._abortController.signal.aborted) cancel();
        try {
            const result = await functionTools().invoke(scalar(value), args.parameters, controller.signal);
            commandActive(args);
            return result;
        } finally { args._abortController.removeEventListener('abort', cancel); }
    }, { aliases: ['tool-invoke'], namedArgumentList: [named('parameters', { typeList: [ARGUMENT_TYPE.DICTIONARY], isRequired: true })], unnamedArgumentList: [argument('Tool name', { isRequired: true })] });
    add('tools-register', (args, value) => {
        commandActive(args);
        const tools = functionTools();
        if (typeof args.name !== 'string' || !args.name || typeof args.description !== 'string' || !args.description) throw Error('Function tool name and description must be non-empty strings.');
        if (typeof args.parameters !== 'string') throw Error('Function tool parameters must be a JSON-serialized object.');
        const action = toolClosure(value, pipe => pipe ?? '');
        const formatMessage = args.formatMessage ? toolClosure(args.formatMessage, pipe => String(pipe)) : undefined;
        const shouldRegister = args.shouldRegister ? toolClosure(args.shouldRegister, trueBoolean) : undefined;
        tools.registerFunctionTool({ name: args.name, displayName: args.displayName ?? '', description: args.description, parameters: JSON.parse(args.parameters), action,
            ...(formatMessage ? { formatMessage } : {}), ...(shouldRegister ? { shouldRegister } : {}), stealth: trueBoolean(args.stealth) });
        return '';
    }, { aliases: ['tool-register'], namedArgumentList: [named('name', { isRequired: true }), named('description', { isRequired: true }), named('parameters', { typeList: [ARGUMENT_TYPE.DICTIONARY], isRequired: true }), named('displayName'), named('formatMessage', { typeList: [ARGUMENT_TYPE.CLOSURE], isRequired: true }), named('shouldRegister', { typeList: [ARGUMENT_TYPE.CLOSURE] }), named('stealth', { typeList: [ARGUMENT_TYPE.BOOLEAN], defaultValue: 'false' })], unnamedArgumentList: [argument('Tool action', { typeList: [ARGUMENT_TYPE.CLOSURE], isRequired: true })] });
    add('tools-unregister', (args, value) => {
        commandActive(args);
        functionTools().unregisterFunctionTool(scalar(value));
        return '';
    }, { aliases: ['tool-unregister'], unnamedArgumentList: [argument('Tool name', { isRequired: true })] });
    add('audioenable', args => audioCall('audioEnable', [args]), {
        namedArgumentList: [named('type', { isRequired: true, enumList: ['bgm', 'ambient'] }), named('state', { defaultValue: 'true' })],
    });
    add('audioplay', args => audioCall('audioPlay', [args]), {
        namedArgumentList: [named('type', { isRequired: true, enumList: ['bgm', 'ambient'] }), named('play', { defaultValue: 'true' })],
    });
    add('audiomode', args => audioCall('audioMode', [args]), {
        namedArgumentList: [named('type', { isRequired: true, enumList: ['bgm', 'ambient'] }), named('mode', { isRequired: true, enumList: ['repeat', 'random', 'single', 'stop'] })],
    });
    add('audioimport', (args, value) => audioCall('audioImport', [args, scalar(value)]), {
        namedArgumentList: [named('type', { isRequired: true, enumList: ['bgm', 'ambient'] }), named('play', { typeList: [ARGUMENT_TYPE.BOOLEAN], defaultValue: 'true' })],
        unnamedArgumentList: [argument('audio URL list', { isRequired: true })],
    });
    add('audioselect', (args, value) => audioCall('audioSelect', [args, scalar(value)]), {
        namedArgumentList: [named('type', { isRequired: true, enumList: ['bgm', 'ambient'] })],
        unnamedArgumentList: [argument('audio URL', { isRequired: true })],
    });
    add('beep', async args => {
        commandActive(args);
        if (!selection.chatId || Boolean(selection.characterId) === Boolean(selection.groupId)) throw new ApiError(409, 'conflict', 'Message sound requires a selected conversation and an explicitly connected audio player.');
        const selected = selection.groupId ? { groupId: selection.groupId, chatId: selection.chatId } : { characterId: selection.characterId!, chatId: selection.chatId };
        await dispatchNativeMessageSound(session, selected, () => commandActive(args));
        commandActive(args);
        return '';
    }, { aliases: ['ding'], returns: 'an empty string', helpString: 'Plays the message received sound effect through the explicitly connected audio player.' });
    add('is-mobile', args => {
        commandActive(args);
        if (typeof host.nativeContext?.isMobile !== 'boolean') throw new ApiError(422, 'unsupported', '/is-mobile requires an admitted nativeContext.isMobile device fact.');
        return String(host.nativeContext.isMobile);
    }, { returns: ARGUMENT_TYPE.BOOLEAN, helpString: 'Returns whether the admitted client device is mobile.' });
    add('stop', args => {
        commandActive(args);
        const id = selection.groupId ?? selection.characterId;
        if (!id || !selection.chatId) return 'false';
        return String(cancelActiveChatGeneration(session.handle, id, selection.chatId, session.directories, selection.groupId ? 'group' : 'character'));
    }, { aliases: ['generate-stop'], returns: 'true/false, whether the selected chat had a generation that was stopped' });
    const extensionChoices = () => {
        active();
        const names = new Set<string>();
        const choices: SlashCommandEnumValue[] = [];
        for (const { id, type } of listExtensions(session)) {
            const external = type !== 'system';
            const name = external ? id.slice(id.indexOf('/') + 1) : id;
            if (external && names.has(name)) continue;
            if (external) names.add(name);
            choices.push(new SlashCommandEnumValue(name, external ? 'third party extension' : null, external ? 'enum' : 'name'));
        }
        return choices;
    };
    for (const command of ['extension-exists', 'extension-state']) {
        const exists = command === 'extension-exists';
        add(command, (_args, value) => {
            if (typeof value !== 'string') throw Error('Extension name must be a string. Closures or arrays are not allowed.');
            const name = value;
            const extensionSettings = readSettings(session.directories).extension_settings ?? {};
            const extension = findSourceExtension(listExtensions({ ...session, extensionSettings }), name);
            if (exists) return String(extension !== null);
            if (extension) return String(extension.enabled);
            host.diagnostic(`Extension ${name} does not exist.`);
            return '';
        }, {
            aliases: exists ? ['extension-installed'] : [],
            returns: exists ? 'Whether the extension exists and is installed.' : 'The state of the extension, whether it is enabled.',
            unnamedArgumentList: [argument('Extension name', { isRequired: true, enumProvider: extensionChoices, forceEnum: !exists })],
        });
    }
    const publishBrowserChange = options.publishBrowserChange;
    if (options.nativeComposer !== false || publishBrowserChange) {
        add('bgcol', args => generateBackgroundTheme({ ...host, assertActive: () => commandActive(args) },
            String(args.bg ?? '').trim(), String(args.name ?? '').trim(), trueBoolean(args.force),
            publishBrowserChange ? publish => publishBrowserChange('bgcol', publish) : undefined), {
            namedArgumentList: [named('force', { typeList: [ARGUMENT_TYPE.BOOLEAN], defaultValue: 'false' }), named('name'), named('bg')],
            helpString: 'Generate and apply a theme from a local background. Use force=true to replace a theme of the same name.',
        });
        add('theme', async (args, value) => {
            commandActive(args);
            const query = scalar(value);
            const directory = session.directories.themes;
            if (!query) {
                if (host.flushSettings) { await host.flushSettings(); commandActive(args); }
                const name = editableSettings(session).power_user.theme;
                if (typeof name !== 'string' || name.length > 1024 || /[\u0000-\u001f\u007f-\u009f]/u.test(name)) throw new ApiError(422, 'storage', 'Invalid stored theme name.');
                return name;
            }
            const patch = selectTheme(directory, query);
            if (!patch) {
                host.diagnostic('Could not find theme with name: ' + query);
                return '';
            }
            const keys = Object.keys(patch);
            const prior = editableSettings(session).power_user;
            const check = () => {
                commandActive(args);
                if (!isDeepStrictEqual(patch, selectTheme(directory, query))) throw new ApiError(409, 'conflict', 'Theme changed while saving.');
                const latest = editableSettings(session).power_user;
                if (keys.some(key => !isDeepStrictEqual(prior[key], latest[key]))) throw new ApiError(409, 'conflict', 'Theme preferences changed while saving.');
            };
            if (host.flushSettings) { await host.flushSettings(); check(); }
            if (keys.every(key => prior[key] === patch[key])) return '';
            const publish = () => {
                if (publishBrowserChange) check();
                const settings = editableSettings(session, false);
                Object.assign(settings.power_user ??= {}, patch);
                commandActive(args);
                writeSettings(session.directories, settings);
            };
            if (publishBrowserChange) await publishBrowserChange('theme', publish);
            else publish();
            return '';
        }, {
            returns: 'The current theme name when called without a name, otherwise an empty string.',
            unnamedArgumentList: [argument('theme name', { enumProvider: () => themeNames(session.directories.themes) })],
            helpString: 'Sets a UI theme by name.',
        });
        for (const command of ['vn', 'resetpanels', 'movingui'] as const) {
            const toggle = command === 'vn';
            const select = command === 'movingui';
            add(command, async (args, value) => {
                commandActive(args);
                const query = select ? scalar(value) : '';
                const layout = select ? selectMovingUiPreset(session.directories.movingUI, query) : undefined;
                if (select && !layout) {
                    host.diagnostic('Could not find preset with name: ' + query);
                    return '';
                }
                const initial = editableSettings(session, false);
                const prior = initial.power_user ?? {};
                if (toggle && prior.waifuMode !== undefined && typeof prior.waifuMode !== 'boolean') {
                    throw new ApiError(422, 'storage', 'Invalid stored Visual Novel Mode.');
                }
                if (!toggle && ((prior.movingUIState !== undefined && (!prior.movingUIState || typeof prior.movingUIState !== 'object' || Array.isArray(prior.movingUIState)))
                    || (prior.movingUIPreset !== undefined && typeof prior.movingUIPreset !== 'string'))) {
                    throw new ApiError(422, 'storage', 'Invalid stored panel layout.');
                }
                const enabled = !prior.waifuMode;
                if (host.flushSettings) { await host.flushSettings(); commandActive(args); }
                const publish = () => {
                    commandActive(args);
                    const recheck = host.flushSettings || publishBrowserChange;
                    if (layout && recheck && !isDeepStrictEqual(layout, selectMovingUiPreset(session.directories.movingUI, query))) {
                        throw new ApiError(409, 'conflict', 'Moving UI preset changed while saving.');
                    }
                    const settings = recheck ? editableSettings(session, false) : initial;
                    const power = settings.power_user ??= {};
                    // An unrelated save may materialize the packaged defaults for an absent preference.
                    const changed = toggle ? (power.waifuMode === undefined ? false : power.waifuMode) !== (prior.waifuMode ?? false)
                        : (power.movingUIPreset === undefined ? 'Default' : power.movingUIPreset) !== (prior.movingUIPreset ?? 'Default')
                            || !isDeepStrictEqual(power.movingUIState === undefined ? {} : power.movingUIState, prior.movingUIState ?? {});
                    if (changed) {
                        throw new ApiError(409, 'conflict', 'Display preferences changed while saving.');
                    }
                    if (toggle) power.waifuMode = enabled;
                    else {
                        power.movingUIState = layout?.state ?? {};
                        power.movingUIPreset = layout?.name ?? 'Default';
                    }
                    writeSettings(session.directories, settings);
                    return power.auto_scroll_chat_to_bottom !== false;
                };
                let autoScroll = false;
                if (publishBrowserChange) await publishBrowserChange(command, publish);
                else autoScroll = publish();
                if (!toggle) {
                    await host.emit(event_types.MOVABLE_PANELS_RESET, [], undefined, () => commandActive(args));
                    commandActive(args);
                } else if (autoScroll) {
                    await withDisplayOwner(args, async owner => {
                        const surface = owner.api.nativeDisplay.getSurface();
                        if (!surface.connected) return;
                        const last = surface.view.nodes.at(-1);
                        if (last) await owner.present(surface.handle, 'revealMessage', { messageId: last.messageId,
                            scroll: { align: enabled ? 'start' : 'end', waitForFrame: false } });
                    });
                }
                return '';
            }, {
                aliases: command === 'resetpanels' ? ['resetui'] : [], returns: 'an empty string',
                unnamedArgumentList: select ? [argument('name', { isRequired: true, enumProvider: () => movingUiNames(session.directories.movingUI) })] : [],
                helpString: select ? 'Activates a movingUI preset by name' : toggle ? 'Swaps Visual Novel Mode On/Off' : 'Resets UI panels to original state',
            });
        }
        for (const [command, key] of [['stop-strings', 'custom_stopping_strings'], ['start-reply-with', 'user_prompt_bias']] as const) {
            const list = command === 'stop-strings';
            add(command, async (args, value) => {
                commandActive(args);
                const input = list ? scalar(value).trim() : scalar(value);
                const query = !input && !trueBoolean(args.force);
                let next = input;
                if (!query && list) {
                    try {
                        const stops = JSON.parse(input || '[]');
                        if (!Array.isArray(stops)) throw Error();
                        next = JSON.stringify(stops.map(String));
                    } catch {
                        throw Error('Invalid list format. The value must be a JSON-serialized array of strings.');
                    }
                }
                const prior = query || !host.flushSettings ? undefined : editableSettings(session, false).power_user?.[key];
                if (host.flushSettings) { await host.flushSettings(); commandActive(args); }
                const settings = editableSettings(session, query);
                if (query) next = settings.power_user?.[key] ?? '';
                if (typeof next !== 'string' || Buffer.byteLength(next) > 65_536) throw Error(`Invalid or oversized /${command} setting.`);
                if (!query && settings.power_user?.[key] !== next) {
                    if (publishBrowserChange) {
                        const expected = settings.power_user?.[key];
                        await publishBrowserChange(command, () => {
                            commandActive(args);
                            const latest = editableSettings(session, false);
                            if (latest.power_user?.[key] !== expected) throw new ApiError(409, 'conflict', 'Generation preference changed while saving.');
                            (latest.power_user ??= {})[key] = next;
                            writeSettings(session.directories, latest);
                        });
                        return next;
                    }
                    if (host.flushSettings && settings.power_user?.[key] !== prior) throw Error('Generation preference changed while saving.');
                    (settings.power_user ??= {})[key] = next;
                    writeSettings(session.directories, settings);
                }
                return next;
            }, {
                aliases: list ? ['stopping-strings', 'custom-stopping-strings', 'custom-stop-strings'] : [],
                returns: list ? ARGUMENT_TYPE.LIST : ARGUMENT_TYPE.STRING,
                namedArgumentList: [named('force', { typeList: [ARGUMENT_TYPE.BOOLEAN], defaultValue: 'false' })],
                unnamedArgumentList: [argument(list ? 'list of strings' : 'value', { typeList: [list ? ARGUMENT_TYPE.LIST : ARGUMENT_TYPE.STRING] })],
                helpString: 'Read the saved generation preference. Pass a value to save it or force=true to clear it.',
            });
        }
    }
    if (options.nativeComposer !== false || publishBrowserChange) {
        const background = (command: 'bg' | 'autobg' | 'lockbg' | 'unlockbg') => publishBrowserChange ? (publish: () => void) => publishBrowserChange(command, publish) : undefined;
        add('bg', (args, value) => executeNativeBackground({ ...host, assertActive: () => commandActive(args) }, 'select', scalar(value), background('bg')), {
            aliases: ['background'], returns: 'the current background', unnamedArgumentList: [argument('background filename')],
        });
        add('autobg', args => executeNativeBackground({ ...host, assertActive: () => commandActive(args) },
            options.chooseBrowserBackground ?? (prompt => generate('autobg', args, prompt)), '', background('autobg')), {
            aliases: ['bgauto'], helpString: 'Uses quiet generation to choose an account background for the current scene.',
        });
        for (const [command, alias, action] of [['lockbg', 'bglock', 'lock'], ['unlockbg', 'bgunlock', 'unlock']] as const) {
            add(command, args => executeNativeBackground({ ...host, assertActive: () => commandActive(args) }, action, '', background(command)), { aliases: [alias] });
        }
    }
    add('note', (args, value) => executeNativeAuthorNote({ ...host, assertActive: () => commandActive(args) }, 'text', value), {
        returns: "current author's note", unnamedArgumentList: [argument('text')],
    });
    add('note-depth', (args, value) => executeNativeAuthorNote({ ...host, assertActive: () => commandActive(args) }, 'depth', value), {
        aliases: ['depth'], returns: "current author's note depth", unnamedArgumentList: [argument('number', { typeList: [ARGUMENT_TYPE.NUMBER] })],
    });
    add('note-frequency', (args, value) => executeNativeAuthorNote({ ...host, assertActive: () => commandActive(args) }, 'frequency', value), {
        aliases: ['freq', 'note-freq'], returns: "current author's note insertion frequency", unnamedArgumentList: [argument('number', { typeList: [ARGUMENT_TYPE.NUMBER] })],
    });
    add('note-position', (args, value) => executeNativeAuthorNote({ ...host, assertActive: () => commandActive(args) }, 'position', value), {
        aliases: ['pos', 'note-pos'], returns: "current author's note insertion position", unnamedArgumentList: [argument('position', { enumList: ['before', 'after', 'chat'] })],
    });
    add('note-role', (args, value) => executeNativeAuthorNote({ ...host, assertActive: () => commandActive(args) }, 'role', value), {
        returns: "current author's note chat insertion role", unnamedArgumentList: [argument('role', { enumList: ['system', 'user', 'assistant'] })],
    });
    add('reasoning-template', (args, value) => selectNativeSlashReasoningTemplate({ ...host, assertActive: () => commandActive(args) }, scalar(value), trueBoolean(args.quiet)), {
        aliases: ['reasoning-formatting', 'reasoning-preset'], namedArgumentList: [named('quiet', { typeList: [ARGUMENT_TYPE.BOOLEAN], defaultValue: 'false' })], unnamedArgumentList: [argument('Reasoning template name')],
    });
    add('reasoning-get', (args, value) => getNativeSlashReasoning({ ...host, assertActive: () => commandActive(args) }, scalar(value)), {
        aliases: ['get-reasoning'], unnamedArgumentList: [argument('Message ID; defaults to the last message', { typeList: [ARGUMENT_TYPE.NUMBER] })],
    });
    add('reasoning-set', (args, value) => withMessageHost(args, chat => setNativeSlashReasoning(chat, args.at, scalar(value))), {
        aliases: ['set-reasoning'], returns: ARGUMENT_TYPE.STRING,
        namedArgumentList: [named('at', { typeList: [ARGUMENT_TYPE.NUMBER] }), named('collapse', { typeList: [ARGUMENT_TYPE.BOOLEAN] })],
        unnamedArgumentList: [argument('Reasoning block content')],
    });
    add('reasoning-format', (args, value) => {
        commandActive(args);
        if (args.reasoning !== undefined && typeof args.reasoning !== 'string') throw Error('/reasoning-format reasoning must be text.');
        return formatNativeSlashReasoning({ ...host, assertActive: () => commandActive(args) }, String(args.reasoning ?? ''), scalar(value), text => {
            commandActive(args);
            if (typeof api.substitudeMacros !== 'function') throw Error('/reasoning-format requires the native macro API.');
            return Reflect.apply(api.substitudeMacros as (text: string) => string, api, [text]);
        });
    }, { aliases: ['format-reasoning'], namedArgumentList: [named('reasoning', { isRequired: true })], unnamedArgumentList: [argument('Main content')] });
    add('reasoning-parse', (args, value) => parseNativeSlashReasoning({ ...host, assertActive: () => commandActive(args) }, scalar(value), {
        strict: !falseBoolean(args.strict), regex: !falseBoolean(args.regex), returnType: args.return,
    }), { aliases: ['parse-reasoning'], namedArgumentList: [
        named('regex', { typeList: [ARGUMENT_TYPE.BOOLEAN], defaultValue: 'true' }),
        named('strict', { typeList: [ARGUMENT_TYPE.BOOLEAN], defaultValue: 'true' }),
        named('return', { defaultValue: 'reasoning', enumList: ['reasoning', 'content'] }),
    ], unnamedArgumentList: [argument('Reasoning and content')] });
    // Browser commands must use their own approved catalog and file bridge. Automatic
    // QuickReplies do not inherit the native script's account file authority.
    if (options.nativeComposer !== false && typeof api.getTavernFile === 'function') {
        add('list-gallery', async args => {
            const paths = await readSelectedGallery(session, selection, args.char, args.group, () => commandActive(args));
            commandActive(args);
            return JSON.stringify(paths);
        }, { aliases: ['lg'], returns: ARGUMENT_TYPE.LIST, namedArgumentList: [
            named('char', { description: 'character name' }), named('group', { description: 'group name' }),
        ], helpString: 'List images and videos in the current or specified character or group gallery.' });
        const sources = ['global', 'character', 'chat'];
        const sourceArgument = (defaultValue = '') => named('source', { defaultValue, enumList: sources });
        const writeTarget = (source: unknown) => typeof source === 'string' && sources.includes(source) ? source : 'chat';
        const scopeFor = (target: string) => ({ target, ...(target === 'character' && selection.characterId ? { avatar: readCharacterSync(session, selection.characterId).avatar } : {}) });
        const attachments = (args: Args, source = args.source) => {
            commandActive(args);
            const all = typeof source !== 'string' || !sources.includes(source);
            const catalog = source === 'chat' ? undefined : readBrowserAttachmentCatalog(session);
            const chat = all || source === 'chat' ? readSelectedChatSnapshot()?.chatMetadata.attachments : undefined;
            const avatar = selection.characterId && (all || source === 'character') ? `${selection.characterId}.png` : undefined;
            const global = all || source === 'global' ? catalog!.global : [];
            const character = avatar && Object.hasOwn(catalog!.character, avatar) ? catalog!.character[avatar] : [];
            return { global, chat: Array.isArray(chat) ? chat : [], character } as Record<string, { name: string; url: string }[]>;
        };
        const find = (groups: ReturnType<typeof attachments>, value: unknown) => {
            const needle = String(value).trim().toLowerCase();
            for (const field of ['url', 'name'] as const) for (const [target, items] of Object.entries(groups)) {
                const row = items.find(item => String(item[field]).trim().toLowerCase() === needle);
                if (row) return { row, target };
            }
        };
        add('db-list', args => {
            const field = args.field === 'name' ? 'name' : 'url';
            return JSON.stringify(Object.values(attachments(args)).flatMap(items => items.map(row => row[field])));
        }, { aliases: ['databank-list', 'data-bank-list'], returns: ARGUMENT_TYPE.LIST,
            namedArgumentList: [sourceArgument(), named('field', { defaultValue: 'url', enumList: ['name', 'url'] })] });
        add('db-get', (args, value) => {
            const text = scalar(value);
            if (!text) { host.diagnostic('No attachment name or URL provided.'); return ''; }
            const row = find(attachments(args), text)?.row;
            if (!row) { host.diagnostic('Attachment not found.'); return ''; }
            return readSourceDisplayFileText(session, row.url.replace(/^(\/?)users\/files\//, '$1user/files/')).text;
        }, { aliases: ['databank-get', 'data-bank-get'], returns: ARGUMENT_TYPE.STRING, namedArgumentList: [sourceArgument()],
            unnamedArgumentList: [argument('The name or URL of the attachment.', { isRequired: true })] });
        const upload = async (args: Args, value: Parameters<typeof scalar>[0], name: unknown) => {
            commandActive(args);
            const target = writeTarget(args.source);
            if (typeof name !== 'string') throw Error('Data Bank attachment names require text.');
            const text = scalar(value);
            if (name.length > 255 || /[\\\u0000-\u001f\u007f-\u009f]/.test(name)) throw Error('Invalid Data Bank attachment name.');
            if (Buffer.byteLength(text) > 4 * 1024 * 1024 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/.test(text)) throw Error('Data Bank attachments require at most 4 MiB of UTF-8 text.');
            await host.flushSettings?.();
            commandActive(args);
            const scope = scopeFor(target);
            const { revision } = inspectBrowserAttachments(session, selection, scope);
            if (selection.chatId && (selection.characterId || selection.groupId)) assertChatIdle(session.handle, selection.groupId ?? selection.characterId!, selection.chatId, session.directories, selection.groupId ? 'group' : 'character');
            const data = Buffer.from(text).toString('base64');
            const owner = () => commandActive(args);
            const filename = writeSourceFile(session, `${Date.now()}_${getStringHash(name)}.txt`, data, owner);
            const attachment = { url: `/users/files/${filename}`, size: Math.round(data.length * 0.75), name, created: Date.now() };
            return linkBrowserAttachment(session, selection, { ...scope, expectedRevision: revision, attachment }, owner).url;
        };
        if (typeof api.uploadTavernFile === 'function') add('db-add', (args, value) => upload(args, value, args.name || new Date().toLocaleString()),
            { aliases: ['databank-add', 'data-bank-add'], returns: ARGUMENT_TYPE.STRING, namedArgumentList: [sourceArgument('chat'), named('name')],
            unnamedArgumentList: [argument('The content of the file attachment.', { isRequired: true })] });
        if (typeof api.deleteTavernFile === 'function') for (const action of ['enable', 'disable', 'delete', 'update']) {
            if (action === 'update' && typeof api.uploadTavernFile !== 'function') continue;
            const unlink = action === 'delete' || action === 'update';
            add('db-' + action, async (args, value) => {
                commandActive(args);
                await host.flushSettings?.();
                const groups = attachments(args, unlink ? writeTarget(args.source) : args.source);
                const selected = action === 'update' ? find(groups, args.url) ?? find(groups, args.name) : find(groups, scalar(value));
                if (!selected) { host.diagnostic('Attachment not found.'); return ''; }
                const { target, row } = selected;
                const scope = scopeFor(target);
                const { revision } = inspectBrowserAttachments(session, selection, scope);
                const owner = () => commandActive(args);
                const file = unlink && /^\/?users?\/files\//.test(row.url) ? validateSourceFileRemoval(session, row.url) : undefined;
                changeBrowserAttachment(session, selection, { ...scope, expectedRevision: revision, action: unlink ? 'unlink' : action, url: row.url }, owner);
                if (file && removeSourceFile(session, file, owner)) {
                    await host.emit('file_attachment_deleted', [row.url]);
                    owner();
                }
                return action === 'update' ? upload(args, value, row.name) : '';
            }, { aliases: ['databank-' + action, 'data-bank-' + action], ...(action === 'update' ? { returns: ARGUMENT_TYPE.STRING } : {}),
                namedArgumentList: [sourceArgument(unlink ? 'chat' : ''), ...(action === 'update' ? [named('name'), named('url')] : [])],
                unnamedArgumentList: [argument(action === 'update' ? 'The content of the file attachment.' : 'The name or URL of the attachment.', { isRequired: true })] });
        }
    }
    add('member-count', async args => {
        commandActive(args);
        if (!selection.groupId) { host.diagnostic('Cannot run /member-count outside of a group chat.'); return ''; }
        const { group } = await getGroup(session, selection.groupId);
        commandActive(args);
        // Source getGroupMembers retains missing cards and disabled members in this length.
        return String(group.members.length);
    }, { aliases: ['countmember', 'membercount'] });
    add('member-get', async (args, value) => {
        commandActive(args);
        if (!selection.groupId) { host.diagnostic('Cannot run /member-get outside of a group chat.'); return ''; }
        const field = args.field ?? 'name';
        if (!['name', 'index', 'id', 'avatar'].includes(String(field))) { host.diagnostic('/member-get requires a valid field.'); return ''; }
        const search = scalar(value).trim();
        if (!search) { host.diagnostic('No group member provided.'); return ''; }
        const { group } = await getGroup(session, selection.groupId);
        commandActive(args);
        const catalog = await listCharacters(session);
        commandActive(args);
        const index = Number.parseInt(search);
        const member = resolveNativeGroupMember(group, catalog, search);
        if (!member) { host.diagnostic(`No group member found using ${Number.isNaN(index) ? 'string' : 'id'} ${search}`); return ''; }
        if (field === 'id') return catalog.findIndex(character => character.avatar === member.avatar);
        return member[field as keyof typeof member];
    }, { aliases: ['getmember', 'memberget'], namedArgumentList: [named('field', { defaultValue: 'name', isRequired: true })], unnamedArgumentList: [argument('member index, name or avatar', { isRequired: true, typeList: [ARGUMENT_TYPE.NUMBER, ARGUMENT_TYPE.STRING] })] });
    add('member-peek', async (args, value) => {
        commandActive(args);
        if (!selection.groupId) { host.diagnostic('Cannot run /member-peek command outside of a group chat.'); return ''; }
        const generating = () => hasActiveChatGeneration(session.handle, selection.groupId!, selection.chatId ?? '', 'group');
        if (generating()) { host.diagnostic('Cannot run /member-peek command while the group reply is generating.'); return ''; }
        const search = scalar(value).trim();
        const snapshot = await getGroup(session, selection.groupId);
        commandActive(args);
        const catalog = await listCharacters(session);
        commandActive(args);
        if (generating()) { host.diagnostic('Cannot run /member-peek command while the group reply is generating.'); return ''; }
        const member = resolveNativeGroupMember(snapshot.group, catalog, search);
        if (!member) { host.diagnostic(`No group member found for argument ${search}`); return ''; }
        const assertCurrent = () => {
            commandActive(args);
            if (generating() || getGroupSync(session, selection.groupId).revision !== snapshot.revision
                || readCharacterSync(session, member.id).revision !== member.revision) throw new ApiError(409, 'conflict', 'The group member definition changed before display.');
        };
        return withDisplay(args, '/member-peek', async (display, surface) => {
            await display.showCharacter(surface, member.id);
            assertCurrent();
            await host.emit('group_updated', []);
            commandActive(args);
            return '';
        }, assertCurrent);
    }, { aliases: ['peek', 'memberpeek', 'peekmember'], unnamedArgumentList: [argument('member index (starts with 0) or name', { isRequired: true, typeList: [ARGUMENT_TYPE.NUMBER, ARGUMENT_TYPE.STRING] })] });
    const groupMemberAction = (action: 'add' | 'remove' | 'enable' | 'disable' | 'up' | 'down') => async (args: Args, value: Value) => runNativeGroupMemberAction({
        host, session, groupId: selection.groupId, chatId: selection.chatId, action, search: scalar(value),
        assertActive: () => commandActive(args),
    });
    const memberActionArgument = () => argument('member index (starts with 0) or name', { isRequired: true, typeList: [ARGUMENT_TYPE.NUMBER, ARGUMENT_TYPE.STRING] });
    add('member-add', groupMemberAction('add'), { aliases: ['addmember', 'memberadd'], unnamedArgumentList: [argument('Character name - or unique character identifier (avatar key)', { isRequired: true })] });
    add('member-remove', groupMemberAction('remove'), { aliases: ['removemember', 'memberremove'], unnamedArgumentList: [memberActionArgument()] });
    add('member-disable', groupMemberAction('disable'), { aliases: ['disable', 'disablemember', 'memberdisable'], unnamedArgumentList: [memberActionArgument()] });
    add('member-enable', groupMemberAction('enable'), { aliases: ['enable', 'enablemember', 'memberenable'], unnamedArgumentList: [memberActionArgument()] });
    add('member-up', groupMemberAction('up'), { aliases: ['upmember', 'memberup'], unnamedArgumentList: [memberActionArgument()] });
    add('member-down', groupMemberAction('down'), { aliases: ['downmember', 'memberdown'], unnamedArgumentList: [memberActionArgument()] });
    add('getpromptentry', args => {
        commandActive(args);
        const presetName = host.selection().presetName;
        return getNativePromptEntry(session, args, () => promptActive(args, presetName));
    }, {
        aliases: ['getpromptentries'],
        namedArgumentList: [
            named('identifier', { typeList: [ARGUMENT_TYPE.STRING, ARGUMENT_TYPE.LIST], acceptsMultiple: true }),
            named('name', { typeList: [ARGUMENT_TYPE.STRING, ARGUMENT_TYPE.LIST], acceptsMultiple: true }),
            named('return', { defaultValue: 'simple', enumList: ['simple', 'list', 'dict'] }),
        ],
    });
    add('setpromptentry', (args, value) => {
        commandActive(args);
        const presetName = host.selection().presetName;
        const target = scalar(value);
        const change = (publish?: (write: () => void) => void) => {
            return setNativePromptEntry(session, args, target, () => promptActive(args, presetName), publish);
        };
        return options.publishPromptOrder ? options.publishPromptOrder(change) : change();
    }, {
        aliases: ['setpromptentries'],
        namedArgumentList: [
            named('identifier', { typeList: [ARGUMENT_TYPE.STRING, ARGUMENT_TYPE.LIST], acceptsMultiple: true }),
            named('name', { typeList: [ARGUMENT_TYPE.STRING, ARGUMENT_TYPE.LIST], acceptsMultiple: true }),
        ],
        unnamedArgumentList: [argument('Set entry/entries on or off', { isRequired: true, defaultValue: 'toggle', enumList: ['on', 'off', 'toggle'] })],
    });
    add('pass', (_args, value) => {
        if (Array.isArray(value) && value.some(item => item instanceof SlashCommandClosure)) throw Error('Command /pass does not support multiple closures');
        return Array.isArray(value) ? JSON.stringify(value) : value;
    }, { aliases: ['return'], unnamedArgumentList: [argument('text or closure', { isRequired: true, typeList: [ARGUMENT_TYPE.STRING, ARGUMENT_TYPE.CLOSURE] })] });
    add('closure-serialize', (_args, value) => {
        if (!(value instanceof SlashCommandClosure)) throw Error('unnamed argument must be a closure');
        return value.rawText;
    }, { unnamedArgumentList: [argument('the closure to serialize', { isRequired: true, typeList: [ARGUMENT_TYPE.CLOSURE] })] });
    add('closure-deserialize', (args, value) => {
        if (typeof value !== 'string') throw Error('unnamed argument must be a string');
        return args._parseClosure(value);
    }, { unnamedArgumentList: [argument('serialized closure', { isRequired: true })] });
    add('listvar', args => {
        commandActive(args);
        const returnType = nativeReturnType('listvar', args.return);
        const local = Object.entries(read(false));
        const global = Object.entries(read(true));
        const rows = [
            ...local.map(([key, value]) => ({ key, value, scope: 'local' })),
            ...global.map(([key, value]) => ({ key, value, scope: 'global' })),
        ];
        return returnValue(args, returnType, rows, () => {
            const scope = String(args.scope || '').toLowerCase().trim() || 'all';
            return [
                scope === 'all' || scope === 'local' ? `### Local variables (${selection.chatId}):\n${local.length ? local.map(([key, value]) => `${key}: ${value}`).join('\n\n') : 'No local variables'}` : '',
                scope === 'all' || scope === 'global' ? `### Global variables:\n${global.length ? global.map(([key, value]) => `${key}: ${value}`).join('\n\n') : 'No global variables'}` : '',
            ].filter(Boolean).join('\n\n');
        });
    }, {
        aliases: ['listchatvar'],
        namedArgumentList: [named('scope', { defaultValue: 'all' }), named('return', { defaultValue: 'popup-html', enumList: ['pipe', 'object', 'console', 'none', 'chat-html', 'chat-text', 'popup-html', 'popup-text', 'toast-html', 'toast-text'] })],
    });
    add('checkpoint-create', async (args, value) => {
        commandActive(args);
        const name = await createNativeSlashCheckpoint({ ...host, assertActive: () => commandActive(args) }, args.mesId, value);
        commandActive(args);
        return name;
    }, {
        returns: 'Name of the new checkpoint',
        namedArgumentList: [named('mesId', { description: 'Message ID', typeList: [ARGUMENT_TYPE.NUMBER] })],
        unnamedArgumentList: [argument('Checkpoint name')],
        helpString: 'Save the chat through mesId or the last completed message without switching chats. Omit the name to generate one. Existing chats are never overwritten.',
    });
    const checkpointParent = (snapshot: ReturnType<typeof readSelectedChatSnapshot>) => {
        if (!snapshot) return '';
        const parent = snapshot.chatMetadata.main_chat;
        if (parent) return parent;
        // Legacy character checkpoints predate main_chat. Never persist the inferred name.
        if (selection.groupId || !selection.chatId) return '';
        const marker = selection.chatId.lastIndexOf('Checkpoint #');
        return marker < 0 ? '' : selection.chatId.slice(0, marker).trim();
    };
    add('checkpoint-parent', args => {
        commandActive(args);
        const parent = checkpointParent(readSelectedChatSnapshot());
        commandActive(args);
        return parent;
    }, {
        returns: 'Name of the parent chat for this checkpoint',
        helpString: 'Get the parent of the selected checkpoint without opening it. Returns an empty string if there is no parent.',
    });
    add('checkpoint-list', args => {
        commandActive(args);
        const snapshot = readSelectedChatSnapshot();
        const links = trueBoolean(args.links);
        const result = snapshot?.messages.flatMap((message, index) => message.extra?.bookmark_link
            ? [links ? message.extra.bookmark_link : index]
            : []) ?? [];
        commandActive(args);
        return JSON.stringify(result);
    }, {
        returns: 'JSON array of checkpoint message indexes or link values',
        namedArgumentList: [named('links', { typeList: [ARGUMENT_TYPE.BOOLEAN], enumList: ['true', 'false'], defaultValue: 'false' })],
        helpString: 'List checkpoints in the selected chat as JSON message indexes; use links=true to return stored checkpoint links instead.',
    });
    const checkpointMessageId = (args: Args, value: Value) => Number(args.mesId
        ?? scalar(args._hasUnnamedArgument ? value : (args._scope.pipe as Value | undefined) ?? ''));
    const checkpointLink = (args: Args, value: Value, snapshot: ReturnType<typeof readSelectedChatSnapshot>, action: 'Get' | 'Open') => {
        const messageId = checkpointMessageId(args, value);
        if (Number.isNaN(messageId)) {
            host.diagnostic(`Invalid message ID was provided (${action} Checkpoint).`);
            commandActive(args);
            return '';
        }
        const message = snapshot?.messages[messageId];
        commandActive(args);
        if (!message) {
            host.diagnostic(`Message for id ${messageId} not found (${action} Checkpoint).`);
            commandActive(args);
            return '';
        }
        const link = message.extra?.bookmark_link;
        if (!link && action === 'Open') host.diagnostic('No checkpoint is linked to the selected message (Open Checkpoint).');
        return link ?? '';
    };
    add('checkpoint-get', (args, value) => {
        commandActive(args);
        return checkpointLink(args, value, readSelectedChatSnapshot(), 'Get');
    }, {
        returns: 'Name of the chat linked to the selected message',
        unnamedArgumentList: [argument('Message ID; omitted input resolves to message 0', { typeList: [ARGUMENT_TYPE.NUMBER] })],
        helpString: 'Get the stored checkpoint link for one selected message. In normal Slash execution, omitted input resolves to message 0. A named mesId overrides unnamed or piped input; missing links and invalid IDs return an empty string.',
    });
    const reload = options.nativeComposer === false ? undefined : host.reloadCurrentChat;
    const withChatSignal = async <T>(args: Args, operation: (signal: AbortSignal) => Promise<T>) => {
        commandActive(args);
        const controller = new AbortController();
        const cancel = () => controller.abort();
        args._abortController.addEventListener('abort', cancel, { once: true });
        try {
            const result = await operation(controller.signal);
            commandActive(args);
            return result;
        } finally { args._abortController.removeEventListener('abort', cancel); }
    };
    const reloadForCommand = reload && ((args: Args, publish?: () => void) => withChatSignal(args, signal => reload({ signal, publish })));
    const closeChat = host.closeChat;
    if (closeChat) {
        add('closechat', async args => {
            await withChatSignal(args, closeChat);
            return '';
        }, { helpString: 'Close the selected chat without deleting it.' });
    }
    const temporary = host.openTemporaryChat;
    if (temporary) {
        add('tempchat', async args => {
            await withChatSignal(args, temporary);
            return '';
        }, { helpString: 'Open a temporary chat with Assistant. Leaving discards its messages.' });
    }
    const deleteCurrentChat = host.deleteCurrentChat;
    if (deleteCurrentChat) {
        add('delchat', async args => {
            await withChatSignal(args, deleteCurrentChat);
            return '';
        }, { helpString: 'Delete the selected chat after opening its replacement. No confirmation prompt.' });
    }
    const renameCharacter = host.renameCharacter;
    if (renameCharacter) {
        add('rename-char', async (args, value) => {
            const name = scalar(value);
            if (args.silent !== undefined && !trueBoolean(args.silent) && (!name || args.chats === undefined)) {
                throw new ApiError(422, 'unsupported', 'Interactive character rename requires a name and explicit chats=true or chats=false on the detached runtime.');
            }
            return String(await withChatSignal(args, signal => renameCharacter(name, trueBoolean(args.chats), signal)));
        }, {
            returns: 'true/false - Whether the rename was successful',
            namedArgumentList: [named('silent', { typeList: [ARGUMENT_TYPE.BOOLEAN], defaultValue: 'true' }), named('chats', { typeList: [ARGUMENT_TYPE.BOOLEAN] })],
            unnamedArgumentList: [argument('New character name')],
        });
    }
    const renameChat = host.renameChat;
    if (renameChat) {
        add('renamechat', async (args, value) => {
            await withChatSignal(args, signal => renameChat(scalar(value), signal));
            return '';
        }, {
            unnamedArgumentList: [argument('New chat name', { isRequired: true })],
            helpString: 'Rename and reload the selected character or group chat.',
        });
    }
    const goToChat = options.nativeComposer === false ? undefined : host.goToChat;
    if (goToChat) {
        add('go', (args, value) => withChatSignal(args, signal => goToChat(scalar(value), signal)), {
            aliases: ['char'], unnamedArgumentList: [argument('Character name, avatar key or group name', { isRequired: true })],
            returns: 'Selected character or group name', helpString: 'Open a character or group chat by name.',
        });
    }
    const randomChat = options.nativeComposer === false ? undefined : host.randomChat;
    if (randomChat) {
        add('random', (args, value) => withChatSignal(args, signal => randomChat(scalar(value), signal)), {
            unnamedArgumentList: [argument('optional tag name')],
            returns: 'Name of the selected character, or empty when no character matches',
            helpString: 'Open a random character chat, optionally restricted to a live tag.',
        });
    }
    const newChat = host.newChat;
    if (newChat) {
        add('newchat', async args => {
            await withChatSignal(args, signal => newChat(trueBoolean(args.delete), signal));
            return '';
        }, {
            namedArgumentList: [named('delete', { typeList: [ARGUMENT_TYPE.BOOLEAN], enumList: ['true', 'false'], defaultValue: 'false' })],
            helpString: 'Open a new character or group chat. Set delete=true to remove the unchanged previous chat after opening.',
        });
    }
    const reloadHost = (args: Args): NativeHelperHost => ({
        ...host, assertActive: () => commandActive(args),
        reloadCurrentChat: reloadForCommand ? request => reloadForCommand(args, request?.publish) : undefined,
    });
    if (reloadForCommand) {
        add('chat-reload', async args => {
            await reloadForCommand(args);
            return '';
        }, { helpString: 'Reload the selected character or group chat and notify its listeners.' });
    }
    if (host.openSlashCheckpoint) {
        const open = host.openSlashCheckpoint;
        add('branch-create', (args, value) => {
            commandActive(args);
            return createNativeSlashCheckpoint({ ...host, assertActive: () => commandActive(args) }, checkpointMessageId(args, value), '', 'Branch');
        }, {
            returns: 'Name of the new branch',
            unnamedArgumentList: [argument('Message ID', { typeList: [ARGUMENT_TYPE.NUMBER] })],
            helpString: 'Copy through the selected message, append its branch link and open the new chat or select it for browser review.',
        });
        const navigate = async (args: Args, value: Value, exit: boolean) => {
            commandActive(args);
            const snapshot = readSelectedChatSnapshot();
            const target = exit ? checkpointParent(snapshot) : checkpointLink(args, value, snapshot, 'Open');
            if (!snapshot || !target) return '';
            const opened = await open(target, () => {
                commandActive(args);
                if (readSelectedChatSnapshot()?.revision !== snapshot.revision) throw new ApiError(409, 'conflict', 'The source chat changed before checkpoint navigation.');
            }, undefined, exit ? 'checkpoint-exit' : 'checkpoint-go');
            commandActive(args);
            return opened ? target : '';
        };
        add('checkpoint-go', (args, value) => navigate(args, value, false), {
            returns: 'Name of the checkpoint',
            unnamedArgumentList: [argument('Message ID', { typeList: [ARGUMENT_TYPE.NUMBER] })],
            helpString: 'Open the checkpoint linked from a message or select it for browser review. An omitted argument resolves to message 0.',
        });
        add('checkpoint-exit', (args, value) => navigate(args, value, true), {
            returns: 'Name of the parent chat, or an empty string',
            helpString: 'Return to the current checkpoint’s existing parent in the same character or group.',
        });
    }
    add('listinjects', args => {
        commandActive(args);
        const returnType = nativeReturnType('listinjects', args.return);
        const snapshot = selection.chatId && (selection.groupId
            ? readGroupConversation(session, selection.groupId, selection.chatId).snapshot
            : selection.characterId ? readCharacterChatSnapshot(session, selection.characterId, selection.chatId) : undefined);
        const injects = snapshot ? snapshot.chatMetadata.script_injects ?? {} : {};
        return returnValue(args, returnType, injects, () => {
            const rows = Object.entries<Record<string, unknown>>(injects);
            return '### Script injections:\n' + (rows.length ? rows.map(([id, inject]) => {
                const position = inject.position === -1 ? 'NONE' : inject.position === 0 ? 'IN_PROMPT' : inject.position === 1 ? 'IN_CHAT' : inject.position === 2 ? 'BEFORE_PROMPT' : 'unknown';
                return `* **${id}**: <code>${inject.value}</code> (${position}, depth: ${inject.depth}, scan: ${inject.scan ?? false}, role: ${inject.role ?? 0})`;
            }).join('\n') : 'No script injections for the current chat');
        });
    }, { namedArgumentList: [named('return', { defaultValue: 'popup-html', enumList: ['pipe', 'object', 'console', 'none', 'chat-html', 'chat-text', 'popup-html', 'popup-text', 'toast-html', 'toast-text'] })] });
    add('inject', (args, value) => {
        commandActive(args);
        const closure = args.filter;
        if (closure && (!(closure instanceof SlashCommandClosure) || !closure.rawText)) throw new ApiError(400, 'validation', 'Injection filter must be a non-empty Slash closure.');
        if (closure && !host.own) throw new ApiError(422, 'unsupported', 'Injection filters require a live script lifecycle owner. No chat change was made.');
        const id = args.id === undefined || String(args.id) === '' ? crypto.randomUUID() : String(args.id);
        const positionTypes: Record<string, ScriptInjection['position']> = Object.assign(Object.create(null), { before: 2, after: 0, chat: 1, none: -1 });
        const positionName = String(args.position ?? 'after').toLowerCase().trim();
        if (!Object.hasOwn(positionTypes, positionName)) throw new ApiError(400, 'validation', 'Injection position must be before, after, chat or none.');
        const position = positionTypes[positionName];
        const parsedDepth = Number(args.depth ?? 4);
        const depth = Number.isNaN(parsedDepth) ? 4 : parsedDepth;
        if (!Number.isInteger(depth) || depth < 0 || depth > 10_000) throw new ApiError(400, 'validation', 'Injection depth must be an integer between 0 and 10000.');
        const roles: Record<string, ScriptInjection['role']> = Object.assign(Object.create(null), { system: 0, user: 1, assistant: 2 });
        const roleName = String(args.role ?? 'system').toLowerCase().trim();
        if (!Object.hasOwn(roles, roleName)) throw new ApiError(400, 'validation', 'Injection role must be system, user or assistant.');
        const role = roles[roleName];
        const text = scalar(value);
        const injection: ScriptInjection = { value: text, position, depth, scan: trueBoolean(args.scan), role, filter: closure instanceof SlashCommandClosure ? closure.rawText : null };
        saveNativeScriptInjection(session, host.selection(), id, injection, trueBoolean(args.ephemeral), closure instanceof SlashCommandClosure ? {
            assertActive: active,
            own: dispose => host.own!(dispose),
            async evaluate(signal) {
                const local = closure.getCopy();
                local.onProgress = undefined;
                local.abortController = new SlashCommandAbortController();
                const cancel = () => local.abortController.abort('Injection filter cancelled.');
                signal.addEventListener('abort', cancel, { once: true });
                if (signal.aborted) cancel();
                try {
                    commandActive(args);
                    const result = await local.executeFresh();
                    commandActive(args);
                    return !result.isAborted && !result.isError && trueBoolean(result.pipe);
                } catch (error) {
                    if (!signal.aborted) host.diagnostic(`Injection filter failed: ${error instanceof Error ? error.message : String(error)}`);
                    return false;
                } finally { signal.removeEventListener('abort', cancel); }
            },
        } : undefined);
        return id;
    }, {
        returns: 'the injection ID',
        helpString: 'Persist a native Script injection in the selected character or group chat. Positions are before, after, chat or none; depths are bounded to 0..10000. Filters retain a live owning Slash closure; imported or retired filter text is never executed. ephemeral=true removes the saved injection after a known completed or cancelled generation.',
        namedArgumentList: [named('id'), named('position', { defaultValue: 'after', enumList: ['before', 'after', 'chat', 'none'] }), named('depth', { typeList: [ARGUMENT_TYPE.NUMBER], defaultValue: '4' }), named('scan', { typeList: [ARGUMENT_TYPE.BOOLEAN], defaultValue: 'false' }), named('role', { defaultValue: 'system', enumList: ['system', 'user', 'assistant'] }), named('ephemeral', { typeList: [ARGUMENT_TYPE.BOOLEAN], defaultValue: 'false' }), named('filter', { typeList: [ARGUMENT_TYPE.CLOSURE] })],
        unnamedArgumentList: [argument('prompt content')],
    });
    add('flushinject', (args, value) => {
        commandActive(args);
        const id = scalar(value);
        removeNativeScriptInjections(session, host.selection(), id || undefined);
        return '';
    }, {
        aliases: ['flushinjects'],
        returns: 'an empty string',
        helpString: 'Remove the selected chat’s saved Script injections. Omit the value to clear all injections, or supply the original injection ID.',
        unnamedArgumentList: [argument('optional injection ID')],
    });
    const getVariables = api.getVariables;
    const replaceVariables = api.replaceVariables;
    if (typeof getVariables !== 'function' || typeof replaceVariables !== 'function') throw Error('Native variable API is required.');
    const read = (global: boolean): Record<string, unknown> => {
        active();
        const value: unknown = Reflect.apply(getVariables, api, [{ type: global ? 'global' : 'chat' }]);
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('Native variable API returned an invalid variable map.');
        return value as Record<string, unknown>;
    };
    const write = (global: boolean, variables: Record<string, unknown>) => {
        active();
        Reflect.apply(replaceVariables, api, [variables, { type: global ? 'global' : 'chat' }]);
    };
    const getPresetNames = api.getPresetNames;
    const getLoadedPresetName = api.getLoadedPresetName;
    if (typeof getPresetNames !== 'function' || typeof getLoadedPresetName !== 'function') throw Error('Native preset API is required.');
    add('preset', async (args, value) => {
        const name = scalar(value);
        const current = Reflect.apply(getLoadedPresetName, api, []) as string;
        if (!name) return current;
        const names = (Reflect.apply(getPresetNames, api, []) as string[]).filter(name => name !== 'in_use');
        const matched = names.find(candidate => candidate.toLowerCase().trim() === name.toLowerCase().trim())
            ?? new Fuse(names).search(name)[0]?.item;
        if (!matched) return current;
        if (matched !== current) await loadNativeHelperPreset({ ...host, assertActive: () => commandActive(args) }, matched);
        return Reflect.apply(getLoadedPresetName, api, []) as string;
    }, { unnamedArgumentList: [argument('preset name')] });
    const systemPromptState = (args: Args, enabled?: boolean): string => {
        commandActive(args);
        const current = activePreset(session, 'sysprompt');
        if (enabled === undefined) return String(current.preset.enabled ?? false);
        const updated = setSystemPromptEnabled(session, { enabled, expectedRevision: current.revision });
        commandActive(args);
        return String(updated.preset.enabled);
    };
    for (const [name, enabled, alias] of [['sysprompt-on', true, 'sysprompt-enable'], ['sysprompt-off', false, 'sysprompt-disable']] as const) {
        add(name, args => { systemPromptState(args, enabled); return ''; }, { aliases: [alias] });
    }
    add('sysprompt-state', (args, value) => systemPromptState(args, typeof value === 'string' && value ? trueBoolean(value) : undefined), {
        aliases: ['sysprompt-toggle'], unnamedArgumentList: [argument('system prompt state', { typeList: [ARGUMENT_TYPE.BOOLEAN] })],
    });
    add('sysprompt', (args, value) => selectNativeSlashSystemPrompt({ ...host, assertActive: () => commandActive(args) }, scalar(value), trueBoolean(args.quiet), trueBoolean(args.forceGet)), {
        aliases: ['system-prompt'], namedArgumentList: [named('quiet', { typeList: [ARGUMENT_TYPE.BOOLEAN], defaultValue: 'false' }), named('forceGet', { typeList: [ARGUMENT_TYPE.BOOLEAN], defaultValue: 'false' })],
        unnamedArgumentList: [argument('system prompt name')],
    });
    const instructState = (args: Args, enabled?: boolean): string => {
        commandActive(args);
        const current = activePreset(session, 'instruct');
        if (enabled === undefined) return String(current.preset.enabled ?? false);
        commandActive(args);
        const updated = setInstructEnabled(session, { enabled, expectedRevision: current.revision });
        commandActive(args);
        return String(updated.preset.enabled);
    };
    for (const enabled of [true, false]) add(enabled ? 'instruct-on' : 'instruct-off', args => {
        instructState(args, enabled);
        return '';
    });
    add('instruct-state', (args, value) => instructState(args, typeof value === 'string' && value ? trueBoolean(value) : undefined), {
        aliases: ['instruct-toggle'], unnamedArgumentList: [argument('instruct mode state', { typeList: [ARGUMENT_TYPE.BOOLEAN] })],
    });
    add('instruct', (args, value) => selectNativeSlashInstruct({ ...host, assertActive: () => commandActive(args) }, scalar(value), trueBoolean(args.quiet), trueBoolean(args.forceGet)), {
        namedArgumentList: [named('quiet', { typeList: [ARGUMENT_TYPE.BOOLEAN], defaultValue: 'false' }), named('forceGet', { typeList: [ARGUMENT_TYPE.BOOLEAN], defaultValue: 'false' })],
        unnamedArgumentList: [argument('instruct template name')],
    });
    add('context', (args, value) => selectNativeSlashContext({ ...host, assertActive: () => commandActive(args) }, scalar(value), trueBoolean(args.quiet)), {
        namedArgumentList: [named('quiet', { typeList: [ARGUMENT_TYPE.BOOLEAN], defaultValue: 'false' })],
        unnamedArgumentList: [argument('context template name')],
    });
    add('message-role', (args, value) => withMessageHost(args, chat => setNativeChatMessageRole(chat, args.at, value)), {
        namedArgumentList: [named('at')], unnamedArgumentList: [argument('role', { typeList: [ARGUMENT_TYPE.STRING] })],
    });
    add('message-name', (args, value) => withMessageHost(args, chat => renameNativeChatMessageSender(chat, args.at, scalar(value))), {
        namedArgumentList: [named('at')], unnamedArgumentList: [argument('sender name or avatar key')],
    });
    for (const hidden of [true, false]) add(hidden ? 'hide' : 'unhide', (args, value) => withMessageHost(args, chat => setNativeChatMessageHidden(chat, scalar(value), hidden, args.name)), {
        namedArgumentList: [named('name')],
        unnamedArgumentList: [argument('message index or range', { typeList: [ARGUMENT_TYPE.NUMBER, ARGUMENT_TYPE.RANGE] })],
    });
    add('swipe', (args) => {
        if (args.direction !== undefined && typeof args.direction !== 'string') throw Error('/swipe direction must be text.');
        const operation = async () => {
            const deadline = Date.now() + 10_000;
            for (;;) {
                commandActive(args);
                const targetId = selection.groupId ?? selection.characterId;
                if (!targetId || !selection.chatId || !hasActiveChatGeneration(session.handle, targetId, selection.chatId, selection.groupId ? 'group' : 'character')) break;
                if (Date.now() >= deadline) {
                    host.diagnostic('[slash swipe:warning] Cannot run /swipe while the reply is being generated.');
                    return '';
                }
                await new Promise<void>(resolve => {
                    const finish = () => {
                        clearTimeout(timer);
                        args._abortController.removeEventListener('abort', finish);
                        resolve();
                    };
                    const timer = setTimeout(finish, Math.min(100, Math.max(1, deadline - Date.now())));
                    args._abortController.addEventListener('abort', finish, { once: true });
                    if (args._abortController.signal.aborted) finish();
                });
            }
            commandActive(args);
            return withMessageHost(args, chat => swipeNativeChatMessage(chat, args.direction === 'left' ? 'left' : 'right'));
        };
        const shouldAwait = typeof args.await === 'string' && trueBoolean(args.await);
        if (args._defer) {
            const pending = args._defer(operation);
            return shouldAwait ? pending : '';
        }
        if (!shouldAwait) throw Error('Non-awaited /swipe requires an owned background execution.');
        return operation();
    }, {
        namedArgumentList: [named('direction', { defaultValue: 'right' }), named('await', { typeList: [ARGUMENT_TYPE.BOOLEAN], defaultValue: 'false' })],
    });
    add('addswipe', (args, value) => withMessageHost(args, chat => addNativeChatSwipe(chat, scalar(value), args.switch)), {
        aliases: ['swipeadd'], namedArgumentList: [named('switch', { typeList: [ARGUMENT_TYPE.BOOLEAN] })],
        unnamedArgumentList: [argument('swipe text', { isRequired: true })],
    });
    add('delswipe', (args, value) => withMessageHost(args, chat => deleteNativeChatSwipe(chat, scalar(value))), {
        aliases: ['swipedel'], unnamedArgumentList: [argument('1-based swipe id', { typeList: [ARGUMENT_TYPE.NUMBER] })],
    });

    add('delname', (args, value) => deleteNativeChatMessagesByName(reloadHost(args), scalar(value)), {
        aliases: ['cancel'], unnamedArgumentList: [argument('sender name or character avatar key', { isRequired: true })],
    });
    add('sysname', (args, value) => setNativeNarratorName({ ...host, assertActive: () => commandActive(args) }, scalar(value)), {
        unnamedArgumentList: [argument('future narrator display name; empty resets System')],
    });
    for (const name of ['sys', 'comment', 'send', 'sendas'] as const) add(name, async (args, value) => {
        for (const key of ['name', 'avatar', 'at', 'compact', 'return', 'raw']) {
            if (args[key] !== undefined && typeof args[key] !== 'string') throw Error(`/${name} ${key} must be text, not a closure or array.`);
        }
        const returnType = nativeReturnType(name, args.return, 'none');
        const substitute = api.substitudeMacros;
        if (typeof substitute !== 'function') throw Error(`/${name} requires the native macro API.`);
        const controller = name === 'send' ? new AbortController() : undefined;
        const cancel = () => controller?.abort();
        if (controller) args._abortController.addEventListener('abort', cancel, { once: true });
        const send = async (chat: NativeHelperHost) => {
            const message = await sendNativeSlashMessage(chat, name === 'sys' ? 'narrator' : name === 'send' ? 'user' : name === 'sendas' ? 'assistant' : 'comment', scalar(value), {
                name: args.name as string | undefined, avatar: args.avatar as string | undefined, at: args.at as string | undefined, compact: args.compact as string | undefined,
            }, text => {
                const result: unknown = Reflect.apply(substitute, api, [text]);
                if (typeof result !== 'string') throw Error('Native macro substitution must return text synchronously.');
                return result;
            }, controller?.signal);
            if (!message) return '';
            return returnValue(args, returnType, message, () => message.mes as string);
        };
        try {
            return await withMessageHost(args, send);
        } finally {
            if (controller) args._abortController.removeEventListener('abort', cancel);
        }
    }, {
        aliases: name === 'sys' ? ['nar'] : [], rawQuotes: true,
        namedArgumentList: [named('compact', { typeList: [ARGUMENT_TYPE.BOOLEAN] }), named('at', { typeList: [ARGUMENT_TYPE.NUMBER] }), ...(name !== 'comment' ? [named('name')] : []), ...(name === 'sendas' ? [named('avatar')] : []), named('return', { defaultValue: 'none' }), named('raw', { typeList: [ARGUMENT_TYPE.BOOLEAN], defaultValue: 'true' })],
        unnamedArgumentList: [argument(name === 'sys' ? 'narrator message' : name === 'send' ? 'user message without generation' : name === 'sendas' ? 'character message without generation' : 'hidden comment', { isRequired: true })],
    });
    const findCharacter = (args: Args, name: string, preferCurrent = true, tags?: string[]) =>
        findNativeSlashCharacter({ ...host, assertActive: () => commandActive(args) }, name, preferCurrent, tags);
    const tagHost = (args: Args) => ({ ...host, assertActive: () => commandActive(args) });
    const readTags = (exists: boolean) => (args: Args, value: Value) =>
        readNativeSlashTags(tagHost(args), exists, args.name as string | undefined, () => scalar(value));
    add('tag-list', readTags(false), {
        returns: 'Comma-separated list of all assigned tags',
        namedArgumentList: [named('name', { defaultValue: '{{char}}' })],
    });
    add('tag-exists', readTags(true), {
        returns: 'true/false - Whether the given tag name is assigned to the character',
        namedArgumentList: [named('name', { defaultValue: '{{char}}' })],
        unnamedArgumentList: [argument('tag name', { isRequired: true })],
    });
    for (const action of ['add', 'remove'] as const) add(`tag-${action}`, (args, value) =>
        mutateNativeSlashTag(tagHost(args), action, args.name as string | undefined, scalar(value)), {
        returns: `true/false - Whether the tag assignment was ${action === 'add' ? 'added' : 'removed'}`,
        namedArgumentList: [named('name', { defaultValue: '{{char}}' })],
        unnamedArgumentList: [argument('tag name', { isRequired: true })],
    });
    add('tag-import', async args => {
        const currentHost = tagHost(args), name = args.name as string | undefined, mode = args.mode as string | undefined;
        const preview = await previewNativeTagImport(currentHost, name, mode);
        commandActive(args);
        if (!preview || !preview.candidates.length || preview.mode === 'none') return 'false';
        if (preview.mode !== 'ask') return applyNativeTagImport(currentHost, name, mode, preview.revision, { action: preview.mode, selected: [], remember: false });
        return withDisplay(args, '/tag-import mode=ask', async (display, surface) => {
            const decision = await display.showTagImport(surface, preview);
            commandActive(args);
            return decision ? applyNativeTagImport(currentHost, name, mode, preview.revision, decision) : 'false';
        });
    }, {
        returns: 'true if any tags were imported, false otherwise',
        namedArgumentList: [named('name', { defaultValue: '{{char}}' }), named('mode')],
    });
    add('char-find', async (args, value) => {
        if (args.preferCurrent instanceof SlashCommandClosure || Array.isArray(args.preferCurrent)) throw Error('preferCurrent cannot be a closure or array.');
        if (args.quiet instanceof SlashCommandClosure || Array.isArray(args.quiet)) throw Error('quiet cannot be a closure or array.');
        if (args.tag !== undefined && (!Array.isArray(args.tag) || args.tag.some(tag => typeof tag !== 'string'))) throw Error('tag must be an array of strings.');
        return (await findCharacter(args, scalar(value), !falseBoolean(args.preferCurrent), args.tag as string[] | undefined))?.avatar ?? '';
    }, {
        aliases: ['findchar'],
        namedArgumentList: [named('tag', { acceptsMultiple: true }), named('preferCurrent', { typeList: [ARGUMENT_TYPE.BOOLEAN], defaultValue: 'true' }), named('quiet', { typeList: [ARGUMENT_TYPE.BOOLEAN], defaultValue: 'false' })],
        unnamedArgumentList: [argument('character name or avatar key')],
    });
    add('char-get', async (args) => {
        if (args.char !== undefined && typeof args.char !== 'string') throw Error('char must be text.');
        const selectedId = host.selection().characterId;
        const characterId = args.char ? (await findCharacter(args, args.char))?.id : selectedId;
        if (!characterId) return '';
        const character = await readCharacter(session, characterId);
        active();
        const data = character.data;
        const raw = character.raw;
        const extensions = data.extensions && typeof data.extensions === 'object' ? data.extensions as Record<string, unknown> : {};
        const chat = characterId === selectedId ? host.selection().chatId : data.chat ?? raw.chat;
        const field = args.field;
        const creatorNotes = data.creator_notes ?? raw.creator_notes ?? raw.creatorcomment ?? '';
        if (typeof field === 'string' && field) {
            let value: unknown = data[field] ?? (field === 'creator_notes' ? creatorNotes : field === 'avatar' ? character.avatar : raw[field]);
            if (field === 'chat') value = chat;
            if (field === 'talkativeness') value = extensions.talkativeness ?? data.talkativeness ?? 0.5;
            if (field === 'fav') value = data.fav ?? extensions.fav ?? false;
            if (field === 'tags') {
                value = data.tags ?? raw.tags ?? [];
                if (Array.isArray(value)) value = value.join(', ');
            }
            if (value === undefined) return '';
            return returnValue(args, nativeReturnType('char-get', args.return, 'pipe'), value, item => String(item));
        }
        const result = {
            avatar: character.avatar,
            name: character.name,
            description: data.description ?? raw.description ?? '',
            personality: data.personality ?? raw.personality ?? '',
            scenario: data.scenario ?? raw.scenario ?? '',
            first_mes: data.first_mes ?? raw.first_mes ?? '',
            mes_example: data.mes_example ?? raw.mes_example ?? '',
            creator_notes: creatorNotes,
            system_prompt: data.system_prompt ?? raw.system_prompt ?? '',
            post_history_instructions: data.post_history_instructions ?? raw.post_history_instructions ?? '',
            creator: data.creator ?? raw.creator ?? '',
            character_version: data.character_version ?? raw.character_version ?? '',
            tags: data.tags ?? raw.tags ?? [],
            talkativeness: extensions.talkativeness ?? data.talkativeness ?? 0.5,
            fav: data.fav ?? extensions.fav ?? false,
            chat,
            create_date: data.create_date ?? raw.create_date,
        };
        return returnValue(args, nativeReturnType('char-get', args.return, 'pipe'), result, item => JSON.stringify(item, null, 2));
    }, { aliases: ['char-data'], namedArgumentList: [named('char'), named('field'), named('return')] });
    add('char-create', args => withChatSignal(args, signal => createNativeSlashCharacter({ ...host, assertActive: () => commandActive(args) }, args, signal)), {
        returns: 'the avatar key of the newly created character',
        namedArgumentList: [...Object.keys(NATIVE_SLASH_CHARACTER_FIELDS).map(field => named(field, { isRequired: field === 'name' })),
            named('favorite', { typeList: [ARGUMENT_TYPE.BOOLEAN] }), named('avatar'), named('avatarPromptResize', { typeList: [ARGUMENT_TYPE.BOOLEAN], defaultValue: 'true' }),
            named('talkativeness', { typeList: [ARGUMENT_TYPE.NUMBER] }), named('world'), named('depthPrompt'), named('depthPromptDepth', { typeList: [ARGUMENT_TYPE.NUMBER] }), named('depthPromptRole'),
            named('select', { typeList: [ARGUMENT_TYPE.BOOLEAN], defaultValue: 'true' })],
    });
    add('char-update', args => updateNativeSlashCharacter({ ...host, assertActive: () => commandActive(args) }, args), {
        returns: 'the avatar key of the updated character',
        namedArgumentList: [named('char'), ...Object.keys(NATIVE_SLASH_CHARACTER_FIELDS).map(field => named(field)),
            named('favorite', { typeList: [ARGUMENT_TYPE.BOOLEAN] }), named('avatar'), named('avatarPromptResize', { typeList: [ARGUMENT_TYPE.BOOLEAN], defaultValue: 'true' }),
            named('talkativeness', { typeList: [ARGUMENT_TYPE.NUMBER] }), named('world'), named('depthPrompt'), named('depthPromptDepth', { typeList: [ARGUMENT_TYPE.NUMBER] }), named('depthPromptRole')],
    });
    add('char-duplicate', args => withChatSignal(args, signal => duplicateNativeSlashCharacter({ ...host, assertActive: () => commandActive(args) }, args, signal)), {
        aliases: ['dupe'], returns: 'the avatar key of the duplicated character',
        namedArgumentList: [named('char'), named('select', { typeList: [ARGUMENT_TYPE.BOOLEAN], defaultValue: 'false' })],
    });
    add('char-delete', args => deleteNativeSlashCharacter({ ...host, assertActive: () => commandActive(args) }, args, async (name, deleteChats) => {
        const text = deleteChats
            ? `Are you sure you want to delete "${name}" and all associated chats? This action cannot be undone.`
            : `Are you sure you want to delete "${name}"? This action cannot be undone.`;
        return await withDisplay(args, '/char-delete confirmation', async (display, surface) => {
            const choice = await display.showDialog(surface, text.replace(/[&<>"']/g, character => LIST_TEXT_ENTITIES[character]!), {
                scroll: true, large: false, wide: false, wider: false, transparent: false, okButton: 'Delete', cancelButton: 'Cancel',
            });
            return String(choice === 1);
        }) === 'true';
    }), {
        returns: 'true if the character was deleted, false if not found or confirmation was declined',
        namedArgumentList: [named('char'), named('deleteChats', { typeList: [ARGUMENT_TYPE.BOOLEAN], defaultValue: 'false' }),
            named('silent', { typeList: [ARGUMENT_TYPE.BOOLEAN], defaultValue: 'false' })],
    });
    add('getchatname', () => host.selection().chatId ?? '');
    if (options.nativeComposer !== false) {
        for (const [name, alias, mode] of [['single', 'story', 2], ['bubble', 'bubbles', 1], ['flat', 'default', 0]] as const) {
            add(name, args => {
                saveChatDisplayMode(session, mode, () => commandActive(args));
                return '';
            }, { aliases: [alias] });
        }
    }
    if (host.flushSettings) add('forcesave', async args => {
        commandActive(args);
        if (options.nativeComposer === false) throw new ApiError(422, 'unsupported', '/forcesave execution in an isolated browser realm requires its reviewed source callback.');
        await host.flushSettings!();
        commandActive(args);
        // Native chat mutations commit eagerly; only Helper state saves are queued.
        return withDisplay(args, '/forcesave success notification', async (display, surface) => {
            await display.showToast(surface, 'Chat and settings saved.', 'text', undefined, 'success');
            return '';
        });
    }, { helpString: 'Forces a save of the current chat and settings' });
    add('reroll-pick', (args, value) => String(rerollNativeChatPick({ ...host, assertActive: () => commandActive(args) }, scalar(value))), {
        unnamedArgumentList: [argument('Optional seed value; otherwise increment the current seed', { typeList: [ARGUMENT_TYPE.NUMBER] })],
    });
    const bookEntries = (file: unknown) => {
        if (typeof file !== 'string' || !file) { host.diagnostic('A valid World Info file name is required.'); return; }
        let entries: Array<Record<string, unknown>>;
        let revision: string;
        try {
            const snapshot = getWorldBook(session, file);
            entries = Object.values(snapshot.book.entries);
            revision = snapshot.revision;
        }
        catch (error) {
            if (!(error instanceof ApiError) || error.status !== 404) throw error;
            host.diagnostic('A valid World Info file name is required.');
            return;
        }
        if (!entries.length) { host.diagnostic('World Info file has no entries.'); return; }
        return { entries, revision };
    };
    const newBookName = (supplied: unknown, fallback: string): string => {
        const names = new Set(listWorldBooks(session).books.map(book => book.name));
        if (typeof supplied === 'string') {
            if (names.has(supplied)) throw Error('This World Info file name is already in use.');
            return supplied;
        }
        const base = fallback.replace(/[^a-z0-9 -]/gi, '_').replace(/_{2,}/g, '_').substring(0, 64);
        for (let index = 0; index < 1000; index++) {
            const name = index === 0 ? base : `${base} (${index})`;
            if (!names.has(name)) return name;
        }
        throw Error('No unique World Info file name is available.');
    };
    add('getchatbook', (args) => {
        commandActive(args);
        const current = host.selection();
        if ((!current.characterId && !current.groupId) || !current.chatId) {
            host.diagnostic('Open a chat to get its World Info book.');
            return '';
        }
        const name = readNativeChatWorldbook({ ...host, assertActive: () => commandActive(args) });
        if (name && listWorldBooks(session).books.some(book => book.name === name)) return name;
        if (falseBoolean(args.create)) return '';
        const createdName = newBookName(args.name, `Chat Book ${current.chatId}`);
        return createAndBindBook(args, { scope: 'chat', name: createdName });
    }, {
        aliases: ['getchatlore', 'getchatwi'],
        namedArgumentList: [named('name'), named('create', { typeList: [ARGUMENT_TYPE.BOOLEAN], defaultValue: 'true' })],
    });
    add('getpersonabook', (args) => {
        const catalog = listPersonas(session);
        const persona = catalog.personas.find(item => item.id === catalog.selectedId);
        if (persona?.lorebook) return persona.lorebook;
        if (!trueBoolean(args.create)) return '';
        const settings = readSettings(session.directories);
        const displayName = typeof settings.username === 'string' ? settings.username : persona?.name ?? '';
        const name = newBookName(args.name, `Persona Book ${displayName}`);
        return createAndBindBook(args, { scope: 'persona', name });
    }, {
        aliases: ['getpersonalore', 'getpersonawi'],
        namedArgumentList: [named('name'), named('create', { typeList: [ARGUMENT_TYPE.BOOLEAN], defaultValue: 'false' })],
    });
    add('getcharbook', async (args, value) => {
        const character = await findCharacter(args, scalar(value));
        if (!character) { host.diagnostic('Character not found.'); return ''; }
        const card = await readCharacter(session, character.id);
        commandActive(args);
        const type = String(args.type ?? '').trim().toLowerCase() || 'primary';
        const extensions = card.data.extensions && typeof card.data.extensions === 'object' ? card.data.extensions as Record<string, unknown> : {};
        const books: unknown[] = [];
        // Source type=all pushes the primary slot even when empty, before deciding whether to create.
        if (type === 'all' || type === 'primary' && extensions.world) books.push(extensions.world);
        if (type === 'all' || type === 'additional') {
            const worldInfo = getWorldSettings(session).settings.world_info;
            const rows = Array.isArray(worldInfo?.charLore) ? worldInfo.charLore : [];
            const key = card.avatar.replace(/\.[^/.]+$/, '');
            const row = rows.find((item: unknown) => item && typeof item === 'object' && (item as Record<string, unknown>).name === key) as { extraBooks?: unknown } | undefined;
            if (Array.isArray(row?.extraBooks)) books.push(...new Set(row.extraBooks.filter(Boolean)));
        }
        if (trueBoolean(args.create) && books.length === 0) {
            if (!['primary', 'additional', 'all'].includes(type)) throw Error('World Info type must be primary, additional or all.');
            const name = newBookName(args.name, `Character Book ${card.name}`);
            books.push(await createAndBindBook(args, { scope: 'character', name, characterId: character.id, type: type === 'additional' ? 'additional' : 'primary' }));
            commandActive(args);
        }
        return type === 'primary' ? books[0] ?? '' : JSON.stringify([...new Set(books.filter(Boolean))]);
    }, {
        aliases: ['getcharlore', 'getcharwi'],
        namedArgumentList: [named('type', { defaultValue: 'primary' }), named('name'), named('create', { typeList: [ARGUMENT_TYPE.BOOLEAN], defaultValue: 'false' })],
        unnamedArgumentList: [argument('character name or avatar key', { typeList: [ARGUMENT_TYPE.NUMBER, ARGUMENT_TYPE.STRING] })],
    });
    const bindWorlds = api.rebindGlobalWorldbooks;
    if (typeof bindWorlds === 'function') add('world', async (args, value) => {
        commandActive(args);
        const text = scalar(value).trim().toLowerCase();
        const catalog = listWorldBooks(session).books.map(book => book.name);
        const info = requireObject(getWorldSettings(session).settings.world_info ?? {}, 'World Info bindings');
        const stored = info.globalSelect ?? [];
        if (!Array.isArray(stored) || new Set(stored).size !== stored.length || stored.some(name => !catalog.includes(name))) throw Error('Inspect the saved World Info selection before changing it.');
        const selected = new Set<string>(stored);
        const notify = (message: string) => { if (!trueBoolean(args.silent)) host.diagnostic(message); };
        if (!text) {
            selected.clear();
            notify('Deactivated all worlds');
        } else for (const part of text.split(',')) {
            const matches = catalog.filter(name => name.toLowerCase() === part);
            if (matches.length > 1) throw Error('Ambiguous World Info name.');
            const name = matches[0];
            if (!name) { notify(`No world found named: ${part}`); continue; }
            if (args.state === 'off' || (args.state === 'toggle' && selected.has(name))) {
                notify(selected.delete(name) ? `Deactivated world: ${name}` : `World was not active: ${name}`);
            } else {
                selected.add(name);
                notify(`Activated world: ${name}`);
            }
        }
        const names = catalog.filter(name => selected.has(name));
        if (names.length !== stored.length || names.some((name, index) => name !== stored[index])) {
            commandActive(args);
            await Reflect.apply(bindWorlds, api, [names]);
            commandActive(args);
        }
        await host.emit('worldinfo_settings_updated', [], undefined, () => commandActive(args));
        return '';
    }, {
        namedArgumentList: [named('state', { description: 'set world state', enumList: ['on', 'off', 'toggle'] }), named('silent', { description: 'suppress notifications', typeList: [ARGUMENT_TYPE.BOOLEAN] })],
        unnamedArgumentList: [argument('world name')],
        helpString: 'Select comma-separated global World Info books or clear all selections with an empty value.',
    });
    add('getglobalbooks', () => {
        if (typeof api.getGlobalWorldbookNames !== 'function') throw Error('Native World Info API is required.');
        return JSON.stringify(Reflect.apply(api.getGlobalWorldbookNames, api, []));
    }, { aliases: ['getgloballore', 'getglobalwi'] });
    const changeSelector = async (args: Args, selector: 'api' | 'model' | 'endpoint', target: string,
        apply: (settings: ReturnType<typeof readSettings>) => void) => {
        const revision = options.takeConnectionApproval?.(args._abortController, selector, target);
        if (!revision || options.nativeComposer === false) {
            const command = selector === 'endpoint' ? 'api-url' : selector;
            throw new ApiError(422, 'unsupported', `/${command} requires explicit connection approval for the exact target.`);
        }
        await host.flushSettings?.();
        commandActive(args);
        if (activePreset(session, 'chat-completion').revision !== revision) throw new ApiError(409, 'conflict', 'Active Chat Completion settings changed. Inspect them before approving a switch.');
        const settings = readSettings(session.directories);
        apply(settings);
        commandActive(args);
        writeSettings(session.directories, settings);
        invalidateProviderStatus(session);
    };
    if (options.nativeComposer !== false) {
        add('api-url', async (args, value) => {
            commandActive(args);
            const { main_api, oai_settings: oai } = readSettings(session.directories);
            const current = main_api === 'openai' ? oai.chat_completion_source : undefined;
            const source = args.api || current;
            if (source === 'custom' || source === 'vertexai' || source === 'kobold' || (typeof args.api === 'string' && textSources.has(args.api))
                || (!args.api && (main_api === 'textgenerationwebui' || main_api === 'kobold'))) {
                throw new ApiError(422, 'unsupported', 'Private server URLs and regions are unavailable to Slash commands.');
            }
            if (typeof source !== 'string') return '';
            const choices = endpointOptions.get(source);
            if (!choices) return '';
            const requested = scalar(value);
            const field = `${source}_endpoint`;
            if (!requested) {
                const saved = oai[field] || choices[0];
                if (!choices.includes(saved)) throw Error('Invalid saved endpoint selector.');
                return saved;
            }
            if (!choices.includes(requested)) return '';
            if (!falseBoolean(args.connect)) {
                if (current !== source) return '';
                throw new ApiError(422, 'unsupported', 'Automatic connections are unavailable. Use connect=false for a saved selector change.');
            }
            if (requested === oai[field]) return requested;
            await changeSelector(args, 'endpoint', `${source}:${requested}`, settings => {
                settings.oai_settings[field] = requested;
            });
            return requested;
        }, {
            aliases: ['server'], returns: 'a saved endpoint selector',
            namedArgumentList: [named('api', { enumList: [...endpointOptions.keys()] }),
                named('connect', { typeList: [ARGUMENT_TYPE.BOOLEAN], defaultValue: 'true' }),
                named('quiet', { typeList: [ARGUMENT_TYPE.BOOLEAN], defaultValue: 'false' })],
            unnamedArgumentList: [argument('endpoint selector')],
            helpString: 'Read a fixed Chat Completion endpoint option. Saving requires connect=false and exact native HTTP approval. No URLs or connections.',
        });
    }
    for (const command of ['api', 'model'] as const) {
        add(command, async (args, value) => {
            commandActive(args);
            const requested = scalar(value).trim();
            const current = savedConnectionSelector(readSettings(session.directories), command);
            if (!requested) return current;
            const key = requested.toLowerCase();
            const source = apiAliases.get(key) ?? key;
            if (command === 'api') {
                if (source === (apiAliases.get(current) ?? current)) return requested;
                if (!chatModelField(source) && !textSources.has(source) && !['kobold', 'horde', 'novel', 'openrouter-text'].includes(key)) return '';
            } else if (requested === current) return current;

            await changeSelector(args, command, requested, settings => {
                const oai = settings.oai_settings;
                if (command === 'api') {
                    providerProfile(source);
                    settings.main_api = 'openai';
                    oai.chat_completion_source = source;
                } else {
                    if (settings.main_api !== 'openai' || oai.chat_completion_source === 'azure_openai') throw new ApiError(422, 'unsupported', 'No supported Chat Completion model selector.');
                    const { modelField } = providerProfile(oai.chat_completion_source);
                    oai[modelField] = requested;
                }
            });
            return requested;
        }, {
            returns: command === 'api' ? 'the current API' : 'current model',
            namedArgumentList: [named('quiet', { typeList: [ARGUMENT_TYPE.BOOLEAN], defaultValue: 'false', enumList: ['true', 'false'] })],
            unnamedArgumentList: [argument(command === 'api' ? 'API name' : 'model name')],
            helpString: 'Read a saved selector without contacting the provider. Changing Chat Completion selectors requires an exact, revision-bound native HTTP approval.',
        });
    }
    add('profile-list', args => {
        commandActive(args);
        const settings = readSettings(session.directories);
        const extensionSettings = settings.extension_settings as Record<string, unknown> | undefined;
        if (settings.extension_settings !== undefined && (!extensionSettings || typeof extensionSettings !== 'object' || Array.isArray(extensionSettings))) throw Error('Invalid connection profile settings.');
        const manager = extensionSettings?.connectionManager;
        if (manager !== undefined && (!manager || typeof manager !== 'object' || Array.isArray(manager))) throw Error('Invalid connection profile settings.');
        const profiles = (manager as Record<string, unknown> | undefined)?.profiles;
        if (profiles === undefined) {
            commandActive(args);
            return '[]';
        }
        if (!Array.isArray(profiles) || profiles.length > 512) throw Error('Invalid or oversized connection profile settings.');
        const names = profiles.map(profile => {
            if (!profile || typeof profile !== 'object' || Array.isArray(profile)) throw Error('Invalid connection profile settings.');
            const name = (profile as Record<string, unknown>).name;
            if (typeof name !== 'string' || name.length > 65_536) throw Error('Invalid connection profile name.');
            return name;
        });
        const output = JSON.stringify(names);
        if (Buffer.byteLength(output, 'utf8') > 4_194_304) throw Error('Connection profile names exceed the output limit.');
        commandActive(args);
        return output;
    }, {
        helpString: 'List all connection profile names.',
        returns: 'list of profile names',
    });
    if (options.nativeComposer !== false || publishBrowserChange) {
        for (const set of [false, true]) {
            add(set ? 'wi-set-timed-effect' : 'wi-get-timed-effect', (args, value) => {
                commandActive(args);
                if (!selection.chatId) throw Error('This command can only be used in chat');
                const snapshot = bookEntries(args.file);
                if (!snapshot) return '';
                const { entries, revision } = snapshot;
                const input = scalar(value);
                const id = set ? args.uid : input;
                const raw = entries.find(item => item.uid != null && String(item.uid) === id);
                if (!raw) { host.diagnostic('A valid World Info entry UID is required.'); return ''; }
                const type = args.effect;
                if (type !== 'sticky' && type !== 'cooldown') { host.diagnostic('Choose sticky or cooldown.'); return ''; }
                const duration = Number(raw[type]);
                if (set && (!Number.isSafeInteger(duration) || duration <= 0)) {
                    host.diagnostic('Configure the selected timed effect on the entry first.');
                    return '';
                }
                const binding = prepareNativeChatMetadataBinding({ ...host, assertActive: () => commandActive(args) }, !set);
                const { uid, ...fields } = raw;
                const entry = prepareWorldInfoScanEntry({ uid, world: args.file, ...fields });
                entry.world = args.file;
                const chat = binding.scanningChat();
                const { metadata } = binding;
                const timed = metadata.timedWorldInfo ?? {};
                if (typeof timed !== 'object' || Array.isArray(timed)) throw Error('Invalid World Info timer metadata.');
                const effects = (timed as Record<string, unknown>)[type] ?? {};
                if (typeof effects !== 'object' || Array.isArray(effects)) throw Error('Invalid World Info effect metadata.');
                // The scanner normally sweeps invalid records. A manual edit owns only this key.
                const key = `${args.file}.${uid}`;
                const data = (effects as Record<string, unknown>)[key];
                const scope = { timedWorldInfo: { [type]: { [key]: data } } };
                const manager = new WorldInfoTimedEffects(chat, [entry], false, scope);
                const current = manager.getEffectMetadata(type, entry);
                if (!set) return String(String(args.format).trim().toLowerCase() === 'number' ? (current ? current.end - chat.length : 0) : !!current);
                const state = ['', 't', 'toggle'].includes(input.trim().toLowerCase()) ? !current
                    : trueBoolean(input) ? true : falseBoolean(input) ? false : !!current;
                manager.setTimedEffect(type, entry, state);
                if (state) (effects as Record<string, unknown>)[key] = manager.getEffectMetadata(type, entry);
                else delete (effects as Record<string, unknown>)[key];
                metadata.timedWorldInfo = { ...timed, [type]: effects };
                if (publishBrowserChange) return publishBrowserChange('wi-set-timed-effect', () => {
                    commandActive(args);
                    if (getWorldBook(session, args.file).revision !== revision) throw new ApiError(409, 'conflict', 'World Info changed before timer publication.');
                    binding.commit(metadata);
                }).then(() => '');
                binding.commit(metadata);
                return '';
            }, {
                namedArgumentList: [named('file', { isRequired: true }), ...(set ? [named('uid', { isRequired: true })] : []),
                    named('effect', { isRequired: true, enumList: ['sticky', 'cooldown'] }),
                    ...(set ? [] : [named('format', { defaultValue: ARGUMENT_TYPE.BOOLEAN, enumList: [ARGUMENT_TYPE.BOOLEAN, ARGUMENT_TYPE.NUMBER] })])],
                unnamedArgumentList: [argument(set ? 'new state of the effect' : 'record UID', { isRequired: true })],
                returns: set ? 'an empty string' : 'state of the effect',
                helpString: set ? 'Enable, disable or toggle a configured World Info timer in this chat.' : 'Read a World Info timer as a boolean or remaining message count.',
            });
        }
    }
    add('findentry', (args, value) => {
        const entries = bookEntries(args.file)?.entries;
        if (!entries) return '';
        const field = String(args.field || 'key');
        let query = scalar(value);
        if (typeof (newWorldInfoEntryTemplate as Record<string, unknown>)[field] === 'boolean') {
            if (trueBoolean(query)) query = 'true';
            if (falseBoolean(query)) query = 'false';
        }
        return runNativeSlashEntrySearch({ entries, field, query });
    }, {
        aliases: ['findlore', 'findwi'],
        namedArgumentList: [named('file', { isRequired: true }), named('field', { defaultValue: 'key' })],
        unnamedArgumentList: [argument('field search text', { isRequired: true, acceptsMultiple: true })],
    });
    add('getentryfield', (args, value) => {
        const entries = bookEntries(args.file)?.entries;
        if (!entries) return '';
        const uid = scalar(value);
        const entry = entries.find(entry => String(entry.uid) === uid);
        if (!entry) { host.diagnostic('A valid World Info entry UID is required.'); return ''; }
        const field = String(args.field || 'content');
        const definition = newWorldInfoEntryDefinition as Record<string, { default: unknown }>;
        if (!own(definition, field)) { host.diagnostic('A valid World Info entry field is required.'); return ''; }
        const filter = entry.characterFilter as { names?: unknown; tags?: unknown[]; isExclude?: unknown } | undefined;
        let fieldValue: unknown;
        switch (field) {
            case 'characterFilterNames': fieldValue = filter?.names; break;
            case 'characterFilterTags': {
                if (!filter?.tags) return '';
                const tags = (readSettings(session.directories).tags ?? []) as Array<{ id: unknown; name: unknown }>;
                fieldValue = tags.filter(tag => filter.tags!.includes(tag.id)).map(tag => tag.name);
                break;
            }
            case 'characterFilterExclude': fieldValue = filter?.isExclude; break;
            default: fieldValue = entry[field] ?? definition[field].default;
        }
        if (fieldValue === undefined) return '';
        if (typeof api.substitudeMacros !== 'function') throw Error('Native macro API is required.');
        const expand = (value: unknown) => Reflect.apply(api.substitudeMacros as (text: string) => string, api, [value ? String(value) : '']);
        return Array.isArray(fieldValue) ? JSON.stringify(fieldValue.map(expand)) : expand(String(fieldValue));
    }, {
        aliases: ['getlorefield', 'getwifield'],
        namedArgumentList: [named('file', { isRequired: true }), named('field', { defaultValue: 'content' })],
        unnamedArgumentList: [argument('record UID', { isRequired: true })],
    });
    add('createentry', (args, value) => createNativeSlashWorldbookEntry({ ...host, assertActive: () => commandActive(args) }, args.file, args.key, scalar(value)), {
        aliases: ['createlore', 'createwi'],
        namedArgumentList: [named('file', { isRequired: true }), named('key')],
        unnamedArgumentList: [argument('Entry content')],
    });
    add('setentryfield', (args, value) => setNativeSlashWorldbookEntryField({ ...host, assertActive: () => commandActive(args) }, args.file, args.uid, args.field, scalar(value)), {
        aliases: ['setlorefield', 'setwifield'],
        namedArgumentList: [named('file', { isRequired: true }), named('uid', { isRequired: true }), named('field', { defaultValue: 'content' })],
        unnamedArgumentList: [argument('New field value', { isRequired: true })],
    });
    add('cut', (args, value) => withMessageHost(args, chat => cutNativeSlashMessages(chat, scalar(value), args.toolcalls === undefined || trueBoolean(args.toolcalls))), {
        namedArgumentList: [named('toolcalls', { typeList: [ARGUMENT_TYPE.BOOLEAN], defaultValue: 'true' })],
        unnamedArgumentList: [argument('message index or range', { isRequired: true, acceptsMultiple: true, typeList: [ARGUMENT_TYPE.NUMBER, ARGUMENT_TYPE.RANGE] })],
    });
    add('del', (args, value) => withMessageHost(args, chat => cutNativeSlashMessages(chat, scalar(value), args.toolcalls === undefined || trueBoolean(args.toolcalls), true)), {
        aliases: ['delete', 'delmode'], namedArgumentList: [named('toolcalls', { typeList: [ARGUMENT_TYPE.BOOLEAN], defaultValue: 'true' })],
        unnamedArgumentList: [argument('message count', { typeList: [ARGUMENT_TYPE.NUMBER] })],
    });
    add('messages', (args, value) => {
        const text = scalar(value);
        const current = host.selection();
        if (!host.temporaryChat?.() && ((!current.characterId && !current.groupId) || !current.chatId)) return '';
        return getNativeSlashMessages({ ...host, assertActive: () => commandActive(args) }, text, !falseBoolean(args.names), trueBoolean(args.hidden), args.role);
    }, { aliases: ['message'], namedArgumentList: [named('names', { typeList: [ARGUMENT_TYPE.BOOLEAN], defaultValue: 'off' }), named('hidden', { typeList: [ARGUMENT_TYPE.BOOLEAN], defaultValue: 'on' }), named('role')], unnamedArgumentList: [argument('message index or range', { isRequired: true, typeList: [ARGUMENT_TYPE.NUMBER, ARGUMENT_TYPE.RANGE] })] });
    if (options.nativeComposer !== false || publishBrowserChange) {
        add('persona-get', (args) => {
            const type = nativeReturnType('persona-get', args.return, 'pipe');
            if (options.nativeComposer === false && !['pipe', 'object', 'console', 'none'].includes(type)) throw new ApiError(422, 'unsupported', 'Browser Persona lookup cannot borrow native chat or display output.');
            const value = readSlashPersona(reloadHost(args), args);
            if (value === undefined) return '';
            return returnValue(args, type, value, item =>
                typeof item === 'object' ? JSON.stringify(item, null, args.field ? undefined : 2) : String(item));
        }, { aliases: ['persona-data'], namedArgumentList: [named('persona'), named('field'), named('return', { defaultValue: 'pipe' })] });
    }
    if (options.nativeComposer !== false || host.slashPersonaCatalog) {
        const personaFields = (create: boolean) => [named('name', { isRequired: create }), named('description'), named('title'), named('avatar'),
            named('avatarPromptResize', { typeList: [ARGUMENT_TYPE.BOOLEAN], defaultValue: 'true' }), named('descriptionPosition'),
            named('descriptionDepth', { typeList: [ARGUMENT_TYPE.NUMBER] }), named('descriptionRole'), named('lorebook')];
        add('persona-create', args => saveSlashPersona(reloadHost(args), args, 'create', !falseBoolean(args.select)), {
            namedArgumentList: [...personaFields(true), named('select', { typeList: [ARGUMENT_TYPE.BOOLEAN], defaultValue: 'true' })],
        });
        add('persona-update', args => saveSlashPersona(reloadHost(args), args, 'update', false), {
            namedArgumentList: [named('persona'), ...personaFields(false)],
        });
        add('persona-duplicate', args => saveSlashPersona(reloadHost(args), args, 'duplicate', trueBoolean(args.select)), {
            namedArgumentList: [named('persona'), named('select', { typeList: [ARGUMENT_TYPE.BOOLEAN], defaultValue: 'false' })],
        });
        add('persona-delete', args => deleteSlashPersona(reloadHost(args), args, trueBoolean(args.silent) ? undefined : async (name, id) => {
            if (host.slashPersonaCatalog) return host.slashPersonaCatalog.confirm(name, id);
            return await withDisplay(args, '/persona-delete confirmation', async (display, surface) => {
                const label = `${name} (${id})`.replace(/[&<>"']/g, character => LIST_TEXT_ENTITIES[character]!);
                const choice = await display.showDialog(surface, `<h3>Delete Persona: ${label}</h3><p>Delete this avatar and all linked Persona information?</p>`, {
                    scroll: true, large: false, wide: false, wider: false, transparent: false, okButton: 'Delete', cancelButton: 'Cancel',
                });
                return String(choice === 1);
            }) === 'true';
        }), { namedArgumentList: [named('persona'), named('silent', { typeList: [ARGUMENT_TYPE.BOOLEAN], defaultValue: 'false' })] });
    }
    add('persona-set', async (args, value) => {
        if (host.flushSettings) { await host.flushSettings(); commandActive(args); }
        return executePersonaSet(host.session(), host.selection(), args.mode, scalar(value), {
            assertActive: () => commandActive(args), emit: host.emit, diagnostic: host.diagnostic,
            ...options.personaSet,
        });
    }, { aliases: ['persona', 'name'], namedArgumentList: [named('mode', { defaultValue: 'all' })], unnamedArgumentList: [argument('persona name', { isRequired: true })] });
    add('persona-sync', (args, value) => syncNativeSlashPersonaMessages(reloadHost(args), scalar(value), args.from, args.quiet, async text => {
        return await withDisplay(args, '/persona-sync confirmation', async (display, surface) => {
            const choice = await display.showDialog(surface, `<h3>Are you sure?</h3><p>${text.replace(/[&<>"']/g, character => LIST_TEXT_ENTITIES[character]!)}</p>`, {
                scroll: true, large: false, wide: false, wider: false, transparent: false, okButton: 'OK', cancelButton: 'Cancel',
            });
            return String(choice === 1);
        }) === 'true';
    }), {
        aliases: ['sync'], namedArgumentList: [named('from'), named('quiet', { typeList: [ARGUMENT_TYPE.BOOLEAN], defaultValue: 'true' })],
        unnamedArgumentList: [argument('message index or range', { typeList: [ARGUMENT_TYPE.NUMBER, ARGUMENT_TYPE.RANGE] })],
    });
    add('persona-lock', (args, value) => {
        const input = scalar(value).trim().toLowerCase();
        let state: boolean | 'toggle' | undefined;
        if (input === 'toggle' || input === 't') state = 'toggle';
        else if (trueBoolean(input)) state = true;
        else if (falseBoolean(input)) state = false;
        else if (input) {
            if (options.publishPersonaLock) return '';
            throw Error('/persona-lock requires on, off or toggle.');
        }
        return lockSlashPersona(host, args.type ?? 'chat', state, () => commandActive(args), options.publishPersonaLock);
    }, { aliases: ['lock', 'bind'], namedArgumentList: [named('type')], unnamedArgumentList: [argument('lock state')] });
    const get = (global: boolean, name: unknown, args: Partial<Args> = {}) => {
        const key = String(args.key ?? name);
        let value = read(global)[key];
        if (args.index !== undefined) {
            try {
                value = JSON.parse(String(value));
                const index = Number(args.index);
                value = (value as Record<string, unknown>)[Number.isNaN(index) ? String(args.index) : String(index)];
                if (typeof value === 'object') value = JSON.stringify(value);
            } catch { /* The source retains the value reached before indexed access failed. */ }
        }
        if (typeof value === 'string' && value.trim() === '') return value;
        const numeric = Number(value);
        return Number.isNaN(numeric) ? value || '' : numeric;
    };
    const set = (global: boolean, name: unknown, value: string | number, args: Partial<Args> = {}) => {
        const key = safeKey(name);
        const variables = read(global);
        if (args.index === undefined) variables[key] = value;
        else {
            const index = safeKey(String(args.index));
            try {
                let parsed: unknown = JSON.parse(String(variables[key] ?? 'null'));
                const numeric = Number(index);
                parsed ??= Number.isNaN(numeric) ? {} : [];
                if (parsed === null || typeof parsed !== 'object') throw Error('Indexed variable is not a container.');
                (parsed as Record<string, unknown>)[Number.isNaN(numeric) ? index : String(numeric)] = convert(String(value), typeof args.as === 'string' ? args.as : 'string');
                variables[key] = JSON.stringify(parsed);
            } catch { /* Upstream ignores an indexed write to invalid/non-container JSON. */ }
        }
        write(global, variables);
        return value;
    };
    const increment = (global: boolean, name: unknown, value: string | number) => {
        const current = get(global, name) || 0;
        try {
            const parsed = JSON.parse(String(current));
            if (Array.isArray(parsed)) { parsed.push(value); set(global, name, JSON.stringify(parsed)); return String(parsed); }
        } catch { /* Non-array addition follows number/string coercion below. */ }
        const result = Number.isNaN(Number(value)) || Number.isNaN(Number(current)) ? String(current || '') + value : Number(current) + Number(value);
        if (typeof result === 'number' && Number.isNaN(result)) return '';
        set(global, name, result);
        return String(result);
    };
    const resolve = (value: unknown, scope?: SlashCommandScope): unknown => {
        const key = String(value);
        if (scope?.existsVariable(key)) return scope.getVariable(key);
        if ((host.temporaryChat?.() || ((selection.groupId ?? selection.characterId) && selection.chatId)) && own(read(false), key)) return get(false, key);
        if (own(read(true), key)) return get(true, key);
        return value;
    };
    const withGenerationSignal = async <T>(args: Args, operation: (signal: AbortSignal) => Promise<T>) => {
        // Slash signals expose state on the signal and events on their controller.
        const controller = new AbortController();
        const cancel = () => controller.abort(args._abortController.signal.reason ?? 'Slash execution cancelled.');
        args._abortController.addEventListener('abort', cancel, { once: true });
        try {
            commandActive(args);
            const result = await operation(controller.signal);
            commandActive(args);
            return result;
        } finally {
            args._abortController.removeEventListener('abort', cancel);
        }
    };
    if (options.nativeComposer !== false) add('ask', async (args, value) => {
        const generation = options.sourceGeneration;
        if (!generation) throw new ApiError(422, 'unsupported', '/ask requires an authenticated native generation owner.');
        const type = nativeReturnType('ask', args.return, 'pipe');
        if (args.name !== undefined && typeof args.name !== 'string') throw Error('/ask requires a character name or avatar key.');
        const name = args.name ?? '';
        const message = await withGenerationSignal(args, signal => generation.ask(name, scalar(value), signal));
        return message ? returnValue(args, type, message, () => message.mes) : '';
    }, {
        namedArgumentList: [named('name', { description: 'Character name or avatar key', isRequired: true }),
            named('return', { defaultValue: 'pipe', forceEnum: true, enumList: ['pipe', 'object', 'console', 'none', 'chat-html', 'chat-text', 'popup-html', 'popup-text', 'toast-html', 'toast-text'] })],
        unnamedArgumentList: [argument('prompt')], returns: 'The generated reply, according to return.',
        helpString: 'Ask a character to reply in the current character chat.',
    });
    const generate = async (command: Parameters<NativeSourceGeneration['run']>[0], args: Args, value: Value): Promise<string> => {
        commandActive(args);
        const text = scalar(value);
        // The source callback returns before clearing input or acquiring generation authority.
        if (command === 'genraw' && !text) return '';
        if (options.nativeComposer === false || !options.sourceGeneration) {
            throw new ApiError(422, 'unsupported', `/${command} requires an authorized native source generation adapter; isolated browser execution must use its reviewed source callback.`);
        }
        const namedArgs: Record<string, unknown> = {};
        for (const [name, value] of Object.entries(command === 'autobg' ? {} : args)) {
            if (name.startsWith('_')) continue;
            const resolved = name === 'stop' || name === 'length' || name === 'system' || name === 'prefill' ? resolve(value, args._scope) : value;
            if (resolved !== null && (typeof resolved === 'object' || typeof resolved === 'function')) {
                throw Error(`/${command} named arguments require scalar values, not closures or containers.`);
            }
            namedArgs[name] = resolved;
        }
        const generation = options.sourceGeneration;
        return withGenerationSignal(args, signal => generation.run(command, namedArgs, text, signal));
    };
    const scheduleGeneration = (command: 'trigger' | 'continue' | 'regenerate' | 'impersonate', args: Args, value: Value) => {
        const text = scalar(value);
        if (options.nativeComposer === false || !options.sourceGeneration) throw new ApiError(422, 'unsupported', `/${command} requires an authorized native source generation adapter; isolated browser execution must use its reviewed source callback.`);
        const operation = async () => {
            const deadline = Date.now() + 10_000;
            for (;;) {
                commandActive(args);
                const targetId = selection.groupId ?? selection.characterId;
                if (!targetId || !selection.chatId || !hasActiveChatGeneration(session.handle, targetId, selection.chatId, selection.groupId ? 'group' : 'character')) break;
                if (Date.now() >= deadline) return withDisplay(args, `/${command}`, async (display, surface) => {
                    await display.showToast(surface, `Cannot run /${command} command while the reply is being generated.`, 'text', undefined, 'warning');
                    if (command === 'continue') throw new ApiError(409, 'conflict', 'Native /continue timed out waiting for generation unlock.');
                    return '';
                });
                await new Promise<void>(resolve => {
                    const finish = () => { clearTimeout(timer); args._abortController.removeEventListener('abort', finish); resolve(); };
                    const timer = setTimeout(finish, Math.min(100, Math.max(1, deadline - Date.now())));
                    args._abortController.addEventListener('abort', finish, { once: true });
                    if (args._abortController.signal.aborted) finish();
                });
            }
            commandActive(args);
            await generate(command, args, text);
            return '';
        };
        const shouldAwait = typeof args.await === 'string' && trueBoolean(args.await);
        if (args._defer) {
            const pending = args._defer(operation);
            return shouldAwait ? pending : '';
        }
        if (!shouldAwait) throw Error(`Non-awaited /${command} requires an owned background execution.`);
        if (command === 'impersonate') return delay(1).then(operation);
        return operation();
    };
    add('trigger', (args, value) => scheduleGeneration('trigger', args, value), {
        namedArgumentList: [named('await', { typeList: [ARGUMENT_TYPE.BOOLEAN], defaultValue: 'false' })],
        unnamedArgumentList: [argument('group member index, avatar or name')],
    });
    add('continue', (args, value) => scheduleGeneration('continue', args, value), {
        aliases: ['cont'],
        namedArgumentList: [named('await', { typeList: [ARGUMENT_TYPE.BOOLEAN], defaultValue: 'false' })],
        unnamedArgumentList: [argument('optional continuation prompt')],
    });
    add('regenerate', args => scheduleGeneration('regenerate', args, ''), {
        aliases: ['regen'],
        namedArgumentList: [named('await', { typeList: [ARGUMENT_TYPE.BOOLEAN], defaultValue: 'false' })],
    });
    add('impersonate', (args, value) => scheduleGeneration('impersonate', args, value), {
        aliases: ['imp'],
        namedArgumentList: [named('await', { typeList: [ARGUMENT_TYPE.BOOLEAN], defaultValue: 'false' })],
        unnamedArgumentList: [argument('prompt')],
        helpString: '<div>Calls an impersonation response, with an optional additional prompt.</div><div>If <code>await=true</code> is passed, waits for the impersonation to end before continuing.</div>',
    });
    add('sysgen', async (args, value) => {
        const text = scalar(value);
        const returnType = nativeReturnType('sysgen', args.return, 'none');
        for (const key of ['name', 'at', 'compact']) {
            if (args[key] !== undefined && typeof args[key] !== 'string') throw Error(`/sysgen ${key} must be text, not a closure or array.`);
        }
        const substitute = api.substitudeMacros;
        if (typeof substitute !== 'function') throw Error('/sysgen requires the native macro API.');
        return withDisplay(args, '/sysgen', async (display, surface, owner) => {
            // Narrator metadata and unknown named arguments never alter quiet generation.
            const sourceArgs = Object.fromEntries(Object.entries(args).filter(([key]) => key.startsWith('_') || key === 'trim')) as Args;
            const generated = await generate('sysgen', sourceArgs, text);
            commandActive(args);
            if (!text) return '';
            const beforeSave = display.getSurface();
            if (!beforeSave.connected || beforeSave.handle.surfaceId !== surface.surfaceId) throw new ApiError(409, 'conflict', 'The system-message composer was disconnected or replaced. No narrator message was saved.');
            const message = await sendNativeSlashMessage(messageHost(args, owner, surface.surfaceId), 'narrator', generated, {
                name: args.name as string | undefined, at: args.at as string | undefined, compact: args.compact as string | undefined,
            }, text => {
                const result: unknown = Reflect.apply(substitute, api, [text]);
                if (typeof result !== 'string') throw Error('Native macro substitution must return text synchronously.');
                return result;
            });
            if (!message) return '';
            return returnValue(args, returnType, message, () => message.mes as string);
        });
    }, {
        namedArgumentList: [named('trim', { typeList: [ARGUMENT_TYPE.BOOLEAN], defaultValue: 'false', enumProvider: () => ['true', 'false'] }),
            named('compact', { typeList: [ARGUMENT_TYPE.BOOLEAN], defaultValue: 'false', enumProvider: () => ['true', 'false'] }),
            named('at', { typeList: [ARGUMENT_TYPE.NUMBER] }), named('name'), named('return', { defaultValue: 'none' })],
        unnamedArgumentList: [argument('prompt', { isRequired: true })],
        helpString: 'Generates a system message using a specified prompt.',
    });
    add('gen', (args, value) => generate('gen', args, value), {
        returns: 'generated text',
        namedArgumentList: [
            named('trim', { description: 'Trim the output by the last sentence boundary', typeList: [ARGUMENT_TYPE.BOOLEAN], defaultValue: 'false', enumProvider: () => ['true', 'false'] }),
            named('lock', { description: 'lock user input during generation', typeList: [ARGUMENT_TYPE.BOOLEAN], enumList: ['on', 'off'] }),
            named('name', { description: 'in-prompt character name for instruct mode (or unique character identifier (avatar key), which will be used as name)', defaultValue: 'System', enumProvider: () => { active(); return [...listCharactersSync(session).map(character => character.name), 'System']; } }),
            named('length', { description: 'API response length in tokens', typeList: [ARGUMENT_TYPE.NUMBER] }),
            named('as', { description: 'role of the output prompt', enumList: ['system', 'char'] }),
        ],
        unnamedArgumentList: [argument('prompt', { isRequired: true })],
        helpString: '<div>Generates text using the provided prompt and passes it to the next command through the pipe, optionally locking user input while generating and allowing to configure the in-prompt name for instruct mode (default = "System").</div><div>"as" argument controls the role of the output prompt: system (default) or char. If "length" argument is provided as a number in tokens, allows to temporarily override an API response length.</div>',
    });
    add('genraw', (args, value) => generate('genraw', args, value), {
        returns: 'generated text',
        namedArgumentList: [
            named('lock', { description: 'lock user input during generation', typeList: [ARGUMENT_TYPE.BOOLEAN], defaultValue: 'off', enumList: ['on', 'off'] }),
            named('instruct', { description: 'use instruct mode', typeList: [ARGUMENT_TYPE.BOOLEAN], defaultValue: 'on', enumList: ['on', 'off'] }),
            named('stop', { description: 'one-time custom stop strings', typeList: [ARGUMENT_TYPE.LIST], defaultValue: '[]' }),
            named('as', { description: 'role of the output prompt', defaultValue: 'system', enumList: ['system', 'char'] }),
            named('system', { description: 'system prompt at the start', typeList: [ARGUMENT_TYPE.STRING, ARGUMENT_TYPE.VARIABLE_NAME] }),
            named('prefill', { description: 'prefill prompt at the end', typeList: [ARGUMENT_TYPE.STRING, ARGUMENT_TYPE.VARIABLE_NAME] }),
            named('length', { description: 'API response length in tokens', typeList: [ARGUMENT_TYPE.NUMBER, ARGUMENT_TYPE.VARIABLE_NAME] }),
            named('trim', { description: 'trim {{user}} and {{char}} prefixes from the output', typeList: [ARGUMENT_TYPE.BOOLEAN], defaultValue: 'on', enumList: ['on', 'off'] }),
        ],
        unnamedArgumentList: [argument('prompt', { isRequired: true })],
        helpString: '<div>Generates text using the provided prompt and passes it to the next command through the pipe, optionally locking user input while generating. Does not include chat history or character card.</div><div>Use instruct=off to skip instruct formatting, e.g. <pre><code>/genraw instruct=off Why is the sky blue?</code></pre></div><div>Use stop=... with a JSON-serialized array to add one-time custom stop strings, e.g. <pre><code>/genraw stop=["\\n"] Say hi</code></pre></div><div>"as" argument controls the role of the output prompt: system (default) or char. "system" argument adds an (optional) system prompt at the start.</div><div>If "length" argument is provided as a number in tokens, allows to temporarily override an API response length.</div>',
    });
    const condition = (args: Args): boolean => {
        const operand = (value: unknown): unknown => {
            if (value === undefined || value === '') return value;
            if (value instanceof SlashCommandClosure) throw Error('A boolean operand cannot be a closure.');
            if (typeof value === 'string' && value.trim() && !Number.isNaN(Number(value))) return Number(value);
            return resolve(String(value), args._scope) ?? '';
        };
        const a = operand(args.a ?? args.left ?? args.first ?? args.x);
        const b = operand(args.b ?? args.right ?? args.second ?? args.y);
        const rule = args.rule;
        if (a === undefined) throw Error('Left operand is not provided');
        if (b === undefined) {
            if (rule !== undefined && rule !== 'not') throw Error("A truthy check only accepts no rule or rule=not.");
            const truth = trueBoolean(a) ? true : falseBoolean(a) ? false : Boolean(a);
            return rule === 'not' ? !truth : truth;
        }
        const comparison = typeof rule === 'string' ? rule : 'eq';
        if (typeof a === 'number' && typeof b === 'number') {
            switch (comparison) {
                case 'gt': return a > b; case 'gte': return a >= b;
                case 'lt': return a < b; case 'lte': return a <= b;
                case 'eq': return a === b; case 'neq': return a !== b;
                case 'in': case 'nin': break;
                default: throw Error(`Unknown numeric boolean comparison rule: ${comparison}`);
            }
        }
        const left = (typeof a === 'string' ? a : JSON.stringify(a)).toLowerCase();
        const right = (typeof b === 'string' ? b : JSON.stringify(b)).toLowerCase();
        switch (comparison) {
            case 'in': return left.includes(right); case 'nin': return !left.includes(right);
            case 'eq': return left === right; case 'neq': return left !== right;
            default: throw Error(`Unknown string boolean comparison rule: ${comparison}`);
        }
    };
    const body = (value: Value): string | SlashCommandClosure => {
        if (!Array.isArray(value)) return value;
        return value[0] instanceof SlashCommandClosure ? value[0] : value.join(' ');
    };
    const commandValue = (value: unknown): string | SlashCommandClosure => {
        if (typeof value === 'string' || value instanceof SlashCommandClosure) return value;
        throw Error('Expected slash command text or closure.');
    };
    const execute = async (args: Args, command: string | SlashCommandClosure, loop = false) => {
        active();
        let result;
        if (command instanceof SlashCommandClosure) {
            if (loop) command.breakController = new SlashCommandBreakController();
            command.abortController = args._abortController;
            result = await command.execute();
        } else {
            if (command.startsWith('"') && command.endsWith('"')) command = command.slice(1, -1);
            result = await args._executeSubcommand(command, args._scope);
        }
        active();
        if (result.isError) throw Error(result.errorMessage);
        return result;
    };
    const displayHandler = (closure: unknown, key: string) => {
        if (!closure) return undefined;
        if (!(closure instanceof SlashCommandClosure)) throw Error(`${key} must be a closure.`);
        return async () => {
            active();
            const local = closure.getCopy();
            local.onProgress = undefined;
            local.debugController = undefined;
            local.breakController = undefined;
            local.abortController = new SlashCommandAbortController();
            const release = host.own?.(() => local.abortController.abort('Display callback owner stopped.'));
            try {
                const result = await local.executeFresh();
                if (result.isError) throw Error(result.errorMessage);
            } finally { if (typeof release === 'function') release(); }
        };
    };
    const loader = options.loader;
    if (loader && options.nativeComposer !== false) {
        for (const wrap of [false, true]) {
            add(wrap ? 'loader-wrap' : 'loader-show', async (args, value) => {
                if (wrap && !(value instanceof SlashCommandClosure)) throw Error('The unnamed loader argument must be a closure.');
                commandActive(args);
                const handle = loader.show({
                    slug: typeof args.slug === 'string' ? args.slug : wrap ? 'slash-wrap' : 'slash-show',
                    blocking: !falseBoolean(args.blocking), toastMode: String(args.toast), title: String(args.title ?? ''),
                    message: String(args.message ?? 'Generating...'), stopTooltip: String(args.stopTooltip ?? 'Stop'),
                    onStop: displayHandler(args.onStop, 'onStop'), onHide: wrap ? undefined : displayHandler(args.onHide, 'onHide'),
                });
                const cancel = () => handle.retire();
                args._abortController.addEventListener('abort', cancel, { once: true });
                try {
                    await handle.ready;
                    commandActive(args);
                    if (value instanceof SlashCommandClosure && wrap) return (await execute(args, value.getCopy())).pipe ?? '';
                    return handle.id;
                } finally {
                    args._abortController.removeEventListener('abort', cancel);
                    if (wrap) await handle.hide();
                }
            }, {
                helpString: wrap ? 'Show an action loader while a closure runs, returning its pipe.' : 'Show an action loader and return its handle ID.',
                namedArgumentList: [named('blocking', { typeList: [ARGUMENT_TYPE.BOOLEAN], defaultValue: 'true' }), named('toast', { defaultValue: 'stoppable' }),
                    named('message'), named('title'), named('stopTooltip'), named('slug'), named('onStop', { typeList: [ARGUMENT_TYPE.CLOSURE] }),
                    ...wrap ? [] : [named('onHide', { typeList: [ARGUMENT_TYPE.CLOSURE] })]],
                unnamedArgumentList: wrap ? [argument('closure to execute', { typeList: [ARGUMENT_TYPE.CLOSURE], isRequired: true })] : [],
            });
        }
        add('loader-hide', async args => {
            if (!args.handle) return String(await loader.hide());
            const handle = loader.get(String(args.handle));
            return String(!!handle && await loader.hide(handle));
        }, { namedArgumentList: [named('handle')], helpString: 'Hide a loader or all active loaders owned by this script.' });
        add('loader-stop', async args => {
            if (!args.handle) return withDisplay(args, 'Loader stop', async (display, surface) => {
                await display.showToast(surface, 'No handle provided. You must specify which loader to stop.', 'text', '', 'warning');
                return 'false';
            });
            const handle = loader.get(String(args.handle));
            if (!handle) return 'false';
            await handle.stop();
            return 'true';
        }, { namedArgumentList: [named('handle', { isRequired: true })], helpString: 'Trigger the stop action on one active loader.' });
    }
    const variableArgs = [named('key'), named('index'), named('as')];
    for (const global of [false, true]) {
        const suffix = global ? 'globalvar' : 'var';
        add(`set${suffix}`, (args, value) => String(set(global, args.key || args.name, scalar(value), args)), { namedArgumentList: variableArgs, aliases: global ? [] : ['setchatvar'] });
        add(`get${suffix}`, (args, value) => String(get(global, scalar(value), args)), { namedArgumentList: variableArgs.slice(0, 2), aliases: global ? [] : ['getchatvar'] });
        add(`add${suffix}`, (args, value) => increment(global, args.key || args.name, scalar(value)), { namedArgumentList: [named('key')], aliases: global ? [] : ['addchatvar'] });
        add(`inc${suffix}`, (_args, value) => increment(global, scalar(value), 1), { aliases: global ? [] : ['incchatvar'] });
        add(`dec${suffix}`, (_args, value) => increment(global, scalar(value), -1), { aliases: global ? [] : ['decchatvar'] });
        add(`flush${suffix}`, async (args, value) => {
            const key = safeKey(value instanceof SlashCommandClosure ? String((await execute(args, value)).pipe ?? '') : scalar(value));
            const variables = read(global); delete variables[key]; write(global, variables); return '';
        }, { aliases: global ? [] : ['flushchatvar'] });
    }
    for (const declaration of [true, false]) {
        add(declaration ? 'let' : 'var', (args, value) => {
            const values = Array.isArray(value) ? [...value] : [value];
            const key = safeKey(args.key ?? values.shift());
            const hasValue = args.key !== undefined ? args._hasUnnamedArgument : values.length > 0;
            const next = typeof values[0] === 'string' ? values.join(' ') : values[0];
            if (declaration) { args._scope.letVariable(key, hasValue ? next : undefined); return hasValue ? next : ''; }
            const index = typeof args.index === 'string' || typeof args.index === 'number' ? args.index : null;
            if (!hasValue) return args._scope.getVariable(key, index);
            const type = typeof args.as === 'string' ? args.as : 'string';
            args._scope.setVariable(key, next, index, type);
            return next;
        }, { namedArgumentList: declaration ? [named('key')] : variableArgs, splitUnnamedArgument: true, splitUnnamedArgumentCount: 1, unnamedArgumentList: [argument('variable name'), argument('value', { typeList: [ARGUMENT_TYPE.STRING, ARGUMENT_TYPE.CLOSURE] })] });
    }
    const withComposer = (args: Args, operation: (composer: ComposerInput) => Promise<string>) => withDisplay(args, 'Composer', (display, surface) => operation({
        readInput: () => display.readInput(surface),
        writeInput: (text, focus) => display.writeInput(surface, text, focus),
        sendInput: async text => { await display.sendInput(surface, text); },
    }));
    add('setinput', (args, value) => withComposer(args, async composer => {
        const text = scalar(value);
        await composer.writeInput(text);
        commandActive(args);
        return text;
    }), { unnamedArgumentList: [argument('input text', { isRequired: true })] });
    const executeQuickReply = createNativeQuickReplyExecutor();
    const invokeQuickReply = (args: Args, reply: Parameters<typeof executeQuickReply>[0], named: boolean): Promise<string> => executeQuickReply(reply, named ? 'named' : 'indexed', {
        assertActive: () => commandActive(args),
        executeScript: async (input, withNamedArguments, source) => {
            const closure = args._parseClosure(input);
            closure.source = source;
            closure.scope.parent = undefined;
            if (withNamedArguments) {
                for (const key in args) {
                    if (key.startsWith('_') || key === 'isAutoExecute') continue;
                    const value = args[key];
                    closure.scope.setMacro(`arg::${key}`, value instanceof SlashCommandClosure ? value : String(value));
                }
                closure.scope.setMacro('arg::*', '');
            }
            return (await execute(args, closure, true)).pipe!;
        },
        substitute: input => {
            if (typeof api.substitudeMacros !== 'function') throw Error('Quick Reply composer execution requires the native macro API.');
            return Reflect.apply(api.substitudeMacros as (text: string) => string, api, [input]);
        },
        withChatInput: options.withQuickReplyChatInput,
        withComposer: operation => options.withQuickReplyComposer ? options.withQuickReplyComposer(operation) : withComposer(args, operation),
    });
    add('qr', async (args, value) => {
        commandActive(args);
        const index = Number(scalar(value));
        const reply = await resolveNativeQuickReplyByIndex({ ...host, assertActive: () => commandActive(args) }, index);
        commandActive(args);
        if (!reply) { host.diagnostic(`No quick reply at index "${index}"`); return ''; }
        // onExecute() bypasses QuickReply.execute(): no argument macros or caller scope.
        return invokeQuickReply(args, reply, false);
    }, { unnamedArgumentList: [argument('Quick Reply index', { typeList: [ARGUMENT_TYPE.NUMBER], isRequired: true })] });
    add('qrset', (args, _value) => {
        commandActive(args);
        host.diagnostic('The command /qrset has been deprecated. Use /qr-set, /qr-set-on, and /qr-set-off instead.');
        return '';
    });
    const quickReplyName = [argument('QR set name', { isRequired: true })];
    const quickReplyVisibility = [named('visible', { typeList: [ARGUMENT_TYPE.BOOLEAN], defaultValue: 'true' })];
    for (const chat of [false, true]) {
        const base = chat ? 'qr-chat-set' : 'qr-set';
        for (const action of ['toggle', 'on', 'off'] as const) {
            add(action === 'toggle' ? base : `${base}-${action}`, async (args, value) => {
                commandActive(args);
                const name = scalar(value), edit = { action, name, isVisible: trueBoolean(args.visible ?? 'true') };
                const mutationHost = { ...host, assertActive: () => commandActive(args) };
                const found = await (chat ? updateNativeQuickReplyChatSet : updateNativeQuickReplyGlobalSet)(mutationHost, edit);
                commandActive(args);
                if (!found) host.diagnostic(`No Quick Reply set with name "${name}" found.`);
                return '';
            }, { unnamedArgumentList: quickReplyName, namedArgumentList: action === 'off' ? [] : quickReplyVisibility });
        }
    }
    for (const action of ['create', 'update', 'delete'] as const) {
        add(`qr-set-${action}`, async (args, value) => {
            commandActive(args);
            const name = action === 'delete' ? scalar(value) : String(args.name ?? scalar(value));
            const diagnostic = await editNativeQuickReplySet({ ...host, assertActive: () => commandActive(args) }, {
                action, name, disableSend: trueBoolean(args.nosend), placeBeforeInput: trueBoolean(args.before), injectInput: trueBoolean(args.inject),
            });
            commandActive(args);
            if (diagnostic !== undefined) host.diagnostic(diagnostic);
            return '';
        }, { aliases: [action === 'create' ? 'qr-presetadd' : action === 'update' ? 'qr-presetupdate' : 'qr-presetdelete'],
        namedArgumentList: action === 'delete' ? [] : [named('name'), ...['nosend', 'before', 'inject'].map(name => named(name, { typeList: [ARGUMENT_TYPE.BOOLEAN] }))],
        unnamedArgumentList: quickReplyName });
    }
    add('qr-set-list', async (args, value) => {
        commandActive(args);
        const names = await listNativeQuickReplySets(host, scalar(value));
        commandActive(args);
        return JSON.stringify(names);
    }, { returns: 'list of QR sets', unnamedArgumentList: [argument('set type', { defaultValue: 'all', enumList: ['all', 'global', 'chat'] })] });
    add('qr-list', async (args, value) => {
        commandActive(args);
        const name = scalar(value), labels = await listNativeQuickReplies(host, name);
        commandActive(args);
        if (!labels) { host.diagnostic(`No Quick Reply set with name "${name}" found.`); return ''; }
        return JSON.stringify(labels);
    }, { returns: 'list of QRs', unnamedArgumentList: [argument('QR set name', { isRequired: true })] });
    add('qr-get', async args => {
        commandActive(args);
        if (!args.id && !args.label) { host.diagnostic('Please provide a valid id or label.'); return ''; }
        const target = args.id !== undefined ? Number(args.id) : String(args.label ?? '');
        const properties = await readNativeQuickReplyProperties(host, String(args.set ?? ''), target);
        commandActive(args);
        return properties === undefined ? '' : JSON.stringify(properties);
    }, { returns: "a dictionary with all the QR's properties", namedArgumentList: [
        named('set', { isRequired: true }), named('label'), named('id', { typeList: [ARGUMENT_TYPE.NUMBER] }),
    ] });
    const quickReplyFlags = {
        hidden: 'isHidden', startup: 'executeOnStartup', user: 'executeOnUser', bot: 'executeOnAi',
        load: 'executeOnChatChange', new: 'executeOnNewChat', group: 'executeOnGroupMemberDraft', generation: 'executeBeforeGeneration',
    } as const;
    const quickReplyEditArguments = [
        named('set', { isRequired: true }), named('label'), named('icon'), named('showlabel', { typeList: [ARGUMENT_TYPE.BOOLEAN] }),
        ...Object.keys(quickReplyFlags).map(name => named(name, { typeList: [ARGUMENT_TYPE.BOOLEAN], defaultValue: 'false' })),
        named('title'), named('automationId'),
    ];
    for (const action of ['create', 'update', 'delete'] as const) {
        add(`qr-${action}`, async (args, value) => {
            commandActive(args);
            const body = scalar(value), setName = String(args.set ?? '');
            const target = args.id !== undefined ? Number(args.id) : String(args.label ?? (action === 'delete' ? body : ''));
            const properties: Record<string, string | boolean | undefined> = {};
            if (action !== 'delete') {
                for (const name of ['icon', 'title'] as const) if (args[name] !== undefined) properties[name] = String(args[name]);
                if (args.showlabel !== undefined) properties.showLabel = trueBoolean(args.showlabel);
                for (const [name, property] of Object.entries(quickReplyFlags)) properties[property] = trueBoolean(args[name] ?? 'false');
                properties.automationId = String(args.automationId ?? '');
                if (action === 'create') { properties.label = String(args.label ?? ''); properties.message = body; }
                else {
                    if (args.newlabel !== undefined) properties.newLabel = String(args.newlabel);
                    if (body.trim().length) properties.message = body;
                }
            }
            const diagnostic = await editNativeQuickReply({ ...host, assertActive: () => commandActive(args) }, { action, setName, target, properties });
            commandActive(args);
            if (diagnostic !== undefined) host.diagnostic(diagnostic);
            return '';
        }, { namedArgumentList: action === 'delete'
            ? [named('set', { isRequired: true }), named('label'), named('id', { typeList: [ARGUMENT_TYPE.NUMBER] })]
            : action === 'create' ? quickReplyEditArguments : [named('newlabel'), named('id', { typeList: [ARGUMENT_TYPE.NUMBER] }), ...quickReplyEditArguments],
        unnamedArgumentList: [argument(action === 'delete' ? 'label' : 'command', { isRequired: action === 'create' })] });
    }
    for (const action of ['add', 'delete', 'clear'] as const) {
        add(action === 'add' ? 'qr-contextadd' : action === 'delete' ? 'qr-contextdel' : 'qr-contextclear', async (args, value) => {
            commandActive(args);
            const body = scalar(value), setName = String(args.set ?? '');
            const target = args.id !== undefined ? Number(args.id)
                : args.label !== undefined ? String(args.label) : action === 'clear' ? body : undefined;
            const diagnostic = await editNativeQuickReply({ ...host, assertActive: () => commandActive(args) }, {
                action: `context-${action}`, setName, target, contextSetName: body, isChained: trueBoolean(args.chain ?? 'false'),
            });
            commandActive(args);
            if (diagnostic !== undefined) host.diagnostic(diagnostic);
            return '';
        }, { namedArgumentList: [named('set', { isRequired: true }), named('label'), named('id', { typeList: [ARGUMENT_TYPE.NUMBER] }),
            ...(action === 'add' ? [named('chain', { typeList: [ARGUMENT_TYPE.BOOLEAN], defaultValue: 'false' })] : [])],
        unnamedArgumentList: [argument(action === 'clear' ? 'Quick Reply label' : 'context set name', { isRequired: action !== 'clear' })] });
    }
    add('qr-arg', (args, value) => {
        const values = Array.isArray(value) ? value : [value];
        if (values.length < 2 || typeof values[0] !== 'string' || !values[0]) throw Error('/qr-arg requires an argument name and fallback value.');
        const key = values[0];
        args._scope.setMacro(`arg::${key}`, values[1], key.includes('*'));
        return '';
    }, { splitUnnamedArgument: true, splitUnnamedArgumentCount: 2, unnamedArgumentList: [
        argument('argument name', { isRequired: true }),
        argument('fallback value', { isRequired: true, typeList: [ARGUMENT_TYPE.STRING, ARGUMENT_TYPE.NUMBER, ARGUMENT_TYPE.BOOLEAN, ARGUMENT_TYPE.LIST, ARGUMENT_TYPE.DICTIONARY] }),
    ] });
    add('import', async (args, value) => {
        if (typeof args.from !== 'string' || !args.from) throw Error('/import requires from= to be set.');
        const names = Array.isArray(value) ? value : [value];
        if (!names.length || names.some(name => typeof name !== 'string' || !name)) throw Error('/import requires closure names.');
        commandActive(args);
        const reply = await resolveNativeQuickReply(host, args.from, 'import');
        commandActive(args);
        // Parsing shares the caller's limits but executes no library commands or macros.
        const library = args._parseClosure(reply.message);
        library.scope.parent = undefined;
        const candidates = new Map<string, SlashCommandClosure>();
        for (const executor of library.executorList) {
            if (executor.command.name !== 'let' && executor.command.name !== 'var') continue;
            const namedKey = executor.namedArgumentList.find(argument => argument.name === 'key');
            const key = namedKey?.value ?? executor.unnamedArgumentList[0]?.value;
            const closure = executor.unnamedArgumentList[namedKey ? 0 : 1]?.value;
            if (typeof key === 'string' && closure instanceof SlashCommandClosure && !candidates.has(key)) candidates.set(key, closure);
        }
        for (let index = 0; index < names.length; index++) {
            const source = names[index] as string;
            let destination = source;
            if (index + 2 < names.length && names[index + 1] === 'as') {
                destination = names[index + 2] as string;
                index += 2;
            }
            const closure = candidates.get(source);
            if (!closure) throw Error(`No scoped closure named "${source}" found in "${args.from}"`);
            safeKey(destination);
            if (args._scope.existsVariableInScope(destination)) args._scope.setVariable(destination, closure);
            else args._scope.letVariable(destination, closure);
        }
        return '';
    }, { namedArgumentList: [named('from', { isRequired: true })], splitUnnamedArgument: true,
        unnamedArgumentList: [argument('closure names, optionally renamed with as', { isRequired: true, acceptsMultiple: true })] });
    add('run', async (args, value) => {
        const name = body(value);
        if (!name) throw Error('No name provided for /run command');
        if (name instanceof SlashCommandClosure) return (await execute(args, name, true)).pipe;
        if (!args._scope.existsVariable(name)) {
            commandActive(args);
            const quickReply = await resolveNativeQuickReply(host, name.trim());
            commandActive(args);
            if (!quickReply.message) return '';
            return invokeQuickReply(args, quickReply, true);
        }
        const closure = args._scope.getVariable(name);
        if (!(closure instanceof SlashCommandClosure)) throw Error(`"${name}" is not callable.`);
        closure.scope.parent = args._scope;
        closure.providedArgumentList.length = 0;
        for (const argument of closure.argumentList) {
            const supplied = args[argument.name];
            for (const value of Array.isArray(supplied) ? supplied : [supplied]) {
                if (typeof value === 'string' || value instanceof SlashCommandClosure) closure.providedArgumentList.push({ name: argument.name, value });
            }
        }
        return (await execute(args, closure, true)).pipe;
    }, { aliases: ['call', 'exec'], namedArgumentList: [named('args', { acceptsMultiple: true })] });
    const comparisonArgs = ['left', 'right', 'a', 'b', 'first', 'second', 'x', 'y', 'rule'].map(name => named(name));
    add('if', async (args, value) => {
        const command: unknown = condition(args) ? body(value) : args.else;
        if (typeof command !== 'string' && !(command instanceof SlashCommandClosure)) return '';
        return (await execute(args, commandValue(command))).pipe;
    }, { namedArgumentList: [...comparisonArgs, named('else', { typeList: [ARGUMENT_TYPE.STRING, ARGUMENT_TYPE.CLOSURE] })], splitUnnamedArgument: true,
        unnamedArgumentList: [argument('command to execute if true', { typeList: [ARGUMENT_TYPE.CLOSURE, ARGUMENT_TYPE.SUBCOMMAND], isRequired: true })] });
    for (const times of [false, true]) {
        add(times ? 'times' : 'while', async (args, value) => {
            if (args.guard instanceof SlashCommandClosure) throw Error('guard cannot be a closure.');
            const parts = Array.isArray(value) ? [...value] : scalar(value).split(' ');
            const count = times ? Number(parts.shift()) : Infinity;
            const limit = falseBoolean(args.guard) ? Number.MAX_SAFE_INTEGER : 100;
            const command = times ? body(parts) : body(value);
            let result;
            for (let i = 0; i < Math.min(count, limit); i++) {
                active();
                if (args._abortController.signal.aborted || (!times && !condition(args)) || !command) break;
                if (times && command instanceof SlashCommandClosure) command.scope.setMacro('timesIndex', String(i));
                result = await execute(args, times && typeof command === 'string' ? command.replace(/\{\{timesIndex\}\}/g, String(i)) : command, true);
                if (result.isAborted || result.isBreak) break;
                // Yield to abort/ownership events even for pure, immediately-resolving loop bodies.
                if ((i & 31) === 31) { await new Promise<void>(resolve => setTimeout(resolve, 0)); active(); }
            }
            return result?.pipe ?? '';
        }, { namedArgumentList: times ? [named('guard')] : [...comparisonArgs, named('guard')], splitUnnamedArgument: true,
            unnamedArgumentList: [
                ...(times ? [argument('repeats', { typeList: [ARGUMENT_TYPE.NUMBER], isRequired: true })] : []),
                argument(times ? 'command' : 'command to execute while true', { typeList: [ARGUMENT_TYPE.CLOSURE, ARGUMENT_TYPE.SUBCOMMAND], isRequired: true }),
            ], ...(times ? { splitUnnamedArgumentCount: 1 } : {}) });
    }
    const operations: Record<string, (values: number[]) => number> = {
        add: values => values.reduce((a, b) => a + b, 0), mul: values => values.reduce((a, b) => a * b, 1),
        sub: values => values.slice(1).reduce((a, b) => a - b, values[0]),
        div: values => values[1] === 0 ? 0 : values[0] / values[1], mod: values => values[1] === 0 ? 0 : values[0] % values[1],
        pow: values => Math.pow(values[0], values[1]), min: values => Math.min(...values), max: values => Math.max(...values),
        sin: values => Math.sin(values[0]), cos: values => Math.cos(values[0]), log: values => Math.log(values[0]),
        round: values => Math.round(values[0]), abs: values => Math.abs(values[0]), sqrt: values => Math.sqrt(values[0]),
    };
    const singleOperandOperations: Record<string, true> = { sin: true, cos: true, log: true, round: true, abs: true, sqrt: true };
    for (const [name, operation] of Object.entries(operations)) {
        const singleOperand = singleOperandOperations[name] === true;
        const binary = name === 'div' || name === 'mod' || name === 'pow';
        const descriptions = binary ? ['first value', 'second value'] : ['value'];
        add(name, (args, value) => {
            let values: unknown[] = Array.isArray(value) ? value : scalar(value).split(' ');
            if (values.length === 1 && typeof values[0] === 'string') values = values[0].startsWith('[') ? convert(values[0], 'array') as unknown[] : values[0].split(' ');
            const numbers = values.map(value => typeof value === 'string' ? value.trim() : value).filter(value => value !== '').map(value => Number.isNaN(Number(value)) ? Number(resolve(String(value), args._scope)) : Number(value)).filter(value => !Number.isNaN(value));
            const result = numbers.length ? operation(numbers) : 0;
            return String(Number.isNaN(result) ? 0 : result);
        }, {
            splitUnnamedArgument: !singleOperand,
            unnamedArgumentList: descriptions.map(description => argument(description, {
                typeList: singleOperand || binary ? [ARGUMENT_TYPE.NUMBER, ARGUMENT_TYPE.VARIABLE_NAME] : [ARGUMENT_TYPE.NUMBER, ARGUMENT_TYPE.VARIABLE_NAME, ARGUMENT_TYPE.LIST],
                isRequired: true, acceptsMultiple: !singleOperand && !binary,
            })),
        });
    }
    add('len', (_args, value) => {
        const text = scalar(value); let parsed: unknown;
        try { parsed = JSON.parse(text); } catch { parsed = text; }
        if (Array.isArray(parsed) || typeof parsed === 'string') return String(parsed.length);
        if (typeof parsed === 'object') return String(Object.keys(parsed as object).length);
        return typeof parsed === 'number' ? String(String(parsed).length) : '0';
    }, { aliases: ['length'] });
    add('sort', (args, value) => {
        let parsed: unknown; const text = scalar(value);
        try { parsed = JSON.parse(text); } catch { return text; }
        const compare = (left: unknown, right: unknown) => {
            if (typeof left !== typeof right) {
                const leftType = typeof left, rightType = typeof right;
                return leftType > rightType ? 1 : leftType < rightType ? -1 : 0;
            }
            return (left as number) > (right as number) ? 1 : (left as number) < (right as number) ? -1 : 0;
        };
        if (Array.isArray(parsed)) parsed.sort(compare);
        else if (typeof parsed === 'object') {
            const object = parsed as Record<string, unknown>;
            parsed = Object.keys(object).sort(falseBoolean(args.keysort) ? (a, b) => compare(object[a], object[b]) : compare);
        }
        return JSON.stringify(parsed);
    }, { namedArgumentList: [named('keysort')] });
    add('fuzzy', (args, value) => {
        const searchText = scalar(value);
        if (!searchText || args.list === undefined) return '';
        const resolved = resolve(String(args.list));
        try {
            const list = JSON.parse(String(resolved));
            if (!Array.isArray(list)) return '';
            const threshold = args.threshold === undefined ? 0.4 : Number.parseFloat(String(args.threshold));
            if (Number.isNaN(threshold)) return '';
            const options = { includeScore: true, findAllMatches: true, ignoreLocation: true, threshold: Math.min(1, Math.max(0, threshold)) };
            if (String(args.mode).trim().toLowerCase() === 'best') return new Fuse(list, options).search(searchText)[0]?.item ?? '';
            const fuse = new Fuse([searchText], options);
            for (const item of list) if (fuse.search(item as string).length) return item;
            return '';
        } catch { return ''; }
    }, { namedArgumentList: [named('list', { isRequired: true, typeList: [ARGUMENT_TYPE.LIST, ARGUMENT_TYPE.VARIABLE_NAME] }), named('threshold'), named('mode')], unnamedArgumentList: [argument('text to search', { isRequired: true })] });
    add('array-wrap', (args, value) => {
        const text = scalar(value);
        if (!text) return JSON.stringify([]);
        try {
            const parsed = JSON.parse(text);
            if (Array.isArray(parsed)) return text;
            if (parsed !== null && typeof parsed === 'object') return JSON.stringify([parsed]);
            if (falseBoolean(args.stringify ?? 'true')) return JSON.stringify([parsed]);
        } catch { /* Preserve non-JSON input as a string element. */ }
        return JSON.stringify([text]);
    }, { aliases: ['list-wrap'], namedArgumentList: [named('stringify', { typeList: [ARGUMENT_TYPE.BOOLEAN], defaultValue: 'true' })], unnamedArgumentList: [argument('value', { isRequired: true, typeList: [ARGUMENT_TYPE.STRING, ARGUMENT_TYPE.DICTIONARY, ARGUMENT_TYPE.BOOLEAN, ARGUMENT_TYPE.NUMBER, ARGUMENT_TYPE.LIST] })] });
    add('array-unwrap', (_args, value) => {
        const text = scalar(value);
        try {
            const parsed = JSON.parse(text);
            if (!Array.isArray(parsed)) return text;
            const first = parsed[0] ?? '';
            return typeof first === 'object' && first !== null ? JSON.stringify(first) : String(first);
        } catch { return text; }
    }, { aliases: ['list-unwrap'], unnamedArgumentList: [argument('value', { isRequired: true, typeList: [ARGUMENT_TYPE.STRING, ARGUMENT_TYPE.DICTIONARY, ARGUMENT_TYPE.BOOLEAN, ARGUMENT_TYPE.NUMBER, ARGUMENT_TYPE.LIST] })] });
    add('tokenizer', (args, value) => nativeSlashTokenizer({ ...host, assertActive: () => commandActive(args) }, value), {
        returns: 'current tokenizer', unnamedArgumentList: [argument('tokenizer name', { enumList: NATIVE_SLASH_TOKENIZERS.map(tokenizer => tokenizer.tokenizerKey) })],
        helpString: 'Selects tokenizer by name. Gets the current tokenizer if no name is provided.',
    });
    const tokenCount = async (args: Args, text: string) => {
        const controller = new AbortController();
        const cancel = () => controller.abort();
        args._abortController.addEventListener('abort', cancel, { once: true });
        try {
            commandActive(args);
            const count = await countSourceTokens({ settings: readSettings(session.directories), directories: session.directories }, { text }, controller.signal);
            commandActive(args);
            return String(count);
        } finally {
            args._abortController.removeEventListener('abort', cancel);
        }
    };
    add('tokens', (args, value) => tokenCount(args, scalar(value)), { returns: 'number of tokens', unnamedArgumentList: [argument('text', { isRequired: true })] });
    add('count', async args => {
        commandActive(args);
        const result = await tokenCount(args, getNativeTokenCounterText(host));
        commandActive(args);
        const text = `Token count: ${result}`;
        if (options.nativeComposer === false) host.diagnostic(text);
        else await withDisplayOwner(args, async owner => {
            const display = owner.api.nativeDisplay;
            const surface = display.getSurface();
            if (surface.connected) await display.showToast(surface.handle, text, 'text', undefined, 'success');
        });
        commandActive(args);
        return result;
    }, { returns: 'number of tokens', helpString: 'Counts the number of tokens in the current chat.' });
    add('trimtokens', async (args, value) => {
        const text = scalar(value);
        if (args.limit instanceof SlashCommandClosure || Array.isArray(args.limit)
            || args.direction instanceof SlashCommandClosure || Array.isArray(args.direction)) {
            throw Error('/trimtokens requires scalar limit and direction arguments, not closures or arrays.');
        }
        const controller = new AbortController();
        const cancel = () => controller.abort();
        args._abortController.addEventListener('abort', cancel, { once: true });
        try {
            commandActive(args);
            if (!text) return '';
            const limit = Number(resolve(args.limit));
            if (Number.isNaN(limit)) return text;
            if (limit <= 0) return '';
            const direction = args.direction === 'start' ? 'start' : 'end';
            const trimmed = await trimSourceTokens({ settings: readSettings(session.directories), directories: session.directories }, { text, limit, direction }, controller.signal);
            commandActive(args);
            return trimmed;
        } finally {
            args._abortController.removeEventListener('abort', cancel);
        }
    }, {
        returns: 'trimmed text',
        namedArgumentList: [
            named('limit', { description: 'number of tokens to keep', typeList: [ARGUMENT_TYPE.NUMBER], isRequired: true }),
            named('direction', { description: 'trim direction', enumList: ['start', 'end'], isRequired: true }),
        ],
        unnamedArgumentList: [argument('text', { isRequired: false })],
        helpString: 'Trims the start or end of text to the specified number of tokens.',
    });
    add('trimstart', (_args, value) => trimToStartSentence(scalar(value)), { unnamedArgumentList: [argument('text', { isRequired: true })] });
    add('trimend', (_args, value) => trimToEndSentence(scalar(value)), { unnamedArgumentList: [argument('text', { isRequired: true })] });
    add('rand', (args, value) => {
        const from = Number(args.from ?? 0); const to = Number(args.to ?? (value || 1));
        const result = from + Math.random() * (to - from);
        return String(args.round === 'round' ? Math.round(result) : args.round === 'ceil' ? Math.ceil(result) : args.round === 'floor' ? Math.floor(result) : result);
    }, { namedArgumentList: ['from', 'to', 'round'].map(name => named(name)) });
    add('upper', (_args, value) => typeof value === 'string' ? value.toUpperCase() : '', { aliases: ['uppercase', 'to-upper'], unnamedArgumentList: [argument('text', { isRequired: true })] });
    add('lower', (_args, value) => typeof value === 'string' ? value.toLowerCase() : '', { aliases: ['lowercase', 'to-lower'], unnamedArgumentList: [argument('text', { isRequired: true })] });
    add('substr', (args, value) => typeof value === 'string' ? value.slice(Number(args.start), args.end === undefined ? undefined : Number(args.end)) : '', { aliases: ['substring'], namedArgumentList: [named('start'), named('end')], unnamedArgumentList: [argument('text', { isRequired: true })] });
    add('prompt-post-processing', (args, value) => nativeSlashPromptPostProcessing({ ...host, assertActive: () => commandActive(args) }, value), {
        aliases: ['ppp'], unnamedArgumentList: [argument('value', { isRequired: true, enumList: [...NATIVE_PROMPT_POST_PROCESSING_MODES] })],
    });
    add('replace', (args, value) => runNativeSlashRegex({
        action: 'replace', text: scalar(value), pattern: String(args.pattern ?? ''),
        replacement: String(args.replacer ?? ''), mode: (args.mode ?? 'literal') as 'literal' | 'regex',
    }), { aliases: ['re'], namedArgumentList: ['mode', 'pattern', 'replacer'].map(name => named(name)) });
    add('test', (args, value) => runNativeSlashRegex({ action: 'test', text: scalar(value), pattern: String(args.pattern ?? '') }), { namedArgumentList: [named('pattern')] });
    add('match', (args, value) => runNativeSlashRegex({ action: 'match', text: scalar(value), pattern: String(args.pattern ?? '') }), { namedArgumentList: [named('pattern')] });
    add('buttons', (args, value) => {
        commandActive(args);
        // The source deliberately omits scope: chat variables precede globals, then the literal.
        const resolved = resolve(String(args.labels));
        let raw: unknown;
        try { raw = JSON.parse(String(resolved)); } catch { return ''; }
        if (!Array.isArray(raw) || !raw.length) return '';
        const entries = raw.map(entry => typeof entry === 'string' ? { text: entry } : entry);
        if (!entries.every(entry => entry !== null && typeof entry === 'object' && typeof entry.text === 'string' && entry.text)) return '';
        if (entries.length > 128) throw Error('/buttons supports at most 128 labels.');
        const metadata = (value: unknown, field: 'icon' | 'tooltip'): string | undefined => {
            if (!value) return typeof value === 'string' ? value : undefined;
            if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') throw Error(`/buttons ${field} must be a string or primitive number/boolean.`);
            const text = String(value);
            const limit = field === 'icon' ? 256 : 4096;
            if (text.length > limit) throw Error(`/buttons ${field} exceeds ${limit} UTF-16 code units.`);
            if (field === 'icon') {
                const classes = text.trim();
                if (classes && !/^fa-[a-z0-9-]+(?:\s+fa-[a-z0-9-]+)*$/.test(classes)) throw Error('/buttons icon supports only whitespace-separated fa-* class tokens.');
                return classes;
            }
            return text;
        };
        const labels = entries.map(entry => {
            if (entry.text.length > 4096) throw Error('/buttons label text exceeds 4096 UTF-16 code units.');
            const icon = metadata(entry.icon, 'icon'), tooltip = metadata(entry.tooltip, 'tooltip');
            return { text: entry.text as string, ...(icon === undefined ? {} : { icon }), ...(tooltip === undefined ? {} : { tooltip }) };
        });
        const multiple = trueBoolean(args.multiple);
        const buttons = { multiple, labels };
        if (JSON.stringify(buttons).length > 65536) throw Error('/buttons options exceed 65536 UTF-16 code units.');
        const text = scalar(value);
        if (text.length > 65536) throw Error('/buttons text exceeds 65536 UTF-16 code units.');
        return withDisplay(args, 'Buttons', async (display, surface) => {
            const indexes = await display.showButtons(surface, text, buttons);
            return multiple ? JSON.stringify((indexes ?? []).map(index => labels[index]!.text)) : indexes === null ? '' : labels[indexes[0]!]!.text;
        });
    }, {
        returns: 'clicked button label (or array of labels if multiple is enabled)',
        namedArgumentList: [named('labels', { typeList: [ARGUMENT_TYPE.LIST], isRequired: true }), named('multiple', { typeList: [ARGUMENT_TYPE.BOOLEAN], defaultValue: 'false' })],
        unnamedArgumentList: [argument('text', { isRequired: true })],
    });
    add('input', (args, value) => {
        commandActive(args);
        const text = scalar(value);
        if (text.length > 65536) throw Error('/input text exceeds 65536 UTF-16 code units.');
        const sourceRows = typeof args.rows === 'string' ? Number(args.rows) : 4;
        const rows = Number.isNaN(sourceRows) ? 4 : Math.trunc(sourceRows);
        if (!Number.isFinite(rows) || rows < 1 || rows > 100) throw Error('/input rows must normalize to an integer from 1 to 100.');
        const powerUser: unknown = readSettings(session.directories).power_user;
        const sendOnEnter = powerUser !== null && typeof powerUser === 'object' && !Array.isArray(powerUser)
            ? (powerUser as Record<string, unknown>).send_on_enter : undefined;
        const input = {
            defaultValue: typeof args.default === 'string' ? args.default : '',
            rows, wide: trueBoolean(args.wide), large: trueBoolean(args.large),
            // Popup INPUT uses Save for an explicitly empty caption; omitted means Ok.
            okButton: typeof args.okButton === 'string' ? args.okButton || 'Save' : 'Ok',
            placeholder: typeof args.placeholder === 'string' ? args.placeholder : '',
            tooltip: typeof args.tooltip === 'string' ? args.tooltip : '',
            submitOnEnter: sendOnEnter === 1 || (sendOnEnter === 0 && host.nativeContext?.isMobile !== true),
        };
        for (const [field, limit] of [['defaultValue', 65536], ['okButton', 256], ['placeholder', 4096], ['tooltip', 4096]] as const) {
            if (input[field].length > limit) throw Error(`/input ${field} exceeds ${limit} UTF-16 code units.`);
        }
        if (JSON.stringify(input).length > 131072) throw Error('/input options exceed 131072 UTF-16 code units.');
        return withDisplay(args, 'Input', async (display, surface) => {
            const result = await display.showInput(surface, text, input);
            commandActive(args);
            const name = result === null ? 'onCancel' : 'onSuccess';
            const handler = args[name];
            // Source validates only the selected, truthy handler, after confirmed close.
            if (handler) {
                if (!(handler instanceof SlashCommandClosure)) throw Error(`argument '${name}' must be a closure for command /input`);
                commandActive(args);
                await execute(args, handler);
                commandActive(args);
            }
            return String(result || '');
        });
    }, {
        aliases: ['prompt'], returns: 'user input',
        namedArgumentList: [
            named('default'),
            ...['large', 'wide'].map(name => named(name, { typeList: [ARGUMENT_TYPE.BOOLEAN], defaultValue: 'off' })),
            named('okButton', { defaultValue: 'Ok' }), named('rows', { typeList: [ARGUMENT_TYPE.NUMBER] }),
            named('placeholder'), named('tooltip'),
            named('onSuccess', { typeList: [ARGUMENT_TYPE.CLOSURE] }), named('onCancel', { typeList: [ARGUMENT_TYPE.CLOSURE] }),
        ],
        unnamedArgumentList: [argument('text to display')],
    });
    add('chat-render', (args, value) => withDisplay(args, 'Loading earlier messages', async (display, surface, owner) => {
        const snapshot = readSelectedChatSnapshot(), status = display.getSurface();
        if (!snapshot || !status.connected || snapshot.revision !== status.view.revision) throw new ApiError(409, 'conflict', 'History loading requires the current displayed transcript.');
        const ids = status.view.nodes.map(node => node.messageId);
        const end = ids.length ? Math.max(...ids) + 1 : snapshot.messages.length;
        const first = ids.length ? Math.min(...ids) : end;
        const text = scalar(value), requested = Number(text);
        const count = !text || Number.isNaN(requested) ? first : requested || Number(readSettings(session.directories).power_user?.chat_truncation) || first;
        const start = Math.max(0, first - Math.max(0, Math.ceil(count)));
        if (end - start > 500) throw new ApiError(413, 'validation', 'History rendering exceeds the 500-row display limit.');
        const handle = end > start ? await display.revealMessage(surface, start, trueBoolean(args.scroll) ? 'top' : 'keep') : surface;
        const check = () => {
            commandActive(args);
            if (!owner.isCurrent(handle)) throw new ApiError(409, 'conflict', 'The history display was replaced.');
        };
        check();
        await host.emit('more_messages_loaded', [], undefined, check);
        check();
        return '';
    }), {
        namedArgumentList: [named('scroll', { typeList: [ARGUMENT_TYPE.BOOLEAN], defaultValue: 'false' })],
        unnamedArgumentList: [argument('Number of earlier messages', { typeList: [ARGUMENT_TYPE.NUMBER] })],
        helpString: 'Load earlier messages on the connected display, retaining the current page up to 500 rows.',
    });
    add('chat-jump', async (args, value) => {
        commandActive(args);
        const index = Number(scalar(value));
        const snapshot = readSelectedChatSnapshot();
        commandActive(args);
        if (!snapshot) throw new ApiError(409, 'conflict', 'Message navigation requires a selected conversation.');
        if (!Number.isSafeInteger(index) || index < 0 || index >= snapshot.messages.length) {
            host.diagnostic(`Invalid message index: ${String(value)}. Please enter an integer between 0 and ${snapshot.messages.length - 1}.`);
            return '';
        }
        return withDisplay(args, 'Message navigation', async (display, surface) => {
            await display.revealMessage(surface, index);
            return '';
        });
    }, {
        aliases: ['chat-scrollto', 'floor-teleport'], returns: 'an empty string',
        unnamedArgumentList: [argument('The message index (0-based) to scroll to.', { typeList: [ARGUMENT_TYPE.NUMBER], isRequired: true })],
        helpString: 'Loads the bounded page containing the message when needed, then scrolls to and highlights the real connected client row. No transcript changes or automatic replay.',
    });
    add('clipboard-get', args => withDisplay(args, 'Clipboard read', async (display, surface) => (await display.readClipboard(surface)) ?? ''), {
        returns: 'clipboard text',
        helpString: 'Requests fresh client confirmation before reading clipboard text. Cancellation returns an empty string; unavailable or denied access rejects without a fallback or retry.',
    });
    add('clipboard-set', (args, value) => withDisplay(args, 'Clipboard write', async (display, surface) => {
        await display.copyText(surface, value.toString());
        return '';
    }), {
        unnamedArgumentList: [argument('text to copy to the clipboard', { isRequired: true, acceptsMultiple: false })],
        helpString: 'Copies literal text to the connected client clipboard and returns an empty string after its successful receipt.',
    });
    if (options.nativeComposer !== false) {
        for (const mode of ['expand', 'collapse', 'toggle'] as const) {
            add(`reasoning-${mode}`, (args, value) => withDisplay(args, 'Reasoning visibility', async (display, surface) => {
                const snapshot = readSelectedChatSnapshot(), status = display.getSurface();
                if (!snapshot || !status.connected || snapshot.revision !== status.view.revision) throw new ApiError(409, 'conflict', 'Reasoning visibility requires the current displayed transcript.');
                const text = scalar(value), last = snapshot.messages.length - 1;
                // Source stringToRange parses the first two parts and does not clamp or reverse the range.
                const [first, second] = text.split('-', 2);
                const start = text ? Number.parseInt(first, 10) : last;
                const end = second === undefined ? start : Number.parseInt(second, 10);
                if (text && !(start >= 0 && end >= start && end <= last)) {
                    host.diagnostic(`Invalid message ID or range: ${text}`);
                } else if (last < 0 || !await display.setReasoningVisibility(surface, { mode, start, end })) {
                    host.diagnostic('No reasoning blocks found for the specified messages.');
                }
                return '';
            }), {
                aliases: [`${mode}-reasoning`], returns: 'an empty string',
                unnamedArgumentList: [argument('Message ID or inclusive range. Defaults to the last message.', { typeList: [ARGUMENT_TYPE.NUMBER, ARGUMENT_TYPE.RANGE] })],
            });
        }
        add('panels', args => withDisplay(args, 'Toggle panels', async (display, surface) => {
            await display.togglePanels(surface);
            return '';
        }), { aliases: ['togglepanels'], helpString: 'Toggle the connected workspace toolbar.' });
        add('chat-manager', args => withDisplay(args, 'Chat manager', async (display, surface) => {
            await display.showChatManager(surface);
            return '';
        }), { aliases: ['chat-history', 'manage-chats'], helpString: 'Refresh and focus the current character or group chat list.' });
        add('pm-render', args => withDisplay(args, 'Prompt Manager', async (display, surface) => {
            if (falseBoolean(args.refresh)) await display.renderPromptManager(surface);
            else await display.previewPromptManager(surface);
            return '';
        }), {
            namedArgumentList: [named('refresh', { typeList: [ARGUMENT_TYPE.BOOLEAN], defaultValue: 'true' })],
            helpString: 'Refresh the connected prompt order. By default also preview the saved conversation without sending a draft or counting tokens.',
        });
    }
    if (options.nativeComposer !== false) add('pick-icon', args => withDisplay(args, 'Icon picker', async (display, surface) => (await display.showIconPicker(surface)) ?? 'false'), {
        helpString: 'Select a Font Awesome icon. Returns its class name, an empty string for No Icon, or false on cancellation.',
    });
    add('popup', (args, value) => withDisplay(args, 'Popup', async (display, surface) => {
        const text = scalar(value);
        const choice = await display.showDialog(surface, text, {
            scroll: !falseBoolean(args.scroll),
            large: trueBoolean(args.large), wide: trueBoolean(args.wide), wider: trueBoolean(args.wider),
            transparent: trueBoolean(args.transparent),
            okButton: typeof args.okButton === 'string' ? args.okButton : 'OK',
            ...(typeof args.cancelButton === 'string' ? { cancelButton: args.cancelButton } : {}),
            ...(typeof args.tooltip === 'string' ? { tooltip: args.tooltip } : {}),
            ...(typeof args.header === 'string' ? { header: args.header } : {}),
        });
        return String(trueBoolean(args.result) ? choice ?? '' : text);
    }), {
        namedArgumentList: [
            ...['scroll', 'large', 'wide', 'wider', 'transparent', 'result'].map(name => named(name, { typeList: [ARGUMENT_TYPE.BOOLEAN], defaultValue: name === 'scroll' ? 'true' : 'false' })),
            named('okButton', { defaultValue: 'OK' }), named('cancelButton'), named('tooltip'), named('header'),
        ],
        unnamedArgumentList: [argument('popup text', { isRequired: true })],
    });
    add('echo', async (args, value) => {
        const text = scalar(value);
        if (!text) return '';
        const supported = ['title', 'severity', 'raw'];
        if (options.nativeComposer !== false) supported.push('timeout', 'extendedTimeout', 'preventDuplicates', 'awaitDismissal', 'escapeHtml', 'onClick', 'cssClass', 'color');
        for (const key of Object.keys(args)) if (!key.startsWith('_') && !supported.includes(key)) throw Error(`/echo ${key} is a UI-only or unsupported option in Headless.`);
        let severity = args.severity || 'info';
        let warning: string | undefined;
        if (typeof severity !== 'string' || !['error', 'warning', 'success', 'info'].includes(severity)) {
            warning = `Invalid severity provided for /echo command: ${severity}`;
            severity = 'info';
        }
        const title = args.title;
        if (title !== undefined && typeof title !== 'string') throw Error('/echo title requires literal text.');
        // Source-browser callbacks have their own reviewed toastr implementation.
        // Their data-only diagnostic bridge cannot borrow the native display grant.
        if (options.nativeComposer === false) {
            if (warning) host.diagnostic(`[slash echo:warning] ${warning}`);
            host.diagnostic(`[slash echo:${severity}] ${title ? `${title}: ` : ''}${text}`);
            return text;
        }
        const html = args.escapeHtml !== undefined && !trueBoolean(args.escapeHtml);
        if (html && (text.length > 65_536 || (title?.length ?? 0) > 8192)) throw Error('/echo HTML exceeds the native display limit.');
        const body = html ? sanitizeNativeHtml(text) : text;
        const heading = html && title ? sanitizeNativeHtml(title) : title;
        const duration = (value: unknown, fallback: number) => {
            const ms = Number.parseInt(String(value));
            if (Number.isNaN(ms)) return fallback;
            if (ms < 0 || ms > 300_000) throw Error('/echo timeouts must be between 0 and 300000 milliseconds.');
            return ms;
        };
        const presentation: { color?: string; cssClass?: string } = {};
        for (const key of ['color', 'cssClass'] as const) {
            const option = args[key];
            if (option === undefined || option === '') continue;
            if (typeof option !== 'string' || option.length > 256) throw Error(`/echo ${key} requires text up to 256 characters.`);
            presentation[key] = option;
        }
        const echo = { ...(html ? { html: true as const } : {}), timeout: duration(args.timeout, 4000), extendedTimeout: duration(args.extendedTimeout, 10000),
            ...presentation,
            preventDuplicates: trueBoolean(args.preventDuplicates), awaitDismissal: trueBoolean(args.awaitDismissal) };
        const click = args.onClick instanceof SlashCommandClosure ? displayHandler(args.onClick, 'onClick') : undefined;
        return withDisplay(args, 'Echo', async (display, surface, owner) => {
            if (warning) await display.showToast(surface, warning, 'text', undefined, 'warning');
            if (args.onClick && !click) await display.showToast(surface, 'Invalid onClick provided for /echo command. This is not a closure', 'text', undefined, 'warning');
            await owner.showEcho(surface, body, heading, severity as 'info' | 'success' | 'warning' | 'error', echo, click && {
                assertActive: () => commandActive(args),
                run: () => { void click().catch(() => host.diagnostic('Native echo callback failed.')); },
            });
            return body;
        });
    }, { rawQuotes: true, namedArgumentList: [named('title'), named('severity'), named('raw'), named('color'), named('cssClass'),
        named('onClick', { typeList: [ARGUMENT_TYPE.CLOSURE] }),
        named('timeout', { typeList: [ARGUMENT_TYPE.NUMBER], defaultValue: '4000' }),
        named('extendedTimeout', { typeList: [ARGUMENT_TYPE.NUMBER], defaultValue: '10000' }),
        ...['preventDuplicates', 'awaitDismissal', 'escapeHtml'].map(name => named(name, { typeList: [ARGUMENT_TYPE.BOOLEAN], defaultValue: String(name === 'escapeHtml') })),
    ] });
    add('event-emit', async args => {
        if (typeof args.event !== 'string' || !args.event) throw Error('event-emit requires event=.');
        const data = args.data === undefined ? [] : Array.isArray(args.data) ? args.data as unknown[] : [args.data];
        if (data.some((value: unknown) => typeof value !== 'string')) throw Error('event-emit data must be text.');
        active(); await host.emit(args.event, data); active(); return args.event;
    }, { namedArgumentList: [named('event', { isRequired: true }), named('data', { acceptsMultiple: true })] });
    add('abort', (args, value) => {
        if (args.quiet instanceof SlashCommandClosure) throw Error('quiet cannot be a closure.');
        args._abortController.abort(scalar(value) || '/abort command executed', !falseBoolean(args.quiet ?? 'true'));
        return '';
    }, { namedArgumentList: [named('quiet')] });
    add('delay', async (args, value) => {
        const amount = Number(scalar(value));
        const milliseconds = Number.isNaN(amount) ? 0 : Math.max(0, amount);
        if (!Number.isFinite(milliseconds) || milliseconds > 2_147_483_647) throw Error('/delay exceeds the native timer range.');
        if (args._abortController.signal.aborted) return '';
        let timer: ReturnType<typeof setTimeout>;
        let resolveDelay!: () => void;
        const promise = new Promise<void>(resolve => { resolveDelay = resolve; });
        const finish = () => { clearTimeout(timer); resolveDelay(); };
        timer = setTimeout(finish, milliseconds);
        args._abortController.addEventListener('abort', finish);
        // Source controllers iterate a live listener list during dispatch.
        try { await promise; } finally { args._abortController.removeEventListener('abort', finish); }
        active(); return '';
    }, { aliases: ['wait', 'sleep'] });
    registerNativeRegexCommands(registry, host, options.nativeComposer === false ? undefined : { reload: reloadForCommand });
}
