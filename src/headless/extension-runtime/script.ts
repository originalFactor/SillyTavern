import type { installBrowserDataBank } from './browser-data-bank.js';
import type { BrowserAttachmentCatalog } from '../tavern-helper-browser-attachments.js';
import type { SourceOrdinaryTranscriptPublication } from '../source-stream-types.js';

// Serialized into the opaque-origin frame; keep all dependencies in this function.
// Authorities: STOriginal/public/script.js and scripts/system-messages.js.
export function installExtensionScript(w: any, host: any) {
    'use strict';
    type DisplayMessage = {
        name: string;
        mes: string;
        send_date?: string | number | null;
        gen_started?: string | number;
        gen_finished?: string | number;
        title?: string;
        is_user?: boolean;
        is_system?: boolean;
        force_avatar?: string;
        original_avatar?: string;
        swipe_id?: number;
        swipes?: string[];
        extra?: Record<string, unknown>;
    };
    let snapshot: { characters: any[]; characterId?: number; groupId?: string; groupMembers?: string[]; chatId?: string; temporary?: true } | undefined;
    let characterRows: any[] | undefined;
    let characterCatalogRevision = 0;
    let idleGroupSnapshot: typeof snapshot;
    let askSpeaker: number | undefined;
    let dryRunGroupCharacter = false;
    let chatSnapshot: { bound: boolean; temporary?: true; chat: DisplayMessage[]; chatMetadata: Record<string, unknown> } | undefined;
    let chatMetadataView: Record<string, any> | undefined;
    let attachmentCatalog: BrowserAttachmentCatalog | undefined;
    let participantTags: { tags: { id: string; name: string; sort_order?: number; [key: string]: any }[]; tagMap: Record<string, string[]>; tagSortMode?: string } | undefined;
    const participantTagNames = new Map<string, string>();
    let initialization: Promise<void> | undefined;
    let nativeCharacterRefreshQueue: Promise<void> = Promise.resolve();
    let initialized = false;
    let sourceStream: { owner: string; from: number; restore: () => void } | undefined;
    let serverReloading = false;
    let attachmentHook = false;
    let editingHook = false;
    let assertEditorSave: (() => void) | undefined;
    let onEditorSaveFailure: (() => void) | undefined;
    let toolInvocationOperation = false;
    const requireCanonicalChat = (operation: string, allowToolOperation = false) => {
        if (sourceStream) throw Error(`${operation} cannot replace or redraw an active source stream draft.`);
        if (editingHook) throw Error(`${operation} cannot replace or save an unfinished source message edit hook.`);
        if (toolInvocationOperation && !allowToolOperation) throw Error(`${operation} cannot replace or save an unfinished source tool invocation operation.`);
    };
    let onlineStatus: 'Valid' | 'no_connection' | undefined;
    let generationState = { isSendPress: false, isGroupGenerating: false };
    let generationEpoch = 0;
    let reloadManualMessage: ((next: NonNullable<typeof chatSnapshot>, check: () => void) => Promise<void>) | undefined;
    let abortController: AbortController | null = new AbortController();
    let refreshGenerationControls: (() => void) | undefined;
    let initializeComposerAttachments: (() => void) | undefined;
    let initializeDataBank: (() => void) | undefined;
    let invalidateComposerAttachmentSelection: (() => void) | undefined;
    const updateGenerationState = (value: any) => {
        if (!value || typeof value.isSendPress !== 'boolean' || typeof value.isGroupGenerating !== 'boolean') throw Error('Invalid native generation state.');
        if (value.isSendPress !== generationState.isSendPress || value.isGroupGenerating !== generationState.isGroupGenerating) generationEpoch++;
        if ((value.isSendPress || value.isGroupGenerating) && !generationState.isSendPress && !generationState.isGroupGenerating) invalidateComposerAttachmentSelection?.();
        generationState = { isSendPress: value.isSendPress, isGroupGenerating: value.isGroupGenerating };
        host.publish?.('/script.js', 'is_send_press', generationState.isSendPress);
        host.publish?.('/scripts/group-chats.js', 'is_group_generating', generationState.isGroupGenerating);
        if (chatSnapshot) refreshGenerationControls?.();
    };
    const ignoreSymbol = Symbol.for('ignore');
    const transientExtras = new WeakSet<object>();
    const transientExtraSnapshots = new WeakMap<object, Record<PropertyKey, unknown> | undefined>();
    const transientMessages = new WeakSet<object>();
    let transientChatEpoch = 0;
    // Retain the actual source row object. Only its extra facade admits one
    // transient symbol; serialized fields and nested data remain read-only.
    const prepareTransientMessage = (message: DisplayMessage) => {
        if (transientMessages.has(message)) return;
        transientMessages.add(message);
        const epoch = transientChatEpoch;
        const originalExtra = message.extra;
        const reject = () => { throw TypeError('Chat messages are read-only; only ctx.symbols.ignore is transiently editable.'); };
        let extra: Record<PropertyKey, unknown> | undefined;
        const createExtra = (source: Record<PropertyKey, unknown>, persisted: boolean) => {
            let ignored = source[ignoreSymbol], marked = Object.hasOwn(source, ignoreSymbol);
            const target: Record<PropertyKey, unknown> = {};
            for (const key of Object.keys(source)) Object.defineProperty(target, key, { value: freeze(source[key]), enumerable: true });
            const serialized = persisted ? freeze(source) : originalExtra;
            const assertCurrent = () => { if (epoch !== transientChatEpoch) throw Error('This transient chat message belongs to a reloaded conversation.'); };
            const facade = new Proxy(target, {
                get: (target, key, receiver) => key === ignoreSymbol ? epoch === transientChatEpoch && marked ? ignored : undefined
                    : key === 'toJSON' && !Object.hasOwn(target, key) ? () => serialized : Reflect.get(target, key, receiver),
                has: (target, key) => key === ignoreSymbol ? epoch === transientChatEpoch && marked : Reflect.has(target, key),
                ownKeys: target => epoch === transientChatEpoch && marked ? [...Reflect.ownKeys(target), ignoreSymbol] : Reflect.ownKeys(target),
                getOwnPropertyDescriptor: (target, key) => key === ignoreSymbol
                    ? epoch === transientChatEpoch && marked ? { value: ignored, writable: true, enumerable: true, configurable: true } : undefined
                    : Reflect.getOwnPropertyDescriptor(target, key),
                set: (_target, key, value) => { if (key !== ignoreSymbol) return reject(); assertCurrent(); ignored = value; marked = true; return true; },
                defineProperty: reject,
                deleteProperty: (_target, key) => { if (key !== ignoreSymbol) return reject(); assertCurrent(); ignored = undefined; marked = false; return true; },
                setPrototypeOf: reject, preventExtensions: reject,
            });
            transientExtras.add(facade);
            transientExtraSnapshots.set(facade, serialized);
            return facade;
        };
        if (message.extra != null) extra = createExtra(message.extra, true);
        Object.defineProperty(message, 'extra', { enumerable: true, configurable: true,
            get: () => extra ?? originalExtra,
            set: value => {
                if (value === extra) return;
                if (epoch !== transientChatEpoch || extra !== undefined || !value || typeof value !== 'object' || Array.isArray(value)
                    || Reflect.ownKeys(value).some(key => key !== ignoreSymbol)) return reject();
                extra = createExtra(value, false);
            },
        });
    };
    const freeze = <T>(root: T): T => {
        const pending: unknown[] = [root];
        while (pending.length) {
            const next = pending.pop();
            if (!next || typeof next !== 'object' || transientExtras.has(next) || Object.isFrozen(next)) continue;
            if ('name' in next && typeof next.name === 'string' && 'mes' in next && typeof next.mes === 'string') prepareTransientMessage(next as DisplayMessage);
            Object.freeze(next);
            for (const child of Object.values(next)) if (child && typeof child === 'object') pending.push(child);
        }
        return root;
    };
    const inheritTransientIgnore = (source: DisplayMessage, target: DisplayMessage) => {
        const extra: Record<PropertyKey, unknown> | undefined = source.extra;
        if (extra && Object.hasOwn(extra, ignoreSymbol)) {
            target.extra ??= {};
            (target.extra as Record<PropertyKey, unknown>)[ignoreSymbol] = extra[ignoreSymbol];
        }
        return target;
    };
    const serializableMessages = (messages: unknown): unknown => {
        if (!Array.isArray(messages)) return messages;
        // Rewrite only our own facades. Preserve untrusted descriptors, symbols,
        // array shape and prototypes for the existing lossless JSON validator.
        const descriptors = Object.getOwnPropertyDescriptors(messages as object);
        let changed = false;
        for (const descriptor of Object.values(descriptors)) {
            if (!('value' in descriptor) || !descriptor.value || typeof descriptor.value !== 'object' || !transientMessages.has(descriptor.value)) continue;
            const message: DisplayMessage = descriptor.value;
            const fields: Record<PropertyKey, PropertyDescriptor> = Object.getOwnPropertyDescriptors(message);
            const extra = message.extra && transientExtras.has(message.extra) ? transientExtraSnapshots.get(message.extra) : message.extra;
            if (extra === undefined) delete fields.extra;
            else {
                let value = extra;
                if (extra !== null) {
                    const extras: Record<PropertyKey, PropertyDescriptor> = Object.getOwnPropertyDescriptors(extra);
                    delete extras[ignoreSymbol];
                    value = Object.defineProperties(Object.create(Object.getPrototypeOf(extra)), extras);
                }
                fields.extra = { value, enumerable: true, configurable: true, writable: true };
            }
            descriptor.value = Object.defineProperties(Object.create(Object.getPrototypeOf(message)), fields);
            changed = true;
        }
        return changed ? Object.defineProperties(Object.setPrototypeOf([], Object.getPrototypeOf(messages)), descriptors) : messages;
    };
    const updateOnlineStatus = (value: unknown) => {
        if (value !== 'Valid' && value !== 'no_connection') throw Error('Invalid native provider status.');
        const previous = onlineStatus;
        onlineStatus = value;
        host.publish?.('/script.js', 'online_status', value);
        if (previous !== undefined && previous !== value) host.eventSource.emitAndWait(host.events.ONLINE_STATUS_CHANGED, value);
    };
    const state = (): NonNullable<typeof snapshot> => snapshot ?? host.unsupported('characters (native catalog snapshot is not loaded)');
    const hideStopButton = (emitEnded = true) => {
        const button = w.document?.getElementById('mes_stop');
        if (!button || (typeof w.getComputedStyle === 'function' ? w.getComputedStyle(button).display : button.style.display) === 'none') return;
        if (!chatSnapshot) return host.unsupported('hideStopButton (complete chat snapshot is not loaded)');
        button.style.display = 'none';
        if (emitEnded) void host.eventSource.emit(host.events.GENERATION_ENDED, chatSnapshot.chat.length);
    };
    const MAX_INJECTION_DEPTH = 10000;
    const extension_prompt_types = { NONE: -1, IN_PROMPT: 0, IN_CHAT: 1, BEFORE_PROMPT: 2 };
    const extension_prompt_roles = { SYSTEM: 0, USER: 1, ASSISTANT: 2 };
    const promptKey = (key: unknown): key is string => typeof key === 'string' && key.length > 0 && key.length <= 128 && !/[\x00-\x1f\x7f]/.test(key) && !['__proto__', 'constructor', 'prototype'].includes(key);
    const assertPromptOwner = () => {
        if (host.browserDataEnabled === true && typeof host.isManagedBrowserActive === 'function' && !host.isManagedBrowserActive()) throw Error('The source extension prompt owner is no longer active.');
    };
    const writablePrompts = () => {
        if (!host.promptInjectionEnabled) return host.unsupported('setExtensionPrompt (native generation prompt injection is not bound to this conversation)');
        assertPromptOwner();
    };
    const promptData = (entry: any) => {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry) || typeof entry.value !== 'string' || entry.value.length > 65_536 || ![-1, 0, 1, 2].includes(entry.position) || !Number.isInteger(entry.depth) || entry.depth < 0 || entry.depth > MAX_INJECTION_DEPTH || typeof entry.scan !== 'boolean' || ![0, 1, 2].includes(entry.role) || (entry.filter != null && typeof entry.filter !== 'function')) throw Error('Invalid or oversized extension prompt.');
        return { value: entry.value, position: entry.position, depth: entry.depth, scan: entry.scan, role: entry.role };
    };
    let promptEntries: Record<string, any> = Object.create(null);
    const createPromptRegistry = () => new Proxy(promptEntries, {
        set(target, key, entry) {
            writablePrompts();
            if (!promptKey(key) || (!Object.hasOwn(target, key) && Object.keys(target).length >= 128)) throw Error('Invalid or oversized extension prompt key.');
            promptData(entry);
            Object.defineProperty(target, key, { value: entry, enumerable: true, writable: true, configurable: true });
            return true;
        },
        defineProperty() { throw Error('Extension prompt descriptors are not supported; assign a prompt entry instead.'); },
        setPrototypeOf() { throw Error('Extension prompt prototypes cannot be changed.'); },
        deleteProperty(target, key) { writablePrompts(); return Reflect.deleteProperty(target, key); },
    });
    let extension_prompts = createPromptRegistry();
    function setExtensionPrompt(key: any, value: any, position: any, depth: any, scan = false, role: any = extension_prompt_roles.SYSTEM, filter: any = null) {
        writablePrompts();
        extension_prompts[key] = { value: String(value), position: Number(position), depth: Number(depth), scan: !!scan, role: Number(role ?? extension_prompt_roles.SYSTEM), filter };
    }
    async function getExtensionPromptByName(moduleName: any) {
        assertPromptOwner();
        if (!moduleName) return '';
        const prompt = promptEntries[moduleName];
        if (!prompt) return '';
        promptData(prompt);
        if (typeof prompt.filter === 'function') {
            const included = await prompt.filter();
            assertPromptOwner();
            if (!included) return '';
        }
        // Source queries read the retained entry after its predicate, unlike
        // managed collection's pre-await data snapshot.
        promptData(prompt);
        assertPromptOwner();
        return substituteParams(prompt.value);
    }
    const getExtensionPromptMaxDepth = () => MAX_INJECTION_DEPTH;
    async function getExtensionPrompt(position: any = extension_prompt_types.IN_PROMPT, depth: any = undefined, separator = '\n', role: any = undefined, wrap = true) {
        assertPromptOwner();
        if (typeof separator !== 'string' || separator.length > 65_536) throw Error('Invalid or oversized extension prompt separator.');
        const prompts = Object.keys(promptEntries).sort().map(key => promptEntries[key])
            .filter(prompt => prompt.position == position && prompt.value)
            .filter(prompt => depth === undefined || prompt.depth === undefined || prompt.depth === depth)
            .filter(prompt => role === undefined || prompt.role === undefined || prompt.role === role);
        const included = [];
        // Unlike upstream's Array.filter(async ...), await predicates so excluded
        // text cannot leak and predicate rejection remains a query failure.
        for (const prompt of prompts) {
            assertPromptOwner();
            promptData(prompt);
            if (typeof prompt.filter === 'function') {
                const keep = await prompt.filter();
                assertPromptOwner();
                if (!keep) continue;
            }
            included.push(prompt);
        }
        assertPromptOwner();
        let values = included.map(prompt => { promptData(prompt); return prompt.value.trim(); }).join(separator);
        if (wrap && values.length && !values.startsWith(separator)) values = separator + values;
        if (wrap && values.length && !values.endsWith(separator)) values += separator;
        if (values.length > 1_048_576 || new TextEncoder().encode(values).length > 1_048_576) throw Error('Extension prompt query exceeds 1 MiB.');
        assertPromptOwner();
        return values.length ? substituteParams(values) : values;
    }
    const collectExtensionPrompts = async (signal?: AbortSignal) => {
        const assertCollection = () => {
            if (signal?.aborted) throw Error('Extension prompt collection was cancelled.');
            assertPromptOwner();
        };
        assertCollection();
    // Freeze data before awaiting predicates. Functions stay in this frame;
    // the native request receives only the resolved, bounded data snapshot.
        const entries = Object.keys(promptEntries).sort().map(key => {
            const owner = promptEntries[key];
            return { key, data: promptData(owner), filter: owner.filter, owner };
        });
        const result: Record<string, any> = Object.create(null);
        for (const entry of entries) {
            assertCollection();
            if (typeof entry.filter === 'function') {
                const included = await entry.filter.call(entry.owner);
                assertCollection();
                if (!included) continue;
            }
            result[entry.key] = entry.data;
        }
        assertCollection();
        if (new TextEncoder().encode(JSON.stringify(result)).length > 1_048_576) throw Error('Extension prompts exceed 1 MiB.');
        return result;
    };
    const tokenLimit = (key: string) => {
        const api = host.reasoning.getMainApi();
        if (api === 'kobold' || api === 'koboldhorde' || api === 'textgenerationwebui' || api === 'novel') {
            if (!host.browserMacros) return host.unsupported(`${key} (approved browser token snapshot is not bound)`);
            return host.browserMacros.getTokenLimit(key === 'openai_max_context' ? 'maxContext' : 'maxResponse');
        }
        if (api !== 'openai') return key === 'openai_max_context' ? 1487 : 0;
        const value = host.openai.oai_settings[key];
        if (!Number.isSafeInteger(value) || value < (key === 'openai_max_context' ? 1 : 0)) return host.unsupported(`${key} (configured token limit is unavailable)`);
        return value as number;
    };
    const getMaxContextTokens = () => tokenLimit('openai_max_context');
    const getMaxResponseTokens = () => tokenLimit('openai_max_tokens');
    const getMaxPromptTokens = (overrideResponseLength: unknown = null) => {
    // Source behavior deliberately accepts positive fractions/Infinity and
    // leaves negative remaining budgets unclamped. This is a query only.
        if (typeof overrideResponseLength !== 'number' || overrideResponseLength <= 0 || isNaN(overrideResponseLength)) overrideResponseLength = null;
        return getMaxContextTokens() - ((overrideResponseLength as number | null) || getMaxResponseTokens());
    };
    // Source saves use the complete owner-bound snapshot, never a paged view.
    // Raw writes share native revision/admission fencing and retire this realm.
    const createSaveDebounce = (operation: string, save: () => unknown) => {
        let timeout: ReturnType<typeof setTimeout> | undefined;
        const cancel = () => {
            if (timeout === undefined) return;
            w.clearTimeout(timeout);
            timeout = undefined;
        };
        const schedule = () => {
            assertSaveOwner(operation, true);
            const owner = snapshot;
            cancel();
            timeout = w.setTimeout(() => {
                timeout = undefined;
                if (saveRetired || snapshot !== owner) return;
                void (async () => { assertSaveOwner(operation, true); await save(); })().catch(error => {
                    if (operation === 'saveChatDebounced') onEditorSaveFailure?.();
                    host.diagnostic(error);
                });
            }, 1000);
        };
        return { schedule, cancel };
    };
    const { schedule: saveChatDebounced, cancel: cancelDebouncedChatSave } = createSaveDebounce('saveChatDebounced', () => saveChatConditional());
    const { schedule: saveMetadataDebounced, cancel: cancelDebouncedMetadataSave } = createSaveDebounce('saveMetadataDebounced', () => host.getContext().saveMetadata());
    host.bindMetadataSave?.(saveMetadataDebounced, cancelDebouncedMetadataSave);
    let conditionalSave: Promise<void> | undefined;
    const saveChatConditional = async (): Promise<void> => saveChatConditionally();
    const saveChatConditionally = async (toolOperation = false): Promise<void> => {
        assertSaveOwner('saveChatConditional', true, toolOperation);
        const deadline = Date.now() + 1000;
        while (conditionalSave) {
            const active = conditionalSave;
            await host.utils.waitUntilCondition(() => conditionalSave !== active, Math.max(0, deadline - Date.now()), 100);
            await active;
            assertSaveOwner('saveChatConditional', true, toolOperation);
        }
        cancelDebouncedChatSave();
        const owner = snapshot!, transcript = chatSnapshot!;
        const pending = saveCapturedChat('saveChatConditional', true, owner, transcript, transcript.chat, {}, toolOperation);
        conditionalSave = pending;
        try { await pending; }
        finally { if (conditionalSave === pending) conditionalSave = undefined; }
    };
    const saveDocument = host.browserDataEnabled === true ? w.document : undefined;
    let saveRetired = false;
    const retireSave = () => { saveRetired = true; cancelDebouncedChatSave(); cancelDebouncedMetadataSave(); };
    w.addEventListener?.('pagehide', retireSave);
    w.addEventListener?.('freeze', retireSave);
    const assertSaveOwner = (operation: string, allowGroup = false, toolOperation = false) => {
        requireCanonicalChat(operation, toolOperation);
        if (attachmentHook) throw Error(`${operation} cannot save an unfinished source attachment hook.`);
        if (host.browserDataEnabled !== true || typeof host.prepareRawChat !== 'function') return host.unsupported(`${operation} (approved browser data access and transcript persistence lifecycle are not bound)`);
        if (saveRetired || !saveDocument || w.document !== saveDocument || saveDocument.defaultView !== w || w.parent !== w) throw Error(`${operation} owning browser conversation is not active.`);
        assertEditorSave?.();
        if (snapshot?.groupId !== undefined && !allowGroup) throw Error('saveChat called for a group chat');
        if (snapshot?.temporary && chatSnapshot?.temporary && host.liveChatEnabled) return;
        if (!chatSnapshot?.bound || !snapshot?.chatId || (snapshot.groupId === undefined
            ? snapshot.characterId === undefined || !snapshot.characters[snapshot.characterId]
            : !snapshot.groupId)) throw Error(`${operation} requires a bound selected ${allowGroup ? 'character or group' : 'character'} chat.`);
    };
    const saveCapturedChat = async (operation: string, allowGroup: boolean, owner: NonNullable<typeof snapshot>, transcript: NonNullable<typeof chatSnapshot>, messages: unknown, explicitMetadata: unknown, toolOperation = false): Promise<void> => {
        const publish = host.prepareRawChat(serializableMessages(messages), explicitMetadata);
        assertSaveOwner(operation, allowGroup, toolOperation);
        if (snapshot !== owner || chatSnapshot !== transcript) throw Error(`${operation} source snapshot was replaced before publication.`);
        await host.browserMacros?.flush();
        assertSaveOwner(operation, allowGroup, toolOperation);
        if (snapshot !== owner || chatSnapshot !== transcript) throw Error(`${operation} source snapshot was replaced during macro publication.`);
        // Read variables after flush; a synthesized empty facade is not a change.
        const metadata = { ...(chatMetadataView ?? transcript.chatMetadata) };
        if (!Object.hasOwn(transcript.chatMetadata, 'variables') && metadata.variables && Object.keys(metadata.variables).length === 0) delete metadata.variables;
        await publish(metadata);
    };
    const saveChat = async (...args: unknown[]): Promise<void> => {
        assertSaveOwner('saveChat');
        const owner = snapshot!, transcript = chatSnapshot!;
        let options: Record<string, unknown> = {};
        if (args.length && typeof args[0] !== 'object') {
            const [chatName, withMetadata, mesId, force] = args;
            options = { chatName, withMetadata, mesId, force };
        } else if (args.length && args[0] !== undefined) {
            const input = args[0];
            if (!input || typeof input !== 'object' || Array.isArray(input)) throw TypeError('saveChat options must be a plain object.');
            const prototype = Object.getPrototypeOf(input);
            if (prototype !== null && prototype !== Object.prototype) {
                const constructor = Object.getOwnPropertyDescriptor(prototype, 'constructor');
                if (Object.getPrototypeOf(prototype) !== null || !constructor || !('value' in constructor) || typeof constructor.value !== 'function' || Function.prototype.toString.call(constructor.value) !== Function.prototype.toString.call(Object)) throw TypeError('saveChat options must be a plain object.');
            }
            for (const key of Reflect.ownKeys(input)) {
                if (typeof key !== 'string' || !['chatName', 'withMetadata', 'mesId', 'force', 'chatData'].includes(key)) throw TypeError('Unsupported saveChat option.');
                const descriptor = Object.getOwnPropertyDescriptor(input, key);
                if (!descriptor || !('value' in descriptor) || !descriptor.enumerable) throw TypeError('saveChat options must contain plain values.');
                options[key] = descriptor.value;
            }
        }
        const { chatName, withMetadata, mesId, force, chatData } = options;
        if (chatName != null && (typeof chatName !== 'string' || chatName !== owner.chatId)) throw Error('saveChat cannot target an alternate chatName.');
        if (force !== undefined && force !== false) throw Error('saveChat force bypass is not supported.');
        if (chatData !== undefined && !Array.isArray(chatData)) throw TypeError('saveChat chatData must be an array.');
        if (withMetadata !== undefined && (!withMetadata || typeof withMetadata !== 'object' || Array.isArray(withMetadata))) throw TypeError('saveChat withMetadata must be a plain JSON object.');
        // Explicit data is detached and validated before any pending macro effects.
        // Source range coercion is inclusive and only applies without chatData.
        const end = chatData === undefined && mesId !== undefined ? Number(mesId) : NaN;
        const messages = chatData ?? (end >= 0 && end < transcript.chat.length ? transcript.chat.slice(0, end + 1) : transcript.chat);
        await saveCapturedChat('saveChat', false, owner, transcript, messages, withMetadata ?? {});
    };
    function substituteParams(content: any, ...options: any[]) {
        if (host.browserMacros) return host.browserMacros.substituteParams(content, ...options);
        if (!content) return '';
        const text = typeof content === 'string' ? content : String(content);
        // Literal-only projection: do not evaluate native context, additional
        // macros or post-process callbacks in this isolated frame.
        if (text.includes('{{') || /<(?:USER|BOT|CHAR|CHARIFNOTGROUP|GROUP)>/i.test(text)) return host.unsupported('substituteParams (native macro evaluation context is not bound)');
        return text;
    }
    function substituteParamsExtended(content: any, additionalMacro: any = {}, postProcessFn: any = (x: any) => x) {
        if (host.browserMacros) return host.browserMacros.substituteParamsExtended(content, additionalMacro, postProcessFn);
        return substituteParams(content, { dynamicMacros: additionalMacro, postProcessFn });
    }
    async function processCommands(message: string): Promise<boolean> {
        if (!message || !message.trim().startsWith('/')) return false;
        if (typeof host.executeSlashCommandsOnChatInput !== 'function') return host.unsupported('processCommands (approved source chat-input commands are not bound)');
        await host.executeSlashCommandsOnChatInput(message, { clearChatInput: true });
        return true;
    }
    function createRawPrompt(prompt: any, api: any, _instructOverride: any, _quietToLoud: any, systemPrompt: any, prefill: any) {
        if (api !== 'openai') return host.unsupported('createRawPrompt (only Chat Completion prompt construction is bound)');
        if (typeof prompt === 'string') prompt = [{ role: 'user', content: prompt.trim() }];
        else if (prompt.length === 0 && !systemPrompt) throw Error('No messages provided');
        // Source effects follow evaluation order, not final outgoing row order.
        prefill = substituteParams(prefill ?? '');
        for (const message of prompt) message.content = substituteParams(message.content ?? '');
        if (systemPrompt) prompt.unshift({ role: 'system', content: substituteParams(systemPrompt).trim() });
        if (prefill) prompt.push({ role: 'assistant', content: prefill });
        return prompt;
    }
    function extractMessageBias(message: any) {
        if (!message) return '';
        try {
            const handlebars = w.Handlebars.create();
            const matches: any[] = [];
            handlebars.registerHelper('bias', (text: any) => { matches.push(text); return ''; });
            handlebars.compile(message)({});
            return matches.length ? ` ${matches.join(' ')}` : '';
        } catch { return ''; }
    }
    function removeMacros(text?: string | null) {
        return (text ?? '').replace(/\{\{[\s\S]*?\}\}/gm, '').trim();
    }
    // The source entry points must link before extensions choose a code path.
    // These operations depend on the upstream editor, mutable state or legacy
    // media/DOM. Fail before reading inputs or scheduling side effects; never
    // route them to settings persistence or treat a paged view as the full chat.
    const syncGuards = {
        saveCharacterDebounced: 'character editor draft and revision-checked save lifecycle are not bound',
        getCharacterCardFields: 'selected character and native macro context are not bound',
        getCharacterCardFieldsLazy: 'selected character and native macro context are not bound',
        messageFormatting: 'upstream message renderer and native macro context are not bound',
        formatAsDisplayedMessage: 'the complete source chat selection and displayed-message formatting lifecycle are not bound',
        retrieveDisplayedMessage: 'source-identity-validated displayed-message lookup is not bound',
        addOneMessage: 'upstream chat DOM and mutable chat state are not bound',
        updateMessageElement: 'upstream chat DOM and mutable chat state are not bound',
        updateMessageBlock: 'upstream chat DOM and mutable chat state are not bound',
        appendMediaToMessage: 'source media and file UI lifecycle is not bound',
        addCopyToCodeBlocks: 'source code-block display is not bound outside the isolated browser realm',
        reloadMarkdownProcessor: 'upstream Markdown renderer is not bound',
        showSwipeButtons: 'upstream swipe DOM is not bound; use activateSendButtons for the native UI lock',
        setGenerationProgress: 'extension-owned native generation progress is not bound',
        setUserName: 'native Persona mutation lifecycle is not bound',
        scrollChatToBottom: 'standalone native scrolling is not bound; use printMessages for a native redraw and scroll',
        getFirstDisplayedMessageId: 'isolated browser chat context is not loaded',
        getCurrentChatDetails: 'approved owning browser conversation is not bound',
        scrollOnMediaLoad: 'source media scrolling is not bound outside the isolated browser chat',
    };
    const asyncGuards = {
        clearChat: 'upstream chat DOM and mutable chat state are not bound',
        reloadCurrentChat: 'mutable chat snapshot reload lifecycle is not bound; use printMessages for native redraw',
        renameChat: 'approved chat rename and navigation lifecycle is not bound',
        deleteCharacter: 'character digest and deletion authorization lifecycle are not bound',
        getOneCharacter: 'catalog refresh and revision replacement lifecycle are not bound',
        printCharacters: 'upstream character catalog DOM is not bound',
        selectCharacterById: 'native character navigation is not bound',
        openCharacterChat: 'native character chat navigation is not bound',
        showMoreMessages: 'isolated browser chat context is not loaded',
        refreshOneMessage: 'source display lifecycle events and display receipt semantics are not bound',
        messageEdit: 'approved source message editor lifecycle is not bound',
    };
    const result: Record<string, any> = {
        get extension_prompts() { return extension_prompts; }, setExtensionPrompt, getExtensionPrompt, getExtensionPromptByName, getExtensionPromptMaxDepth,
        substituteParams, substituteParamsExtended, extractMessageBias, removeMacros, createRawPrompt, processCommands,
        createModelIcon(apiName: string, modelName = '') {
            const image = w.document.createElement('img') as HTMLImageElement;
            image.classList.add('icon-svg');
            const icons = w.__extensionModelIcons;
            if (icons && Object.hasOwn(icons, apiName)) image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(icons[apiName])}`;
            image.title = modelName ? `${apiName} - ${modelName}` : apiName;
            return image;
        },
        getThumbnailUrl(type: unknown, file: unknown) {
            if (typeof w.__extensionThumbnailUrl !== 'function') return host.unsupported('getThumbnailUrl (native media assets are not bound)');
            return w.__extensionThumbnailUrl(type, file);
        },
        getBiasStrings(textareaText: any, type: any) {
            if (type == 'impersonate' || type == 'continue') return { messageBias: '', promptBias: '', isUserPromptBias: false };
            if (!host.browserMacros || !chatSnapshot) return host.unsupported('getBiasStrings (native chat history, prompt-bias settings and macro context are not bound)');
            const userPromptBias = host.browserMacros.getUserPromptBias();
            let promptBias = '', messageBias = extractMessageBias(textareaText);
            if (!textareaText) {
                for (let index = chatSnapshot.chat.length - 1; index >= 0; index--) {
                    const message = chatSnapshot.chat[index];
                    if (type === 'swipe' && index === chatSnapshot.chat.length - 1) continue;
                    if (message && (message.is_user || message.is_system || message.extra?.type === 'narrator')) {
                        const storedBias = message.extra?.bias as string | undefined;
                        if (storedBias != null && storedBias.trim().length > 0) promptBias = storedBias;
                        break;
                    }
                }
            }
            promptBias = messageBias || promptBias || userPromptBias || '';
            const isUserPromptBias = promptBias === userPromptBias;
            messageBias = substituteParams(messageBias);
            promptBias = substituteParams(promptBias);
            return { messageBias, promptBias, isUserPromptBias };
        },
        ensureMessageMediaIsArray(message: any) {
            const extra = message?.extra;
            if (!extra || typeof extra !== 'object') return;
            const plain = (name: string) => {
                const descriptor = Object.getOwnPropertyDescriptor(extra, name);
                return descriptor?.enumerable && descriptor.configurable && descriptor.writable;
            };
            if (plain('file')) {
                if (!Array.isArray(extra.files)) extra.files = [];
                const file = extra.file; delete extra.file;
                if (file) extra.files.push(file);
            }
            if (Array.isArray(extra.image_swipes)) {
                if (!Array.isArray(extra.media)) extra.media = [];
                for (const url of extra.image_swipes) {
                    if (url && typeof url === 'string') {
                        extra.media_display = 'gallery';
                        extra.media.push({ type: 'image', url });
                    }
                }
                delete extra.image_swipes;
            }
            if (plain('image')) {
                if (!Array.isArray(extra.media)) extra.media = [];
                const image = extra.image; delete extra.image;
                if (image && typeof image === 'string') extra.media.push({ type: 'image', url: image });
                if (extra.media_display === 'gallery') {
                    const selected = extra.media.findIndex((entry: any) => entry.url === image);
                    if (selected > -1) extra.media_index = selected;
                }
                // Source selects the legacy image before URL-only deduplication.
                extra.media = extra.media.filter((entry: any, index: number, array: any[]) => index === array.findIndex(other => other.url === entry.url));
            }
            if (plain('video')) {
                if (!Array.isArray(extra.media)) extra.media = [];
                const video = extra.video; delete extra.video;
                if (video && typeof video === 'string') extra.media.push({ type: 'video', url: video });
            }
            const wrap = (name: string, arrayName: string, type?: string) => {
                if (typeof Object.getOwnPropertyDescriptor(extra, name)?.get === 'function') return;
                Object.defineProperty(extra, name, {
                    get() {
                        w.console?.trace(`Attempting to GET an array-wrapped property '${name}'. Use the array property '${arrayName}' instead.`);
                        const array = this[arrayName];
                        if (Array.isArray(array)) {
                            for (let index = 0; index < array.length; index++) {
                                if (!(index in array)) continue;
                                const entry = array[index];
                                if (type === undefined || entry.type === type) return type === undefined ? entry : entry.url;
                            }
                        }
                        return undefined;
                    },
                    set() { w.console?.trace(`Attempting to SET an array-wrapped property '${name}'. Use the array property '${arrayName}' instead.`); },
                    enumerable: false, configurable: false,
                });
            };
            wrap('file', 'files'); wrap('image', 'media', 'image'); wrap('video', 'media', 'video');
        },
        getMediaDisplay(message: any) {
            const value = message?.extra?.media_display || (typeof host.getMediaDisplaySetting === 'function'
                ? host.getMediaDisplaySetting() : host.unsupported('media_display (browser settings are not bound)')) || 'list';
            return value === 'list' || value === 'gallery' ? value : 'list';
        },
        getMediaIndex(message: any) {
            if (!Array.isArray(message?.extra?.media)) return 0;
            const value = message.extra.media_index;
            return isNaN(value) || value < 0 || value >= message.extra.media.length ? 0 : value;
        },
        formatCharacterAvatar(characterAvatar: any) { return `characters/${characterAvatar}`; },
        getCharacterAvatar(characterId: any) {
            const avatar = state().characters[characterId]?.avatar;
            return !avatar || avatar === 'none' ? result.default_avatar : result.formatCharacterAvatar(avatar);
        },
        getCharacterSource(characterId: any = state().characterId) {
            const character = state().characters[characterId];
            if (!character) return '';
            const extensions = character.data?.extensions;
            if (extensions?.chub?.full_path) return `https://chub.ai/characters/${extensions.chub.full_path}`;
            if (extensions?.pygmalion_id) return `https://pygmalion.chat/${extensions.pygmalion_id}`;
            if (extensions?.github_repo) return `https://github.com/${extensions.github_repo}`;
            if (extensions?.source_url) return extensions.source_url;
            const risu = extensions?.risuai?.source;
            if (Array.isArray(risu) && risu.length && typeof risu[0] === 'string' && risu[0].startsWith('risurealm:')) return `https://realm.risuai.net/character/${risu[0].split(':')[1]}`;
            if (extensions?.perchance_data?.slug) return `https://perchance.org/ai-character-chat?data=${extensions.perchance_data.slug}`;
            return '';
        },
        async unshallowCharacter(characterId?: any) {
            // The upstream undefined-ID branch returns before consulting its catalog.
            if (characterId === undefined) return;
            if (!snapshot) return host.unsupported('unshallowCharacter (complete upstream character catalog is not bound)');
            // Every card in this bounded native catalog is already fully loaded.
            // Source also returns without a value for unknown/non-shallow indices.
            const character = snapshot.characters[characterId];
            if (!character || !character.shallow) return;
            return host.unsupported('unshallowCharacter (snapshot unexpectedly contains a shallow card)');
        },
        stopGeneration() {
            let stopped = false;
            if (abortController) {
                abortController.abort('Clicked stop button');
                hideStopButton();
                stopped = true;
            }
            host.onSourceGenerationStop?.();
            void host.eventSource.emit(host.events.GENERATION_STOPPED);
            return stopped;
        },
        setExternalAbortController(controller: AbortController | null) { abortController = controller; host.onSourceAbortControllerChanged?.(controller?.signal ?? null); },
        DEFAULT_SAVE_EDIT_TIMEOUT: 1000, DEFAULT_PRINT_TIMEOUT: 100,
        async printMessages() { await host.request('chat.printMessages', {}); },
        async deactivateSendButtons() { await host.request('chat.setSendButtonsEnabled', { enabled: false }); },
        async activateSendButtons() { await host.request('chat.setSendButtonsEnabled', { enabled: true }); },
        saveChatConditional,
        async sendMessageAsUser(messageText: string, messageBias: string | null = '', insertAt: number | null = null, compact = false, name?: string, avatar?: string) {
            if (!host.sendUserMessage) return host.unsupported('sendMessageAsUser (approved browser data access required)');
            requireCanonicalChat('sendMessageAsUser');
            if (typeof compact !== 'boolean' || (typeof insertAt === 'number' && !Number.isSafeInteger(insertAt))) throw new TypeError('Expected a boolean compact flag and an integer message position.');
            // Unlike /send, the caller supplies bias and avatar independently of text and name.
            return host.sendUserMessage(messageText, {
                messageBias: messageBias ?? '', compact: String(compact),
                ...(typeof insertAt === 'number' && insertAt >= 0 ? { at: String(insertAt) } : {}),
                ...(name !== undefined ? { name } : {}), ...(avatar !== undefined ? { avatar } : {}),
            });
        },
        async saveFunctionToolInvocations(input: unknown): Promise<void> {
            if (!Array.isArray(input) || Object.getOwnPropertyDescriptor(input, 'length')?.value === 0) return;
            return host.unsupported('saveFunctionToolInvocations (approved browser display and data access are not bound)');
        },
        saveChatDebounced, cancelDebouncedChatSave,
        async saveMetadata() { return await saveChatConditional(); },
        saveChat,
        cleanUpMessage: (...args: any[]) => host.cleanup.cleanUpMessage(...args),
        getStoppingStrings: (...args: any[]) => host.cleanup.getStoppingStrings(...args),
        baseChatReplace: (...args: any[]) => host.cleanup.baseChatReplace(...args),
        parseMesExamples: (...args: any[]) => host.cleanup.parseMesExamples(...args),
        getMaxContextTokens, getMaxResponseTokens, getMaxPromptTokens,
        // Upstream re-exports the same function under this deprecated name.
        getMaxContextSize: getMaxPromptTokens,
        get user_avatar() { return host.personas.user_avatar; },
        get main_api() { return host.reasoning.getMainApi(); },
        get online_status() { return onlineStatus ?? host.unsupported('online_status (native provider observation is not loaded)'); },
        get is_send_press() { return generationState.isSendPress; },
        isGenerating: () => generationState.isSendPress || generationState.isGroupGenerating,
        get name1() { return host.personas.getUserName(); },
        get name2() {
            const value = state();
            // This read-only frame has no active group generation member. Preserve
            // upstream's idle group name and initial no-selection system name.
            return dryRunGroupCharacter ? '' : result.this_chid !== undefined ? value.characters[result.this_chid].name : value.groupId !== undefined ? '' : value.temporary ? 'Assistant' : 'SillyTavern System';
        },
        get characters() { return state().characters; },
        get this_chid() { return askSpeaker ?? state().characterId; },
        get chat() { if (!chatSnapshot) return host.unsupported('chat (complete native snapshot is not loaded)'); return chatSnapshot.chat; },
        get chat_metadata() { if (!chatSnapshot) return host.unsupported('chat_metadata (complete native snapshot is not loaded)'); return chatMetadataView ?? chatSnapshot.chatMetadata; },
        getCurrentChatId() {
            if (snapshot) return snapshot.chatId;
            const context = host.getContext?.();
            if (context?.groupId || context?.characterId !== undefined) return host.unsupported('getCurrentChatId (native chat selection is not bound)');
            // Upstream falls through without a value when neither selection exists.
            return undefined;
        },
        MAX_INJECTION_DEPTH,
        systemUserName: 'SillyTavern System', neutralCharacterName: 'Assistant',
        // Upstream identifiers only; the host does not serve these legacy asset URLs.
        default_avatar: 'img/ai4.png', system_avatar: 'img/five.png', comment_avatar: 'img/quill.png', default_user_avatar: 'img/user-default.png',
        extension_prompt_types, extension_prompt_roles,
        system_message_types: {
            HELP: 'help', WELCOME: 'welcome', EMPTY: 'empty', GENERIC: 'generic', NARRATOR: 'narrator', COMMENT: 'comment',
            SLASH_COMMANDS: 'slash_commands', FORMATTING: 'formatting', HOTKEYS: 'hotkeys', MACROS: 'macros',
            WELCOME_PROMPT: 'welcome_prompt', ASSISTANT_NOTE: 'assistant_note', ASSISTANT_MESSAGE: 'assistant_message',
        },
        isOdd: host.utils.isOdd,
        countOccurrences: host.utils.countOccurrences,
        characterToEntity(character: unknown, id: unknown) { return { item: character, id, type: 'character' }; },
        groupToEntity(group: any) { return { item: group, id: group.id, type: 'group' }; },
        tagToEntity(tag: any) { return { item: structuredClone(tag), id: tag.id, type: 'tag', entities: [] }; },
        getExtensionPromptRoleByName(roleName: unknown) {
            if (typeof roleName === 'number' && Object.values(extension_prompt_roles).includes(roleName)) return roleName;
            switch (roleName) {
                case 'system': return extension_prompt_roles.SYSTEM;
                case 'user': return extension_prompt_roles.USER;
                case 'assistant': return extension_prompt_roles.ASSISTANT;
                default: return extension_prompt_roles.SYSTEM;
            }
        },
        createLazyFields(resolvers: Record<string, () => unknown>) {
            const result = {};
            for (const [key, resolver] of Object.entries(resolvers)) {
                let cached: unknown, resolved = false;
                Object.defineProperty(result, key, {
                    get() { if (!resolved) { cached = resolver(); resolved = true; } return cached; },
                    enumerable: true, configurable: true,
                });
            }
            return result;
        },
    };
    const swipePickerModule = {
        canOpenSwipePickerForMessage: (_messageId: number): boolean => false,
        canJumpToSwipeForMessage: (_messageId: number): boolean => false,
        initSwipePicker: () => host.unsupported('initSwipePicker (approved browser chat display is not bound)'),
    };
    Object.defineProperty(result, 'swipePickerModule', { value: swipePickerModule });
    // Avoid object spreads around this literal: ES2017 compilation would use
    // Object.assign and eagerly invoke the native-state getters above.
    for (const [name, reason] of Object.entries(syncGuards)) result[name] = (..._args: any[]) => host.unsupported(`${name} (${reason})`);
    for (const [name, reason] of Object.entries(asyncGuards)) result[name] = async (..._args: any[]) => host.unsupported(`${name} (${reason})`);
    if (!host.browserDataEnabled) {
        result.reloadCurrentChat = async () => {
            if (serverReloading) throw Error('A chat reload is already in progress.');
            if (!chatSnapshot || !chatSnapshot.bound) return host.unsupported('reloadCurrentChat (complete native snapshot is not bound)');
            const selection = snapshot, previous = chatSnapshot, generation = generationEpoch;
            serverReloading = true;
            try {
                await host.request('chat.reloadCurrentChat', {});
                if (previous !== chatSnapshot || selection !== snapshot || generation !== generationEpoch) throw Error('Chat changed during reload.');
                const loaded: unknown = await host.request('chat.snapshot', {});
                if (!loaded || typeof loaded !== 'object' || Array.isArray(loaded) || !('bound' in loaded) || typeof loaded.bound !== 'boolean'
                    || !('chat' in loaded) || !Array.isArray(loaded.chat) || !('chatMetadata' in loaded) || !loaded.chatMetadata || typeof loaded.chatMetadata !== 'object' || Array.isArray(loaded.chatMetadata)) {
                    throw Error('Invalid native chat snapshot after reload.');
                }
                if (previous !== chatSnapshot || selection !== snapshot || generation !== generationEpoch) throw Error('Chat changed during reload.');
                transientChatEpoch++;
                const next = freeze(loaded as typeof previous);
                chatSnapshot = next;
                extension_prompts = createPromptRegistry();
                host.publish?.('/script.js', 'chat', next.chat);
                host.publish?.('/script.js', 'chat_metadata', chatMetadataView ?? next.chatMetadata);
                host.publish?.('/script.js', 'extension_prompts', extension_prompts);
                await host.eventSource.emit(host.events.CHAT_CHANGED, selection?.chatId);
                if (chatSnapshot !== next) throw Error('Chat changed during reload.');
                if (selection && selection.characterId !== undefined && !selection.groupId) {
                    if (next.chat.length === 1) {
                        await host.eventSource.emit(host.events.MESSAGE_RECEIVED, 0, 'first_message');
                        await host.eventSource.emit(host.events.CHARACTER_MESSAGE_RENDERED, 0, 'first_message');
                    }
                    void host.eventSource.emit(host.events.CHAT_LOADED, { detail: { id: selection.chatId, character: selection.characters[selection.characterId] } }).catch(host.diagnostic);
                }
                return undefined;
            } finally {
                serverReloading = false;
            }
        };
    }
    Object.defineProperty(result, 'endSourceStream', { value: (owner: string) => {
        if (!sourceStream) return;
        if (sourceStream.owner !== owner) throw Error('Source stream draft belongs to another owner.');
        sourceStream.restore();
    } });
    type SourceStreamDraft = { from: number; messages: DisplayMessage[]; type?: SourceOrdinaryTranscriptPublication['type'] };
    let beginSourceStream = (_owner: string, _value: SourceStreamDraft): number => host.unsupported('source stream draft (actual browser display is not mounted)');
    Object.defineProperty(result, 'beginSourceStream', { value: (owner: string, value: SourceStreamDraft) => beginSourceStream(owner, value) });
    let publishOrdinaryTranscript = (_owner: string, _value: SourceOrdinaryTranscriptPublication): void => host.unsupported('source transcript publication (actual browser display is not mounted)');
    Object.defineProperty(result, 'publishOrdinaryTranscript', { value: (owner: string, value: SourceOrdinaryTranscriptPublication) => publishOrdinaryTranscript(owner, value) });
    if (!host.browserDataEnabled) {
        result.getCharacters = async () => {
            const work = nativeCharacterRefreshQueue.then(async () => {
                const current = state();
                const value: unknown = await host.request('characters.refresh', {});
                if (snapshot !== current) throw Error('Native character catalog changed while refreshing.');
                if (!value || typeof value !== 'object' || Array.isArray(value) || !('characters' in value) || !Array.isArray(value.characters)) throw Error('Invalid native character refresh response.');
                const rows = value.characters;
                const isCharacter = (row: unknown): row is { avatar: string; name: string } =>
                    !!row && typeof row === 'object' && !Array.isArray(row) && 'avatar' in row && typeof row.avatar === 'string' && row.avatar.endsWith('.png') && row.avatar.length <= 256
                    && !/[\\/\x00-\x1f\x7f]/.test(row.avatar) && 'name' in row && typeof row.name === 'string';
                if (rows.length > 512 || !rows.every(isCharacter) || new Set(rows.map(character => character.avatar)).size !== rows.length) throw Error('Invalid native character refresh response.');
                if ('characterId' in value && (typeof value.characterId !== 'number' || !Number.isSafeInteger(value.characterId))
                    || 'groupId' in value && typeof value.groupId !== 'string'
                    || 'groupMembers' in value && (!Array.isArray(value.groupMembers) || value.groupMembers.some(member => typeof member !== 'string'))
                    || 'chatId' in value && typeof value.chatId !== 'string') throw Error('Invalid native character refresh response.');
                const refreshed = value as { characters: Array<{ avatar: string; name: string }>; characterId?: number; groupId?: string; groupMembers?: string[]; chatId?: string };
                if (current.characterId !== undefined) {
                    const selected = current.characters[current.characterId];
                    if (!selected || !Number.isSafeInteger(refreshed.characterId) || refreshed.characterId! < 0 || refreshed.characterId! >= refreshed.characters.length
                        || refreshed.characters[refreshed.characterId!].avatar !== selected.avatar) throw Error('Native character refresh changed the selected character. Reload the conversation.');
                } else if (refreshed.characterId !== undefined || refreshed.groupId !== current.groupId
                    || JSON.stringify(refreshed.groupMembers) !== JSON.stringify(current.groupMembers)) throw Error('Native character refresh changed the selected group.');
                if (refreshed.chatId !== current.chatId) throw Error('Native character refresh changed the selected chat.');
                snapshot = freeze(refreshed);
                host.publish?.('/script.js', 'name2', result.name2);
            });
            nativeCharacterRefreshQueue = work.catch(() => {});
            await work;
        };
    }
    if (!(host.browserDataEnabled && host.browserHistory)) {
        result.getPastCharacterChats = async (characterId: unknown = null) => {
            const current = state();
            const index = characterId ?? current.characterId;
            const character = current.characters[index as number];
            if (!character || typeof character.avatar !== 'string' || !character.avatar) return [];
            const sourceCharacterId = character.avatar.endsWith('.png') ? character.avatar.slice(0, -4) : character.avatar;
            const value = await host.request('history.character.brief', { characterId: sourceCharacterId });
            if (snapshot !== current || current.characters[index as number] !== character) throw Error('Native character history selection changed during lookup.');
            if (!Array.isArray(value)) throw Error('Invalid source character history response.');
            const chats: Array<Record<string, unknown> & { file_name: string }> = [];
            for (const chat of value) {
                if (!chat || typeof chat !== 'object' || Array.isArray(chat)) throw Error('Invalid source character history entry.');
                const row = chat as Record<string, unknown>;
                if (typeof row.file_name !== 'string') throw Error('Invalid source character history filename.');
                chats.push(row as Record<string, unknown> & { file_name: string });
            }
            return chats.sort((first, second) => first.file_name.localeCompare(second.file_name)).reverse();
        };
    }
    if (host.browserDataEnabled && host.browserHistory) {
        result.getPastCharacterChats = async (characterId: unknown = null) => {
            const current = state();
            const index = characterId ?? current.characterId;
            const character = current.characters[index as number];
            if (!character || typeof character.avatar !== 'string' || !character.avatar) return [];
            const avatar = character.avatar;
            const sourceCharacterId = avatar.endsWith('.png') ? avatar.slice(0, -4) : avatar;
            const value = await host.browserHistory.getPastCharacterChats(sourceCharacterId);
            if (!Array.isArray(value)) throw Error('Invalid source character history response.');
            const chats: Array<Record<string, unknown> & { file_name: string }> = [];
            for (const chat of value) {
                if (!chat || typeof chat !== 'object' || Array.isArray(chat)) throw Error('Invalid source character history entry.');
                const row = chat as Record<string, unknown>;
                if (typeof row.file_name !== 'string') throw Error('Invalid source character history filename.');
                chats.push(row as Record<string, unknown> & { file_name: string });
            }
            return chats.sort((first, second) => first.file_name.localeCompare(second.file_name)).reverse();
        };
    }
    if (host.browserMacros) {
        result.getCharacterCardFieldsLazy = ({ chid = undefined }: { chid?: number } = {}) => {
            state();
            if (!chatSnapshot) return host.unsupported('getCharacterCardFieldsLazy (native metadata snapshot is not loaded)');
            return host.browserMacros.getCharacterCardFieldsLazy(chid);
        };
        result.getCharacterCardFields = (options?: { chid?: number }) => {
            const lazy = result.getCharacterCardFieldsLazy(options);
            // Eager source order includes greetings even when callers use only a subset.
            return {
                system: lazy.system, mesExamples: lazy.mesExamples,
                description: lazy.description, personality: lazy.personality,
                persona: lazy.persona, scenario: lazy.scenario,
                jailbreak: lazy.jailbreak, version: lazy.version,
                charDepthPrompt: lazy.charDepthPrompt, creatorNotes: lazy.creatorNotes,
                firstMessage: lazy.firstMessage, alternateGreetings: lazy.alternateGreetings,
            };
        };
    }
    if (host.browserDisplay) {
        result.messageFormatting = host.browserDisplay.messageFormatting;
        result.reloadMarkdownProcessor = host.browserDisplay.reloadMarkdownProcessor;
        type MessageMutation = { id: number; row?: HTMLElement; owner: NonNullable<typeof chatSnapshot>; current: NonNullable<typeof chatSnapshot>; epoch: number; busy: boolean; failed: boolean; removed?: boolean; assertMove?: () => void };
        type MessageEditor = MessageMutation & { row: HTMLElement; input: HTMLTextAreaElement; actions: HTMLElement };
        let editor: MessageEditor | undefined;
        type ReasoningEditor = { state: MessageMutation; row: HTMLElement; input: HTMLTextAreaElement; details: HTMLElement; actions: HTMLElement };
        let reasoningEditor: ReasoningEditor | undefined;
        let reasoningOwner: MessageMutation | undefined;
        const visibilityOwners = new WeakMap<HTMLElement, DisplayMessage>();
        const checkpointOwners = new WeakMap<HTMLElement, DisplayMessage>();
        const checkpointPrompts = new Set<{ completeCancelled(): Promise<unknown> }>();
        let disposed = false;
        let restoreToolInvocation: (() => void) | undefined;
        let swipePicker: any;
        const promptDocument = w.document;
        const catalogRoot = promptDocument?.documentElement;
        let characterRefreshQueue: Promise<void> = Promise.resolve();
        const installCharacterRow = (index: number, row: any, assertActive: () => void, scopedScripts?: any[]) => {
                if (typeof w.DOMPurify?.sanitize !== 'function' || w.DOMPurify.isSupported !== true) return host.unsupported('getOneCharacter (supported source DOMPurify is not bound)');
                const character = { ...row, name: w.DOMPurify.sanitize(row.name) };
                // The native chat binding remains authoritative; never manufacture
                // a conversation for a character opened without a selected chat.
                if (Object.hasOwn(character, 'chat')) character.chat = String(character.chat);
                assertActive();
                freeze(character);
                if (scopedScripts) host.editRegex.replaceScopedScripts(freeze(scopedScripts));
                host.browserDisplay.updateCharacter?.(character.avatar, character.name);
                characterRows![index] = character;
                characterCatalogRevision++;
                if (state().characterId === index) host.publish?.('/script.js', 'name2', result.name2);
                return character;
        };
        const attachmentUploads = new Set<AbortController>();
        let cancelEmbedChooser: (() => void) | undefined;
        let bankManager: ReturnType<typeof installBrowserDataBank>;
        const bankPrompts = new Set<{ completeCancelled(): Promise<unknown> }>();
        let attachmentEpoch = 0;
        const cancelAttachmentUploads = () => {
            attachmentEpoch++;
            cancelEmbedChooser?.();
            for (const prompt of bankPrompts) void prompt.completeCancelled().catch(host.diagnostic);
            bankManager?.close();
            for (const controller of attachmentUploads) controller.abort();
            attachmentUploads.clear();
        };
        const populateFileAttachment = async (message: DisplayMessage, input: HTMLInputElement) => {
            const epoch = attachmentEpoch;
            const assertActive = () => {
                if (disposed || w.document !== promptDocument || promptDocument.defaultView !== w || w.parent !== w || epoch !== attachmentEpoch
                    || typeof host.isManagedBrowserActive === 'function' && !host.isManagedBrowserActive()) throw Error('Source attachment owner was stopped or replaced. Inspect uploaded files; do not replay.');
                if (host.browserDataEnabled !== true || host.filesEnabled !== true || typeof host.uploadMessageAttachments !== 'function') return host.unsupported('populateFileAttachment (account data and files approval are required)');
            };
            assertActive();
            if (Object.isFrozen(message) || message.extra && typeof message.extra === 'object' && (Object.isFrozen(message.extra) || Array.isArray(message.extra.files) && Object.isFrozen(message.extra.files) || Array.isArray(message.extra.media) && Object.isFrozen(message.extra.media))) throw Error('populateFileAttachment requires a caller-owned mutable message, not the immutable transcript.');
            const controller = new AbortController();
            attachmentUploads.add(controller);
            try {
                const uploaded = input === attachmentUi?.input
                    ? await takeComposerAttachments!(controller.signal, false)
                    : await host.uploadMessageAttachments(input.files, result.name2, controller.signal);
                if (!uploaded) return;
                assertActive();
                if (!message.extra || typeof message.extra !== 'object') message.extra = {};
                if (uploaded.files.length) {
                    if (!Array.isArray(message.extra.files)) message.extra.files = [];
                    (message.extra.files as unknown[]).push(...uploaded.files);
                }
                if (uploaded.media.length) {
                    if (!Array.isArray(message.extra.media)) message.extra.media = [];
                    (message.extra.media as unknown[]).push(...uploaded.media);
                    message.extra.media_index = (message.extra.media as unknown[]).length - 1;
                    message.extra.inline_image = true;
                }
            } finally { attachmentUploads.delete(controller); }
        };
        Object.defineProperty(result, 'getPromptManagerContext', { value: () => {
            if (disposed || !promptDocument || w.document !== promptDocument || promptDocument.defaultView !== w || w.parent !== w || !chatSnapshot) return host.unsupported('promptManager.getPromptCollection (owning browser conversation is not active)');
            return state();
        } });
        const assertAvatarOwner = (operation: string) => {
            const document = w.document;
            if (disposed || host.browserDataEnabled !== true || !snapshot || document !== promptDocument || document.defaultView !== w || w.parent !== w
                || typeof host.isManagedBrowserActive === 'function' && !host.isManagedBrowserActive()) return host.unsupported(`${operation} (approved owning browser catalog is not active)`);
        };
        const refreshedCatalog = (value: any, assertActive: () => void) => {
            if (!value || typeof value !== 'object' || Array.isArray(value) || !Array.isArray(value.characters) || value.characters.length > 512) throw Error('Invalid native character refresh receipt.');
            const current = state();
            if (value.groupId !== current.groupId || value.chatId !== current.chatId || value.temporary !== current.temporary) throw Error('Character refresh receipt changed the approved selection.');
            const previousAvatar = current.characterId === undefined ? undefined : characterRows?.[current.characterId]?.avatar;
            if (current.characterId !== undefined && typeof previousAvatar !== 'string') throw Error('Selected character is missing from the current catalog.');
            if (value.characterId !== undefined && (!Number.isSafeInteger(value.characterId) || value.characterId < 0 || value.characterId >= value.characters.length)) throw Error('Invalid selected character index in refresh receipt.');
            const nextAvatar = value.characterId === undefined ? undefined : value.characters[value.characterId]?.avatar;
            if (previousAvatar !== nextAvatar) throw Error('Character refresh receipt changed the selected character.');
            if (value.groupId !== undefined && (!Array.isArray(value.groupMembers) || value.groupMembers.some((avatar: unknown) => typeof avatar !== 'string' || !avatar.endsWith('.png') || avatar.length > 256 || /[\\/\x00-\x1f\x7f]/.test(avatar)))) throw Error('Invalid selected group members in refresh receipt.');
            if (value.characterId !== undefined && !Array.isArray(value.scopedScripts) || value.characterId === undefined && Object.hasOwn(value, 'scopedScripts')) throw Error('Invalid selected character scopes in refresh receipt.');
            if (typeof w.DOMPurify?.sanitize !== 'function' || w.DOMPurify.isSupported !== true) return host.unsupported('getCharacters (supported source DOMPurify is not bound)');
            const avatars = new Set<string>();
            const rows = value.characters.map((row: any) => {
                if (!row || typeof row !== 'object' || Array.isArray(row) || typeof row.avatar !== 'string' || !row.avatar.endsWith('.png') || row.avatar.length > 256 || /[\\/\x00-\x1f\x7f]/.test(row.avatar) || avatars.has(row.avatar) || typeof row.name !== 'string' || row.name.length > 65_536) throw Error('Invalid character in refresh receipt.');
                avatars.add(row.avatar);
                const character = { ...row, name: w.DOMPurify.sanitize(row.name) };
                if (Object.hasOwn(character, 'chat')) character.chat = String(character.chat);
                assertActive();
                return freeze(character);
            });
            const characters: any[] = Array(rows.length);
            for (let index = 0; index < characters.length; index++) Object.defineProperty(characters, index, { enumerable: true, get: () => rows[index] });
            const selection = { ...value };
            delete selection.scopedScripts;
            return { rows, snapshot: freeze({ ...selection, characters }), scopedScripts: value.scopedScripts };
        };
        // The edit receipt closes bridge authority. Update the local row for final
        // listeners without a second fetch or granting any new scoped scripts.
        if (host.browserDataEnabled) host.bindEditedCard?.((index: number, previous: object, row: any) => installCharacterRow(index, row, () => {
            assertAvatarOwner('char-update');
            if (promptDocument.documentElement !== catalogRoot || characterRows?.[index] !== previous) throw Error('Character catalog changed during publication.');
        }));
        if (host.browserDataEnabled) result.selectCharacterById = async (id: unknown) => {
            assertAvatarOwner('selectCharacterById');
            if (typeof id !== 'string' && typeof id !== 'number') return;
            const index = Number(id);
            if (!Number.isSafeInteger(index) || index < 0 || String(index) !== String(id)) return;
            const avatar = characterRows?.[index]?.avatar;
            if (!avatar || !snapshot!.groupId && snapshot!.characterId === index) return;
            if (conditionalSave || result.isGenerating() || askSpeaker !== undefined || editor || reasoningOwner || attachmentHook) return;
            if (promptDocument.documentElement !== catalogRoot) return host.unsupported('selectCharacterById (owning browser catalog was replaced)');
            const receipt = await host.request('characters.select', { index, avatar });
            if (receipt?.fresh !== true || receipt.requiresReview !== true || receipt.avatar !== avatar || !receipt.selectRevision) {
                throw Error('Character selection was not confirmed. Review the runtime target before continuing.');
            }
        };
        if (host.browserDataEnabled) {
            const open = async (target: { index: number } | { groupId: string }, chatId?: string, signal?: AbortSignal) => {
                assertAvatarOwner('chat selection');
                if (promptDocument.documentElement !== catalogRoot || conditionalSave || result.isGenerating() || askSpeaker !== undefined || editor || reasoningOwner || attachmentHook) {
                    throw Error('Chat selection requires the current idle browser document.');
                }
                if (signal?.aborted) throw signal.reason;
                const explicit = chatId !== undefined;
                if (explicit && (typeof chatId !== 'string' || !chatId)) throw Error('Expected a chat ID.');
                const current = snapshot!;
                const avatar = 'index' in target ? characterRows?.[target.index]?.avatar : undefined;
                if ('index' in target) {
                    if (!avatar) throw Error('Character is not in the loaded catalog.');
                    if (!current.groupId && current.characterId === target.index && current.chatId && (!explicit || current.chatId === chatId)) {
                        await result.reloadSlashChat(signal);
                        return;
                    }
                } else if (target.groupId === current.groupId && (!explicit || chatId === current.chatId)) return;
                const args = 'index' in target ? { index: target.index, avatar } : target;
                const receipt = await host.request('chats.select', explicit ? { ...args, chatId } : args);
                if (receipt?.fresh !== true || receipt.requiresReview !== true || !receipt.selectRevision || explicit && receipt.chatId !== chatId
                    || ('index' in target ? receipt.avatar !== avatar : receipt.groupId !== target.groupId || !receipt.chatId)) {
                    throw Error('Conversation selection was not confirmed. Inspect the target before continuing.');
                }
            };
            Object.defineProperty(result, 'openSourceChat', { value: open });
            result.openCharacterChat = async (chatId: string) => {
                if (snapshot?.characterId === undefined || snapshot.groupId || !chatId) throw Error('Opening a chat requires a selected character and chat ID.');
                await open({ index: snapshot.characterId }, chatId);
            };
            result.renameChat = async (oldFileName: string, newName: string) => {
                assertAvatarOwner('renameChat');
                if (promptDocument.documentElement !== catalogRoot || conditionalSave || result.isGenerating() || askSpeaker !== undefined || editor || reasoningOwner || attachmentHook) throw Error('Chat rename requires the current idle browser document.');
                if (typeof host.renameChat !== 'function') return host.unsupported('renameChat (approved chat renaming is not bound)');
                await host.renameChat(oldFileName, newName);
            };
        }
        if (host.browserDataEnabled) result.getCharacters = async () => {
            const assertActive = () => {
                assertAvatarOwner('getCharacters');
                if (promptDocument.documentElement !== catalogRoot || !characterRows) return host.unsupported('getCharacters (owning browser catalog was replaced)');
            };
            assertActive();
            if (conditionalSave || result.isGenerating() || askSpeaker !== undefined || editor || reasoningOwner || attachmentHook || sourceStream || toolInvocationOperation) throw Error('Character catalog refresh requires the current idle browser owner.');
            const work = characterRefreshQueue.then(async () => {
                assertActive();
                const value = await host.request('characters.refresh', {});
                assertActive();
                const refreshed = refreshedCatalog(value, assertActive);
                assertActive();
                if (refreshed.scopedScripts !== undefined) {
                    if (typeof host.editRegex?.replaceScopedScripts !== 'function') return host.unsupported('getCharacters (selected character regex refresh is not bound)');
                    host.editRegex.replaceScopedScripts(freeze(refreshed.scopedScripts));
                }
                assertActive();
                const selected = refreshed.snapshot.characterId === undefined ? undefined : refreshed.rows[refreshed.snapshot.characterId];
                if (selected) host.browserDisplay.updateCharacter?.(selected.avatar, selected.name);
                characterRows = refreshed.rows;
                snapshot = refreshed.snapshot;
                characterCatalogRevision++;
                if (selected) host.publish?.('/script.js', 'name2', result.name2);
            });
            characterRefreshQueue = work.catch(() => {});
            await work;
        };
        if (host.browserDataEnabled) result.getOneCharacter = async (avatar: unknown) => {
            const assertActive = () => {
                assertAvatarOwner('getOneCharacter');
                if (promptDocument.documentElement !== catalogRoot || !characterRows) return host.unsupported('getOneCharacter (owning browser catalog was replaced)');
            };
            assertActive();
            if (typeof avatar !== 'string' || !avatar.endsWith('.png') || !avatar.slice(0, -4) || avatar.length > 256 || avatar !== avatar.trim() || /[\\/\x00-\x1f\x7f]/.test(avatar)) throw TypeError('getOneCharacter requires a bounded native character avatar filename.');
            const work = characterRefreshQueue.then(async () => {
                assertActive();
                const index = characterRows!.findIndex(character => character.avatar === avatar);
                if (index < 0) throw Error('Character is not in the owning browser catalog. Reload before refreshing it.');
                const receipt = await host.request('characters.refreshOne', { avatar });
                assertActive();
                const row = receipt?.character;
                const selected = !snapshot!.groupId && snapshot!.characterId === index;
                if (!row || typeof row !== 'object' || Array.isArray(row) || row.avatar !== avatar || typeof row.name !== 'string'
                    || selected && !Array.isArray(receipt.scopedScripts) || !selected && Object.hasOwn(receipt, 'scopedScripts')) throw Error('Invalid source character refresh receipt.');
                installCharacterRow(index, row, assertActive, selected ? receipt.scopedScripts : undefined);
            });
            // A failed read does not poison later explicit reads or replay itself.
            characterRefreshQueue = work.catch(() => {});
            await work;
        };
        result.getCurrentChatDetails = () => {
            assertAvatarOwner('getCurrentChatDetails');
            const current = state(), character = current.characters[current.characterId!];
            if (!character && !current.groupId) return { sessionName: '', group: null, characterName: '', avatarImgURL: '' };
            const group = current.groupId ? host.getSourceGroups().find((group: any) => group.id === current.groupId) : null;
            return {
                // Explicit native selection outranks the descriptor's last-opened
                // chat, which need not be the conversation admitted to this realm.
                sessionName: current.chatId ?? (current.groupId ? group?.chat_id : character.chat),
                group,
                characterName: current.groupId ? group?.name : character.name,
                avatarImgURL: current.groupId ? group?.avatar_url : result.getThumbnailUrl('avatar', character.avatar),
            };
        };
        const prepareAvatarTemplates = () => {
            const document: Document = w.document;
            // Small source-derived templates only; never restore the upstream SPA.
            const ensureTemplate = (id: string, html: () => string) => {
                if (document.getElementById(id)) return;
                const node = document.createElement('div'); node.id = id; node.className = 'template_element'; node.hidden = true;
                node.innerHTML = html(); document.body.append(node);
            };
            ensureTemplate('inline_avatar_template', () => '<div class="avatar inline_avatar flex alignitemscenter textAlignCenter"><img src=""></div>');
            ensureTemplate('group_avatars_template', () => [1, 2, 3, 4].map(count => `<div class="avatar avatar_collage collage_${count}">${Array.from({ length: count }, (_, index) => `<img alt="img${index + 1}" class="img_${index + 1}" src="">`).join('')}</div>`).join(''));
            ensureTemplate('group_list_template', () => '<div class="group_select entity_block flex-container wide100p alignitemsflexstart"><div class="avatar"><img src=""></div><div class="flex-container wide100pLess70px gap5px group_select_container"><div class="wide100p group_name_block character_name_block"><div class="ch_name"></div><small class="ch_additional_info group_select_counter"></small></div><small class="character_name_block_sub_line" data-i18n="in this group">in this group</small><i class="group_fav_icon fa-solid fa-star"></i><input class="ch_fav" value="" hidden><div class="group_select_block_list ch_description"></div><div class="tags tags_inline"></div></div></div>');
            ensureTemplate('tag_template', () => '<span id="" class="tag"><span class="tag_name"></span><i class="fa-solid fa-circle-xmark tag_remove"></i></span>');
            if (!document.getElementById('native-avatar-list-styles')) {
                const style = document.createElement('style'); style.id = 'native-avatar-list-styles';
                style.nonce = document.querySelector<HTMLStyleElement>('style[nonce]')?.nonce ?? '';
                style.textContent = '.inline_avatar{display:inline-flex;align-items:center;justify-content:center;width:40px;height:40px;border-radius:50%;vertical-align:middle;margin:4px}.inline_avatar>img{width:100%;height:100%;object-fit:cover;border-radius:inherit}.inline_avatar.is_fav{outline:2px solid var(--golden,currentColor)}.inline_avatar.interactable{cursor:pointer}.avatar_collage{position:relative;overflow:hidden}.avatar_collage img{position:absolute;object-fit:cover;border-radius:0}.collage_1 img{inset:0;width:100%;height:100%}.collage_2 img{top:0;width:50%;height:100%}.collage_2 .img_1,.collage_3 .img_1,.collage_4 .img_1{left:0}.collage_2 .img_2,.collage_3 .img_2,.collage_4 .img_2{left:50%}.collage_3 img,.collage_4 img{top:0;width:50%;height:50%}.collage_3 .img_3{left:0;top:50%;width:100%}.collage_4 .img_3{left:0;top:50%}.collage_4 .img_4{left:50%;top:50%}';
                style.textContent += '.group_select.entity_block{display:flex;align-items:flex-start;gap:10px;padding:8px;max-width:100%;box-sizing:border-box}.group_select.entity_block>.avatar,.group_select.entity_block>.missing-avatar{flex:0 0 60px;width:60px;height:60px}.group_select.entity_block>.avatar>img{width:100%;height:100%;object-fit:cover}.group_select_container{display:flex;flex-wrap:wrap;gap:5px;min-width:0;flex:1}.group_name_block{display:flex;align-items:baseline;justify-content:space-between;gap:8px;width:100%}.group_select.entity_block .ch_name{font-weight:bold;overflow-wrap:anywhere}.group_select.entity_block .ch_additional_info,.group_select.entity_block .character_name_block_sub_line{opacity:.7}.group_select_block_list,.group_select.entity_block .tags{width:100%;overflow-wrap:anywhere}.group_select.entity_block .tags{display:flex;gap:4px;flex-wrap:wrap}.group_select.entity_block .tag{display:inline-flex;align-items:center;border:1px solid currentColor;border-radius:4px;padding:1px 5px;font-size:.85em}.group_select.entity_block .placeholder-expander{cursor:pointer}.group_select.entity_block .placeholder-expander:focus-visible{outline:2px solid currentColor;outline-offset:2px}.group_select.entity_block.is_fav .ch_name{color:var(--golden,currentColor)}';
                document.head.append(style);
            }
        };
        const projectListAvatar = (url: string) => {
            if (typeof w.__extensionAvatarUrl !== 'function') return host.unsupported('group avatar (admitted avatar pixels are not bound)');
            const image = w.__extensionAvatarUrl(url);
            if (image === url && /^\/?user/.test(url)) return host.unsupported('group avatar (group image was not admitted to this browser context)');
            return image;
        };
        const getGroupAvatar = (group: any) => {
            assertAvatarOwner('getGroupAvatar');
            prepareAvatarTemplates();
            const document: Document = w.document;
            const single = (source: string, title?: string) => {
                const avatar = document.createElement('div'), image = document.createElement('img');
                avatar.className = 'avatar';
                if (title !== undefined) avatar.title = title;
                image.src = projectListAvatar(source); avatar.append(image);
                assertAvatarOwner('getGroupAvatar'); return w.jQuery(avatar);
            };
            if (!group) return single(result.default_avatar);
            const url = group.avatar_url;
            if (url && Object.keys(url).length && (host.utils.isDataURL(url) || url.startsWith('user') || url.startsWith('/user'))) return single(url, `[Group] ${group.name}`);
            const avatars: string[] = [];
            if (Array.isArray(group.members)) for (const member of group.members) {
                const character = state().characters.find((row: any) => row.avatar === member);
                if (character && character.avatar !== 'none') avatars.push(result.getThumbnailUrl('avatar', character.avatar));
                if (avatars.length === 4) break;
            }
            if (!avatars.length) {
                const missing = document.createElement('div'); missing.className = 'missing-avatar fa-solid fa-user-slash';
                assertAvatarOwner('getGroupAvatar'); return w.jQuery(missing);
            }
            const collage = w.jQuery(`#group_avatars_template .collage_${avatars.length}`).clone();
            for (let index = 0; index < avatars.length; index++) collage.find(`.img_${index + 1}`).attr('src', avatars[index]);
            collage.attr('title', `[Group] ${group.name}`);
            assertAvatarOwner('getGroupAvatar'); return collage;
        };
        // Exposed by group-chats.js only, not an invented public script.js export.
        Object.defineProperty(result, 'getGroupAvatar', { value: getGroupAvatar });
        const expandedGroupTags = new Set<unknown>();
        // Only the source group's inline-list branch. No filter manager, tag
        // mutation actions or general tag-editor API is implied by this renderer.
        const renderGroupTags = (element: any, entityId: unknown, forceExpanded = false) => {
            assertAvatarOwner('getGroupBlock');
            const key = host.tags.getTagKeyForEntity(entityId);
            const tags = host.tags.getTagsList(key).filter((tag: any) => !tag.is_hidden_on_character_card);
            const expanded = forceExpanded || element.hasClass('tags-expanded') || expandedGroupTags.has(key);
            const mandatory = (tag: any) => tag.folder_type !== undefined && tag.folder_type !== 'NONE' || tag.filter_state && tag.filter_state !== 'UNDEFINED';
            const slots = Math.max((expanded ? Number.MAX_SAFE_INTEGER : 50) - tags.reduce((count: number, tag: any) => count + Number(!!mandatory(tag)), 0), 0);
            let printed = 0, skipped = 0;
            const prepared = w.jQuery(w.document.createElement('div')), seen = new Set<string>();
            const append = (tag: any) => {
                if (seen.has(tag.id)) return;
                seen.add(tag.id);
                const node = w.jQuery('#tag_template .tag').clone().attr('id', tag.id);
                node.css('background-color', tag.color).css('color', tag.color2);
                node.find('.tag_name').text(tag.name); node.find('.tag_remove').hide();
                if (tag.class) node.addClass(tag.class);
                if (tag.title) node.attr('title', tag.title);
                if (tag.icon) {
                    const translate = host.getContext?.().t;
                    node.find('.tag_name').text('').attr('title', `${typeof translate === 'function' ? translate(tag.name) : tag.name} ${tag.title || ''}`.trim()).addClass(tag.icon);
                    node.addClass('actionable');
                }
                prepared.append(node);
                return node;
            };
            for (const tag of tags) {
                if (mandatory(tag) || printed++ < slots) append(tag);
                else skipped++;
            }
            if (skipped) {
                const id = `placeholder_${host.utils.uuidv4()}`;
                const placeholder = append({ id, name: '...', title: `${skipped} tags not displayed.\n\nClick to expand remaining tags.`, color: 'transparent', class: 'placeholder-expander' });
                const expand = (event: Event) => {
                    assertAvatarOwner('getGroupBlock');
                    event.stopPropagation();
                    renderGroupTags(element, entityId, true);
                };
                placeholder.addClass('clickable-action interactable').attr({ role: 'button', tabindex: '0' }).on('click', expand)
                    .on('keydown', (event: KeyboardEvent) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); expand(event); } });
            }
            assertAvatarOwner('getGroupBlock');
            if (forceExpanded) { element.addClass('tags-expanded'); expandedGroupTags.add(key); }
            element.empty().append(prepared.children());
        };
        Object.defineProperty(result, 'getGroupBlock', { value: (group: any) => {
            assertAvatarOwner('getGroupBlock');
            prepareAvatarTemplates();
            const names: string[] = [];
            if (Array.isArray(group.members) && group.members.length) for (const member of group.members) {
                const character = state().characters.find((row: any) => row.avatar === member || row.name === member);
                if (character) names.push(character.name);
            }
            const template = w.jQuery('#group_list_template .group_select').clone();
            template.data('id', group.id).attr('data-grid', group.id);
            template.find('.ch_name').text(group.name).attr('title', `[Group] ${group.name}`);
            template.find('.group_fav_icon').css('display', 'none'); template.addClass(group.fav ? 'is_fav' : '');
            template.find('.ch_fav').val(String(group.fav));
            const t = host.getContext?.().t;
            template.find('.group_select_counter').text(`${names.length} ${typeof t === 'function' ? names.length !== 1 ? t`characters` : t`character` : names.length !== 1 ? 'characters' : 'character'}`);
            template.find('.character_name_block_sub_line').text(typeof t === 'function' ? t`in this group` : 'in this group');
            template.find('.group_select_block_list').text(names.join(', '));
            renderGroupTags(template.find('.tags'), group.id);
            template.find('.avatar').replaceWith(getGroupAvatar(group));
            assertAvatarOwner('getGroupBlock');
            return template;
        } });
        result.buildAvatarList = (block: any, entities: any[], { templateId = 'inline_avatar_template', empty = true, interactable = false, highlightFavs = true }: any = {}) => {
            assertAvatarOwner('buildAvatarList');
            prepareAvatarTemplates();
            const prepared: any[] = [];
            for (const entity of entities) {
                const id = entity.id, item = entity.item;
                const avatar = w.jQuery(`#${templateId} .avatar`).clone();
                avatar.attr('data-type', entity.type).attr('data-chid', id);
                if (entity.type !== 'group') {
                    const image = entity.type === 'persona' ? result.getThumbnailUrl('persona', item.avatar)
                        : item.avatar !== undefined && item.avatar != 'none' ? result.getThumbnailUrl('avatar', item.avatar) : projectListAvatar(result.default_avatar);
                    avatar.find('img').attr('src', image).attr('alt', item.name);
                }
                avatar.attr('title', `[Character] ${item.name}\nFile: ${item.avatar}`);
                if (highlightFavs) { avatar.toggleClass('is_fav', item.fav || item.fav == 'true'); avatar.find('.ch_fav').val(item.fav); }
                if (entity.type === 'group') {
                    const group = getGroupAvatar(item);
                    avatar.addClass(group.attr('class')).empty().append(group.children());
                    avatar.attr({ 'data-grid': id, 'data-chid': null }).attr('title', `[Group] ${item.name}`);
                } else if (entity.type === 'persona') {
                    avatar.attr({ 'data-pid': id, 'data-chid': null }).attr('title', `[Persona] ${item.name}\nFile: ${item.avatar}`);
                }
                if (interactable) avatar.addClass('interactable').toggleClass('character_select', entity.type === 'character').toggleClass('group_select', entity.type === 'group');
                prepared.push(avatar);
            }
            // A missing/unapproved image or caller coercion cannot partially
            // replace an already displayed list, or publish after retirement.
            assertAvatarOwner('buildAvatarList');
            if (empty) block.empty();
            for (const avatar of prepared) block.append(avatar);
        };
        const hotswapTargets = new WeakMap<Element, { index: number } | { groupId: string }>();
        const hotswapContainers = new WeakSet<Element>();
        let hotswapSelection: AbortController | undefined;
        w.addEventListener('pagehide', () => hotswapSelection?.abort(), { once: true });
        Object.defineProperty(result, 'favsToHotswap', { value: async () => {
            assertAvatarOwner('favsToHotswap');
            const { field, order, rule } = host.getEntitySortSettings();
            const entities = [
                ...result.characters.map((item: any, index: number) => result.characterToEntity(item, index)),
                ...host.getSourceGroups().map((item: any) => result.groupToEntity(item)),
            ];
            // Source sorts the whole unfiltered catalog before taking 25 favorites.
            if (order === 'random') {
                for (let index = entities.length - 1; index > 0; index--) {
                    const other = Math.floor(Math.random() * (index + 1));
                    [entities[index], entities[other]] = [entities[other], entities[index]];
                }
            } else {
                const compare = (first: any, second: any) => {
                    const a = first[field], b = second[field];
                    if (field === 'create_date') {
                        const left = host.utils.timestampToMoment(a), right = host.utils.timestampToMoment(b);
                        return left.isBefore(right) ? -1 : left.isAfter(right) ? 1 : 0;
                    }
                    if (rule === 'boolean') {
                        if (a === true || a === 'true') return 1;
                        if (b === true || b === 'true') return -1;
                        if (a && !b) return -1;
                        if (!a && b) return 1;
                        if (a === b) return 0;
                        return a < b ? -1 : 1;
                    }
                    return typeof a === 'string' ? a.localeCompare(b) : a - b;
                };
                entities.sort((a: any, b: any) => order === 'asc' ? compare(a.item, b.item) : compare(b.item, a.item));
            }
            const favorites = entities.filter((entity: any) => entity.item.fav || entity.item.fav == 'true').slice(0, 25);
            let panel = promptDocument.getElementById('right-nav-panel');
            const detachedPanel = !panel;
            if (!panel) { panel = promptDocument.createElement('nav'); panel.id = 'right-nav-panel'; panel.setAttribute('aria-label', 'Favorite characters and groups'); }
            let container = panel.querySelector('.hotswap');
            const detachedContainer = !container;
            if (!container) { container = promptDocument.createElement('div'); container.className = 'hotswap'; container.setAttribute('no_favs', 'Favorite characters to see them here.'); }
            if (favorites.length) result.buildAvatarList(w.jQuery(container), favorites, { interactable: true, highlightFavs: false });
            else {
                if (typeof w.DOMPurify?.sanitize !== 'function') return host.unsupported('favsToHotswap (source DOMPurify is not bound)');
                const message = w.DOMPurify.sanitize(container.getAttribute('no_favs'));
                assertAvatarOwner('favsToHotswap');
                container.innerHTML = `<small><span><i class="fa-solid fa-star"></i>&nbsp;${message}</span></small>`;
            }
            assertAvatarOwner('favsToHotswap');
            if (detachedContainer) panel.append(container);
            if (detachedPanel) promptDocument.body.prepend(panel);
            for (let index = 0; index < favorites.length; index++) {
                const entity = favorites[index];
                hotswapTargets.set(container.children[index], entity.type === 'group' ? { groupId: entity.id } : { index: entity.id });
            }
            if (!hotswapContainers.has(container)) {
                hotswapContainers.add(container);
                container.addEventListener('click', (event: MouseEvent) => {
                    const avatar = (event.target as Element)?.closest?.('.interactable');
                    const target = avatar && container.contains(avatar) ? hotswapTargets.get(avatar) : undefined;
                    if (!target || hotswapSelection) return;
                    const controller = new AbortController(); hotswapSelection = controller;
                    void result.openSourceChat(target, undefined, controller.signal).catch((error: unknown) => { if (!controller.signal.aborted) host.diagnostic(error); })
                        .finally(() => { if (hotswapSelection === controller) hotswapSelection = undefined; });
                });
            }
        } });
        result.getFirstDisplayedMessageId = () => {
            const document: Document | undefined = w.document;
            if (disposed || !document || document.defaultView !== w || w.parent !== w || !chatSnapshot) return host.unsupported('getFirstDisplayedMessageId (isolated browser chat context is not loaded)');
            let firstId = Infinity;
            for (const element of Array.from(document.querySelectorAll<HTMLElement>('#chat .mes'))) {
                const messageId = Number(element.getAttribute('mesid'));
                if (!Number.isNaN(messageId) && messageId < firstId) firstId = messageId;
            }
            return firstId;
        };
        const mediaUrl = (value: unknown): string => {
            if (typeof value !== 'string' || !value || value.length > 12 * 1024 * 1024) return host.unsupported('source media URL is missing or oversized');
            if (/^(?:https?:|blob:|data:(?:image|audio|video)\/)/i.test(value) || /^\/?user\/(?:images|files)\//.test(value)) return value;
            return host.unsupported('source media URL has no approved native or browser resource');
        };
        const mediaInput = (message: DisplayMessage, skipEmptyMediaUrls = false): DisplayMessage => {
            const extra = message.extra;
            if (!extra) return message;
            const hasAttachments = extra.image || extra.video || extra.file || Array.isArray(extra.image_swipes) && extra.image_swipes.length || Array.isArray(extra.media) && extra.media.length || Array.isArray(extra.files) && extra.files.length;
            if (hasAttachments && !host.browserMedia) return host.unsupported('addOneMessage (source media and file UI lifecycle is not bound)');
            if (extra.image) mediaUrl(extra.image);
            if (extra.video) mediaUrl(extra.video);
            if (Array.isArray(extra.image_swipes)) for (const url of extra.image_swipes) if (typeof url === 'string' && url) mediaUrl(url);
            if (Array.isArray(extra.media)) for (const entry of extra.media) {
                if (skipEmptyMediaUrls && entry && typeof entry === 'object' && entry.url === '') continue;
                mediaUrl(entry.url);
            }
            return message;
        };
        const unlinkCandidate = (message: DisplayMessage) => {
            const sourceExtra = message.extra;
            const candidate: DisplayMessage = { ...message, ...(sourceExtra ? { extra: { ...sourceExtra } } : {}) };
            if (sourceExtra && candidate.extra) {
                if (Array.isArray(sourceExtra.files)) candidate.extra.files = sourceExtra.files.slice();
                if (Array.isArray(sourceExtra.media)) candidate.extra.media = sourceExtra.media.map(entry => entry && typeof entry === 'object' ? { ...entry } : entry);
            }
            mediaInput(candidate, true);
            result.ensureMessageMediaIsArray(candidate);
            return candidate;
        };
        let mediaReads = Promise.resolve();
        let mediaEpoch = 0;
        const readFile = async (url: string, epoch = mediaEpoch) => {
            const active = () => !disposed && epoch === mediaEpoch;
            if (!active()) throw Error('The source browser file display was replaced.');
            if (typeof url !== 'string' || !url || url.length > 12 * 1024 * 1024) throw Error('The source attachment URL is missing or oversized.');
            if (/^\/?user\//.test(url) || /^\/?users\/files\//.test(url)) {
                const fileUrl = url.replace(/^(\/?)users\/files\//, '$1user/files/');
                const task = mediaReads.then(async () => {
                    if (!active()) throw Error('The source browser file display was replaced.');
                    const value = await host.request('files.readText', { url: fileUrl });
                    if (!active()) throw Error('The source browser file display was replaced.');
                    if (!value || value.url !== fileUrl || typeof value.text !== 'string' || !Number.isInteger(value.byteLength) || value.byteLength < 0 || value.byteLength > 8 * 1024 * 1024) throw Error('Invalid native attachment text.');
                    return value.text;
                });
                mediaReads = task.then(() => {}, () => {});
                return task;
            }
            if (!/^(?:https?:|blob:|data:)/i.test(url)) throw Error('The source attachment URL has no approved native or browser resource.');
            const response = await w.fetch(url, { method: 'GET', cache: 'force-cache', credentials: 'omit', redirect: 'error' });
            if (!response.ok) {
                await response.body?.cancel();
                throw Error(`Could not download file: HTTP ${response.status}`);
            }
            const reader = response.body?.getReader();
            if (!reader) throw Error('The source attachment has no readable response body.');
            const decoder = new w.TextDecoder(), parts: string[] = [];
            let size = 0;
            try {
                for (;;) {
                    const { done, value } = await reader.read();
                    if (!active()) throw Error('The source browser file display was replaced.');
                    if (done) break;
                    size += value.byteLength;
                    if (size > 8 * 1024 * 1024) throw Error('Attachment files may not exceed 8 MiB.');
                    parts.push(decoder.decode(value, { stream: true }));
                }
                parts.push(decoder.decode());
                return parts.join('');
            } finally { await reader.cancel(); reader.releaseLock(); }
        };
        if (host.browserDataEnabled && host.fileAttachments) {
            const attachmentDocument = w.document;
            const attachmentsForSource = (source: string): unknown[] => {
                if (disposed || w.document !== attachmentDocument || attachmentDocument.defaultView !== w || w.parent !== w) return host.unsupported('Data Bank attachments (owning browser document is not active)');
                if (!attachmentCatalog || !chatSnapshot) return host.unsupported('Data Bank attachments (native metadata snapshot is not loaded)');
                if (source === 'global') return attachmentCatalog.global;
                if (source === 'chat') return Array.isArray(chatSnapshot.chatMetadata.attachments) ? chatSnapshot.chatMetadata.attachments : [];
                const avatar = state().characters[state().characterId!]?.avatar;
                return source === 'character' && Object.hasOwn(attachmentCatalog.character, avatar) ? attachmentCatalog.character[avatar] : [];
            };
            const enabledAttachments = (attachments: unknown[], includeDisabled: unknown) => attachments.filter(attachment => includeDisabled || !attachmentCatalog!.disabled.some(url => url === (attachment as any)?.url));
            host.fileAttachments.getDataBankAttachments = (includeDisabled = false) => enabledAttachments([...attachmentsForSource('global'), ...attachmentsForSource('chat'), ...attachmentsForSource('character')], includeDisabled);
            host.fileAttachments.getDataBankAttachmentsForSource = (source: string, includeDisabled = true) => enabledAttachments(attachmentsForSource(source), includeDisabled);
            type BankCommand = EventTarget & { signal: { aborted: boolean } };
            type BankMutation = { file: File } | { action: string; row: { name: string; url: string } };
            let attachmentWrites = Promise.resolve();
            const mutateAttachment = (target: string, input: BankMutation, command?: BankCommand) => {
                const epoch = attachmentEpoch;
                const avatar = target === 'character' ? state().characters[state().characterId!]?.avatar : undefined;
                const assertActive = () => {
                    attachmentsForSource(target);
                    requireCanonicalChat('Data Bank attachment change');
                    if (command?.signal.aborted) throw Error('Data Bank command cancelled. Inspect any uploaded files; do not replay.');
                    if (target === 'character' && state().characters[state().characterId!]?.avatar !== avatar) throw Error('The Data Bank character selection changed during upload. Inspect uploaded files; do not replay.');
                    if (epoch !== attachmentEpoch || generationState.isSendPress || generationState.isGroupGenerating
                        || typeof host.isManagedBrowserActive === 'function' && !host.isManagedBrowserActive()) throw Error('The Data Bank attachment owner was stopped or replaced. Inspect uploaded files; do not replay.');
                    if (host.filesEnabled !== true || typeof host.uploadDataBankAttachment !== 'function') return host.unsupported('uploadFileAttachmentToServer (account data and files approval are required)');
                };
                const task = attachmentWrites.then(async () => {
                    assertActive();
                    if (!['global', 'chat', 'character'].includes(target)) throw TypeError('Attachment target must be global, chat or character.');
                    const scope = { target, ...(avatar ? { avatar } : {}) };
                    const before = await host.request('attachments.inspect', scope);
                    assertActive();
                    if (!before || typeof before.revision !== 'string') throw Error('Invalid Data Bank inspection receipt.');
                    const controller = new AbortController();
                    const abort = () => controller.abort();
                    command?.addEventListener('abort', abort, { once: true });
                    attachmentUploads.add(controller);
                    try {
                        let receipt, url: string;
                        const writesChat = target === 'chat' && ('file' in input || input.action === 'unlink');
                        if ('file' in input) {
                            const attachment = await host.uploadDataBankAttachment(input.file, controller.signal);
                            assertActive();
                            if (!attachment || typeof attachment.url !== 'string') throw Error('Invalid Data Bank upload receipt. Inspect uploaded files; do not replay.');
                            url = attachment.url;
                            receipt = await host.request('attachments.link', { ...scope, expectedRevision: before.revision, attachment });
                        } else {
                            const current = target === 'chat' ? before.chatMetadata?.attachments : target === 'global' ? before.catalog?.global : before.catalog?.character?.[avatar];
                            url = input.row.url;
                            if (!Array.isArray(current) || !current.some(row => row?.url === url && row.name === input.row.name)) throw Error('Data Bank selection changed. Reload before editing.');
                            receipt = await host.request('attachments.change', { ...scope, expectedRevision: before.revision, url, action: input.action });
                        }
                        assertActive();
                        if (!receipt || receipt.url !== url || !receipt.catalog || !Array.isArray(receipt.catalog.global) || !Array.isArray(receipt.catalog.disabled)
                            || writesChat && (!receipt.chatMetadata || typeof receipt.chatMetadata !== 'object' || !Array.isArray(receipt.chatMetadata.attachments))
                            || !receipt.catalog.character || typeof receipt.catalog.character !== 'object' || Array.isArray(receipt.catalog.character)
                            || Object.values(receipt.catalog.character).some(value => !Array.isArray(value))) throw Error('Invalid Data Bank link receipt. Inspect saved metadata; do not replay.');
                        attachmentCatalog = freeze(receipt.catalog);
                        if (writesChat) {
                            const previous = chatSnapshot!;
                            const next = { ...previous, chatMetadata: receipt.chatMetadata };
                            chatSnapshot = freeze(next);
                            host.publish?.('/script.js', 'chat_metadata', chatMetadataView ?? receipt.chatMetadata);
                        }
                        return url;
                    } finally {
                        command?.removeEventListener('abort', abort);
                        attachmentUploads.delete(controller);
                    }
                });
                // Release the queue before deletion events: listeners may enqueue their own uploads.
                attachmentWrites = task.then(() => {}, () => {});
                return { task, assertActive };
            };
            host.fileAttachments.uploadFileAttachmentToServer = (file: File, target: string, command?: BankCommand) => mutateAttachment(target, { file }, command).task;
            const change = async (action: string, target: string, row: { name: string; url: string }, command?: BankCommand, silent = true) => {
                const { task, assertActive } = mutateAttachment(target, { action, row }, command);
                const url = await task;
                assertActive();
                if (action === 'unlink' && /^\/users?\/files\//.test(url)) {
                    await host.fileAttachments.deleteFileFromServer(url, silent);
                    assertActive();
                }
            };
            host.setDataBankChange?.(change);
            const capture = () => {
                assertAvatarOwner('Data Bank');
                const epoch = attachmentEpoch, avatar = state().characters[state().characterId!]?.avatar;
                return () => {
                    assertAvatarOwner('Data Bank');
                    if (epoch !== attachmentEpoch || avatar !== state().characters[state().characterId!]?.avatar) throw Error('The Data Bank selection changed. Reopen the manager.');
                };
            };
            const show = (content: HTMLElement | string, type: number, options = {}) => host.popup.callGenericPopup(content, type, '', {
                ...options, onOpen: (dialog: any) => bankPrompts.add(dialog), onClose: (dialog: any) => bankPrompts.delete(dialog),
            });
            const remove = async (attachment: { url: string; name?: string }, target: string, callback: () => void, confirm = true) => {
                const check = capture();
                if (!host.filesEnabled) return host.unsupported('deleteAttachment (account data and files approval are required)');
                const url = attachment.url;
                const name = attachment.name;
                const row = attachmentsForSource(target).find((entry: any) => entry?.url === url && (name === undefined || name === entry.name)) as { url: string; name: string } | undefined;
                if (!row || typeof url !== 'string' || !url || typeof callback !== 'function') throw Error('Select an existing Data Bank attachment and supply a deletion callback.');
                if (confirm) {
                    const answer = await show('Are you sure you want to delete this attachment?', host.popup.POPUP_TYPE.CONFIRM);
                    if (answer !== host.popup.POPUP_RESULT.AFFIRMATIVE) return;
                }
                check();
                await change('unlink', target, row, undefined, !confirm);
                check();
                callback();
            };
            host.fileAttachments.deleteAttachment = remove;
            initializeDataBank = () => {
                if (disposed || !host.dataBank) return;
                const install: typeof installBrowserDataBank = host.dataBank;
                bankManager = install({
                    document: attachmentDocument, popup: host.popup, files: host.filesEnabled, downloads: host.downloadsEnabled,
                    capture, show, diagnostic: host.diagnostic, size: pendingAttachmentSize,
                    scopes: () => {
                        const { characters, characterId, groupId, chatId } = state();
                        const scopes = [{ target: 'global', label: 'Global' }];
                        if (characterId !== undefined && !groupId) scopes.push({ target: 'character', label: `Character: ${characters[characterId].name}` });
                        if (chatId && chatSnapshot?.bound) scopes.push({ target: 'chat', label: `Chat: ${chatId}` });
                        return scopes;
                    },
                    rows: host.fileAttachments.getDataBankAttachmentsForSource,
                    disabled: () => new Set(attachmentCatalog!.disabled as string[]),
                    read: readFile, upload: host.fileAttachments.uploadFileAttachmentToServer, change, remove,
                    download: (text, name) => host.utils.download(text, name, 'text/plain'),
                    copyControls: content => result.addCopyToCodeBlocks(content),
                });
            };
            const assertVisibilityActive = () => {
                requireCanonicalChat('message visibility');
                if (disposed || w.document !== attachmentDocument || attachmentDocument.defaultView !== w || w.parent !== w || !chatSnapshot?.bound) return host.unsupported('message visibility (owning browser conversation is not active)');
                if (typeof host.setMessageVisibility !== 'function') return host.unsupported('message visibility (approved managed browser context is not bound)');
            };
            const hideChatMessageRange = async (start: any, end: any, unhide: any, nameFilter: any = null, signal?: AbortSignal): Promise<void> => {
                assertVisibilityActive();
                if (isNaN(start)) return;
                if (!end) end = start;
                const chat = chatSnapshot!.chat, messageIds: number[] = [];
                const select = (index: number) => {
                    const message = chat[index];
                    if (message && (!nameFilter || message.name === nameFilter)) messageIds.push(index);
                };
                // Walk only existing indices. Preserve the first source iteration's
                // property-key/coercion behavior before ++ converts its index to a number.
                if (start <= end) {
                    const first = Number(start);
                    if (Number.isSafeInteger(first) && first >= 0 && first < chat.length && String(first) === String(start)) select(first);
                    const next = Number(start) + 1, upper = Number(end);
                    if (Number.isSafeInteger(next)) for (let index = Math.max(0, next); index < chat.length && index <= upper; index++) select(index);
                }
                assertVisibilityActive();
                if (messageIds.length) {
                    const owner = chatSnapshot!, epoch = displayEpoch;
                    const container: HTMLElement | null = attachmentDocument.getElementById('chat');
                    if (!container) throw Error('The source conversation is not displayed.');
                    const check = () => {
                        assertVisibilityActive();
                        if (signal?.aborted || editor || reasoningOwner || displayOperation || host.isManagedBrowserActive?.() === false
                            || generationState.isSendPress || generationState.isGroupGenerating) throw Error('The source conversation is busy or stopped. Do not replay visibility changes.');
                        assertDisplayOwner(attachmentDocument, container, epoch, owner, 'message visibility');
                    };
                    check();
                    if (host.liveChatEnabled) {
                        const onSaved = (revision: string) => {
                            check();
                            const changed = messageIds.filter(id => chat[id].is_system !== !unhide);
                            if (!changed.length) return;
                            const messages = chat.slice();
                            for (const id of changed) messages[id] = { ...chat[id], is_system: !unhide };
                            const next = freeze({ ...owner, chat: messages });
                            chatSnapshot = next;
                            host.publish?.('/script.js', 'chat', messages);
                            const ids = new Set(changed);
                            container.querySelectorAll<HTMLElement>(':scope > .mes[mesid]').forEach(row => {
                                const id = Number(row.getAttribute('mesid'));
                                if (ids.has(id)) applyVisibility(row, messages[id]);
                            });
                            assertDisplayOwner(attachmentDocument, container, epoch, next, 'message visibility');
                            container.setAttribute('data-revision', revision);
                        };
                        await host.setMessageVisibility(messageIds, !unhide, onSaved, signal);
                    } else {
                        if (signal) await host.setMessageVisibility(messageIds, !unhide, undefined, signal);
                        else await host.setMessageVisibility(messageIds, !unhide);
                        check();
                    }
                }
                refreshSwipeButtons(true);
            };
            host.fileAttachments.hideChatMessageRange = hideChatMessageRange;
            Object.defineProperty(result, 'hideChatMessageRange', { value: hideChatMessageRange });
            host.fileAttachments.hideChatMessage = (messageId: any, _messageBlock: any) => hideChatMessageRange(messageId, messageId, false);
            host.fileAttachments.unhideChatMessage = (messageId: any, _messageBlock: any) => hideChatMessageRange(messageId, messageId, true);
            host.fileAttachments.hasPendingFileAttachment = () => {
                const document = w.document;
                if (disposed || !document || w.parent !== w || document.defaultView !== w || typeof w.HTMLInputElement !== 'function') return host.unsupported('hasPendingFileAttachment (owning browser document is not active)');
                const input = document.getElementById('file_form_input');
                return input instanceof w.HTMLInputElement ? input.files.length > 0 : false;
            };
            host.fileAttachments.populateFileAttachment = async (message: DisplayMessage, inputId = 'file_form_input') => {
                if (!message) return;
                const input = w.document?.getElementById(inputId);
                if (!(input instanceof w.HTMLInputElement)) return;
                await populateFileAttachment(message, input);
            };
            const getFileAttachment = async (url: string) => {
                const epoch = mediaEpoch;
                try { return await readFile(url); }
                catch (error) {
                    // A retired realm/read must not publish a late toast into its successor.
                    if (!disposed && epoch === mediaEpoch) {
                        w.toastr?.error(error, 'Could not download file');
                        w.console?.error('Could not download file', error);
                    }
                    return undefined;
                }
            };
            host.fileAttachments.getFileAttachment = getFileAttachment;
            host.fileAttachments.appendFileContent = async (message: any, messageText: string) => {
                const epoch = mediaEpoch;
                const assertActive = () => { if (disposed || epoch !== mediaEpoch) throw Error('The source browser file display was replaced.'); };
                assertActive();
                if (!message || !message.extra || typeof message.extra !== 'object') return messageText;
                if (message.extra.fileLength >= 0) delete message.extra.fileLength;
                if (Array.isArray(message.extra.files) && message.extra.files.length > 0) {
                    const texts = [];
                    for (const file of message.extra.files) {
                        const text = file.text || await getFileAttachment(file.url);
                        assertActive();
                        if (text) texts.push(text);
                    }
                    const merged = texts.join('\n\n') + '\n\n';
                    message.extra.fileLength = merged.length;
                    return merged + messageText;
                }
                return messageText;
            };
        }
        const createMedia = () => {
            const epoch = ++mediaEpoch;
            const pending = new Map<string, Promise<string>>();
            return typeof host.browserMedia === 'function' ? host.browserMedia(w, {
                script: result, utils: host.utils, popup: host.popup, unsupported: host.unsupported, diagnostic: host.diagnostic,
                downloadsEnabled: host.downloadsEnabled === true,
                liveChatEnabled: host.liveChatEnabled === true,
                filesEnabled: host.filesEnabled === true,
                unlinkMessageMedia: host.unlinkMessageMedia,
                setMediaCaption: host.setMediaCaption,
                fileAttachments: host.fileAttachments,
                isManagedBrowserActive: host.isManagedBrowserActive,
                removeMessageFile: host.removeMessageFile,
                getChatElement: () => w.document.getElementById('chat'),
                isActive: () => !disposed && w.document?.defaultView === w && w.parent === w && !!chatSnapshot,
                readFile: (url: string) => readFile(url, epoch),
                resolveUrl: (url: string) => {
                    mediaUrl(url);
                    if (!/^\/?user\//.test(url)) return Promise.resolve(url);
                    const previous = pending.get(url);
                    if (previous) return previous;
                    const task = mediaReads.then(async () => {
                        if (disposed || epoch !== mediaEpoch) throw Error('The source browser media display was replaced.');
                        const value = await host.request('media.read', { url });
                        if (disposed || epoch !== mediaEpoch) throw Error('The source browser media display was replaced.');
                        if (!value || value.url !== url || typeof value.dataUrl !== 'string' || value.dataUrl.length > 12 * 1024 * 1024 || !/^data:(?:image|audio|video)\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/]+={0,2}$/i.test(value.dataUrl)) throw Error('Invalid native media resource.');
                        return value.dataUrl;
                    });
                    mediaReads = task.then(() => {}, () => {});
                    pending.set(url, task);
                    void task.then(() => pending.delete(url), () => pending.delete(url));
                    return task;
                },
            }) : undefined;
        };
        let media = createMedia();
        if (media) result.appendMediaToMessage = (message: DisplayMessage, element: unknown, scrollBehavior = 'adjust') => {
            mediaInput(message);
            if (chatSnapshot?.chat.includes(message)) {
                const elements = element instanceof w.HTMLElement ? [element] : w.jQuery(element).toArray();
                for (const row of elements) if (row instanceof w.HTMLElement) drawMedia(message, row, scrollBehavior);
                return;
            }
            return media.appendMediaToMessage(message, element, scrollBehavior);
        };
        const drawMedia = (message: DisplayMessage, row: HTMLElement, scrollBehavior = 'none') => {
            if (!media) return;
            const extra = message.extra;
            const hasFields = extra && ['image', 'video', 'file', 'image_swipes', 'media', 'files'].some(key => key in extra);
            if (!hasFields && !row.querySelector('.mes_media_wrapper > *, .mes_file_wrapper > *')) return;
            let input = message;
            if (extra && (transientExtras.has(extra) || Object.isFrozen(extra))) {
                // Only the legacy container/arrays and media type defaults are
                // mutable during display. Keep unrelated opaque values shared.
                const projection = hasFields ? { ...extra } : undefined;
                if (projection && Array.isArray(extra.files)) projection.files = extra.files.slice();
                if (projection && Array.isArray(extra.media)) projection.media = extra.media.map(entry => entry && typeof entry === 'object' ? { ...entry } : entry);
                input = { ...message, extra: projection };
            }
            const messageId = Number(row.getAttribute('mesid'));
            const snapshot = chatSnapshot;
            const epoch = mediaEpoch;
            const document = w.document;
            const bound = typeof host.navigateMedia === 'function' && snapshot?.chat[messageId] === message;
            let ownerSnapshot = snapshot;
            let currentMessage = message;
            const assertOwner = () => {
                requireCanonicalChat('source media navigation');
                if (disposed || mediaEpoch !== epoch || chatSnapshot !== ownerSnapshot || ownerSnapshot?.chat[messageId] !== currentMessage || w.document !== document || document.defaultView !== w || w.parent !== w
                    || row.parentElement !== document.getElementById('chat') || row.getAttribute('mesid') !== String(messageId)) throw Error('The source gallery owner was replaced. Do not replay navigation.');
            };
            const navigation = bound ? {
                async emit(candidate: any, _element: HTMLElement, direction: 'left' | 'right') {
                    assertOwner();
                    await host.eventSource.emit(host.events.IMAGE_SWIPED, { message: candidate, element: w.jQuery(row), direction });
                    assertOwner();
                },
                async save(candidate: any, _element: HTMLElement, direction: 'left' | 'right') {
                    assertOwner();
                    mediaInput(candidate);
                    return host.navigateMedia(messageId, candidate, direction);
                },
                display: typeof host.setMediaDisplay === 'function' ? async (_element: HTMLElement, display: 'list' | 'gallery') => {
                    assertOwner();
                    return host.setMediaDisplay(messageId, display);
                } : undefined,
                caption: typeof host.setMediaCaption === 'function' ? async (targetMessageId: number, mediaIndex: number, caption: string) => {
                    assertOwner();
                    if (targetMessageId !== messageId) throw Error('Source caption media identity changed. Do not replay it.');
                    return host.setMediaCaption(messageId, mediaIndex, caption);
                } : undefined,
                removeFile: typeof host.removeMessageFile === 'function' && host.liveChatEnabled === true ? (candidate: DisplayMessage, fileIndex: number, isCurrent: () => boolean, onContinued: (result: { remaining: number; deleted: boolean; url: string }) => unknown | Promise<unknown>) => {
                    assertOwner();
                    if (host.isManagedBrowserActive?.() !== true) throw Error('The managed browser context is no longer active.');
                    const original = currentMessage;
                    return host.removeMessageFile(messageId, fileIndex, async (result: { remaining: number; deleted: boolean; url: string }) => {
                        assertOwner();
                        if (!isCurrent()) throw Error('The message file render was replaced. Do not replay removal.');
                        if (host.isManagedBrowserActive?.() !== true) throw Error('The managed browser context is no longer active.');
                        const files = candidate.extra?.files;
                        if (!Array.isArray(files) || !Number.isSafeInteger(fileIndex) || fileIndex < 0 || fileIndex >= files.length || result.remaining !== files.length - 1) throw Error('Message file removal has no matching remaining-file receipt. Inspect saved state; do not replay it.');
                        if (!ownerSnapshot || ownerSnapshot.chat[messageId] !== original) throw Error('The source message owner was replaced. Do not replay file removal.');
                        files.splice(fileIndex, 1);
                        const chat = ownerSnapshot.chat.slice();
                        chat[messageId] = candidate;
                        const nextSnapshot = freeze({ ...ownerSnapshot, chat });
                        ownerSnapshot = nextSnapshot;
                        currentMessage = candidate;
                        chatSnapshot = ownerSnapshot;
                        host.publish?.('/script.js', 'chat', nextSnapshot.chat);
                        if (result.deleted === true) await host.emitFileAttachmentDeleted?.(result.url);
                        assertOwner();
                        await onContinued(result);
                    });
                } : undefined,
                unlinkMedia: typeof host.unlinkMessageMedia === 'function' && host.browserDataEnabled === true && host.filesEnabled === true && host.liveChatEnabled === true
                    && typeof host.fileAttachments?.deleteMediaFromServer === 'function' ? async (
                        mediaIndex: number, all: boolean, deleteFiles: boolean, isCurrent: () => boolean,
                        onContinued: (candidate: DisplayMessage, result: { remaining: number }) => unknown | Promise<unknown>,
                    ) => {
                        assertOwner();
                        if (!isCurrent()) throw Error('The source message media render was replaced. Do not replay removal.');
                        if (host.isManagedBrowserActive?.() !== true) throw Error('The managed browser context is no longer active.');
                        const original = currentMessage;
                        if (!ownerSnapshot || ownerSnapshot.chat[messageId] !== original) throw Error('The source message owner was replaced. Do not replay removal.');
                        const candidate = unlinkCandidate(original);
                        const extra = candidate.extra;
                        const media = extra?.media;
                        if (!extra || !Array.isArray(media) || !Number.isSafeInteger(mediaIndex) || mediaIndex < 0 || mediaIndex >= media.length) throw Error('Message media no longer exists at this index.');
                        const selected = media[mediaIndex] as { url?: unknown } | null | undefined;
                        const urls: string[] = [];
                        if (typeof selected?.url === 'string' && selected.url) urls.push(selected.url);
                        if (all) for (let index = 0; index < media.length; index++) {
                            if (index === mediaIndex) continue;
                            const url = (media[index] as { url?: unknown } | null | undefined)?.url;
                            if (typeof url === 'string' && url) urls.push(url);
                        }
                        media.splice(mediaIndex, 1);
                        if (extra.media_index === mediaIndex) {
                            extra.media_index = Math.min(Math.max(mediaIndex > 0 ? mediaIndex - 1 : 0, 0), media.length - 1);
                        }
                        if (all) {
                            delete extra.media;
                            delete extra.inline_image;
                            delete extra.title;
                            delete extra.append_title;
                        }
                        freeze(candidate);
                        const chat = ownerSnapshot.chat.slice();
                        chat[messageId] = candidate;
                        const stagedSnapshot = freeze({ ...ownerSnapshot, chat });
                        ownerSnapshot = stagedSnapshot;
                        currentMessage = candidate;
                        chatSnapshot = stagedSnapshot;
                        host.publish?.('/script.js', 'chat', stagedSnapshot.chat);
                        assertOwner();
                        if (!isCurrent()) throw Error('The source message media render was replaced. Do not replay removal.');
                        const operationCurrent = () => {
                            try { assertOwner(); return isCurrent() && host.isManagedBrowserActive?.() === true; }
                            catch { return false; }
                        };

                        if (deleteFiles) for (const url of urls) {
                            assertOwner();
                            if (!isCurrent()) throw Error('The source message media render was replaced. Do not replay removal.');
                            if (typeof host.withMediaDeletion === 'function') await host.withMediaDeletion(url, operationCurrent, () => host.fileAttachments.deleteMediaFromServer(url, true));
                            else await host.fileAttachments.deleteMediaFromServer(url, true);
                            assertOwner();
                            if (!isCurrent()) throw Error('The source message media render was replaced. Do not replay removal.');
                        }

                        assertOwner();
                        if (!isCurrent()) throw Error('The source message media render was replaced. Do not replay removal.');
                        if (host.isManagedBrowserActive?.() !== true) throw Error('The managed browser context is no longer active.');
                        const expectedRemaining = all ? 0 : media.length;
                        let continued = false;
                        const receipt = await host.unlinkMessageMedia(messageId, mediaIndex, all, async (result: { remaining: number }) => {
                            assertOwner();
                            if (!isCurrent()) throw Error('The source message media render was replaced. Do not replay removal.');
                            if (host.isManagedBrowserActive?.() !== true) throw Error('The managed browser context is no longer active.');
                            if (ownerSnapshot !== stagedSnapshot || stagedSnapshot.chat[messageId] !== candidate || currentMessage !== candidate
                                || !Number.isSafeInteger(result?.remaining) || result.remaining !== expectedRemaining) throw Error('Message media unlink has no matching source snapshot receipt. Inspect saved state; do not replay it.');
                            continued = true;
                            await onContinued(candidate, result);
                            assertOwner();
                        });
                        assertOwner();
                        if (continued && receipt?.remaining !== expectedRemaining) throw Error('Message media unlink has no matching remaining-media receipt. Inspect saved state; do not replay it.');
                        return receipt;
                    } : undefined,
            } : undefined;
            media.appendMediaToMessage(input, w.jQuery(row), scrollBehavior, navigation);
        };
        const projectAvatar = (source: string) => {
            const image = w.__extensionAvatarUrl(source);
            // Inline pixels replace a legacy asset URL, not its source filename
            // identity. Retain that identity for avatar toggling without adding
            // any file/network authority or changing the generic URL helper.
            return image !== source && typeof image === 'string' && image.startsWith('data:image/') && !image.includes('#file=')
                ? `${image}#file=${source.substring(source.lastIndexOf('=') + 1)}` : image;
        };
        const messageAvatar = (message: DisplayMessage) => {
            if (message.force_avatar) return projectAvatar(message.force_avatar);
            if (message.is_user) return result.getThumbnailUrl('persona', result.user_avatar);
            const { characters, characterId } = state();
            if (characterId === undefined) return projectAvatar(result.system_avatar);
            const character = characters[characterId];
            if (!character || character.avatar === 'none') return projectAvatar(result.default_avatar);
            return result.getThumbnailUrl('avatar', character.avatar);
        };
        // The inspected source refresh uses this same admitted image projection,
        // including forced owned filenames. No legacy server assets are fetched.
        w.__extensionMessageAvatar = messageAvatar;
        const tagAttributes = new Map<string, { names: string; attributes: string[] } | null>();
        const applyParticipantTags = (rows: ArrayLike<HTMLElement>) => {
            for (let index = 0; index < rows.length; index++) {
                const row = rows[index];
                for (const attribute of Array.from(row.attributes)) {
                    if (attribute.name === 'data-char-tags' || attribute.name.startsWith('data-char-tag-')) row.removeAttribute(attribute.name);
                }
                if (!participantTags?.tags.length) continue;
                const source = row.querySelector('.avatar img')?.getAttribute('src');
                if (!source) continue;
                let avatar: string | null;
                try {
                    const url = new URL(source, w.location.href);
                    // Native thumbnails retain the source file query as a fragment
                    // on admitted inline pixels; ordinary URLs use the source query.
                    avatar = url.searchParams.get('file');
                    if (!avatar && url.protocol === 'data:' && url.hash.startsWith('#file=')) avatar = decodeURIComponent(url.hash.slice(6));
                } catch { continue; }
                if (!avatar) continue;
                if (!tagAttributes.has(avatar)) {
                    const ids = Object.hasOwn(participantTags.tagMap, avatar) ? participantTags.tagMap[avatar] : [];
                    if (!ids.length) continue;
                    const names = ids.map(id => participantTagNames.get(id)).filter((name): name is string => !!name);
                    tagAttributes.set(avatar, names.length ? {
                        names: names.map(name => name.replace(/,/g, ' ')).join(','),
                        attributes: names.map(name => name.trim().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-zA-Z0-9\s_-]/g, '').replace(/[\s_]+/g, '-').toLowerCase()).filter(Boolean),
                    } : null);
                }
                const tags = tagAttributes.get(avatar);
                if (!tags) continue;
                row.setAttribute('data-char-tags', tags.names);
                for (const name of tags.attributes) row.setAttribute(`data-char-tag-${name}`, '');
            }
        };
        const tagDocument: Document | undefined = w.document;
        const assertTagOwner = (operation = 'applyCharacterTagsToMessageDivs') => {
            if (disposed || !participantTags || !tagDocument || w.document !== tagDocument || tagDocument.defaultView !== w || w.parent !== w) return host.unsupported(`${operation} (approved browser tag snapshot is not loaded or its realm is retired)`);
        };
        if (host.browserDataEnabled && host.tags) host.tags.applyCharacterTagsToMessageDivs = (options: { mesIds?: number | number[] } = {}) => {
            assertTagOwner();
            const { mesIds = [] } = options;
            let rows: ArrayLike<HTMLElement>;
            try {
                const ids = Array.isArray(mesIds) ? mesIds : [mesIds];
                const filter = mesIds && ids.length ? ids.map(id => `.mes[mesid="${id}"]`).join(',') : '.mes';
                rows = w.jQuery('#chat').children(filter);
            } catch (error) { w.console.error('Error applying character tags to message divs:', error); return; }
            assertTagOwner();
            try { applyParticipantTags(rows); }
            catch (error) { w.console.error('Error applying character tags to message divs:', error); }
        };
        if (host.browserDataEnabled && host.tags) {
            const getTagKeyForEntity = (entityOrKey: any) => {
                assertTagOwner('getTagKeyForEntity');
                let key = entityOrKey;
                if (typeof key === 'object' && key !== null && 'id' in key) key = key.id;
                const characters = state().characters;
                let character = characters.indexOf(key) >= 0 ? key : undefined;
                // Source deliberately tests the original argument, not the extracted id.
                if (!character && !isNaN(parseInt(entityOrKey))) character = characters[key];
                if (!character) character = characters.find(candidate => candidate.avatar === key);
                if (character) key = character.avatar;
                const known = !!character || Object.hasOwn(participantTags!.tagMap, key);
                assertTagOwner('getTagKeyForEntity');
                // A known character's missing mapping is locally empty; never mutate
                // the frozen account projection or persist this source initialization.
                return known ? key : undefined;
            };
            host.tags.getTagKeyForEntity = getTagKeyForEntity;
            host.tags.getTagKeyForEntityElement = (element: any) => {
                assertTagOwner('getTagKeyForEntityElement');
                if (typeof element === 'string') element = w.jQuery(element);
                while (element.length && element.parent().length) {
                    const grid = element.attr('data-grid'), chid = element.attr('data-chid');
                    assertTagOwner('getTagKeyForEntityElement');
                    if (grid || chid) return getTagKeyForEntity(grid || chid);
                    element = element.parent();
                }
                assertTagOwner('getTagKeyForEntityElement');
                return undefined;
            };
            // Source tags.js lookup/sorting over the admitted read-only projection.
            const compareTagsForSort = (a: any, b: any, counts: Map<string, number> | null = null) => {
                assertTagOwner('compareTagsForSort');
                const defaultSort = a.name.toLowerCase().localeCompare(b.name.toLowerCase());
                let comparison: number;
                if (participantTags!.tagSortMode === 'by_entries') {
                    const aCount = counts instanceof Map ? (counts.get(a.id) || 0) : 0;
                    const bCount = counts instanceof Map ? (counts.get(b.id) || 0) : 0;
                    comparison = (bCount - aCount) || defaultSort;
                } else if (participantTags!.tagSortMode === 'alphabetical') comparison = defaultSort;
                else if (a.sort_order !== undefined && b.sort_order !== undefined) comparison = a.sort_order - b.sort_order;
                else if (a.sort_order !== undefined) comparison = -1;
                else if (b.sort_order !== undefined) comparison = 1;
                else comparison = defaultSort;
                assertTagOwner('compareTagsForSort');
                return comparison;
            };
            host.tags.compareTagsForSort = compareTagsForSort;
            host.tags.sortTags = (tags: any[], counts: Map<string, number> | null = null) => {
                assertTagOwner('sortTags');
                const sorted = tags.slice().sort((a, b) => compareTagsForSort(a, b, counts));
                assertTagOwner('sortTags');
                return sorted;
            };
            host.tags.getTagsList = (key: any, sort = true) => {
                assertTagOwner('getTagsList');
                if (key === null || key === undefined) return [];
                const map = participantTags!.tagMap;
                const ids = Object.hasOwn(map, key) ? map[key] : undefined;
                assertTagOwner('getTagsList');
                // A missing key is observed, never initialized in frozen/native settings.
                if (!Array.isArray(ids)) return [];
                const list = ids.map(id => participantTags!.tags.find(tag => tag.id === id)).filter(tag => tag);
                if (sort) list.sort(compareTagsForSort);
                return list;
            };
        }
        const generationTimer = (message: DisplayMessage): { value: string; title: string } | undefined => {
            if (!message.gen_started || !message.gen_finished) return;
            if (typeof w.moment !== 'function') return host.unsupported('source message timer (browser Moment library is unavailable)');
            const start = w.moment(message.gen_started), finish = w.moment(message.gen_finished);
            const seconds = finish.diff(start, 'seconds', true);
            if (Number.isNaN(seconds) || seconds < 0) return;
            const tokenCount = Number(message.extra?.token_count), reasoningDuration = Number(message.extra?.reasoning_duration);
            const timeToFirstToken = message.extra?.time_to_first_token;
            return {
                value: `${seconds.toFixed(1)}s`,
                title: [
                    `Generation queued: ${start.format('HH:mm:ss D MMM YYYY')}`,
                    `Reply received: ${finish.format('HH:mm:ss D MMM YYYY')}`,
                    `Time to generate: ${seconds} seconds`,
                    timeToFirstToken ? `Time to first token: ${Number(timeToFirstToken) / 1000} seconds` : '',
                    reasoningDuration > 0 ? `Time to think: ${reasoningDuration / 1000} seconds` : '',
                    tokenCount > 0 ? `Token rate: ${Number(tokenCount / seconds).toFixed(3)} t/s` : '',
                ].filter(Boolean).join('\n').trim(),
            };
        };
        const prepareBody = (document: Document, message: DisplayMessage, index: number): HTMLDivElement => {
            const body = document.createElement('div');
            body.innerHTML = result.messageFormatting(message.extra?.display_text || message.mes, message.name, !!message.is_system, !!message.is_user, index, message.extra?.uses_system_ui ? { MESSAGE_ALLOW_SYSTEM_UI: true } : {});
            return body;
        };
        const reasoningState = (message: DisplayMessage) => message.extra?.reasoning ? 'done' : message.extra?.reasoning_duration ? 'hidden' : 'none';
        const reasoningText = (parts: TemplateStringsArray, ...values: unknown[]) => {
            const context = host.getContext?.();
            return typeof context?.t === 'function' ? context.t(parts, ...values) : parts.reduce((text, part, index) => text + part + (values[index] ?? ''), '');
        };
        const copyButton = (document: Document, className: string, label: string) => {
            const button = document.createElement('button');
            button.type = 'button';
            button.className = className;
            button.textContent = label;
            button.setAttribute('aria-label', label);
            return button;
        };
        const stopCodeCopyClick = (event: Event) => event.stopPropagation();
        const bindCodeCopyClicks = (root: HTMLElement) => {
            const buttons = root.querySelectorAll('pre code > .code-copy');
            for (let index = 0; index < buttons.length; index++) buttons[index].addEventListener('click', stopCodeCopyClick);
        };
        result.addCopyToCodeBlocks = (messageElement: unknown) => {
            const document: Document | undefined = w.document;
            const $ = w.jQuery;
            if (disposed || !document || document.defaultView !== w || w.parent !== w || !chatSnapshot || typeof $ !== 'function') return host.unsupported('addCopyToCodeBlocks (isolated browser chat context is not loaded)');
            const codes = $(messageElement).find('pre code');
            for (let index = 0; index < codes.length; index++) {
                const code = codes.get(index) as HTMLElement;
                if (code.ownerDocument !== document) return host.unsupported('addCopyToCodeBlocks (code belongs to another browser document)');
                if (typeof w.hljs?.highlightElement !== 'function') return host.unsupported('source display (browser highlighter is unavailable)');
                w.hljs.highlightElement(code);
                const button = copyButton(document, 'code-copy interactable', reasoningText`Copy code`);
                // Text-free SVG keeps code text intact without requiring icon fonts.
                button.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><rect x="8" y="8" width="12" height="13" rx="2"/><path d="M16 8V4a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2v11a2 2 0 0 0 2 2h4"/></svg>';
                button.title = button.getAttribute('aria-label')!;
                button.addEventListener('click', stopCodeCopyClick);
                code.append(button);
            }
        };
        const bindReasoningSummary = (details: HTMLElement) => {
            const document = details.ownerDocument, chat = document.getElementById('chat');
            const ownsControl = () => {
                const row = details.closest('.mes');
                return !disposed && w.document === document && document === promptDocument && document.defaultView === w && w.parent === w
                    && document.documentElement === catalogRoot && chat?.isConnected && document.getElementById('chat') === chat
                    && row?.parentElement === chat && row.querySelector('.mes_reasoning_details') === details
                    && host.isManagedBrowserActive?.() !== false;
            };
            details.querySelector('.mes_reasoning_close_all')?.addEventListener('click', event => {
                // Stop before the summary's default activation; only the source
                // header clicks below may toggle content-bearing details.
                event.stopPropagation(); event.preventDefault();
                if (!ownsControl() || !(event.currentTarget as Node).isConnected || !details.contains(event.currentTarget as Node)) return;
                const owner = chatSnapshot;
                for (const empty of Array.from(chat!.querySelectorAll('.mes_reasoning_details[open]:not([data-has-content="true"])'))) empty.removeAttribute('open');
                for (const header of Array.from(chat!.querySelectorAll<HTMLElement>('.mes_reasoning_details[open] .mes_reasoning_header'))) {
                    if (!ownsControl() || chatSnapshot !== owner) return;
                    if (header.closest('.mes')?.parentElement !== chat || !header.isConnected) continue;
                    // jQuery preserves source listener order and invokes the
                    // real click default, including native details activation.
                    w.jQuery(header).trigger('click');
                }
            });
            details.querySelector('summary')?.addEventListener('click', event => {
                if (details.getAttribute('data-has-content') !== 'true') { event.preventDefault(); return; }
                const row = details.closest<HTMLElement>('.mes');
                if (row && editor?.row === row && !details.hasAttribute('open')) {
                    event.preventDefault();
                    try { openReasoningEditor(row); } catch (error) { host.diagnostic(error); }
                }
            });
            for (const button of Array.from(details.querySelectorAll<HTMLButtonElement>('.mes_reasoning_edit, .mes_reasoning_delete, .mes_reasoning_edit_done, .mes_reasoning_edit_cancel'))) button.addEventListener('click', event => {
                event.preventDefault(); event.stopPropagation();
                const row = details.closest<HTMLElement>('.mes');
                if (!row) return;
                void (async () => {
                    if (button.classList.contains('mes_reasoning_edit')) openReasoningEditor(row);
                    else if (button.classList.contains('mes_reasoning_edit_done') && reasoningEditor?.row === row) await finishReasoningEditor(reasoningEditor);
                    else if (button.classList.contains('mes_reasoning_edit_cancel') && reasoningEditor?.row === row) cancelReasoningEditor(reasoningEditor);
                    else if (button.classList.contains('mes_reasoning_delete')) await deleteReasoning(row);
                })().catch(host.diagnostic);
            });
        };
        // Semantic source selectors without restoring the upstream SPA template.
        const prepareReasoning = (document: Document, message: DisplayMessage, index: number) => {
            if (!document.getElementById('native-reasoning-control-styles')) {
                const style = document.createElement('style'); style.id = 'native-reasoning-control-styles';
                style.nonce = document.querySelector<HTMLStyleElement>('style[nonce]')?.nonce ?? '';
                style.textContent = '.mes_reasoning_details:not([open]) .mes_reasoning_close_all,.mes_reasoning_details:has(.reasoning_edit_textarea) .mes_reasoning_close_all{display:none}';
                document.head.append(style);
            }
            const settings = host.reasoning?.getDisplaySettings?.();
            const state = reasoningState(message);
            const details = document.createElement('details');
            details.className = 'mes_reasoning_details';
            details.setAttribute('data-state', state);
            const type = message.extra?.reasoning_type;
            if (type !== null) details.setAttribute('data-type', String(type));
            const raw = message.extra?.reasoning_display_text ?? message.extra?.reasoning ?? '';
            const hasContent = Boolean(String(raw).trim());
            if (hasContent) details.setAttribute('data-has-content', 'true');
            // Upstream uses chat/reasoning CSS for this visibility. The isolated
            // minimal display has no legacy stylesheet; hide absent/hidden rows
            // explicitly while retaining their real details nodes for selectors.
            details.hidden = state === 'none' || state === 'hidden' && !settings?.reasoning?.show_hidden;
            const summary = document.createElement('summary');
            summary.className = 'mes_reasoning_summary mes_reasoning_header';
            const header = document.createElement('span');
            header.className = 'mes_reasoning_header_title';
            const savedDuration = message.extra?.reasoning_duration;
            let duration = 0;
            if (state !== 'none' && typeof savedDuration === 'number' && savedDuration) {
                const started = new Date(message.gen_started ?? NaN).getTime();
                duration = new Date(started + savedDuration).getTime() - started;
            }
            let durationData: string | undefined;
            let title = '';
            if (duration) {
                if (typeof w.moment?.duration !== 'function') return host.unsupported('source reasoning duration (browser Moment library is unavailable)');
                const time = w.moment.duration(duration);
                const locale = host.getContext?.()?.getCurrentLocale?.();
                if (locale) time.locale(locale);
                header.textContent = reasoningText`Thought for ${time.humanize({ s: 50, ss: 3 })}`;
                durationData = String(time.asSeconds());
                title = `${durationData} seconds`;
            } else if (state !== 'none') {
                header.textContent = reasoningText`Thought for some time`;
                durationData = 'unknown';
            } else header.textContent = reasoningText`Thinking...`;
            if (type && type !== 'model') title = `${title} [${host.getContext?.()?.translate?.(String(type)) ?? String(type)}]`.trim();
            header.title = title;
            if (durationData !== undefined) {
                details.setAttribute('data-duration', durationData);
                header.setAttribute('data-duration', durationData);
            }
            summary.append(header, copyButton(document, 'mes_reasoning_copy', reasoningText`Copy reasoning`));
            summary.append(copyButton(document, 'mes_reasoning_close_all mes_button', reasoningText`Collapse all reasoning blocks`));
            const canEdit = host.browserDataEnabled === true && chatSnapshot?.bound && typeof host.getMessageEditSettings === 'function' && host.editRegex && message.extra;
            if (canEdit) summary.append(copyButton(document, 'mes_reasoning_edit', reasoningText`Edit reasoning`), copyButton(document, 'mes_reasoning_delete', reasoningText`Delete reasoning`));
            const content = document.createElement('div');
            content.className = 'mes_reasoning';
            const reasoning = settings?.trimSpaces !== false && typeof raw === 'string' ? raw.trim() : raw;
            // messageFormatting returns immediately on empty input. Nonempty
            // reasoning goes through the same sanitizer/regex/hook pipeline as
            // source, with isReasoning=true and no system-UI override.
            content.innerHTML = reasoning ? result.messageFormatting(reasoning, '', false, false, index, {}, true) : '';
            details.append(summary, content);
            const actions = document.createElement('div'); actions.className = 'mes_reasoning_actions'; actions.hidden = true;
            actions.append(copyButton(document, 'mes_reasoning_edit_done', reasoningText`Save reasoning`), copyButton(document, 'mes_reasoning_edit_cancel', reasoningText`Cancel reasoning edit`));
            if (canEdit) details.append(actions);
            // Kept mounted for ReasoningHandler's tooltip; the main editor moves
            // the actual add control into its visible action bar while editing.
            const addReasoning = document.createElement('button');
            addReasoning.type = 'button';
            addReasoning.className = 'mes_edit_add_reasoning';
            addReasoning.hidden = true;
            addReasoning.disabled = !canEdit;
            addReasoning.textContent = reasoningText`Add reasoning`;
            addReasoning.setAttribute('aria-label', reasoningText`Add reasoning`);
            details.append(addReasoning);
            if (settings?.reasoning?.auto_expand && hasContent) details.setAttribute('open', '');
            bindReasoningSummary(details);
            return details;
        };
        const updateReasoning = (row: HTMLElement, prepared: HTMLElement) => {
            const next = prepared.querySelector<HTMLElement>('.mes_reasoning_details')!;
            const details = row.querySelector<HTMLElement>('.mes_reasoning_details');
            if (!details) {
                const inserted = next.cloneNode(true) as HTMLElement;
                bindReasoningSummary(inserted);
                bindCodeCopyClicks(inserted);
                row.querySelector('.mes_text')?.before(inserted);
                return;
            }
            for (const name of ['data-state', 'data-type', 'data-has-content', 'data-duration', 'hidden']) {
                const value = next.getAttribute(name);
                if (value === null) details.removeAttribute(name); else details.setAttribute(name, value);
            }
            const header = details.querySelector<HTMLElement>('.mes_reasoning_header_title')!;
            const nextHeader = next.querySelector<HTMLElement>('.mes_reasoning_header_title')!;
            header.textContent = nextHeader.textContent;
            header.title = nextHeader.title;
            const duration = nextHeader.getAttribute('data-duration');
            if (duration === null) header.removeAttribute('data-duration'); else header.setAttribute('data-duration', duration);
            details.querySelector<HTMLElement>('.mes_reasoning')!.innerHTML = next.querySelector<HTMLElement>('.mes_reasoning')!.innerHTML;
            bindCodeCopyClicks(details);
            // Static initHandleMessage preserves an existing open state except
            // for hidden reasoning, then applies content-gated auto expansion.
            if (next.getAttribute('data-state') === 'hidden') details.removeAttribute('open');
            if (next.hasAttribute('open')) details.setAttribute('open', '');
        };
        const applyVisibility = (row: HTMLElement, message: DisplayMessage) => {
            row.setAttribute('is_system', String(!!message.is_system));
            const hide = row.querySelector<HTMLButtonElement>('.mes_hide'), unhide = row.querySelector<HTMLButtonElement>('.mes_unhide');
            if (hide) hide.hidden = !!message.is_system;
            if (unhide) unhide.hidden = !message.is_system;
            const ghost = row.querySelector<HTMLElement>('.mes_ghost');
            if (ghost) ghost.hidden = !message.is_system;
            if (hide) visibilityOwners.set(hide, message);
        };
        const applyMessageState = (row: HTMLElement, message: DisplayMessage, index: number) => {
            row.setAttribute('mesid', String(index));
            row.setAttribute('ch_name', message.name);
            row.setAttribute('swipeid', String(message.swipe_id ?? 0));
            row.setAttribute('is_user', String(!!message.is_user));
            applyVisibility(row, message);
            row.setAttribute('force_avatar', String(!!message.force_avatar));
            row.setAttribute('type', String(message.extra?.type ?? ''));
            row.setAttribute('timestamp', row.querySelector('.timestamp')?.textContent ?? '');
            if (message.title) row.setAttribute('title', message.title);
            if (message.extra?.bookmark_link !== undefined && message.extra.bookmark_link !== null) row.setAttribute('bookmark_link', String(message.extra.bookmark_link));
            else row.removeAttribute('bookmark_link');
            const bookmark = row.querySelector<HTMLElement>('.mes_bookmark');
            if (bookmark) {
                const link = row.getAttribute('bookmark_link') ?? '';
                bookmark.hidden = !link;
                bookmark.title = link ? `Checkpoint\n${link}` : '';
                const navigable = !!link && host.browserDataEnabled === true && chatSnapshot?.bound && message === chatSnapshot.chat[index] && typeof result.openSourceChat === 'function';
                bookmark.setAttribute('role', navigable ? 'button' : 'img');
                if (navigable) bookmark.setAttribute('tabindex', '0'); else bookmark.removeAttribute('tabindex');
                checkpointOwners.set(bookmark, message);
            }
            const branch = row.querySelector<HTMLButtonElement>('.mes_create_branch');
            if (branch) {
                branch.hidden = !(snapshot?.chatId && chatSnapshot?.bound && message === chatSnapshot.chat[index]);
                checkpointOwners.set(branch, message);
            }
            const checkpoint = row.querySelector<HTMLButtonElement>('.mes_create_bookmark');
            if (checkpoint) {
                checkpoint.hidden = !(snapshot?.chatId && chatSnapshot?.bound && message === chatSnapshot.chat[index]);
                checkpointOwners.set(checkpoint, message);
            }
            row.classList.toggle('last_mes', index === chatSnapshot!.chat.length - 1);
            row.classList.toggle('smallSysMes', message.extra?.isSmallSys === true);
            row.classList.toggle('toolCall', Array.isArray(message.extra?.tool_invocations));
            const state = reasoningState(message);
            row.classList.toggle('reasoning', state !== 'none');
            if (state === 'none') row.removeAttribute('data-reasoning-state'); else row.setAttribute('data-reasoning-state', state);
            const counter = row.querySelector('.swipes-counter');
            if (counter && !message.is_user) counter.textContent = `${(message.swipe_id ?? 0) + 1}\u200b/\u200b${message.swipes?.length || 1}`;
            if (counter) {
                const available = host.browserDataEnabled === true && typeof host.prepareRawChat === 'function' && !message.is_user && !message.extra?.isSmallSys && message.extra?.swipeable !== false && (message.swipes?.length ?? 0) > 1;
                counter.classList.toggle('swipe-picker-enabled', available);
                if (available) { counter.setAttribute('role', 'button'); counter.setAttribute('tabindex', '0'); counter.setAttribute('title', reasoningText`Open swipe history`); } else { counter.removeAttribute('role'); counter.removeAttribute('tabindex'); counter.removeAttribute('title'); }
            }
        };
        const insertModelIcons = (row: HTMLElement, message: DisplayMessage) => {
            const api = String(message.extra?.api || '');
            if (!api || !host.getTimestampModelIconEnabled?.() || !w.__extensionModelIcons || !Object.hasOwn(w.__extensionModelIcons, api)) return;
            const template = row.ownerDocument.createElement('template');
            template.innerHTML = w.__extensionModelIcons[api];
            const artwork = template.content.querySelector('svg')!;
            for (const [className, selector, before] of [['timestamp-icon', '.timestamp', false], ['thinking-icon', '.mes_reasoning_header_title', true]] as const) {
                const target = row.querySelector(selector);
                if (!target) continue;
                const icon = artwork.cloneNode(true) as SVGElement;
                icon.classList.add('icon-svg', className);
                icon.setAttribute('title', message.extra?.model ? `${api} - ${message.extra.model}` : String(api));
                const previous = before ? target.previousElementSibling : target.nextElementSibling;
                if (previous?.classList.contains(className)) previous.replaceWith(icon);
                else if (before) target.before(icon); else target.after(icon);
            }
        };
        const prepareMessageButtons = (document: Document, index: number) => {
            const buttons = document.createElement('div');
            buttons.className = 'mes_buttons';
            buttons.append(copyButton(document, 'mes_copy', reasoningText`Copy message`));
            if (host.browserDataEnabled === true && chatSnapshot?.bound && typeof host.getMessageEditSettings === 'function' && host.editRegex) {
                const edit = copyButton(document, 'mes_edit', reasoningText`Edit message`);
                edit.addEventListener('click', () => {
                    const mounted = edit.closest<HTMLElement>('.mes');
                    if (!mounted || mounted.parentElement !== document.getElementById('chat') || mounted.getAttribute('mesid') !== String(index)) return;
                    void openMessageEditor(index, mounted).catch(host.diagnostic);
                });
                buttons.append(edit);
            }
            if (host.browserDataEnabled === true && chatSnapshot?.bound && typeof host.setMessageVisibility === 'function' && typeof host.fileAttachments?.hideChatMessageRange === 'function') {
                const hide = copyButton(document, 'mes_hide', reasoningText`Hide message`);
                const unhide = copyButton(document, 'mes_unhide', reasoningText`Unhide message`);
                visibilityOwners.set(hide, chatSnapshot.chat[index]);
                hide.title = reasoningText`Exclude from prompts`;
                unhide.title = reasoningText`Include in prompts`;
                let pending = false;
                const currentRow = (button: HTMLButtonElement) => {
                    requireCanonicalChat('message visibility control');
                    if (editor || reasoningOwner) throw Error('Finish or cancel the source message editor before changing visibility.');
                    const mounted = button.closest<HTMLElement>('.mes');
                    if (disposed || w.document !== document || document.defaultView !== w || w.parent !== w || !chatSnapshot?.chat[index] || visibilityOwners.get(hide) !== chatSnapshot.chat[index]
                        || !mounted || !mounted.isConnected || mounted.parentElement !== document.getElementById('chat') || mounted.getAttribute('mesid') !== String(index)
                        || typeof host.isManagedBrowserActive === 'function' && !host.isManagedBrowserActive()) throw Error('Source visibility message is no longer displayed in its approved conversation.');
                    return mounted;
                };
                for (const [button, show] of [[hide, false], [unhide, true]] as const) {
                    button.addEventListener('click', () => {
                        if (pending || button.hidden) return;
                        void (async () => {
                            try {
                                currentRow(button);
                                pending = true;
                                hide.disabled = unhide.disabled = true;
                                await host.fileAttachments.hideChatMessageRange(index, index, show);
                                currentRow(button);
                                hide.disabled = unhide.disabled = false;
                                pending = false;
                            } catch (error) { host.diagnostic(error); }
                        })();
                    });
                }
                buttons.append(hide, unhide);
            }
            if (host.browserDataEnabled === true && chatSnapshot?.bound && typeof host.createCheckpoint === 'function') {
                const checkpoint = copyButton(document, 'mes_create_bookmark', reasoningText`Create checkpoint`);
                let pending = false, dispatched = false;
                const currentMessage = () => {
                    requireCanonicalChat('checkpoint creation');
                    assertAvatarOwner('checkpoint creation');
                    const message = chatSnapshot?.chat[index], mounted = checkpoint.closest<HTMLElement>('.mes');
                    if (!snapshot?.chatId || !message || checkpointOwners.get(checkpoint) !== message || !checkpoint.isConnected
                        || mounted?.parentElement !== document.getElementById('chat') || mounted.getAttribute('mesid') !== String(index)
                        || editor || reasoningOwner) throw Error('The checkpoint message is no longer displayed in its idle approved conversation.');
                    return message;
                };
                checkpoint.addEventListener('click', () => {
                    if (pending || checkpoint.hidden) return;
                    void (async () => {
                        try {
                            const message = currentMessage(), selection = state(), chatId = selection.chatId!;
                            pending = true;
                            checkpoint.disabled = true;
                            const names: string[] = selection.groupId
                                ? host.getSourceGroups().find((group: any) => group.id === selection.groupId)?.chats ?? []
                                : (await result.getPastCharacterChats()).map((row: { file_name: string }) => row.file_name.replace(/\.jsonl$/, ''));
                            if (currentMessage() !== message) throw Error('The checkpoint message changed while reading chat names.');
                            const existing = new Set(names);
                            existing.add(chatId);
                            const base = chatId.replace(/ - Checkpoint #\d+$/, '').replace(/^Checkpoint #\d+ - /, '');
                            let suggested = '';
                            for (let number = 1; number <= 1000; number++) {
                                const candidate = `${base} - Checkpoint #${number}`;
                                if (!existing.has(candidate)) { suggested = candidate; break; }
                            }
                            if (!suggested) throw Error('No unused checkpoint name was found.');
                            const content = document.createElement('div'), title = document.createElement('h3'), text = document.createElement('p');
                            title.textContent = reasoningText`Create Checkpoint`;
                            text.textContent = reasoningText`Enter Checkpoint Name:` + ' ' + reasoningText`(Leave empty to auto-generate)`;
                            content.append(title, text);
                            if (message.extra?.bookmark_link) {
                                const warning = document.createElement('p');
                                warning.textContent = reasoningText`The currently existing checkpoint will be unlinked and replaced with the new checkpoint, but can still be found in the Chat Management.`;
                                content.append(warning);
                            }
                            const name = await host.popup.callGenericPopup(content, host.popup.POPUP_TYPE.INPUT, suggested, {
                                onOpen: (dialog: any) => checkpointPrompts.add(dialog), onClose: (dialog: any) => checkpointPrompts.delete(dialog),
                            });
                            if (name === false || name === null || name === undefined) return;
                            if (currentMessage() !== message) throw Error('The checkpoint message changed while naming its replacement.');
                            dispatched = true;
                            await host.createCheckpoint(index, name === '' ? suggested : name);
                        } catch (error) { host.diagnostic(error); }
                        finally {
                            // Cancellation/read errors are retryable; an admitted or
                            // uncertain publication is never submitted a second time.
                            if (!dispatched) { pending = false; checkpoint.disabled = false; }
                        }
                    })();
                });
                buttons.append(checkpoint);
            }
            if (host.browserDataEnabled === true && chatSnapshot?.bound && typeof host.branchChat === 'function') {
                const branch = copyButton(document, 'mes_create_branch', reasoningText`Create branch`);
                let pending = false;
                branch.addEventListener('click', () => {
                    if (pending || branch.hidden) return;
                    void (async () => {
                        try {
                            requireCanonicalChat('branch creation');
                            assertAvatarOwner('branch creation');
                            const mounted = branch.closest<HTMLElement>('.mes');
                            if (!chatSnapshot?.chat[index] || checkpointOwners.get(branch) !== chatSnapshot.chat[index] || !branch.isConnected
                                || mounted?.parentElement !== document.getElementById('chat') || mounted.getAttribute('mesid') !== String(index)
                                || editor || reasoningOwner) throw Error('The branch message is no longer displayed in its idle approved conversation.');
                            pending = true;
                            branch.disabled = true;
                            await host.branchChat(index);
                        } catch (error) { host.diagnostic(error); }
                    })();
                });
                buttons.append(branch);
            }
            if (host.browserDataEnabled === true && host.filesEnabled === true && host.liveChatEnabled === true && typeof host.uploadMessageAttachments === 'function') {
                const embed = copyButton(document, 'mes_embed', reasoningText`Embed file`);
                embed.addEventListener('click', () => { try { if (editor || reasoningOwner) throw Error('Finish or cancel the source message editor before embedding files.'); openEmbedChooser(embed.closest<HTMLElement>('.mes')!, index); } catch (error) { host.diagnostic(error); } });
                buttons.append(embed);
            }
            return buttons;
        };
        const prepareRow = (document: Document, message: DisplayMessage, index: number) => {
            const row = document.createElement('div');
            row.className = message.is_user ? 'mes user_mes' : 'mes';
            const wrapper = document.createElement('div');
            wrapper.className = 'mesAvatarWrapper';
            const avatar = document.createElement('div');
            avatar.className = 'avatar';
            const image = document.createElement('img');
            image.addEventListener('error', () => {
                if (disposed || w.document !== document || document.defaultView !== w || w.parent !== w || image.parentElement !== avatar) return;
                const missing = document.createElement('div');
                missing.className = 'missing-avatar';
                missing.setAttribute('role', 'img');
                missing.setAttribute('aria-label', reasoningText`Missing avatar`);
                missing.innerHTML = '<svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="12" cy="7" r="4"/><path d="M4 21v-2a8 8 0 0 1 12-7M3 3l18 18"/></svg>';
                avatar.replaceChildren(missing);
            }, { once: true });
            image.src = messageAvatar(message);
            image.alt = '';
            image.width = image.height = 48;
            avatar.append(image);
            const id = document.createElement('div');
            id.className = 'mesIDDisplay';
            id.textContent = `#${index}`;
            const tokens = document.createElement('div');
            tokens.className = 'tokenCounterDisplay';
            if (message.extra?.token_count) tokens.textContent = `${message.extra.token_count}t`;
            const timer = document.createElement('div');
            timer.className = 'mes_timer';
            const timing = generationTimer(message);
            if (timing) { timer.textContent = timing.value; timer.title = timing.title; }
            wrapper.append(avatar, id, timer, tokens);
            const block = document.createElement('div');
            block.className = 'mes_block';
            const name = document.createElement('div');
            name.className = 'ch_name flex-container justifySpaceBetween';
            const identity = document.createElement('div');
            identity.className = 'flex-container flex1 alignitemscenter';
            const baseline = document.createElement('div');
            baseline.className = 'flex-container alignItemsBaseline';
            const label = document.createElement('span');
            label.className = 'name_text';
            label.textContent = message.name;
            baseline.append(label);
            const ghost = document.createElement('i');
            ghost.className = 'mes_ghost fa-solid fa-ghost';
            ghost.title = reasoningText`This message is invisible for the AI`;
            ghost.setAttribute('role', 'img');
            ghost.setAttribute('aria-label', ghost.title);
            ghost.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M4 21V10a8 8 0 0 1 16 0v11l-4-3-4 3-4-3Z"/><path d="M9 9v3m6-3v3"/></svg>';
            baseline.append(ghost);
            const timestamp = document.createElement('small');
            timestamp.className = 'timestamp';
            if (message.send_date !== undefined) {
                const date = host.utils.timestampToMoment(message.send_date);
                if (date.isValid()) timestamp.textContent = date.format('LL LT');
            }
            timestamp.title = `${message.extra?.api ? String(message.extra.api) + ' - ' : ''}${message.extra?.model ?? ''}`;
            baseline.append(timestamp);
            identity.append(baseline);
            name.append(identity);
            const buttons = prepareMessageButtons(document, index);
            const bookmark = document.createElement('span');
            bookmark.className = 'mes_bookmark fa-solid fa-flag';
            bookmark.setAttribute('role', 'img');
            bookmark.setAttribute('aria-label', reasoningText`Checkpoint`);
            bookmark.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M5 22V3h14l-3 5 3 5H5"/></svg>';
            let openingCheckpoint = false;
            const openCheckpoint = () => {
                if (openingCheckpoint || bookmark.hidden || bookmark.getAttribute('role') !== 'button') return;
                void (async () => {
                    try {
                        requireCanonicalChat('checkpoint navigation');
                        assertAvatarOwner('checkpoint navigation');
                        const current = chatSnapshot?.chat[index], link = current?.extra?.bookmark_link;
                        const mountedRow = bookmark.closest<HTMLElement>('.mes');
                        if (!current || checkpointOwners.get(bookmark) !== current || !bookmark.isConnected || mountedRow?.parentElement !== document.getElementById('chat')
                            || mountedRow.getAttribute('mesid') !== String(index) || typeof link !== 'string' || !link || mountedRow.getAttribute('bookmark_link') !== link) throw Error('The checkpoint message is no longer displayed in its approved conversation.');
                        const selection = state();
                        openingCheckpoint = true;
                        bookmark.setAttribute('aria-disabled', 'true');
                        await result.openSourceChat(selection.groupId ? { groupId: selection.groupId } : { index: selection.characterId }, link);
                    } catch (error) { host.diagnostic(error); }
                })();
            };
            bookmark.addEventListener('click', event => {
                if (event.shiftKey) buttons.querySelector<HTMLButtonElement>('.mes_create_bookmark')?.click();
                else openCheckpoint();
            });
            bookmark.addEventListener('keydown', event => {
                if (!event.shiftKey && (event.key === 'Enter' || event.key === ' ')) { event.preventDefault(); openCheckpoint(); }
            });
            buttons.append(bookmark);
            name.append(buttons);
            const text = prepareBody(document, message, index);
            text.className = 'mes_text';
            const bias = document.createElement('div');
            bias.className = 'mes_bias';
            if (message.extra?.bias !== '') {
                const html = result.messageFormatting(message.extra?.bias, '', false, false, -1, {}, false);
                if (html !== undefined) bias.innerHTML = html ?? '';
            }
            const counter = document.createElement('span');
            counter.className = 'swipes-counter';
            block.append(name, prepareReasoning(document, message, index), text, bias, counter);
            const files = document.createElement('div'); files.className = 'mes_file_wrapper';
            const attachments = document.createElement('div'); attachments.className = 'mes_media_wrapper';
            block.append(attachments, files);
            row.append(wrapper, block);
            result.addCopyToCodeBlocks(row);
            applyMessageState(row, message, index);
            insertModelIcons(row, message);
            return row;
        };
        // Refresh only source display affordances; generation authority remains native.
        const refreshSwipeButtons = (fade: boolean) => {
            const document: Document | undefined = w.document;
            if (!document || w.parent !== w || document.defaultView !== w || !chatSnapshot) return host.unsupported('showSwipeButtons (isolated browser chat context is not loaded)');
            const chat = chatSnapshot.chat;
            if (!chat.length) return false;
            const generating = !!editor || !!closeDeleteMode || swipesHidden || generationState.isSendPress || generationState.isGroupGenerating;
            document.body.classList.toggle('hideAllSwipeButtons', generating);
            if (generating) {
                const affordances = document.querySelectorAll<HTMLElement>('#chat .swipe_left, #chat .swipe_right, #chat .mes_swipe_picker');
                for (let index = 0; index < affordances.length; index++) {
                    const element = affordances[index];
                    if (!hiddenAffordances.has(element)) hiddenAffordances.set(element, element.style.display);
                    element.style.display = 'none';
                }
                const rows = document.querySelectorAll('#chat > .mes');
                for (let index = 0; index < rows.length; index++) rows[index].classList.remove('swipes_visible', 'last_swipe');
                return;
            }
            for (const [element, display] of hiddenAffordances) element.style.display = display;
            hiddenAffordances.clear();
            const lastId = chat.length - 1;
            const elements = document.querySelectorAll('#chat > .mes[mesid]');
            for (let index = 0; index < elements.length; index++) {
                const element = elements[index];
                const messageId = Number(element.getAttribute('mesid'));
                const message = chat[messageId];
                const eligible = !!message && !message.is_user && !message.extra?.isSmallSys && message.extra?.swipeable !== false;
                const hasSwipes = (message?.swipes?.length ?? 0) > 1;
                const swipeable = eligible && messageId === lastId;
                const overswipe = typeof message?.extra?.overswipe_behavior === 'string' ? message.extra.overswipe_behavior
                    : messageId === 0 && !chatSnapshot.chatMetadata?.tainted ? 'pristine_greeting'
                        : !message?.is_user && !message?.is_system ? 'regenerate' : 'loop';
                const isLastSwipe = (message?.swipes?.length ?? 1) - 1 <= (message?.swipe_id ?? 0);
                element.classList.toggle('fade', fade);
                element.classList.toggle('swipes_visible', swipeable && (hasSwipes || overswipe === 'pristine_greeting'));
                element.classList.toggle('last_swipe', swipeable && (isLastSwipe && overswipe === 'regenerate' || overswipe === 'edit_generate'));
                // Existing picker controls share the approved history lifecycle.
                const pickers = element.querySelectorAll<HTMLElement>('.mes_swipe_picker');
                for (let index = 0; index < pickers.length; index++) pickers[index].style.display = eligible && hasSwipes ? '' : 'none';
            }
        };
        result.showSwipeButtons = () => refreshSwipeButtons(true);
        let swipesHidden = false;
        let closeDeleteMode: (() => void) | undefined;
        const hiddenAffordances = new Map<HTMLElement, string>();
        let scrollFrame: number | null = null;
        result.scrollChatToBottom = ({ waitForFrame = false } = {}) => {
            const document: Document | undefined = w.document;
            const chat = document?.getElementById('chat');
            const $ = w.jQuery;
            if (disposed || !document || !chat || w.parent !== w || document.defaultView !== w || !chatSnapshot || typeof $ !== 'function' || typeof host.getChatScrollSetting !== 'function') return host.unsupported('scrollChatToBottom (isolated browser chat and settings are not bound)');
            if (!host.getChatScrollSetting('auto_scroll_chat_to_bottom')) return;
            const doScroll = () => {
                scrollFrame = null;
                if (disposed || w.document !== document || document.getElementById('chat') !== chat || w.parent !== w) return;
                let position = chat.scrollHeight;
                if (host.getChatScrollSetting('waifuMode')) {
                    const last = $(chat).find('.mes').last();
                    if (last.length) position = $(chat).scrollTop() + last.position().top;
                }
                $(chat).scrollTop(position);
            };
            if (scrollFrame !== null) w.cancelAnimationFrame(scrollFrame);
            if (!waitForFrame) doScroll();
            else scrollFrame = w.requestAnimationFrame(doScroll);
        };
        const mediaScrollCleanups = new Set<() => void>();
        const mediaScrollDelays = new Set<number>();
        result.scrollOnMediaLoad = () => {
            const document: Document | undefined = w.document;
            const chat = document?.getElementById('chat');
            if (disposed || !document || !chat || w.parent !== w || document.defaultView !== w || !chatSnapshot) return host.unsupported('scrollOnMediaLoad (isolated browser chat context is not loaded)');
            const started = Date.now();
            const media = chat.querySelectorAll<HTMLImageElement | HTMLMediaElement>('.mes_block img, .mes_block video, .mes_block audio');
            if (!media.length) return;
            let mediaLoaded = 0;
            const cleanup = () => {
                w.clearTimeout(timeout);
                mediaScrollCleanups.delete(cleanup);
                for (let index = 0; index < media.length; index++) {
                    const element = media[index];
                    element.removeEventListener('load', incrementAndCheck);
                    element.removeEventListener('loadeddata', incrementAndCheck);
                    element.removeEventListener('error', incrementAndCheck);
                }
            };
            function incrementAndCheck() {
                if (disposed || w.document !== document || document!.getElementById('chat') !== chat || w.parent !== w || Date.now() - started > 1000) { cleanup(); return; }
                // Source counts events, not unique elements: load then error on
                // one element can satisfy the count before another element loads.
                if (++mediaLoaded === media.length) {
                    cleanup();
                    result.scrollChatToBottom({ waitForFrame: true });
                }
            }
            const timeout = w.setTimeout(cleanup, 1001);
            mediaScrollCleanups.add(cleanup);
            for (let index = 0; index < media.length; index++) {
                const element = media[index];
                if (element instanceof w.HTMLImageElement) {
                    if ((element as HTMLImageElement).complete) incrementAndCheck();
                    else {
                        element.addEventListener('load', incrementAndCheck);
                        element.addEventListener('error', incrementAndCheck);
                    }
                } else if (element instanceof w.HTMLMediaElement) {
                    if ((element as HTMLMediaElement).readyState >= w.HTMLMediaElement.HAVE_CURRENT_DATA) incrementAndCheck();
                    else {
                        element.addEventListener('loadeddata', incrementAndCheck);
                        element.addEventListener('error', incrementAndCheck);
                    }
                }
            }
        };
        result.setGenerationProgress = (progress: number) => {
            const document: Document | undefined = w.document;
            const input = document?.getElementById('send_textarea');
            const form = document?.getElementById('send_form');
            if (disposed || !document || !input || !form || w.parent !== w || document.defaultView !== w || !chatSnapshot
                || !(input instanceof w.HTMLTextAreaElement) || !(form instanceof w.HTMLElement) || form.tagName !== 'FORM' || input.closest('#send_form') !== form) return host.unsupported('setGenerationProgress (source send controls are not bound)');
            const style = (input as HTMLTextAreaElement).style;
            style.background = progress ? `linear-gradient(90deg, #008000d6 ${progress}%, transparent ${progress}%)` : '';
            style.transition = progress ? '0.25s ease-in-out' : '';
        };
        const controls = () => {
            const document: Document | undefined = w.document;
            const form = document?.getElementById('send_form');
            const input = document?.getElementById('send_textarea');
            if (disposed || !document || !form || !input || w.parent !== w || document.defaultView !== w || !chatSnapshot
                || !(form instanceof w.HTMLElement) || form.tagName !== 'FORM' || !(input instanceof w.HTMLTextAreaElement) || input.closest('#send_form') !== form) return host.unsupported('source send controls (actual browser script controls form is not mounted)');
            let button = document.getElementById('mes_stop');
            if (!button) {
                button = document.createElement('button');
                (button as HTMLButtonElement).type = 'button';
                button.id = 'mes_stop';
                button.className = 'mes_stop';
                button.textContent = 'Stop generation';
                button.setAttribute('aria-label', 'Stop generation');
                button.style.display = 'none';
                form.append(button);
            }
            if (!(button instanceof w.HTMLElement) || button.closest('#send_form') !== form) return host.unsupported('source send controls (actual stop control is not mounted in the script controls form)');
            return button;
        };
        let attachmentUi: { button: HTMLButtonElement; form: HTMLFormElement; input: HTMLInputElement; name: HTMLElement; size: HTMLElement; pending: File[]; created: HTMLElement[] } | undefined;
        let takeComposerAttachments: ((signal: AbortSignal, generation: boolean) => Promise<{ files: unknown[]; media: unknown[]; finish?(consume: boolean): void } | undefined>) | undefined;
        const attachmentCleanups: Array<() => void> = [];
        let resetPendingAttachments = () => {};
        const pendingAttachmentSize = (bytes: number) => {
            if (Math.abs(bytes) < 1024) return `${bytes} B`;
            const units = ['KiB', 'MiB', 'GiB', 'TiB', 'PiB', 'EiB', 'ZiB', 'YiB'];
            let unit = -1;
            do { bytes /= 1024; unit++; } while (Math.round(Math.abs(bytes) * 10) / 10 >= 1024 && unit < units.length - 1);
            return `${bytes.toFixed(1)} ${units[unit]}`;
        };
        const initializeAttachmentControls = () => {
            if (host.browserDataEnabled !== true || host.filesEnabled !== true || typeof host.uploadTextAttachments !== 'function') return;
            const document: Document | undefined = w.document;
            const send = document?.getElementById('send_form'), textarea = document?.querySelector<HTMLTextAreaElement>('#send_textarea');
            if (disposed || !document || document !== promptDocument || document.defaultView !== w || w.parent !== w || !chatSnapshot || !send || !send.parentElement || !textarea
                || !(send instanceof w.HTMLFormElement) || !(textarea instanceof w.HTMLTextAreaElement) || textarea.form !== send) return;
            // Live swipes and metadata writes replace the snapshot, not the composer.
            // Chat changes, clears and disposal invalidate selections via resetEpoch.
            if (attachmentUi) return;
            if (document.getElementById('attachFile') || document.getElementById('file_form') || document.getElementById('file_form_input')) return;
            const button = document.createElement('button'); button.id = 'attachFile'; button.type = 'button'; button.textContent = 'Attach files'; button.setAttribute('aria-label', 'Attach files');
            send.append(button);
            const form = document.createElement('form'); form.id = 'file_form'; form.hidden = true; form.className = 'displayNone';
            const input = document.createElement('input'); input.id = 'file_form_input'; input.type = 'file'; input.multiple = true; input.hidden = true;
            input.accept = 'text/*,application/epub+zip,.epub,.txt,.md,.markdown,.csv,.tsv,.json,.jsonl,.xml,.yaml,.yml,.toml,.ini,.log,.html,.htm,.css,.js,.mjs,.cjs,.ts,.tsx,.jsx,.sql,.py,.sh,.rs,.go,.java,.kt,.c,.h,.cpp,.hpp,.diff,.patch';
            if (host.uploadMessageAttachments) {
                input.accept += ',.bmp,.png,.jpg,.jpeg,.jfif,.gif,.tif,.tiff,.webp,.mp3,.wav,.ogg,.flac,.mp4,.webm';
                button.title = 'Use /send for media. Generation accepts text attachments only.';
            }
            const name = document.createElement('span'); name.className = 'file_name';
            const size = document.createElement('span'); size.className = 'file_size';
            const reset = document.createElement('button'); reset.type = 'reset'; reset.textContent = 'Remove attachments'; reset.setAttribute('aria-label', 'Remove attachments');
            form.append(input, name, size, reset); send.parentElement?.insertBefore(form, send.nextSibling);
            const created = [button, form];
            const ui = attachmentUi = { button, form, input, name, size, pending: [] as File[], created };
            let selectionQueue: Promise<void> = Promise.resolve();
            let resetEpoch = 0;
            let claim: { controller: AbortController; uploading: boolean; generation: boolean } | undefined;
            const cancelClaim = () => {
                const previous = claim;
                claim = undefined;
                previous?.controller.abort();
            };
            const restoreValidatedFiles = () => {
                if (input.files?.length === ui.pending.length && ui.pending.every((file, index) => input.files![index] === file)) return;
                const transfer = new w.DataTransfer();
                for (const file of ui.pending) transfer.items.add(file);
                input.files = transfer.files;
            };
            invalidateComposerAttachmentSelection = () => {
                if (claim?.generation) return;
                if (claim?.uploading) return resetPendingAttachments();
                cancelClaim();
                selectionQueue = Promise.resolve();
                resetEpoch++; restoreValidatedFiles();
            };
            resetPendingAttachments = () => {
                cancelClaim();
                selectionQueue = Promise.resolve();
                resetEpoch++; ui.pending = []; input.value = ''; form.hidden = true; form.classList.add('displayNone');
                name.textContent = ''; name.removeAttribute('title'); size.textContent = ''; size.removeAttribute('title');
            };
            // /send, populateFileAttachment and generation consume the same picker.
            // A reset during an upload belongs to the user, not to its late receipt.
            takeComposerAttachments = async (signal, generation) => {
                if (claim) throw Error('Another message is using the source attachment picker.');
                const controller = new AbortController();
                const current = { controller, uploading: false, generation };
                const epoch = resetEpoch;
                const active = AbortSignal.any([signal, controller.signal]);
                const cancelled = () => Error('Source attachments were cancelled or replaced. Inspect uploads before retrying.');
                const assertCurrent = () => {
                    if (active.aborted || disposed || epoch !== resetEpoch || !chatSnapshot || attachmentUi !== ui || w.document !== document
                        || document.getElementById('file_form_input') !== input || input.form !== form || document.getElementById('file_form') !== form
                        || typeof host.isManagedBrowserActive === 'function' && !host.isManagedBrowserActive()
                        || !generation && ui.pending.length && (input.disabled || generationState.isSendPress || generationState.isGroupGenerating)) {
                        throw cancelled();
                    }
                };
                // File reads and extension converters need not settle after abort.
                // Stop waiting for them without treating cancellation as a receipt.
                assertCurrent();
                let prepared = false;
                const finish = (consume: boolean) => {
                    active.removeEventListener('abort', onAbort);
                    if (claim !== current) return;
                    claim = undefined;
                    if (consume && epoch === resetEpoch && attachmentUi === ui && input.form === form && form.isConnected
                        && input.files?.length === ui.pending.length && ui.pending.every((file, index) => input.files![index] === file)) form.reset();
                };
                let onAbort!: () => void;
                const stopped = new Promise<never>((_, reject) => {
                    onAbort = () => { if (generation) finish(false); reject(cancelled()); };
                    active.addEventListener('abort', onAbort, { once: true });
                });
                claim = current;
                try {
                    if (!generation) await Promise.race([selectionQueue, stopped]);
                    assertCurrent();
                    const files = input.files;
                    if (!files || files.length !== ui.pending.length || ui.pending.some((file, index) => file !== files[index])) throw Error('The source attachment selection has not been validated.');
                    if (!files.length) return;
                    current.uploading = true;
                    const uploaded = generation
                        ? { files: await Promise.race([host.uploadTextAttachments(files, active, false), stopped]), media: [] }
                        : await Promise.race([host.uploadMessageAttachments(files, result.name2, active), stopped]);
                    assertCurrent();
                    if (input.files !== files) throw Error('The source attachment selection changed during upload.');
                    if (generation) { prepared = true; return { ...uploaded, finish }; }
                    return uploaded;
                } finally {
                    if (!prepared) finish(!generation && current.uploading);
                }
            };
            host.setComposerUpload?.(takeComposerAttachments);
            const applyFiles = async (incoming: File[], expectedEpoch: number) => {
                if (!incoming.length || expectedEpoch !== resetEpoch) return;
                if (disposed || w.document !== document || document.defaultView !== w || w.parent !== w || attachmentUi !== ui || !chatSnapshot
                    || typeof host.isManagedBrowserActive === 'function' && !host.isManagedBrowserActive()) throw Error('The source attachment picker is no longer active.');
                if (generationState.isSendPress || generationState.isGroupGenerating || document.body.dataset.generating === 'true') throw Error('Attachments cannot change during generation.');
                const files = ui.pending.slice();
                for (const file of incoming) {
                    if (!files.some(previous => previous.lastModified === file.lastModified && previous.name === file.name && previous.size === file.size && previous.type === file.type)) files.push(file);
                }
                const total = files.reduce((sum, file) => sum + file.size, 0);
                const textExtension = /\.(?:txt|md|markdown|csv|tsv|jsonl?|xml|ya?ml|toml|ini|log|html?|css|[mc]?js|tsx?|jsx|sql|py|sh|rs|go|java|kt|c|h|cpp|hpp|diff|patch)$/i;
                if (files.length > 100 || total > 4 * 1024 * 1024 || files.some(file => !file.name || file.name.length > 255 || /[\/\\\u0000-\u001f\u007f-\u009f]/.test(file.name) || !Number.isSafeInteger(file.size) || file.size < 0)) throw Error('Source attachments are limited to 100 files and 4 MiB total.');
                for (const file of files) {
                    if (/^(image|audio|video)\//.test(file.type)) {
                        const kind = /\.(mp4|webm)$/i.test(file.name) ? 'video' : /\.(mp3|wav|ogg|flac)$/i.test(file.name) ? 'audio'
                            : /\.(bmp|png|jpe?g|jfif|gif|tiff?|webp)$/i.test(file.name) ? 'image' : undefined;
                        if (!host.uploadMessageAttachments || !kind || !file.type.startsWith(kind + '/') || !file.size) throw Error('Unsupported media attachment: ' + file.name);
                        continue;
                    }
                    // Do not execute extension callbacks at selection time. Conversion is part of upload.
                    if (host.hasFileConverter?.(file.type)) continue;
                    if (file.size > 4 * 1024 * 1024 || !file.type.startsWith('text/') && !textExtension.test(file.name)) throw Error(`Only bounded UTF-8 text attachments are supported: ${file.name}`);
                    const bytes = await file.arrayBuffer();
                    if (expectedEpoch !== resetEpoch || disposed || attachmentUi !== ui || !chatSnapshot || w.document !== document || generationState.isSendPress || generationState.isGroupGenerating
                        || typeof host.isManagedBrowserActive === 'function' && !host.isManagedBrowserActive()) throw Error('The source attachment selection was stopped or replaced.');
                    const text = new w.TextDecoder('utf-8', { fatal: true }).decode(bytes);
                    if (bytes.byteLength !== file.size || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\uD800-\uDFFF]/u.test(text)) throw Error(`Attachment ${file.name} is not valid UTF-8 text.`);
                }
                if (expectedEpoch !== resetEpoch || disposed || attachmentUi !== ui || !chatSnapshot || w.document !== document
                    || typeof host.isManagedBrowserActive === 'function' && !host.isManagedBrowserActive()) throw Error('The source attachment selection was replaced.');
                const transfer = new w.DataTransfer();
                for (const file of files) transfer.items.add(file);
                input.files = transfer.files; ui.pending = files;
                name.textContent = files.length === 1 ? files[0]!.name : `${files.length} files selected`;
                name.title = files.map(file => file.name).join('\n'); size.textContent = pendingAttachmentSize(total); size.title = String(total);
                form.hidden = false; form.classList.remove('displayNone');
            };
            const mergeFiles = (selected: FileList | File[]) => {
                if (disposed || generationState.isSendPress || generationState.isGroupGenerating || document.body.dataset.generating === 'true') return Promise.resolve();
                const incoming = Array.from(selected);
                if (!incoming.length) return Promise.resolve();
                if (claim?.uploading) resetPendingAttachments();
                else cancelClaim();
                const expectedEpoch = resetEpoch;
                const run = () => applyFiles(incoming, expectedEpoch);
                const queued = selectionQueue.then(run, run);
                selectionQueue = queued.then(() => {}, () => {});
                return queued.catch(error => {
                    if (expectedEpoch === resetEpoch) {
                        resetPendingAttachments();
                        w.toastr?.warning(String(error), 'Could not attach file');
                    }
                });
            };
            const onPicker = (event: Event) => {
                event.preventDefault();
                if (generationState.isSendPress || generationState.isGroupGenerating || typeof host.isManagedBrowserActive === 'function' && !host.isManagedBrowserActive()) return;
                // HTML accept cannot express arbitrary MIME prefix wildcards. Validate the actual selection instead.
                if (host.hasFileConverter?.()) input.removeAttribute('accept');
                input.click();
            };
            const onChange = (event: Event) => {
                event.stopPropagation();
                const selected = Array.from(input.files ?? []);
                // The native picker already replaced FileList. Only publish it
                // after validation; generation must retain the prior selection.
                restoreValidatedFiles();
                void mergeFiles(selected);
            };
            const onPaste = (event: ClipboardEvent) => {
                const files = event.clipboardData?.files;
                if (!files?.length) return;
                event.preventDefault(); event.stopPropagation(); void mergeFiles(files);
            };
            const dropTarget = document.getElementById('form_sheld');
            const onDragOver = (event: DragEvent) => { if (event.dataTransfer?.types && Array.from(event.dataTransfer.types).includes('Files')) event.preventDefault(); };
            const onDrop = (event: DragEvent) => {
                const files = event.dataTransfer?.files;
                if (!files?.length) return;
                event.preventDefault(); event.stopPropagation(); void mergeFiles(files);
            };
            const onChatChanged = () => resetPendingAttachments();
            button.addEventListener('click', onPicker); input.addEventListener('change', onChange); textarea.addEventListener('paste', onPaste);
            dropTarget?.addEventListener('dragover', onDragOver); dropTarget?.addEventListener('drop', onDrop); form.addEventListener('reset', resetPendingAttachments);
            if (host.events?.CHAT_CHANGED) host.eventSource.on(host.events.CHAT_CHANGED, onChatChanged);
            attachmentCleanups.push(() => {
                button.removeEventListener('click', onPicker); input.removeEventListener('change', onChange); textarea.removeEventListener('paste', onPaste);
                dropTarget?.removeEventListener('dragover', onDragOver); dropTarget?.removeEventListener('drop', onDrop); form.removeEventListener('reset', resetPendingAttachments);
                if (host.events?.CHAT_CHANGED) host.eventSource.off(host.events.CHAT_CHANGED, onChatChanged);
                invalidateComposerAttachmentSelection = undefined;
                takeComposerAttachments = undefined;
                host.setComposerUpload?.();
                for (const element of created) element.remove(); attachmentUi = undefined; resetPendingAttachments = () => {};
            });
        };
        initializeComposerAttachments = initializeAttachmentControls;
        result.deactivateSendButtons = async () => {
            initializeAttachmentControls();
            invalidateComposerAttachmentSelection?.();
            const button = controls();
            button.style.display = 'flex';
            if (attachmentUi) attachmentUi.button.disabled = attachmentUi.input.disabled = true;
            swipesHidden = true;
            refreshSwipeButtons(false);
            w.document.body.dataset.generating = 'true';
        };
        result.activateSendButtons = async () => {
            initializeAttachmentControls();
            controls();
            // Native/provider and managed activity are separate authorities. A
            // source UI unlock cannot clear their in-flight generation state.
            host.publish?.('/script.js', 'is_send_press', generationState.isSendPress);
            hideStopButton();
            swipesHidden = false;
            refreshSwipeButtons(true);
            if (attachmentUi) attachmentUi.button.disabled = attachmentUi.input.disabled = generationState.isSendPress || generationState.isGroupGenerating;
            delete w.document.body.dataset.generating;
        };
        const stopClick = (event: MouseEvent) => {
            if (event.target instanceof w.Element && (event.target as Element).closest('#send_form .mes_stop')) result.stopGeneration();
        };
        w.document.addEventListener('click', stopClick);
        const copyClick = (event: MouseEvent) => {
            if (event.target instanceof w.Element && (event.target as Element).closest('#chat .mes_reasoning_copy')) {
                event.preventDefault();
                event.stopPropagation();
            }
        };
        const copyPointer = (event: PointerEvent) => {
            const document: Document | undefined = w.document;
            if (disposed || !document || document.defaultView !== w || w.parent !== w || !chatSnapshot) return;
            const target = event.target instanceof w.Element ? (event.target as Element).closest('#chat .mes_copy, #chat .mes_reasoning_copy, pre code > .code-copy') : null;
            if (!target) return;
            const code = target.classList.contains('code-copy') ? target.closest('pre code') : null;
            const reasoning = target.classList.contains('mes_reasoning_copy');
            let text: string;
            if (code) text = code.textContent ?? '';
            else {
                const row = target.closest('.mes');
                if (!row) return;
                const message = (chatSnapshot.chat as unknown as Record<string, DisplayMessage>)[row.getAttribute('mesid') ?? ''];
                if (!message) return;
                text = reasoning ? String(message.extra?.reasoning ?? '') : message.mes;
                if (reasoning && !text) return;
            }
            void (async () => {
                try {
                    await host.utils.copyText(text);
                    if (!disposed && w.document === document && document.defaultView === w && w.parent === w) w.toastr.info(reasoning || code ? reasoningText`Copied!` : 'Copied!', '', { timeOut: 2000 });
                } catch (error) { host.diagnostic(error); }
            })();
        };
        w.document.addEventListener('click', copyClick);
        w.document.addEventListener('pointerup', copyPointer);
        const clickToEdit = (event: MouseEvent) => {
            const document: Document = w.document;
            if (disposed || document.defaultView !== w || w.parent !== w || host.browserDataEnabled !== true || !(event.target instanceof w.Element)) return;
            const target = (event.target as Element).closest('#chat .mes .mes_text, #chat .mes .mes_reasoning');
            const row = target?.closest('.mes');
            if (!row || row.parentElement !== document.getElementById('chat')) return;
            try {
                if (host.getMessageEditSettings?.().clickToEdit !== true || w.getSelection()?.toString() || document.querySelector('.edit_textarea')) return;
                // Trigger the same control as upstream so source listeners keep their order.
                w.jQuery(row).find('.mes_edit').trigger('click');
                if (target!.classList.contains('mes_reasoning')) w.jQuery(document).find('.reasoning_edit_textarea').trigger('focus');
            } catch (error) { host.diagnostic(error); }
        };
        w.document.addEventListener('click', clickToEdit);
        const disposeControls = () => {
            if (disposed) return;
            sourceStream?.restore();
            closeDeleteMode?.();
            restoreToolInvocation?.();
            disposed = true;
            bankManager?.dispose();
            void swipePicker?.completeCancelled().catch(host.diagnostic);
            cancelAttachmentUploads();
            for (const prompt of checkpointPrompts) void prompt.completeCancelled().catch(host.diagnostic);
            if (editor) { restoreEditorSnapshot(editor); editor = undefined; assertEditorSave = undefined; }
            if (reasoningOwner) { restoreEditorSnapshot(reasoningOwner); reasoningOwner = undefined; reasoningEditor = undefined; assertEditorSave = undefined; }
            resetPendingAttachments();
            for (const cleanup of attachmentCleanups) cleanup();
            attachmentCleanups.length = 0;
            displayEpoch++;
            displayOperation = undefined;
            showMoreMarker = undefined;
            media?.dispose();
            if (scrollFrame !== null) w.cancelAnimationFrame(scrollFrame);
            scrollFrame = null;
            for (const timeout of mediaScrollDelays) w.clearTimeout(timeout);
            mediaScrollDelays.clear();
            for (const cleanup of mediaScrollCleanups) cleanup();
            w.document.removeEventListener('click', stopClick);
            w.document.removeEventListener('click', copyClick);
            w.document.removeEventListener('pointerup', copyPointer);
            w.document.removeEventListener('click', clickToEdit);
            w.document.removeEventListener('keydown', editorKeydown);
            unbindSwipePickerEvents();
            hiddenAffordances.clear();
            refreshGenerationControls = undefined;
        };
        w.addEventListener('pagehide', disposeControls, { once: true });
        w.addEventListener('freeze', disposeControls, { once: true });
        refreshGenerationControls = () => {
            refreshSwipeButtons(false);
            if (attachmentUi) attachmentUi.button.disabled = attachmentUi.input.disabled = generationState.isSendPress || generationState.isGroupGenerating || w.document.body.dataset.generating === 'true';
        };
        const updateMessageRow = (messageElement: any, prepared: HTMLElement, message: DisplayMessage, messageId: number) => {
            const next = w.jQuery(prepared);
            messageElement.find('.avatar img').attr('src', next.find('.avatar img').attr('src'));
            messageElement.find('.ch_name .name_text').text(message.name);
            messageElement.find('.timestamp').text(next.find('.timestamp').text()).attr('title', next.find('.timestamp').attr('title'));
            messageElement.find('.mesIDDisplay').text(`#${messageId}`);
            if (message.extra?.token_count) messageElement.find('.tokenCounterDisplay').text(next.find('.tokenCounterDisplay').text());
            const timer = next.find('.mes_timer');
            if (timer.text()) messageElement.find('.mes_timer').text(timer.text()).attr('title', timer.attr('title'));
            messageElement.find('.mes_text').empty().append(next.find('.mes_text').contents());
            if (message.extra?.bias !== '') messageElement.find('.mes_bias').empty().append(next.find('.mes_bias').contents());
            messageElement.each((_index: number, row: HTMLElement) => {
                updateReasoning(row, prepared);
                const last = row.classList.contains('last_mes');
                applyMessageState(row, message, messageId);
                for (const className of ['timestamp-icon', 'thinking-icon']) {
                    const icon = prepared.querySelector(`.${className}`);
                    if (!icon) continue;
                    const existing = row.querySelector(`.${className}`), replacement = icon.cloneNode(true);
                    if (existing) existing.replaceWith(replacement);
                    else if (className === 'thinking-icon') row.querySelector('.mes_reasoning_header_title')?.before(replacement);
                    else row.querySelector('.timestamp')?.after(replacement);
                }
                row.classList.toggle('last_mes', last);
            });
        };
        result.updateMessageElement = (message: DisplayMessage, { messageId = (chatSnapshot?.chat.length ?? 0) - 1, messageElement = undefined, adjustMediaScroll = 'none' }: { messageId?: number; messageElement?: any; adjustMediaScroll?: string } = {}) => {
            const document: Document | undefined = w.document, $ = w.jQuery;
            if (disposed || !document || w.parent !== w || document.defaultView !== w || !chatSnapshot) return host.unsupported('updateMessageElement (isolated browser chat context is not loaded)');
            if (typeof $ !== 'function' || typeof $.fn?.jquery !== 'string') return host.unsupported('updateMessageElement (browser realm jQuery is unavailable)');
            if (sourceStream && (messageId < sourceStream.from || chatSnapshot.chat[messageId] !== message)) throw Error('Source stream updates require an owned mutable tail message.');
            if (messageElement !== undefined) {
                if (typeof messageElement?.jquery !== 'string') throw Error('updateMessageElement requires a realm jQuery message element.');
                messageElement.each((_index: number, row: HTMLElement) => {
                    if (!(row instanceof w.HTMLElement) || row.ownerDocument !== document) throw Error('updateMessageElement requires elements from the owning browser document.');
                    if (sourceStream && (row.parentElement !== document.getElementById('chat') || row.getAttribute('mesid') !== String(messageId))) throw Error('Source stream redraw requires its owned mounted tail row.');
                });
                if (!media && messageElement.find('.mes_media_wrapper, .mes_file_wrapper').children().length) return host.unsupported('updateMessageElement (source media and file UI lifecycle is not bound)');
            }
            const mediaMessage = mediaInput(message);
            // Prepare before touching a supplied row, retaining listeners and the
            // previous display when formatting, highlighting or avatar lookup fails.
            const prepared = prepareRow(document, message, messageId);
            prepared.classList.remove('last_mes');
            if (messageElement === undefined) messageElement = $(prepared);
            else updateMessageRow(messageElement, prepared, message, messageId);
            messageElement.each((_index: number, row: HTMLElement) => drawMedia(mediaMessage, row, adjustMediaScroll));
            return messageElement;
        };
        result.updateMessageBlock = (messageId: number, message: DisplayMessage, { rerenderMessage = true }: { rerenderMessage?: boolean } = {}) => {
            const document: Document | undefined = w.document, $ = w.jQuery;
            if (disposed || !document || w.parent !== w || document.defaultView !== w || !chatSnapshot) return host.unsupported('updateMessageBlock (isolated browser chat context is not loaded)');
            if (typeof $ !== 'function' || typeof $.fn?.jquery !== 'string') return host.unsupported('updateMessageBlock (browser realm jQuery is unavailable)');
            const rows = document.getElementById('chat')?.querySelectorAll<HTMLElement>(`[mesid="${messageId}"]`);
            if (!rows?.length) return;
            const mediaMessage = mediaInput(message);
            const prepared = document.createElement('div');
            // Source reasoning reads the canonical row, independently of the
            // caller's display-only text/media projection.
            const canonical = chatSnapshot.chat[messageId];
            if (canonical) prepared.append(prepareReasoning(document, canonical, messageId));
            let body: HTMLDivElement | undefined;
            if (rerenderMessage) {
                body = document.createElement('div');
                body.innerHTML = result.messageFormatting(message.extra?.display_text ?? message.mes, message.name, message.is_system, message.is_user, messageId, {}, false);
                prepared.append(body);
            }
            result.addCopyToCodeBlocks(prepared);
            for (let index = 0; index < rows.length; index++) {
                const row = rows[index];
                if (body) {
                    const text = row.querySelector('.mes_text');
                    if (text) { text.innerHTML = body.innerHTML; bindCodeCopyClicks(text as HTMLElement); }
                }
                if (canonical) updateReasoning(row, prepared);
                if (!body) result.addCopyToCodeBlocks($(row).find('.mes_text'));
                drawMedia(mediaMessage, row, 'adjust');
            }
        };
        result.addOneMessage = (message: DisplayMessage, { type = undefined, insertAfter = null, scroll = true, insertBefore = null, forceId = null, showSwipes = true }: { type?: string; insertAfter?: number | null; scroll?: boolean; insertBefore?: number | null; forceId?: number | null; showSwipes?: boolean } = {}) => {
            const document: Document | undefined = w.document;
            if (disposed || !document || w.parent !== w || document.defaultView !== w || !chatSnapshot) return host.unsupported('addOneMessage (isolated browser chat context is not loaded)');
            const $ = w.jQuery;
            if (typeof $ !== 'function' || typeof $.fn?.jquery !== 'string') return host.unsupported('addOneMessage (browser realm jQuery is unavailable)');
            const chat = document.getElementById('chat');
            if (!chat) throw Error('Browser chat container is unavailable.');
            mediaInput(message);
            let messageId: number;
            if (typeof forceId === 'number') messageId = forceId;
            else if (typeof insertBefore === 'number') messageId = insertBefore - 1;
            else if (typeof insertAfter === 'number') messageId = insertAfter + 1;
            else { const index = chatSnapshot.chat.indexOf(message); messageId = index === -1 ? chatSnapshot.chat.length - 1 : index; }
            if (sourceStream && (messageId < sourceStream.from || chatSnapshot.chat[messageId] !== message)) throw Error('Source stream updates require an owned mutable tail message.');
            let messageElement;
            if (type === 'swipe') {
                messageElement = $(chat).find(`[mesid="${messageId}"]`);
                if (!media && messageElement.find('.mes_media_wrapper, .mes_file_wrapper').children().length) return host.unsupported('addOneMessage (source media and file UI lifecycle is not bound)');
                // These are source writes to the caller's object, not permission to
                // copy or thaw the canonical transcript. Frozen inputs needing a
                // default must throw before any existing DOM is changed.
                message.swipe_id ??= 0;
                message.swipes ??= [message.mes];
            }
            // The independent source updater owns preparation and in-place redraw.
            messageElement = result.updateMessageElement(message, { messageId, messageElement, adjustMediaScroll: scroll ? 'adjust' : 'none' });
            if (type !== 'swipe') {
                // Source deliberately gives insertBefore priority for IDs, but
                // insertAfter priority for placement. Missing targets stay detached.
                if (typeof insertAfter === 'number' && insertAfter >= 0) messageElement.insertAfter($(chat).find(`.mes[mesid="${insertAfter}"]`));
                else if (typeof insertBefore === 'number' && insertBefore >= 0) messageElement.insertBefore($(chat).find(`.mes[mesid="${insertBefore}"]`));
                else $(chat).append(messageElement);
            }
            const rows = $(chat).find('.mes');
            rows.removeClass('last_mes').last().addClass('last_mes');
            if (showSwipes) refreshSwipeButtons(true);
            // Preserve source truthiness, including insertAfter/Before=0 scrolling
            // and negative insertion IDs suppressing it despite append placement.
            if (!insertAfter && !insertBefore && scroll) result.scrollChatToBottom({ waitForFrame: true });
            applyParticipantTags(chat.querySelectorAll<HTMLElement>(`:scope > .mes[mesid="${messageId}"]`));
            // Display updates do not grant transcript mutation authority.
            return messageElement;
        };
        let displayEpoch = 0;
        let displayOperation: { name: string; epoch: number } | undefined;
        let showMoreMarker: HTMLButtonElement | undefined;
        const beginDisplayOperation = (name: string) => {
            requireCanonicalChat(name);
            if (displayOperation) throw Error(`${displayOperation.name} is already in progress`);
            if (editor || reasoningOwner) throw Error('A source message editor is active. Finish or cancel it before redrawing.');
            const epoch = ++displayEpoch;
            displayOperation = { name, epoch };
            return epoch;
        };
        const finishDisplayOperation = (epoch: number) => {
            if (displayOperation?.epoch === epoch) displayOperation = undefined;
        };
        result.saveFunctionToolInvocations = async (input: unknown): Promise<void> => {
            if (!Array.isArray(input) || Object.getOwnPropertyDescriptor(input, 'length')?.value === 0) return;
            assertSaveOwner('saveFunctionToolInvocations', true);
            if (typeof host.captureToolInvocations !== 'function' || typeof host.toolInvocationMetadata !== 'function') return host.unsupported('saveFunctionToolInvocations (bounded invocation capture and provider metadata are not bound)');
            let invocations: Record<string, any>[];
            toolInvocationOperation = true;
            try { invocations = host.captureToolInvocations(input); }
            finally { toolInvocationOperation = false; }
            const document: Document = w.document, chat = document.getElementById('chat');
            const owner = chatSnapshot!, selection = snapshot, root = document.documentElement, id = owner.chat.length;
            if (!initialized || disposed || document !== promptDocument || root !== catalogRoot || !chat?.isConnected) throw Error('Source tool invocation display is not mounted. Do not replay tool calls.');
            const previousTail = chat.lastElementChild;
            if (id && (!previousTail?.matches(`.mes[mesid="${id - 1}"]`) || !previousTail.querySelector('.mes_text') || previousTail.getAttribute('ch_name') !== owner.chat[id - 1].name)) throw Error('Source tool invocations require the mounted canonical browser tail.');
            if (conditionalSave) throw Error('A source chat save is already in progress.');
            const epoch = beginDisplayOperation('saveFunctionToolInvocations');
            const generation = generationEpoch;
            let staged: typeof chatSnapshot, message: DisplayMessage | undefined, row: HTMLElement | undefined;
            const previousSaveGuard = assertEditorSave;
            const assertCurrent = () => {
                if (saveRetired || disposed || displayEpoch !== epoch || displayOperation?.epoch !== epoch || snapshot !== selection || chatSnapshot !== (staged ?? owner)
                    || w.document !== document || document.documentElement !== root || document.defaultView !== w || w.parent !== w
                    || document.getElementById('chat') !== chat || !chat.isConnected || generationEpoch !== generation || generationState.isSendPress || generationState.isGroupGenerating
                    || document.body.dataset.generating === 'true' || typeof host.isManagedBrowserActive === 'function' && !host.isManagedBrowserActive()
                    || (row ? row.parentElement !== chat || chat.lastElementChild !== row || row.getAttribute('mesid') !== String(id)
                        || row.previousElementSibling !== previousTail : chat.lastElementChild !== previousTail)
                    || previousTail && (previousTail.parentElement !== chat || previousTail.getAttribute('mesid') !== String(id - 1)
                        || previousTail.getAttribute('ch_name') !== owner.chat[id - 1].name)) throw Error('Source tool invocation owner was stopped or replaced. Inspect saved state; do not replay tool calls.');
            };
            const restore = () => {
                freeze(invocations);
                if (message) freeze(message);
                if (staged && chatSnapshot?.chat === staged.chat) {
                    chatSnapshot = chatSnapshot === staged ? owner : { ...chatSnapshot, chat: owner.chat };
                    host.publish?.('/script.js', 'chat', owner.chat);
                }
                if (row?.parentElement === chat) row.remove();
                if (previousTail?.parentElement === chat) previousTail.classList.add('last_mes');
            };
            try {
                assertCurrent();
                toolInvocationOperation = true;
                assertEditorSave = assertCurrent;
                restoreToolInvocation = restore;
                cancelDebouncedChatSave(); cancelDebouncedMetadataSave();
                const metadata = host.toolInvocationMetadata();
                // Source parses only the display copy. Invocation records stay raw,
                // detached, and mutable for the two awaited extension hooks.
                const data = invocations.map(invocation => {
                    const parsed = { ...invocation };
                    for (const key of ['parameters', 'result']) {
                        try { parsed[key] = JSON.parse(parsed[key]); } catch { /* Literal non-JSON text. */ }
                    }
                    return parsed;
                });
                const counts: Record<string, number> = Object.create(null);
                for (const invocation of invocations) {
                    const name = invocation.displayName || invocation.name;
                    counts[name] = (counts[name] ?? 0) + 1;
                }
                const details = document.createElement('details'), summary = document.createElement('summary');
                const pre = document.createElement('pre'), code = document.createElement('code');
                code.className = 'language-json'; code.textContent = JSON.stringify(data, null, 2);
                summary.textContent = `Tool calls: ${Object.entries(counts).map(([name, count]) => count > 1 ? `${name} (${count})` : name).join(', ')}`;
                pre.append(code); details.append(summary, pre);
                message = { name: result.systemUserName, force_avatar: result.system_avatar, is_system: true, is_user: false, mes: details.outerHTML,
                    extra: { isSmallSys: true, tool_invocations: invocations, api: metadata.api, model: metadata.model } };
                assertCurrent();
                staged = Object.freeze({ ...owner, chat: Object.freeze([...owner.chat, message]) as unknown as DisplayMessage[] });
                chatSnapshot = staged; host.publish?.('/script.js', 'chat', staged.chat);
                await host.eventSource.emit(host.events.TOOL_CALLS_PERFORMED, invocations);
                assertCurrent();
                try { result.addOneMessage(message); }
                finally { row = chat.querySelector<HTMLElement>(`:scope > .mes[mesid="${id}"]`) ?? undefined; }
                if (!row) throw Error('Source tool invocation row was not rendered. Do not replay tool calls.');
                assertCurrent();
                await host.eventSource.emit(host.events.TOOL_CALLS_RENDERED, invocations);
                assertCurrent();
                freeze(invocations); freeze(message);
                await saveChatConditionally(true);
                assertCurrent();
            } catch (error) {
                // A rejected admitted save can already have written. Restore only
                // this realm's projection and retire it; never retry publication.
                retireSave();
                restore();
                disposeControls();
                throw error;
            } finally {
                freeze(invocations);
                if (message) freeze(message);
                if (restoreToolInvocation === restore) restoreToolInvocation = undefined;
                assertEditorSave = previousSaveGuard;
                toolInvocationOperation = false;
                finishDisplayOperation(epoch);
            }
        };
        const assertMutationCurrent = (state: MessageMutation) => {
            requireCanonicalChat('messageEdit');
            const document: Document = w.document;
            if (disposed || state.epoch !== displayEpoch || chatSnapshot !== state.current || document !== promptDocument || document.defaultView !== w || w.parent !== w
                || (state.row ? (state.removed ? state.row.parentElement !== null : state.row.parentElement !== document.getElementById('chat')) || state.row.getAttribute('mesid') !== String(state.id) : !!document.getElementById('chat')?.querySelector(`:scope > .mes[mesid="${state.id}"]`))
                || generationState.isSendPress || generationState.isGroupGenerating || typeof host.isManagedBrowserActive === 'function' && !host.isManagedBrowserActive()) throw Error('The source message editor was stopped or replaced. Inspect saved state; do not replay edits.');
            state.assertMove?.();
        };
        const assertEditorCurrent = (state: MessageEditor) => {
            if (editor !== state) throw Error('The source message editor was replaced. Inspect saved state; do not replay edits.');
            assertMutationCurrent(state);
        };
        const bindEditorSave = () => {
            assertEditorSave = editor || reasoningOwner ? () => {
                if (editor) assertEditorCurrent(editor);
                if (reasoningOwner) {
                    if (reasoningOwner.failed) throw Error('Source reasoning edit failed. Inspect saved state; do not replay edits.');
                    assertMutationCurrent(reasoningOwner);
                }
            } : undefined;
            onEditorSaveFailure = reasoningOwner ? () => { if (reasoningOwner) failReasoningEdit(reasoningOwner); } : undefined;
        };
        const getReasoningOwner = (row: HTMLElement) => {
            assertSaveOwner('reasoning edit', true);
            if (displayOperation) throw Error(`${displayOperation.name} is already in progress`);
            const document: Document = w.document, chat = document.getElementById('chat'), id = Number(row.getAttribute('mesid'));
            if (!chat || row.parentElement !== chat || row.getAttribute('mesid') !== String(id) || !Number.isSafeInteger(id) || !chatSnapshot?.chat[id]?.extra) throw Error('The source reasoning message is no longer displayed.');
            if (editor && editor.row !== row || reasoningOwner && reasoningOwner.row !== row) throw Error('Finish or cancel the current source reasoning editor before editing another message.');
            const state = reasoningOwner ?? editor ?? { id, row, owner: chatSnapshot, current: chatSnapshot, epoch: displayEpoch, busy: false, failed: false,
                assertMove: () => { if (document.getElementById('chat') !== chat) throw Error('Source reasoning display was replaced. Do not replay edits.'); } };
            if (state.busy || state.failed) throw Error('The source reasoning edit is pending or failed. Inspect saved state; do not replay edits.');
            state.assertMove ??= () => { if (document.getElementById('chat') !== chat) throw Error('Source reasoning display was replaced. Do not replay edits.'); };
            assertMutationCurrent(state);
            reasoningOwner = state; bindEditorSave();
            return state;
        };
        const renderReasoning = (state: MessageMutation, keepDraft = false) => {
            const row = state.row!, document = row.ownerDocument, prepared = document.createElement('div');
            const message = state.current.chat[state.id];
            prepared.append(prepareReasoning(document, message, state.id));
            updateReasoning(row, prepared); applyMessageState(row, message, state.id);
            if (keepDraft && reasoningEditor?.state === state) {
                const draft = reasoningEditor;
                draft.details.hidden = false; draft.details.setAttribute('open', ''); draft.actions.hidden = false;
                draft.details.querySelector<HTMLElement>('.mes_reasoning')!.hidden = true;
            }
        };
        const closeReasoningEditor = (draft: ReasoningEditor) => {
            setReasoningBusy(draft, false);
            draft.input.remove(); draft.actions.hidden = true;
            draft.details.querySelector<HTMLElement>('.mes_reasoning')!.hidden = false;
            if (draft.details.getAttribute('data-has-content') !== 'true') draft.details.removeAttribute('open');
            if (reasoningEditor === draft) reasoningEditor = undefined;
        };
        const setReasoningBusy = (draft: ReasoningEditor, busy: boolean) => {
            draft.input.disabled = busy;
            for (const button of Array.from(draft.details.querySelectorAll<HTMLButtonElement>('button'))) button.disabled = busy;
        };
        const stageReasoning = (state: MessageMutation, value: string, remove = false) => {
            assertMutationCurrent(state);
            const candidate = JSON.parse(JSON.stringify(state.current.chat[state.id]));
            inheritTransientIgnore(state.current.chat[state.id], candidate);
            if (remove) {
                candidate.extra.reasoning = '';
                delete candidate.extra.reasoning_type; delete candidate.extra.reasoning_duration;
            } else {
                const regex = host.editRegex;
                candidate.extra.reasoning = regex.getRegexedString(value, regex.regex_placement.REASONING, { isEdit: true });
                candidate.extra.reasoning_type = candidate.extra.reasoning_type ? 'edited' : 'manual';
            }
            assertMutationCurrent(state);
            const messages = state.current.chat.slice(); messages[state.id] = freeze(candidate);
            state.current = { ...state.current, chat: Object.freeze(messages) as unknown as DisplayMessage[] };
            chatSnapshot = state.current; host.publish?.('/script.js', 'chat', messages);
        };
        const prepareReasoningEdit = (draft: ReasoningEditor) => {
            const value = substituteParams(draft.input.value);
            assertMutationCurrent(draft.state);
            if (value === draft.state.current.chat[draft.state.id].extra?.reasoning) return false;
            stageReasoning(draft.state, value);
            return true;
        };
        const failReasoningEdit = (state: MessageMutation) => {
            state.failed = true; restoreEditorSnapshot(state);
            const draft = reasoningEditor;
            if (!disposed && draft?.state === state && state.epoch === displayEpoch && draft.row.parentElement === w.document.getElementById('chat')) {
                if (!draft.input.parentElement) draft.details.querySelector('.mes_reasoning')!.before(draft.input);
                draft.actions.hidden = false; draft.details.setAttribute('open', ''); draft.details.hidden = false;
                draft.details.querySelector<HTMLElement>('.mes_reasoning')!.hidden = true;
                setReasoningBusy(draft, true); draft.input.disabled = false;
            }
            if (editor === state) {
                editor.input.disabled = false;
                for (const button of Array.from(editor.actions.querySelectorAll<HTMLButtonElement>('button'))) button.disabled = true;
            }
        };
        const emitReasoningEvent = async (state: MessageMutation, event: string) => {
            editingHook = true;
            try { await host.eventSource.emit(event, state.id); } finally { editingHook = false; }
            assertMutationCurrent(state);
        };
        const openReasoningEditor = (row: HTMLElement) => {
            if (reasoningEditor?.row === row) return reasoningEditor;
            const state = getReasoningOwner(row), details = row.querySelector<HTMLElement>('.mes_reasoning_details')!;
            const input = row.ownerDocument.createElement('textarea'); input.className = 'reasoning_edit_textarea';
            input.setAttribute('aria-label', reasoningText`Reasoning text`); input.value = String(state.current.chat[state.id].extra?.reasoning ?? '');
            const actions = details.querySelector<HTMLElement>('.mes_reasoning_actions')!;
            const draft: ReasoningEditor = { state, row, input, details, actions }; reasoningEditor = draft;
            details.querySelector('.mes_reasoning')!.before(input); details.querySelector<HTMLElement>('.mes_reasoning')!.hidden = true;
            actions.hidden = false; details.hidden = false; details.setAttribute('open', '');
            input.addEventListener('input', () => {
                const current = draft.state;
                if (current.busy || current.failed) return;
                try {
                    assertMutationCurrent(current);
                    if (host.getMessageEditSettings().autoSave) { stageReasoning(current, input.value); renderReasoning(current, true); saveChatDebounced(); }
                    if (!w.CSS?.supports?.('field-sizing', 'content')) {
                        const chat = row.parentElement!, scroll = chat.scrollTop;
                        input.style.height = '0px'; input.style.height = `${input.scrollHeight}px`; chat.scrollTop = scroll;
                    }
                } catch (error) { failReasoningEdit(current); host.diagnostic(error); }
            });
            input.focus(); input.setSelectionRange?.(input.value.length, input.value.length);
            if (typeof input.getBoundingClientRect === 'function' && typeof row.parentElement!.getBoundingClientRect === 'function') {
                const bottom = input.getBoundingClientRect().bottom, visibleBottom = row.parentElement!.getBoundingClientRect().bottom;
                if (bottom > visibleBottom) row.parentElement!.scrollTop += bottom - visibleBottom;
            }
            refreshSwipeButtons(false);
            return draft;
        };
        const cancelReasoningEditor = (draft: ReasoningEditor) => {
            if (draft.state.busy || draft.state.failed) return;
            assertMutationCurrent(draft.state); renderReasoning(draft.state); closeReasoningEditor(draft);
            reasoningOwner = undefined; bindEditorSave(); refreshSwipeButtons(false);
        };
        const finishReasoningEditor = async (draft: ReasoningEditor) => {
            const state = draft.state;
            if (state.busy || state.failed) return;
            if (editor === state) return finishMessageEditor(editor);
            assertMutationCurrent(state); state.busy = true; setReasoningBusy(draft, true); cancelDebouncedChatSave();
            try {
                if (prepareReasoningEdit(draft)) {
                    await saveChatConditional(); assertMutationCurrent(state);
                    renderReasoning(state); closeReasoningEditor(draft);
                    await emitReasoningEvent(state, host.events.MESSAGE_REASONING_EDITED);
                } else { renderReasoning(state); closeReasoningEditor(draft); }
                reasoningOwner = undefined; bindEditorSave(); refreshSwipeButtons(true);
            } catch (error) { failReasoningEdit(state); throw error; }
        };
        const addReasoning = async (state: MessageEditor) => {
            if (state.busy || state.failed || reasoningEditor?.row === state.row) return;
            assertEditorCurrent(state);
            const message = state.current.chat[state.id], details = state.row.querySelector<HTMLElement>('.mes_reasoning_details')!;
            if (!message.extra) return;
            if (message.extra.reasoning && details.getAttribute('data-has-content') === 'true') { w.toastr?.info(reasoningText`Reasoning already exists.`, reasoningText`Edit Message`); return; }
            const draft = openReasoningEditor(state.row);
            state.row.classList.add('reasoning'); state.row.setAttribute('data-reasoning-state', 'done');
            state.busy = true; setReasoningBusy(draft, true);
            try { await saveChatConditional(); assertEditorCurrent(state); state.busy = false; setReasoningBusy(draft, false); }
            catch (error) { failReasoningEdit(state); throw error; }
        };
        const deleteReasoning = async (row: HTMLElement) => {
            if (reasoningOwner?.busy || reasoningOwner?.failed || editor?.busy || editor?.failed) return;
            const state = getReasoningOwner(row), draft = reasoningEditor;
            state.busy = true; if (draft) setReasoningBusy(draft, true);
            try {
                const confirmed = await host.popup.Popup.show.confirm(reasoningText`Remove Reasoning`, reasoningText`Are you sure you want to clear the reasoning?<br />Visible message contents will stay intact.`);
                assertMutationCurrent(state);
                if (!confirmed) {
                    state.busy = false; if (draft) setReasoningBusy(draft, false);
                    if (!draft) { reasoningOwner = undefined; bindEditorSave(); }
                    return;
                }
                cancelDebouncedChatSave(); stageReasoning(state, '', true);
                await saveChatConditional(); assertMutationCurrent(state);
                renderReasoning(state); if (draft) closeReasoningEditor(draft);
                await emitReasoningEvent(state, host.events.MESSAGE_REASONING_DELETED);
                state.busy = false; reasoningOwner = undefined; bindEditorSave(); refreshSwipeButtons(false);
            } catch (error) { failReasoningEdit(state); throw error; }
        };
        const restoreAddReasoning = (state: MessageEditor) => {
            const add = state.actions.querySelector<HTMLButtonElement>('.mes_edit_add_reasoning');
            if (add) { add.hidden = true; state.row.querySelector('.mes_reasoning_details')!.append(add); }
        };
        const restoreEditorSnapshot = (state: MessageMutation) => {
            if (!chatSnapshot || chatSnapshot.chat !== state.current.chat || state.current.chat === state.owner.chat) return;
            chatSnapshot = chatSnapshot === state.current ? state.owner : { ...chatSnapshot, chat: state.owner.chat };
            host.publish?.('/script.js', 'chat', state.owner.chat);
        };
        const prepareEdit = (state: MessageEditor, mutable: boolean) => {
            assertEditorCurrent(state);
            const candidate = JSON.parse(JSON.stringify(state.current.chat[state.id]));
            inheritTransientIgnore(state.current.chat[state.id], candidate);
            candidate.extra ??= {};
            const narrator = candidate.extra.type === 'narrator', regex = host.editRegex;
            let text = regex.getRegexedString(state.input.value, candidate.is_user ? regex.regex_placement.USER_INPUT : narrator ? regex.regex_placement.SLASH_COMMAND : regex.regex_placement.AI_OUTPUT,
                { characterOverride: narrator ? undefined : candidate.name, isEdit: true });
            if (host.getMessageEditSettings().trimSpaces) text = text.trim();
            const bias = substituteParams(extractMessageBias(text));
            text = substituteParams(text);
            if (bias) text = removeMacros(text);
            candidate.mes = text;
            if (candidate.swipe_id !== undefined) {
                if (!candidate.is_user && !candidate.extra.isSmallSys) {
                    if (!Array.isArray(candidate.swipes)) candidate.swipes = [text ?? ''];
                    if (typeof candidate.swipe_id !== 'number') candidate.swipe_id = 0;
                    const info = () => ({ send_date: candidate.send_date, gen_started: candidate.gen_started, gen_finished: candidate.gen_finished, extra: {} });
                    if (!Array.isArray(candidate.swipe_info)) candidate.swipe_info = candidate.swipes.map(info);
                    for (let index = 0; index < candidate.swipes.length; index++) {
                        if (typeof candidate.swipes[index] !== 'string') candidate.swipes[index] = '';
                        if (!candidate.swipe_info[index] || typeof candidate.swipe_info[index] !== 'object') candidate.swipe_info[index] = info();
                    }
                }
                candidate.swipes[candidate.swipe_id] = text;
            }
            candidate.extra.bias = candidate.is_system || candidate.is_user || narrator ? bias ?? null : null;
            assertEditorCurrent(state);
            const messages = state.current.chat.slice(); messages[state.id] = mutable ? candidate : freeze(candidate);
            state.current = { ...state.current, chat: Object.freeze(messages) as unknown as DisplayMessage[], chatMetadata: freeze({ ...state.current.chatMetadata, tainted: true }) };
            chatSnapshot = state.current;
            host.publish?.('/script.js', 'chat', messages);
            return candidate as DisplayMessage;
        };
        const displayEditedMessage = (state: MessageEditor) => {
            const message = state.current.chat[state.id], row = state.row;
            row.querySelector<HTMLElement>('.mes_text')!.innerHTML = result.messageFormatting(message.mes, message.name, !!message.is_system, !!message.is_user, state.id, {}, false);
            row.querySelector<HTMLElement>('.mes_bias')!.innerHTML = result.messageFormatting(message.extra?.bias, '', false, false, -1, {}, false) ?? '';
            row.querySelector<HTMLElement>('.mes_buttons')!.style.display = '';
            state.actions.hidden = true;
            drawMedia(message, row);
            result.addCopyToCodeBlocks(row);
        };
        const finishMessageEditor = async (state: MessageEditor) => {
            if (state.busy || state.failed) return;
            assertEditorCurrent(state);
            state.busy = true;
            state.input.disabled = true;
            const controls = state.actions.querySelectorAll<HTMLButtonElement>('button');
            for (let index = 0; index < controls.length; index++) controls[index].disabled = true;
            const reasoningDraft = reasoningEditor?.state === state ? reasoningEditor : undefined;
            if (reasoningDraft) setReasoningBusy(reasoningDraft, true);
            cancelDebouncedChatSave();
            let candidate: DisplayMessage | undefined;
            try {
                candidate = prepareEdit(state, true);
                editingHook = true;
                try { await host.eventSource.emit(host.events.MESSAGE_EDITED, state.id); } finally { editingHook = false; }
                assertEditorCurrent(state);
                freeze(candidate);
                const reasoningChanged = reasoningDraft ? prepareReasoningEdit(reasoningDraft) : false;
                displayEditedMessage(state);
                editingHook = true;
                try { await host.eventSource.emit(host.events.MESSAGE_UPDATED, state.id); } finally { editingHook = false; }
                assertEditorCurrent(state);
                await saveChatConditional();
                assertEditorCurrent(state);
                if (reasoningDraft) {
                    renderReasoning(state); closeReasoningEditor(reasoningDraft);
                    if (reasoningChanged) await emitReasoningEvent(state, host.events.MESSAGE_REASONING_EDITED);
                }
                // Only a verified unchanged receipt can continue this realm.
                restoreAddReasoning(state);
                editor = undefined; reasoningOwner = undefined; bindEditorSave();
                state.actions.remove();
                refreshSwipeButtons(true);
            } catch (error) {
                state.failed = true;
                if (reasoningDraft) failReasoningEdit(state);
                restoreEditorSnapshot(state);
                if (!disposed && state.epoch === displayEpoch && state.row.parentElement === w.document.getElementById('chat')) {
                    state.row.querySelector('.mes_text')!.replaceChildren(state.input);
                    state.row.querySelector<HTMLElement>('.mes_buttons')!.style.display = 'none';
                    state.actions.hidden = false;
                    state.input.disabled = false;
                }
                throw error;
            } finally { if (candidate) freeze(candidate); }
        };
        const cancelMessageEditor = async (state: MessageEditor) => {
            if (state.busy || state.failed) return;
            assertEditorCurrent(state);
            state.busy = true;
            displayEditedMessage(state);
            if (reasoningEditor?.state === state) { renderReasoning(state); closeReasoningEditor(reasoningEditor); reasoningOwner = undefined; }
            editingHook = true;
            try { await host.eventSource.emit(host.events.MESSAGE_UPDATED, state.id); } finally { editingHook = false; }
            assertEditorCurrent(state);
            restoreAddReasoning(state);
            editor = undefined; bindEditorSave();
            state.actions.remove();
            refreshSwipeButtons(true);
        };
        const closeMessageEditor = (what = 'all') => {
            if ((what === 'message' || what === 'all') && editor) void cancelMessageEditor(editor).catch(host.diagnostic);
            if ((what === 'reasoning' || what === 'all') && reasoningEditor) {
                try { cancelReasoningEditor(reasoningEditor); } catch (error) { host.diagnostic(error); }
            }
        };
        const editorKeydown = (event: KeyboardEvent) => {
            const document: Document = promptDocument;
            const chat = document.getElementById('chat'), selection = snapshot;
            const active = () => !disposed && w.document === document && document.defaultView === w && w.parent === w
                && document.documentElement === catalogRoot && snapshot === selection && !!chatSnapshot?.bound && document.getElementById('chat') === chat
                && host.isManagedBrowserActive?.() !== false;
            if (event.currentTarget !== document || event.key !== 'Escape' || event.isComposing || !active()) return;
            try {
                const state = editor ?? reasoningEditor?.state;
                if (state) {
                    if (state.busy || state.failed) return;
                    assertMutationCurrent(state);
                }
                const isEditVisible = !!editor && w.jQuery(editor.input).is(':visible') || !!reasoningEditor;
                const autoSave = isEditVisible ? host.getMessageEditSettings().autoSave : undefined;
                if (isEditVisible && autoSave === false) {
                    closeMessageEditor('all');
                    if (active()) document.getElementById('send_textarea')?.focus();
                    return;
                }
                if (isEditVisible && autoSave === true) {
                    // Trigger the actual current control, without awaiting or replaying
                    // its save. Standalone reasoning has no current message editor.
                    if (editor) w.jQuery(editor.row).find('.mes_edit_done').trigger('click');
                    if (!active()) return;
                    closeMessageEditor('reasoning');
                    if (active()) document.getElementById('send_textarea')?.focus();
                    return;
                }
                const stop = document.getElementById('mes_stop');
                if (!editor && stop?.matches('#send_form .mes_stop') && w.jQuery(stop).is(':visible')) {
                    w.jQuery(stop).trigger('click');
                    if (!active() || !chatSnapshot!.chat.length) return;
                    const lastId = chatSnapshot!.chat.length - 1, lastMessage = chatSnapshot!.chat[lastId];
                    if (Array.isArray(lastMessage.swipes) && lastMessage.swipe_id == lastMessage.swipes.length) {
                        w.jQuery(chat).find(`.last_mes[mesid="${lastId}"] .swipe_left`).trigger('click');
                    }
                }
            } catch (error) { host.diagnostic(error); }
        };
        const refreshEditorMoves = (state: MessageEditor) => {
            for (const [selector, offset] of [['.mes_edit_up', -1], ['.mes_edit_down', 1]] as const) {
                const button = state.actions.querySelector<HTMLButtonElement>(selector)!;
                const id = state.id + offset;
                button.disabled = state.busy || state.failed || id < 0 || id >= state.current.chat.length
                    || !w.document.getElementById('chat')?.querySelector(`:scope > .mes[mesid="${id}"]`);
                button.classList.toggle('disabled', button.disabled);
            }
        };
        const moveMessageEditor = async (state: MessageEditor, offset: -1 | 1) => {
            if (state.busy || state.failed) return;
            if (reasoningEditor) throw Error('Finish or cancel reasoning before moving a source message.');
            assertEditorCurrent(state);
            const sourceId = state.id, targetId = sourceId + offset, before = state.current, document: Document = w.document;
            if (targetId < 0 || targetId >= before.chat.length) return;
            const target = document.getElementById('chat')!.querySelector<HTMLElement>(`:scope > .mes[mesid="${targetId}"]`);
            if (!target || (offset === -1 ? state.row.previousElementSibling : state.row.nextElementSibling) !== target) return;
            state.busy = true; state.input.disabled = true;
            const controls = Array.from(state.actions.querySelectorAll<HTMLButtonElement>('button'));
            for (const row of [state.row, target]) for (const button of Array.from(row.querySelectorAll<HTMLButtonElement>('.mes_buttons button'))) { button.disabled = true; controls.push(button); }
            for (const button of controls) button.disabled = true;
            cancelDebouncedChatSave();
            const messages = before.chat.slice();
            [messages[sourceId], messages[targetId]] = [messages[targetId], messages[sourceId]];
            const moved = { ...before, chat: Object.freeze(messages) as unknown as DisplayMessage[] };
            const updateRows = () => {
                for (const row of [state.row, target]) {
                    const id = Number(row.getAttribute('mesid'));
                    row.querySelector('.mesIDDisplay')!.textContent = `#${id}`;
                    row.classList.toggle('last_mes', id === before.chat.length - 1);
                }
            };
            try {
                if (offset === -1) target.before(state.row); else target.after(state.row);
                target.setAttribute('mesid', String(sourceId)); state.row.setAttribute('mesid', String(targetId));
                state.id = targetId; state.current = moved; chatSnapshot = moved;
                state.assertMove = () => {
                    if (target.parentElement !== document.getElementById('chat') || target.getAttribute('mesid') !== String(sourceId)
                        || (offset === -1 ? state.row.nextElementSibling : state.row.previousElementSibling) !== target) throw Error('The adjacent source message was replaced. Inspect saved state; do not replay moves.');
                };
                updateRows(); host.publish?.('/script.js', 'chat', moved.chat);
                await saveChatConditional();
                assertEditorCurrent(state);
                // Real publications retire the realm. Rebind unchanged rows without
                // formatting text or processing the still-unapplied textarea draft.
                state.assertMove = undefined; state.owner = moved;
                for (const row of [state.row, target]) {
                    const id = Number(row.getAttribute('mesid')), message = moved.chat[id];
                    const buttons = prepareMessageButtons(document, id);
                    if (row === state.row) buttons.style.display = 'none';
                    row.querySelector('.mes_buttons')!.replaceWith(buttons);
                    applyMessageState(row, message, id);
                    row.querySelector('.mes_media_wrapper')?.replaceChildren();
                    row.querySelector('.mes_file_wrapper')?.replaceChildren();
                    drawMedia(message, row);
                }
                state.busy = false; state.input.disabled = false;
                for (const button of controls) button.disabled = false;
                refreshEditorMoves(state); refreshSwipeButtons(false); state.input.focus();
            } catch (error) {
                state.assertMove = undefined; state.failed = true;
                if (chatSnapshot === moved) { chatSnapshot = before; host.publish?.('/script.js', 'chat', before.chat); }
                state.current = before; state.id = sourceId;
                if (!disposed && state.epoch === displayEpoch && w.document === document && document.defaultView === w && w.parent === w
                    && state.row.parentElement === document.getElementById('chat')) {
                    if (target.parentElement === state.row.parentElement) {
                        if (offset === -1) target.after(state.row); else target.before(state.row);
                        if (target.getAttribute('mesid') === String(sourceId) && state.row.getAttribute('mesid') === String(targetId)) target.setAttribute('mesid', String(targetId));
                    } else {
                        const following = Array.from(state.row.parentElement!.querySelectorAll<HTMLElement>(':scope > .mes'))
                            .filter(row => row !== state.row && Number(row.getAttribute('mesid')) > sourceId)
                            .sort((left, right) => Number(left.getAttribute('mesid')) - Number(right.getAttribute('mesid')))[0];
                        if (following) following.before(state.row); else state.row.parentElement!.append(state.row);
                    }
                    state.row.setAttribute('mesid', String(sourceId)); updateRows();
                    state.input.disabled = false;
                }
                throw error;
            }
        };
        const copyMessageEditor = async (state: MessageEditor) => {
            if (state.busy || state.failed) return;
            if (reasoningEditor) throw Error('Finish or cancel reasoning before copying a source message.');
            assertEditorCurrent(state);
            state.busy = true;
            const controls = Array.from(state.actions.querySelectorAll<HTMLButtonElement>('button'));
            for (const button of controls) button.disabled = true;
            const before = state.current, chat = state.row.parentElement!, oldScroll = chat.scrollTop;
            let added: HTMLElement | undefined;
            const shifted = Array.from(chat.querySelectorAll<HTMLElement>(':scope > .mes')).filter(row => Number(row.getAttribute('mesid')) > state.id);
            const originalIds = shifted.map(row => Number(row.getAttribute('mesid')));
            const renumber = (row: HTMLElement, id: number) => {
                row.setAttribute('mesid', String(id));
                row.querySelector('.mesIDDisplay')!.textContent = `#${id}`;
                row.classList.toggle('last_mes', id === chatSnapshot!.chat.length - 1);
            };
            try {
                const confirmation = await host.popup.callGenericPopup(reasoningText`Create a copy of this message?`, host.popup.POPUP_TYPE.CONFIRM);
                assertEditorCurrent(state);
                if (!confirmation) {
                    state.busy = false;
                    for (const button of controls) button.disabled = false;
                    refreshEditorMoves(state);
                    return;
                }
                state.input.disabled = true;
                cancelDebouncedChatSave();
                const clone = JSON.parse(JSON.stringify(before.chat[state.id]));
                clone.send_date = Date.now();
                clone.mes = host.getMessageEditSettings().trimSpaces ? state.input.value.trim() : state.input.value;
                const messages = before.chat.slice(); messages.splice(state.id + 1, 0, freeze(clone));
                state.current = { ...before, chat: Object.freeze(messages) as unknown as DisplayMessage[] };
                chatSnapshot = state.current;
                added = result.updateMessageElement(clone, { messageId: state.id + 1 })[0];
                state.row.after(added!);
                for (const row of shifted) renumber(row, Number(row.getAttribute('mesid')) + 1);
                renumber(state.row, state.id); renumber(added!, state.id + 1);
                state.assertMove = () => {
                    if (state.row.nextElementSibling !== added || added?.parentElement !== chat || added.getAttribute('mesid') !== String(state.id + 1)
                        || shifted.some((row, index) => row.parentElement !== chat || row.getAttribute('mesid') !== String(originalIds[index] + 1) || (index === 0 ? added!.nextElementSibling : shifted[index - 1].nextElementSibling) !== row)) throw Error('The copied source message was replaced. Inspect saved state; do not replay copies.');
                };
                host.publish?.('/script.js', 'chat', messages);
                await saveChatConditional();
                assertEditorCurrent(state);
                state.assertMove = undefined; state.owner = state.current;
                for (const row of shifted) {
                    const id = Number(row.getAttribute('mesid'));
                    row.querySelector('.mes_buttons')!.replaceWith(prepareMessageButtons(w.document, id));
                    row.querySelector('.mes_media_wrapper')?.replaceChildren();
                    row.querySelector('.mes_file_wrapper')?.replaceChildren();
                    drawMedia(state.current.chat[id], row);
                }
                state.busy = false; state.input.disabled = false;
                for (const button of controls) button.disabled = false;
                refreshEditorMoves(state); refreshSwipeButtons(false); chat.scrollTop = oldScroll;
            } catch (error) {
                state.assertMove = undefined; state.failed = true;
                if (chatSnapshot === state.current) { chatSnapshot = before; state.current = before; host.publish?.('/script.js', 'chat', before.chat); }
                added?.remove();
                for (let index = 0; index < shifted.length; index++) if (added) renumber(shifted[index], originalIds[index]);
                renumber(state.row, state.id); state.input.disabled = false; chat.scrollTop = oldScroll;
                throw error;
            }
        };
        const firstDeletedId = (messages: DisplayMessage[], id: number, toolCalls: boolean) => {
            const message = messages[id];
            if (toolCalls && !message.is_user && !message.is_system) while (id > 0 && messages[id - 1].is_system && Array.isArray(messages[id - 1].extra?.tool_invocations)) id--;
            return id;
        };
        const deleteSourceMessage = async (state: MessageMutation, swipeId: number | undefined, confirm: boolean, deleteToolCalls: boolean) => {
            if (state.busy || state.failed) return;
            if (reasoningEditor) throw Error('Finish or cancel reasoning before deleting a source message.');
            const activeEditor = editor === state ? editor : undefined;
            const assertCurrent = () => activeEditor ? assertEditorCurrent(activeEditor) : assertMutationCurrent(state);
            assertCurrent();
            if (swipeId !== undefined && (state.current.chat[state.id].swipes?.length ?? 0) <= 1) return;
            state.busy = true;
            const controls = activeEditor ? Array.from(activeEditor.actions.querySelectorAll<HTMLButtonElement>('button')) : [];
            for (const button of controls) button.disabled = true;
            const before = state.current, document: Document = w.document, originalRow = state.row, chat = document.getElementById('chat')!;
            const rows = Array.from(chat.querySelectorAll<HTMLElement>(':scope > .mes'));
            const ids = rows.map(row => Number(row.getAttribute('mesid')));
            const removed = new Set<HTMLElement>();
            let swipeCandidate: DisplayMessage | undefined;
            const renumber = (row: HTMLElement, id: number) => {
                row.setAttribute('mesid', String(id)); row.querySelector('.mesIDDisplay')!.textContent = `#${id}`;
                row.classList.toggle('last_mes', id === chatSnapshot!.chat.length - 1);
            };
            try {
                const message = before.chat[state.id], canDeleteSwipe = swipeId !== undefined;
                const decision = confirm ? await host.popup.callGenericPopup(reasoningText`Are you sure you want to delete this message?`, host.popup.POPUP_TYPE.CONFIRM, null, {
                    okButton: canDeleteSwipe ? reasoningText`Delete Swipe` : reasoningText`Delete Message`, cancelButton: 'Cancel', customButtons: canDeleteSwipe ? [reasoningText`Delete Message`] : null,
                }) : 1;
                assertCurrent();
                if (!decision) {
                    state.busy = false;
                    for (const button of controls) button.disabled = false;
                    if (activeEditor) refreshEditorMoves(activeEditor); return;
                }
                if (activeEditor) activeEditor.input.disabled = true;
                cancelDebouncedChatSave();
                const messages = before.chat.slice();
                const publish = () => {
                    state.current = { ...before, chat: Object.freeze(messages) as unknown as DisplayMessage[], chatMetadata: freeze({ ...before.chatMetadata, tainted: true }) };
                    chatSnapshot = state.current; host.publish?.('/script.js', 'chat', messages);
                };
                const emit = async (event: string, value: unknown) => {
                    editingHook = true;
                    try { await host.eventSource.emit(event, value); } finally { editingHook = false; }
                    assertCurrent();
                };
                let selectedSwipe: number | undefined;
                let keepEditor = false;
                if (canDeleteSwipe && (!confirm || decision === host.popup.POPUP_RESULT.AFFIRMATIVE)) {
                    if (!Number.isInteger(swipeId) || swipeId! < 0 || swipeId! >= message.swipes!.length) throw Error('Invalid selected swipe. Inspect the stored message before deleting.');
                    const currentSwipeId = Math.max(0, Math.min(Number(message.swipe_id ?? 0), message.swipes!.length - 1));
                    const candidate = JSON.parse(JSON.stringify(message));
                    swipeCandidate = candidate;
                    candidate.swipes.splice(swipeId, 1);
                    if (Array.isArray(candidate.swipe_info) && candidate.swipe_info.length) candidate.swipe_info.splice(swipeId, 1);
                    const newSwipeId = swipeId! < currentSwipeId ? currentSwipeId - 1 : swipeId! > currentSwipeId ? currentSwipeId : Math.min(swipeId!, candidate.swipes.length - 1);
                    selectedSwipe = newSwipeId;
                    candidate.swipe_id = newSwipeId;
                    messages[state.id] = candidate; publish();
                    await emit(host.events.MESSAGE_SWIPE_DELETED, { messageId: state.id, swipeId, newSwipeId });
                    if (swipeId === currentSwipeId) {
                        if (!Array.isArray(candidate.swipe_info)) candidate.swipe_info = candidate.swipes.map(() => ({ send_date: candidate.send_date, extra: {} }));
                        const info = candidate.swipe_info[newSwipeId];
                        candidate.mes = candidate.swipes[newSwipeId];
                        candidate.send_date = info?.send_date; candidate.gen_started = info?.gen_started; candidate.gen_finished = info?.gen_finished;
                        candidate.extra = info?.extra == null ? {} : JSON.parse(JSON.stringify(info.extra));
                        if (host.getMessageTokenCountEnabled?.()) {
                            editingHook = true;
                            try { candidate.extra.token_count = await host.getContext().getTokenCountAsync((candidate.extra.reasoning || '') + candidate.mes, 0); } finally { editingHook = false; }
                            assertCurrent();
                        }
                        freeze(candidate);
                        if (originalRow) {
                            const replacement: HTMLElement = result.updateMessageElement(candidate, { messageId: state.id })[0];
                            originalRow.replaceWith(replacement); state.row = replacement;
                        }
                        await emit(host.events.MESSAGE_SWIPED, state.id);
                    } else {
                        keepEditor = !!activeEditor;
                        freeze(candidate);
                        for (const row of rows) {
                            const counter = row.querySelector('.swipes-counter');
                            const message = state.current.chat[Number(row.getAttribute('mesid'))];
                            if (counter && message) counter.textContent = `${Number(message.swipe_id ?? 0) + 1}/${message.swipes?.length ?? 1}`;
                        }
                    }
                } else {
                    const start = firstDeletedId(before.chat, state.id, deleteToolCalls);
                    const count = state.id - start + 1;
                    messages.splice(start, count); publish();
                    for (let index = 0; index < rows.length; index++) if (ids[index] >= start && ids[index] <= state.id) { removed.add(rows[index]); rows[index].remove(); }
                    state.removed = true;
                    for (let index = 0; index < rows.length; index++) if (!removed.has(rows[index])) renumber(rows[index], ids[index] > state.id ? ids[index] - count : ids[index]);
                    state.assertMove = () => {
                        if (document.getElementById('chat') !== chat || rows.some((row, index) => removed.has(row) ? row.parentElement !== null : row.parentElement !== chat || row.getAttribute('mesid') !== String(ids[index] > state.id ? ids[index] - count : ids[index]))) throw Error('The deleted message view was replaced. Inspect saved state; do not replay deletion.');
                    };
                    await emit(host.events.MESSAGE_DELETED, messages.length);
                }
                await saveChatConditional();
                assertCurrent();
                state.assertMove = undefined;
                if (activeEditor) {
                    if (keepEditor) {
                        activeEditor.owner = state.current; state.busy = false; activeEditor.input.disabled = false;
                        for (const button of controls) button.disabled = false;
                        refreshEditorMoves(activeEditor);
                    } else { editor = undefined; activeEditor.actions.remove(); }
                }
                if (!keepEditor) assertEditorSave = undefined;
                for (const row of rows) if (row.parentElement === chat) {
                    const id = Number(row.getAttribute('mesid'));
                    row.querySelector('.mes_buttons')!.replaceWith(prepareMessageButtons(document, id));
                    if (keepEditor && row === activeEditor!.row) row.querySelector<HTMLElement>('.mes_buttons')!.style.display = 'none';
                    row.querySelector('.mes_media_wrapper')?.replaceChildren();
                    row.querySelector('.mes_file_wrapper')?.replaceChildren();
                    drawMedia(state.current.chat[id], row);
                }
                refreshSwipeButtons(true);
                return selectedSwipe;
            } catch (error) {
                state.assertMove = undefined; state.failed = true; state.removed = false;
                if (chatSnapshot === state.current) { chatSnapshot = before; state.current = before; host.publish?.('/script.js', 'chat', before.chat); }
                if (!disposed && state.epoch === displayEpoch && document.getElementById('chat') === chat) {
                    if (originalRow && state.row !== originalRow && state.row?.parentElement === chat) state.row.replaceWith(originalRow);
                    state.row = originalRow;
                    for (let index = rows.length - 1; index >= 0; index--) {
                        const row = rows[index];
                        if (removed.has(row)) { const next = rows[index + 1]; if (next?.parentElement === chat) next.before(row); else chat.append(row); }
                        renumber(row, ids[index]);
                        const counter = row.querySelector('.swipes-counter'), message = before.chat[ids[index]];
                        if (counter && message) counter.textContent = `${Number(message.swipe_id ?? 0) + 1}/${message.swipes?.length ?? 1}`;
                    }
                    if (activeEditor) {
                        activeEditor.row.querySelector('.mes_text')!.replaceChildren(activeEditor.input);
                        activeEditor.row.querySelector<HTMLElement>('.mes_buttons')!.style.display = 'none';
                    }
                }
                if (activeEditor) activeEditor.input.disabled = false;
                throw error;
            } finally { if (swipeCandidate) freeze(swipeCandidate); }
        };
        const deleteMessageEditor = (state: MessageEditor, fromSlashCommand = false) => {
            const message = state.current.chat[state.id], confirm = !fromSlashCommand && host.getMessageEditSettings().confirmDelete !== false;
            const swipeId = confirm && !message.is_user && (message.swipes?.length ?? 0) > 1 && state.id === state.current.chat.length - 1 ? message.swipe_id : undefined;
            return deleteSourceMessage(state, swipeId, confirm, true);
        };
        const runSourceDeletion = async (id: number, swipeId: number | undefined, confirm: boolean, deleteToolCalls: boolean) => {
            assertSaveOwner('deleteMessage', true);
            if (reasoningOwner) throw Error('Finish or cancel reasoning before deleting a source message.');
            if (editor?.id === id) return deleteSourceMessage(editor, swipeId, confirm, deleteToolCalls);
            const row = w.document.getElementById('chat')?.querySelector(`:scope > .mes[mesid="${id}"]`);
            const epoch = beginDisplayOperation('deleteMessage');
            const mutation: MessageMutation = { id, row, owner: chatSnapshot!, current: chatSnapshot!, epoch, busy: false, failed: false };
            const chat = w.document.getElementById('chat');
            mutation.assertMove = () => { if (w.document.getElementById('chat') !== chat) throw Error('Source deletion display was replaced. Do not replay deletion.'); };
            const assertCurrent = () => {
                if (mutation.failed) throw Error('Source deletion failed. Inspect saved state; do not replay deletion.');
                assertMutationCurrent(mutation);
            };
            assertEditorSave = assertCurrent;
            try { return await deleteSourceMessage(mutation, swipeId, confirm, deleteToolCalls); }
            finally {
                if (!mutation.failed && assertEditorSave === assertCurrent) assertEditorSave = undefined;
                finishDisplayOperation(epoch);
            }
        };
        result.deleteMessage = async (requestedId: unknown, swipeDeletionIndex: unknown = undefined, askConfirmation = false, deleteToolCalls = true) => {
            const id = Number(requestedId);
            if ((typeof requestedId !== 'number' && typeof requestedId !== 'string') || !Number.isSafeInteger(id) || id < 0 || String(id) !== String(requestedId)) throw Error('Invalid message ID.');
            const message = chatSnapshot?.chat[id];
            let swipeId: number | undefined;
            if (swipeDeletionIndex != null) {
                swipeId = Number(swipeDeletionIndex);
                if (!Number.isInteger(swipeId) || swipeId < 0) throw Error('Invalid swipe ID.');
                if (!Array.isArray(message?.swipes)) throw Error('Message has no swipes to delete');
                if (swipeId >= message.swipes.length) throw Error('Swipe index out of bounds');
            }
            if (!w.document.getElementById('chat')?.querySelector(`:scope > .mes[mesid="${id}"]`)) return;
            await runSourceDeletion(id, swipeId, askConfirmation, deleteToolCalls);
        };
        result.deleteSwipe = async (requestedSwipe: unknown = null, requestedMessage: unknown = chatSnapshot!.chat.length - 1) => {
            const id = Number(requestedMessage), message = chatSnapshot?.chat[id];
            if ((typeof requestedMessage !== 'number' && typeof requestedMessage !== 'string') || !Number.isSafeInteger(id) || id < 0 || String(id) !== String(requestedMessage)) { host.diagnostic(Error('Invalid message ID.')); return; }
            const swipeId = Number(requestedSwipe ?? message?.swipe_id);
            if (!Number.isInteger(swipeId) || swipeId < 0) { host.diagnostic(Error('Invalid swipe ID.')); return; }
            if (!message || !Array.isArray(message.swipes) || message.swipes.length <= 1 || swipeId >= message.swipes.length) { host.diagnostic(Error('No alternative swipe to delete.')); return; }
            return runSourceDeletion(id, swipeId, false, true);
        };
        const selectExistingSwipe = async (id: number, swipeId: number, expected: NonNullable<typeof chatSnapshot>, row: HTMLElement, epoch: number) => {
            assertSaveOwner('swipe', true);
            if (chatSnapshot !== expected || displayEpoch !== epoch || row.parentElement !== w.document.getElementById('chat') || row.getAttribute('mesid') !== String(id)) throw Error('Swipe history was replaced. Inspect saved state; do not replay selection.');
            const message = expected.chat[id];
            if (id !== expected.chat.length - 1 || swipesHidden || message.is_user || message.extra?.isSmallSys || message.extra?.swipeable === false) throw Error('This message cannot jump to another swipe.');
            if (!Number.isInteger(swipeId) || swipeId < 0 || !Array.isArray(message.swipes) || swipeId >= message.swipes.length) throw Error('Invalid swipe ID.');
            if (swipeId === (message.swipe_id ?? 0)) return;
            const operation = beginDisplayOperation('swipe');
            const mutation: MessageMutation = { id, row, owner: expected, current: expected, epoch: operation, busy: true, failed: false };
            const document: Document = w.document, chat = row.parentElement;
            mutation.assertMove = () => { if (document.getElementById('chat') !== chat) throw Error('Swipe display was replaced. Do not replay selection.'); };
            const assertCurrent = () => { if (mutation.failed) throw Error('Swipe selection failed. Inspect saved state; do not replay selection.'); assertMutationCurrent(mutation); };
            assertEditorSave = assertCurrent;
            cancelDebouncedChatSave();
            let candidate: any;
            try {
                assertCurrent();
                candidate = JSON.parse(JSON.stringify(message));
                if (!Array.isArray(candidate.swipe_info)) candidate.swipe_info = [];
                for (let index = 0; index < candidate.swipes.length; index++) {
                    if (typeof candidate.swipes[index] !== 'string') candidate.swipes[index] = '';
                    if (!candidate.swipe_info[index] || typeof candidate.swipe_info[index] !== 'object') candidate.swipe_info[index] = { send_date: candidate.send_date, gen_started: candidate.gen_started, gen_finished: candidate.gen_finished, extra: {} };
                }
                const current = candidate.swipe_id ?? 0;
                if (typeof candidate.swipes[current] === 'string' && candidate.swipe_info[current]) {
                    if (expected.chatMetadata.tainted || expected.chat.length > 1) candidate.swipes[current] = candidate.mes;
                    Object.assign(candidate.swipe_info[current], { send_date: candidate.send_date, gen_started: candidate.gen_started, gen_finished: candidate.gen_finished, extra: candidate.extra == null ? undefined : JSON.parse(JSON.stringify(candidate.extra)) });
                }
                const info = candidate.swipe_info[swipeId];
                candidate.swipe_id = swipeId; candidate.mes = candidate.swipes[swipeId];
                candidate.send_date = info.send_date; candidate.gen_started = info.gen_started; candidate.gen_finished = info.gen_finished;
                candidate.extra = info.extra == null ? {} : JSON.parse(JSON.stringify(info.extra));
                inheritTransientIgnore(message, candidate);
                if (host.getMessageTokenCountEnabled?.()) {
                    editingHook = true;
                    try { candidate.extra.token_count = await host.getContext().getTokenCountAsync((candidate.extra.reasoning || '') + candidate.mes, 0); } finally { editingHook = false; }
                    assertCurrent();
                }
                freeze(candidate);
                const messages = expected.chat.slice(); messages[id] = candidate;
                mutation.current = freeze({ ...expected, chat: messages });
                chatSnapshot = mutation.current; host.publish?.('/script.js', 'chat', mutation.current.chat);
                const replacement: HTMLElement = result.updateMessageElement(candidate, { messageId: id })[0];
                row.replaceWith(replacement); mutation.row = replacement;
                editingHook = true;
                try { await host.eventSource.emit(host.events.MESSAGE_SWIPED, id); } finally { editingHook = false; }
                assertCurrent();
                await saveChatConditional(); assertCurrent();
                assertEditorSave = undefined; refreshSwipeButtons(true);
            } catch (error) {
                mutation.failed = true;
                if (chatSnapshot === mutation.current) { chatSnapshot = expected; mutation.current = expected; host.publish?.('/script.js', 'chat', expected.chat); }
                if (!disposed && displayEpoch === operation && document.getElementById('chat') === chat && mutation.row !== row && mutation.row?.parentElement === chat) mutation.row.replaceWith(row);
                mutation.row = row;
                throw error;
            } finally { if (candidate) freeze(candidate); finishDisplayOperation(operation); }
        };
        const openSwipeHistory = async (row: HTMLElement) => {
            assertSaveOwner('swipe history', true);
            if (swipePicker) return;
            if (editor || reasoningOwner || displayOperation) throw Error('Finish or cancel the current source message operation before opening swipe history.');
            const id = Number(row.getAttribute('mesid')), captured = chatSnapshot!, epoch = displayEpoch, document: Document = w.document;
            const message = captured.chat[id];
            if (row.parentElement !== document.getElementById('chat') || !swipePickerModule.canOpenSwipePickerForMessage(id)) return;
            const assertCurrent = () => {
                assertSaveOwner('swipe history', true);
                if (disposed || editor || reasoningOwner || displayOperation || chatSnapshot !== captured || displayEpoch !== epoch || row.parentElement !== document.getElementById('chat') || row.getAttribute('mesid') !== String(id) || generationState.isSendPress || generationState.isGroupGenerating || host.isManagedBrowserActive?.() === false) throw Error('Swipe history was stopped or replaced. Inspect saved state; do not replay it.');
            };
            assertCurrent();
            const canJump = swipePickerModule.canJumpToSwipeForMessage(id);
            const wrapper = document.createElement('div'); wrapper.className = 'swipe-picker';
            const style = document.createElement('style');
            style.textContent = '.swipe-picker-list{display:flex;flex-direction:column;gap:12px}.swipe-picker-item{padding:10px;border:1px solid var(--SmartThemeBorderColor,GrayText);border-radius:6px}.swipe-picker-item.selected{outline:2px solid var(--SmartThemeQuoteColor,Highlight)}.swipe-picker-select{display:block;width:100%;margin-bottom:6px}.swipe-picker-item small{display:block;margin-bottom:6px}.swipe-picker-item details{margin-block:6px}.swipe-picker-item button+button{margin-inline-start:8px}';
            wrapper.append(style);
            const heading = document.createElement('h3'); heading.textContent = reasoningText`Swipe Selection`;
            const notice = document.createElement('p'); notice.textContent = reasoningText`Branch creation requires a separate managed chat lifecycle and is unavailable here.`;
            const list = document.createElement('div'); list.className = 'swipe-picker-list';
            wrapper.append(heading, notice, list);
            let selected = Math.max(0, Math.min(message.swipes!.length - 1, message.swipe_id ?? 0));
            const popup = new host.popup.Popup(wrapper, host.popup.POPUP_TYPE.CONFIRM, '', {
                okButton: canJump ? reasoningText`Go` : false, cancelButton: reasoningText`Close`, wide: true, allowVerticalScrolling: true, leftAlign: true,
                customInputs: canJump ? [{ id: 'swipe-picker-swipe-id', label: reasoningText`Swipe ID`, type: 'number', defaultState: selected + 1, min: 1, max: message.swipes!.length, step: 1 }] : [],
                onClosing: (instance: any) => {
                    if (instance.result !== host.popup.POPUP_RESULT.AFFIRMATIVE) return true;
                    assertCurrent();
                    const input = instance.dlg.querySelector('#swipe-picker-swipe-id');
                    const value = Number(input?.value);
                    if (!Number.isInteger(value) || value < 1 || value > message.swipes!.length) { w.toastr?.warning(reasoningText`Invalid swipe ID.`); input?.focus(); return false; }
                    selected = value - 1; return true;
                },
            });
            swipePicker = popup;
            const choose = (index: number) => {
                assertCurrent(); selected = index;
                for (const block of Array.from(list.children)) block.classList.toggle('selected', block.getAttribute('data-swipe-id') === String(index));
                const input = popup.dlg.querySelector('#swipe-picker-swipe-id'); if (input) input.value = String(index + 1);
            };
            try {
                for (let index = 0; index < message.swipes!.length; index++) {
                    // Project source ensureSwipes/syncMesToSwipe without modifying the
                    // inspected transcript merely by opening or cancelling history.
                    const current = index === (message.swipe_id ?? 0);
                    const raw = current && (captured.chatMetadata.tainted || captured.chat.length > 1) ? message.mes : typeof message.swipes![index] === 'string' ? message.swipes![index] : '';
                    const block = document.createElement('section'); block.className = 'swipe-picker-item'; block.setAttribute('data-swipe-id', String(index));
                    const preview = raw.replace(/\s+/g, ' ').trim();
                    const select = document.createElement('button'); select.type = 'button'; select.className = 'swipe-picker-select'; select.textContent = `${index + 1}: ${preview}`;
                    select.addEventListener('click', () => { try { choose(index); } catch (error) { host.diagnostic(error); } });
                    select.addEventListener('dblclick', () => { try { choose(index); if (canJump) void popup.completeAffirmative().catch(host.diagnostic); } catch (error) { host.diagnostic(error); } });
                    const details = document.createElement('details'), summary = document.createElement('summary'), text = document.createElement('pre');
                    summary.textContent = reasoningText`Expand`; text.textContent = raw; text.style.whiteSpace = 'pre-wrap'; text.style.overflowWrap = 'anywhere'; details.append(summary, text);
                    const storedInfo = (message as any).swipe_info?.[index];
                    const info = current ? message : storedInfo && typeof storedInfo === 'object' ? storedInfo : undefined, stats = document.createElement('small');
                    let tokens = info?.extra?.token_count;
                    if (tokens == null && typeof host.getContext?.().getTokenCountAsync === 'function') { tokens = await host.getContext().getTokenCountAsync(raw, 0); assertCurrent(); }
                    const date = info ? info.send_date : message.send_date;
                    const sendDate = date ? host.utils.timestampToMoment(date).format('lll') : '';
                    stats.textContent = `${preview.length} chars${tokens == null ? '' : ` · ${tokens} tokens`}${sendDate ? ` · ${sendDate}` : ''}`;
                    const copy = document.createElement('button'); copy.type = 'button'; copy.textContent = reasoningText`Copy`;
                    copy.addEventListener('click', () => { void (async () => { assertCurrent(); await host.utils.copyText(raw); assertCurrent(); })().catch(host.diagnostic); });
                    const remove = document.createElement('button'); remove.type = 'button'; remove.textContent = reasoningText`Delete`; remove.disabled = !canJump && index === (message.swipe_id ?? 0);
                    remove.addEventListener('click', () => {
                        void (async () => {
                            assertCurrent();
                            if (host.getMessageEditSettings?.().confirmDelete !== false) {
                                const answer = await host.popup.Popup.show.confirm(reasoningText`Delete Swipe`, reasoningText`Are you sure you want to delete this swipe?`);
                                assertCurrent(); if (answer !== host.popup.POPUP_RESULT.AFFIRMATIVE) return;
                            }
                            await popup.completeCancelled(); assertCurrent(); await result.deleteSwipe(index, id);
                        })().catch(host.diagnostic);
                    });
                    select.style.whiteSpace = 'normal'; select.style.overflowWrap = 'anywhere'; select.style.textAlign = 'start'; select.style.maxWidth = '100%';
                    block.append(select, stats, details, copy, remove); list.append(block);
                }
                choose(selected);
                const answer = await popup.show();
                if (answer === host.popup.POPUP_RESULT.AFFIRMATIVE && canJump) { assertCurrent(); await selectExistingSwipe(id, selected, captured, row, epoch); }
            } finally {
                if (swipePicker === popup) swipePicker = undefined;
                if (host.popup.Popup.util?.popups.includes(popup)) {
                    if (popup.dlg.open) await popup.completeCancelled();
                    else { popup.dlg.remove(); const index = host.popup.Popup.util.popups.indexOf(popup); if (index >= 0) host.popup.Popup.util.popups.splice(index, 1); }
                }
            }
        };
        let mobileSwipePicker = false;
        let swipeTouchTimer: ReturnType<typeof setTimeout> | undefined;
        let swipeTouchTarget: HTMLElement | undefined;
        let swipeTouchFired = false;
        const cancelSwipeTouch = () => { if (swipeTouchTimer !== undefined) w.clearTimeout(swipeTouchTimer); swipeTouchTimer = undefined; };
        const swipeTouchStart = (event: TouchEvent) => {
            if (!mobileSwipePicker || !hasSwipePickerOwner()) return;
            const control = (event.target as Element)?.closest?.<HTMLElement>('.swipes-counter.swipe-picker-enabled');
            const row = control?.closest<HTMLElement>('#chat > .mes[mesid]');
            if (!row || !control) return;
            cancelSwipeTouch(); swipeTouchTarget = control; swipeTouchFired = false;
            const captured = chatSnapshot, epoch = displayEpoch, id = row.getAttribute('mesid');
            swipeTouchTimer = w.setTimeout(() => {
                swipeTouchTimer = undefined;
                if (!hasSwipePickerOwner() || chatSnapshot !== captured || displayEpoch !== epoch || row.parentElement !== promptDocument.getElementById('chat')
                    || row.getAttribute('mesid') !== id || !row.contains(control) || !control.matches('.swipes-counter.swipe-picker-enabled')
                    || generationState.isSendPress || generationState.isGroupGenerating || editor || reasoningOwner || displayOperation) return;
                swipeTouchFired = true; event.preventDefault(); void openSwipeHistory(row).catch(host.diagnostic);
            }, 500);
        };
        const swipeTouchClick = (event: MouseEvent) => {
            if (!swipeTouchFired || !swipeTouchTarget?.contains(event.target as Node)) return;
            event.preventDefault(); event.stopImmediatePropagation(); swipeTouchFired = false; swipeTouchTarget = undefined;
        };
        const swipePickerClick = (event: MouseEvent) => {
            const control = (event.target as Element)?.closest?.('.swipes-counter.swipe-picker-enabled, .mes_swipe_picker');
            const row = control?.closest<HTMLElement>('#chat > .mes[mesid]');
            if (!row || host.browserDataEnabled !== true || mobileSwipePicker && control?.matches('.swipes-counter')) return;
            event.preventDefault(); void openSwipeHistory(row).catch(host.diagnostic);
        };
        const swipePickerKeydown = (event: KeyboardEvent) => {
            if (event.defaultPrevented || event.isComposing || ![' ', 'Enter'].includes(event.key)) return;
            const control = event.target as HTMLElement;
            if (!control?.matches?.('.swipes-counter.swipe-picker-enabled')) return;
            event.preventDefault(); const row = control.closest<HTMLElement>('#chat > .mes[mesid]');
            if (row) void openSwipeHistory(row).catch(host.diagnostic);
        };
        const hasSwipePickerOwner = () => host.browserDataEnabled === true && !disposed && w.document === promptDocument && promptDocument.defaultView === w && w.parent === w && host.isManagedBrowserActive?.() !== false;
        swipePickerModule.canOpenSwipePickerForMessage = (messageId: number) => {
            if (!hasSwipePickerOwner() || !chatSnapshot?.bound || !Number.isSafeInteger(messageId) || messageId < 0) return false;
            const message = chatSnapshot.chat[messageId];
            return !!message && !message.is_user && !message.extra?.isSmallSys && message.extra?.swipeable !== false && (message.swipes?.length ?? 0) > 1;
        };
        swipePickerModule.canJumpToSwipeForMessage = (messageId: number) => swipePickerModule.canOpenSwipePickerForMessage(messageId)
            && messageId === chatSnapshot!.chat.length - 1 && !swipesHidden && !generationState.isSendPress && !generationState.isGroupGenerating
            && !editor && !reasoningOwner && !displayOperation && !sourceStream && !editingHook;
        swipePickerModule.initSwipePicker = () => {
            if (!hasSwipePickerOwner()) return host.unsupported('initSwipePicker (approved browser chat display is not active)');
            bindSwipePickerEvents();
        };
        const unbindSwipePickerEvents = () => {
            cancelSwipeTouch(); swipeTouchTarget = undefined; swipeTouchFired = false;
            promptDocument.removeEventListener('click', swipePickerClick);
            promptDocument.removeEventListener('keydown', swipePickerKeydown);
            promptDocument.removeEventListener('touchstart', swipeTouchStart);
            promptDocument.removeEventListener('touchend', cancelSwipeTouch);
            promptDocument.removeEventListener('touchmove', cancelSwipeTouch);
            promptDocument.removeEventListener('touchcancel', cancelSwipeTouch);
            promptDocument.removeEventListener('click', swipeTouchClick, true);
        };
        const bindSwipePickerEvents = () => {
            unbindSwipePickerEvents(); mobileSwipePicker = host.getIsMobile?.() === true;
            promptDocument.addEventListener('click', swipePickerClick);
            promptDocument.addEventListener('keydown', swipePickerKeydown);
            if (mobileSwipePicker) {
                promptDocument.addEventListener('touchstart', swipeTouchStart, { passive: false });
                promptDocument.addEventListener('touchend', cancelSwipeTouch);
                promptDocument.addEventListener('touchmove', cancelSwipeTouch);
                promptDocument.addEventListener('touchcancel', cancelSwipeTouch);
                promptDocument.addEventListener('click', swipeTouchClick, true);
            }
        };
        if (host.browserDataEnabled === true) bindSwipePickerEvents();
        const openMessageEditor = async (requestedId: unknown, expectedRow?: HTMLElement) => {
            assertSaveOwner('messageEdit', true);
            if (displayOperation) throw Error(`${displayOperation.name} is already in progress`);
            if ((typeof requestedId !== 'number' && typeof requestedId !== 'string') || !Number.isSafeInteger(Number(requestedId)) || Number(requestedId) < 0 || String(Number(requestedId)) !== String(requestedId)) return;
            const id = Number(requestedId);
            if (!host.editRegex || typeof host.getMessageEditSettings !== 'function') return host.unsupported('messageEdit (source regex and editor settings are not bound)');
            if (reasoningOwner && reasoningOwner.id !== id) throw Error('Finish or cancel the current source reasoning editor before editing another message.');
            if (editor) {
                if (editor.id === id) return;
                await finishMessageEditor(editor);
                if (editor) throw Error('The current source message edit has not finished.');
            }
            const document: Document = w.document, message = chatSnapshot!.chat[id];
            const row = document.getElementById('chat')?.querySelector<HTMLElement>(`:scope > .mes[mesid="${id}"]`);
            if (!message || !row || expectedRow && row !== expectedRow) return;
            const input = document.createElement('textarea');
            input.id = 'curEditTextarea'; input.className = 'edit_textarea mdHotkeys'; input.dataset.macros = '';
            input.setAttribute('aria-label', reasoningText`Message text`);
            input.value = host.getMessageEditSettings().trimSpaces ? (message.mes || '').trim() : message.mes || '';
            const actions = document.createElement('div'); actions.className = 'mes_edit_buttons';
            const done = copyButton(document, 'mes_edit_done', reasoningText`Save message`), cancel = copyButton(document, 'mes_edit_cancel', reasoningText`Cancel edit`);
            const up = copyButton(document, 'mes_edit_up', reasoningText`Move message up`), down = copyButton(document, 'mes_edit_down', reasoningText`Move message down`);
            const copy = copyButton(document, 'mes_edit_copy', reasoningText`Copy message`), remove = copyButton(document, 'mes_edit_delete', reasoningText`Delete message`);
            actions.append(done, cancel, up, down, copy, remove);
            const state: MessageEditor = { id, row, input, actions, owner: chatSnapshot!, current: chatSnapshot!, epoch: displayEpoch, busy: false, failed: false };
            if (reasoningOwner) {
                state.owner = reasoningOwner.owner; state.current = reasoningOwner.current;
                reasoningOwner = state; if (reasoningEditor) reasoningEditor.state = state;
            }
            editor = state;
            try { assertEditorCurrent(state); } catch (error) { editor = undefined; throw error; }
            bindEditorSave();
            done.addEventListener('click', () => { void finishMessageEditor(state).catch(host.diagnostic); });
            cancel.addEventListener('click', () => { void cancelMessageEditor(state).catch(host.diagnostic); });
            up.addEventListener('click', () => { void moveMessageEditor(state, -1).catch(host.diagnostic); });
            down.addEventListener('click', () => { void moveMessageEditor(state, 1).catch(host.diagnostic); });
            copy.addEventListener('click', () => { void copyMessageEditor(state).catch(host.diagnostic); });
            w.jQuery(remove).on('click', (_event: unknown, customData?: { fromSlashCommand?: boolean }) => { void deleteMessageEditor(state, customData?.fromSlashCommand === true).catch(host.diagnostic); });
            refreshEditorMoves(state);
            input.addEventListener('input', () => {
                if (state.busy || state.failed) return;
                try { if (host.getMessageEditSettings().autoSave) { prepareEdit(state, false); saveChatDebounced(); } } catch (error) { state.failed = true; host.diagnostic(error); }
            });
            row.querySelector<HTMLElement>('.mes_buttons')!.style.display = 'none';
            row.querySelector('.mes_text')!.replaceChildren(input);
            row.querySelector('.mes_block')!.append(actions);
            const add = row.querySelector<HTMLButtonElement>('.mes_edit_add_reasoning')!;
            add.hidden = false; actions.append(add);
            add.onclick = () => { void addReasoning(state).catch(host.diagnostic); };
            const details = row.querySelector<HTMLElement>('.mes_reasoning_details');
            if (message.extra && !details?.hidden && message.extra.reasoning) openReasoningEditor(row);
            refreshSwipeButtons(false);
            input.focus();
            input.setSelectionRange?.(input.value.length, input.value.length);
        };
        result.messageEdit = (id: unknown) => openMessageEditor(id);
        result.closeMessageEditor = closeMessageEditor;
        w.document.addEventListener('keydown', editorKeydown);
        const openEmbedChooser = (row: HTMLElement, messageId: number) => {
            if (cancelEmbedChooser) return;
            assertSaveOwner('embedMessageFile', true);
            const document: Document = w.document, chat = document.getElementById('chat');
            const owner = chatSnapshot!, source = owner.chat[messageId];
            if (!source || !chat || row.parentElement !== chat || row.getAttribute('mesid') !== String(messageId)) throw Error('Source attachment message is no longer displayed.');
            const epoch = attachmentEpoch;
            const assertCurrent = (expected = owner) => {
                if (disposed || epoch !== attachmentEpoch || w.document !== document || document.defaultView !== w || w.parent !== w || chatSnapshot !== expected
                    || document.getElementById('chat') !== chat || row.parentElement !== chat || row.getAttribute('mesid') !== String(messageId)
                    || generationState.isSendPress || generationState.isGroupGenerating
                    || typeof host.isManagedBrowserActive === 'function' && !host.isManagedBrowserActive()) throw Error('Source attachment message was stopped or replaced. Inspect uploaded files; do not replay.');
                requireCanonicalChat('embedMessageFile');
            };
            assertCurrent();
            const input = document.createElement('input');
            input.type = 'file'; input.id = 'embed_file_input'; input.multiple = true; input.hidden = true;
            const cleanup = () => { input.remove(); if (cancelEmbedChooser === cleanup) cancelEmbedChooser = undefined; };
            cancelEmbedChooser = cleanup;
            input.addEventListener('cancel', cleanup, { once: true });
            input.addEventListener('change', () => {
                if (!input.files?.length) { cleanup(); return; }
                input.disabled = true;
                void (async () => {
                    let staged: typeof chatSnapshot;
                    let candidate: DisplayMessage | undefined;
                    try {
                        assertCurrent();
                        candidate = JSON.parse(JSON.stringify(source));
                        inheritTransientIgnore(source, candidate!);
                        await populateFileAttachment(candidate!, input);
                        assertCurrent();
                        const messages = owner.chat.slice(); messages[messageId] = candidate!;
                        // Only the target is mutable during the awaited source hook.
                        staged = { ...owner, chat: Object.freeze(messages) as unknown as DisplayMessage[] };
                        chatSnapshot = staged;
                        host.publish?.('/script.js', 'chat', messages);
                        attachmentHook = true;
                        try { await host.eventSource.emit(host.events.MESSAGE_FILE_EMBEDDED, messageId); } finally { attachmentHook = false; }
                        assertCurrent(staged);
                        freeze(candidate);
                        await media?.appendMediaToMessage(unlinkCandidate(candidate!), w.jQuery(row), 'keep');
                        assertCurrent(staged);
                        await saveChatConditional();
                    } catch (error) { host.diagnostic(error); } finally {
                        if (candidate) freeze(candidate);
                        if (staged && chatSnapshot?.chat === staged.chat) {
                            chatSnapshot = { ...chatSnapshot, chat: owner.chat };
                            host.publish?.('/script.js', 'chat', owner.chat);
                            if (!disposed && epoch === attachmentEpoch && row.parentElement === chat) {
                                try { await media?.appendMediaToMessage(unlinkCandidate(source), w.jQuery(row), 'keep'); } catch (error) { host.diagnostic(error); }
                            }
                        }
                        cleanup();
                    }
                })();
            }, { once: true });
            document.body.append(input);
            input.click();
        };
        const replaceSourceTail = (owner: string, value: SourceStreamDraft, publication?: SourceOrdinaryTranscriptPublication) => {
            if (sourceStream && (!publication?.fromStream || sourceStream.owner !== owner)) throw Error('A source stream draft is already active; it cannot be restarted or replayed.');
            const document: Document = w.document;
            const canonical = chatSnapshot;
            const chat = document?.getElementById('chat');
            if (!initialized || disposed || !canonical?.bound || !snapshot || !document || document !== promptDocument || document.defaultView !== w || w.parent !== w
                || !chat || !(chat instanceof w.HTMLElement) || !chat.isConnected || typeof w.jQuery !== 'function'
                || typeof host.isManagedBrowserActive === 'function' && !host.isManagedBrowserActive()) return host.unsupported('source stream draft (initialized bound browser chat and mounted display are required)');
            if (displayOperation) throw Error(`${displayOperation.name} is already in progress`);
            if (editor || reasoningOwner) throw Error('A source message editor is active. Finish or cancel it before generation.');
            if (canonical.chat.length) {
                const last = canonical.chat.length - 1;
                const row = chat.querySelector<HTMLElement>(`:scope > .mes[mesid="${last}"]`);
                if (!row?.querySelector('.mes_text') || row.getAttribute('ch_name') !== canonical.chat[last].name) throw Error('Source stream draft requires the mounted canonical browser tail.');
            }
            if (typeof owner !== 'string' || !owner || owner.length > 256 || !value || !Number.isSafeInteger(value.from) || value.from < 0 || value.from > canonical.chat.length
                || !Array.isArray(value.messages) || !value.messages.length || value.messages.length > 10000 || value.from + value.messages.length > 10000) throw Error('Invalid or oversized source stream tail boundary.');
            let textSize = 0;
            for (const message of value.messages) {
                if (!message || typeof message !== 'object' || Array.isArray(message) || !publication && Object.isFrozen(message) || typeof message.name !== 'string' || message.name.length > 65_536
                    || typeof message.mes !== 'string' || (textSize += message.mes.length + message.name.length) > 8_388_608
                    || message.extra !== undefined && (!message.extra || typeof message.extra !== 'object' || Array.isArray(message.extra) || !publication && Object.isFrozen(message.extra))) throw Error('Invalid or oversized source stream tail message.');
            }
            if (sourceStream) {
                const sameDisplay = value.from <= sourceStream.from && canonical.chat.length === value.from + value.messages.length && value.messages.every((message, offset) => {
                    const previous = canonical.chat[value.from + offset];
                    for (const field of ['name', 'mes', 'force_avatar', 'original_avatar'] as const) if (message[field] !== previous[field]) return false;
                    for (const field of ['is_user', 'is_system'] as const) if (Boolean(message[field]) !== Boolean(previous[field])) return false;
                    if ((message.extra?.display_text ?? message.mes) !== (previous.extra?.display_text ?? previous.mes)
                        || (message.extra?.reasoning ?? '') !== (previous.extra?.reasoning ?? '')
                        || Boolean(message.extra?.inline_image) !== Boolean(previous.extra?.inline_image)) return false;
                    for (const field of ['media', 'files'] as const) {
                        const next = message.extra?.[field], old = previous.extra?.[field];
                        if (next !== old && JSON.stringify(next) !== JSON.stringify(old)) return false;
                    }
                    return !!chat.querySelector(`:scope > .mes[mesid="${value.from + offset}"] .mes_text`);
                });
                if (!sameDisplay) {
                    sourceStream.restore();
                    return replaceSourceTail(owner, value, publication);
                }
                // The source has already rendered the final stream and emitted
                // its events. Adopting its saved metadata must not detach live
                // iframe documents or discard their DOM/jQuery listeners.
                for (let offset = 0; offset < value.messages.length; offset++) inheritTransientIgnore(canonical.chat[value.from + offset], value.messages[offset]);
                const messages = canonical.chat.slice(0, value.from).concat(value.messages);
                const saved = freeze({ ...canonical, chat: messages, chatMetadata: publication!.metadata });
                chatSnapshot = saved;
                sourceStream = undefined;
                host.publish?.('/script.js', 'chat', messages);
                host.publish?.('/script.js', 'chat_metadata', chatMetadataView ?? saved.chatMetadata);
                refreshSwipeButtons(false);
                return messages.length - 1;
            }
            // Share only the frozen canonical prefix. Draft tails remain mutable;
            // saved publication tails are frozen without normalizing their JSON.
            const messages = canonical.chat.slice(0, value.from);
            const type = publication?.type ?? value.type;
            for (let offset = 0; offset < value.messages.length; offset++) {
                const previous = canonical.chat[value.from + offset], message = value.messages[offset];
                if (previous && (offset < value.messages.length - 1 || type === 'continue' || type === 'swipe')) inheritTransientIgnore(previous, message);
                messages.push(message);
            }
            const draft = publication ? freeze({ ...canonical, chat: messages, chatMetadata: publication.metadata }) : { ...canonical, chat: messages };
            const originals = document.createDocumentFragment();
            const positions = new Map<HTMLElement, ChildNode | null>();
            for (const row of Array.from(chat.querySelectorAll<HTMLElement>(':scope > .mes'))) {
                if (Number(row.getAttribute('mesid')) >= value.from) positions.set(row, row.nextSibling);
            }
            const restore = () => {
                // Restore in reverse DOM order so each original next sibling is
                // available again. Native detach/insert retains jQuery and DOM handlers.
                chatSnapshot = canonical;
                for (const row of Array.from(chat.querySelectorAll<HTMLElement>(':scope > .mes'))) {
                    if (Number(row.getAttribute('mesid')) < value.from) continue;
                    for (const element of Array.from(row.querySelectorAll<HTMLElement>('.swipe_left, .swipe_right, .mes_swipe_picker'))) hiddenAffordances.delete(element);
                    w.jQuery(row).remove();
                }
                const entries = Array.from(positions);
                for (let index = entries.length - 1; index >= 0; index--) {
                    const [row, next] = entries[index];
                    chat.insertBefore(row, next?.parentNode === chat ? next : null);
                }
                sourceStream = undefined;
                for (const row of Array.from(chat.querySelectorAll<HTMLElement>(':scope > .mes'))) row.classList.toggle('last_mes', Number(row.getAttribute('mesid')) === canonical.chat.length - 1);
                if (w.document === document && document.defaultView === w && w.parent === w && document.getElementById('chat') === chat) refreshSwipeButtons(false);
                host.publish?.('/script.js', 'chat', canonical.chat);
            };
            sourceStream = { owner, from: value.from, restore };
            try {
                for (const row of positions.keys()) originals.append(row);
                chatSnapshot = draft;
                host.publish?.('/script.js', 'chat', messages);
                for (let index = value.from; index < messages.length; index++) result.addOneMessage(messages[index], { forceId: index, scroll: false, showSwipes: false });
                refreshSwipeButtons(false);
                if (publication) {
                    sourceStream = undefined;
                    host.publish?.('/script.js', 'chat_metadata', chatMetadataView ?? draft.chatMetadata);
                }
                return messages.length - 1;
            } catch (error) {
                restore();
                throw error;
            }
        };
        beginSourceStream = (owner, value) => replaceSourceTail(owner, value);
        publishOrdinaryTranscript = (owner, value) => {
            if (!host.liveChatEnabled) return host.unsupported('source transcript publication (explicit live-chat approval is required)');
            if (sourceStream && sourceStream.owner !== owner) throw Error('Source stream draft belongs to another owner.');
            if (!snapshot || snapshot.groupId === undefined && snapshot.characterId === undefined || !value || !['normal', 'regenerate', 'continue', 'swipe'].includes(value.type)
                || typeof value.fromStream !== 'boolean' || !Number.isSafeInteger(value.messageIndex) || !Array.isArray(value.messages)
                || value.messageIndex !== value.from + value.messages.length - 1 || !value.metadata || typeof value.metadata !== 'object' || Array.isArray(value.metadata)) throw Error('Invalid source ordinary transcript publication.');
            if (sourceStream && !value.fromStream) sourceStream.restore();
            replaceSourceTail(owner, { from: value.from, messages: value.messages as DisplayMessage[] }, value);
        };
        const assertDisplayOwner = (document: Document, chat: HTMLElement, epoch: number, ownerSnapshot: NonNullable<typeof chatSnapshot>, operation: string) => {
            if (disposed || w.document !== document || document.defaultView !== w || w.parent !== w) throw Error(`Browser chat realm changed during ${operation}.`);
            if (document.getElementById('chat') !== chat) throw Error(`Browser chat container changed during ${operation}.`);
            if (epoch !== displayEpoch || chatSnapshot !== ownerSnapshot) throw Error(`Browser chat was cleared during ${operation}.`);
        };
        Object.defineProperty(result, 'prepareSlashSender', { value: (index: number, signal?: AbortSignal) => {
            const document: Document = w.document, chat = document.getElementById('chat'), epoch = displayEpoch;
            const owner = chatSnapshot;
            if (!host.liveChatEnabled || !chat || !owner?.bound || !owner.chat[index]) throw Error('Live sender edits require the approved chat.');
            const selector = ':scope > .mes[mesid="' + index + '"]';
            let row = chat.querySelector<HTMLElement>(selector);
            const check = (expected: NonNullable<typeof chatSnapshot>) => {
                assertSaveOwner('Slash sender edit', true);
                assertDisplayOwner(document, chat, epoch, expected, 'Slash sender edit');
                if (signal?.aborted || displayOperation || editor || reasoningOwner || chat.querySelector(selector) !== row
                    || generationState.isSendPress || generationState.isGroupGenerating || host.isManagedBrowserActive?.() === false) {
                    throw Error('Finish editing or reload the conversation before changing senders. Do not replay a pending change.');
                }
            };
            check(owner);
            return async (change: import('../tavern-helper-browser-slash-contract.js').BrowserSenderChange, revision: string) => {
                check(owner);
                const message = { ...owner.chat[index] };
                if (change.field === 'name') {
                    message.name = change.value;
                    if (change.force_avatar === undefined) { delete message.force_avatar; delete message.original_avatar; }
                    else { message.force_avatar = change.force_avatar; message.original_avatar = change.original_avatar; }
                } else {
                    message.is_user = change.value === 'user';
                    const extra = message.extra;
                    message.extra = extra && typeof extra === 'object' && !Array.isArray(extra) ? { ...extra } : {};
                    if (change.value === 'system') message.extra.type = 'narrator';
                    else delete message.extra.type;
                }
                const messages = owner.chat.slice();
                messages[index] = message;
                const next: NonNullable<typeof chatSnapshot> = freeze({ ...owner, chat: messages });
                chatSnapshot = next;
                host.publish?.('/script.js', 'chat', messages);
                chat.setAttribute('data-revision', revision);
                const emit = async (event: string) => {
                    check(next);
                    editingHook = true;
                    try { await host.eventSource.emit(event, index); } finally { editingHook = false; }
                    check(next);
                };
                await emit(host.events.MESSAGE_EDITED);
                if (row) {
                    const replacement = result.updateMessageElement(message, { messageId: index })[0];
                    check(next);
                    row.replaceWith(replacement);
                    row = replacement;
                    refreshSwipeButtons(true);
                }
                await emit(host.events.MESSAGE_UPDATED);
            };
        } });
        Object.defineProperty(result, 'prepareSlashReasoning', { value: (index: number, value: string, collapse?: boolean) => {
            const document: Document = w.document, chat = document.getElementById('chat'), epoch = displayEpoch;
            const owner = chatSnapshot, draft = reasoningEditor;
            if (!host.liveChatEnabled || !chat || !owner?.bound || !owner.chat[index]) throw Error('Live reasoning requires the approved chat.');
            const selector = ':scope > .mes[mesid="' + index + '"]';
            const row = chat.querySelector<HTMLElement>(selector);
            const check = () => {
                assertSaveOwner('/reasoning-set', true);
                assertDisplayOwner(document, chat, epoch, owner, '/reasoning-set');
                if (displayOperation || editor || reasoningEditor !== draft || reasoningOwner?.busy || reasoningOwner?.current !== reasoningOwner?.owner
                    || chat.querySelector(selector) !== row || generationState.isSendPress || generationState.isGroupGenerating || host.isManagedBrowserActive?.() === false) {
                    throw Error('Finish the current edit or reload the conversation before setting reasoning. Do not replay a pending change.');
                }
            };
            check();
            return (revision: string) => {
                check();
                if (draft) cancelReasoningEditor(draft);
                assertDisplayOwner(document, chat, epoch, owner, '/reasoning-set');
                const previous = owner.chat[index], extra = previous.extra;
                const message = { ...previous, extra: { ...(extra && typeof extra === 'object' && !Array.isArray(extra) ? extra : {}), reasoning: value, reasoning_type: 'manual' } };
                const messages = owner.chat.slice();
                messages[index] = message;
                const next: NonNullable<typeof chatSnapshot> = freeze({ ...owner, chat: messages });
                chatSnapshot = next;
                host.publish?.('/script.js', 'chat', messages);
                if (row) {
                    result.updateMessageBlock(index, message);
                    applyMessageState(row, message, index);
                    const details = row.querySelector<HTMLElement>('.mes_reasoning_details');
                    if (collapse === true) details?.removeAttribute('open');
                    if (collapse === false && details?.dataset.hasContent === 'true') details.setAttribute('open', '');
                }
                assertDisplayOwner(document, chat, epoch, next, '/reasoning-set');
                chat.setAttribute('data-revision', revision);
            };
        } });
        const reviewedRowsOwner = (operation: string) => {
            assertSaveOwner(operation, true);
            const document: Document = w.document, chat = document.getElementById('chat'), owner = chatSnapshot!, generation = generationEpoch;
            if (!chat) throw Error(operation + ' requires the mounted conversation.');
            const check = (expected = owner) => {
                assertSaveOwner(operation, true);
                if (disposed || host.isManagedBrowserActive?.() === false || document.getElementById('chat') !== chat || expected !== chatSnapshot
                    || generationEpoch !== generation || generationState.isSendPress || generationState.isGroupGenerating || conditionalSave || editor || reasoningOwner || displayOperation) {
                    throw Error(operation + ' requires the same idle chat. Inspect saved changes; do not replay.');
                }
            };
            check();
            return { document, chat, owner, check };
        };
        Object.defineProperty(result, 'preparePersonaSync', { value: (ids: number[], length: number, name: string, avatar: string, active: () => void) => {
            active();
            const { document, chat, owner, check } = reviewedRowsOwner('Persona sync'), epoch = displayEpoch;
            if (!host.liveChatEnabled || !reloadManualMessage || closeDeleteMode || length !== owner.chat.length || ids.some(id => !owner.chat[id]?.is_user)) {
                throw Error('Persona sync requires the reviewed user messages.');
            }
            const reload = reloadManualMessage;
            return async (revision: string) => {
                active(); check();
                assertDisplayOwner(document, chat, epoch, owner, 'Persona sync');
                if (closeDeleteMode) throw Error('Finish message selection before reloading the conversation.');
                cancelDebouncedChatSave();
                const messages = ids.length ? owner.chat.slice() : owner.chat;
                for (const id of ids) messages[id] = { ...messages[id], name, force_avatar: avatar };
                const next = freeze({ ...owner, chat: messages });
                chatSnapshot = next;
                host.publish?.('/script.js', 'chat', messages);
                chat.setAttribute('data-revision', revision);
                await reload(next, active);
                active(); check(next);
            };
        } });
        const prepareSlashDeletion = async (ids: number[], length: number, name: string | undefined, active: () => void, tail = false) => {
            active();
            const { document, chat, owner, check } = reviewedRowsOwner('Message deletion');
            if (!host.liveChatEnabled || closeDeleteMode || length !== owner.chat.length) throw Error('Deletion does not match the reviewed conversation.');
            const first = ids[0], last = ids[ids.length - 1], removed = new Set(ids);
            if (name !== undefined) {
                if (owner.chat.some((message, index) => (message.name === name) !== removed.has(index))) throw Error('Sender selection changed before deletion.');
            } else {
                if (last - first + 1 !== ids.length || (tail ? last !== length - 1 : first !== last && first !== firstDeletedId(owner.chat, last, true))) throw Error('Invalid message or tool deletion range.');
                const firstDisplayed = result.getFirstDisplayedMessageId();
                if (!tail && last < firstDisplayed) {
                    await result.showMoreMessages((Number.isFinite(firstDisplayed) ? firstDisplayed : length) - last);
                    active(); check();
                }
                if (!chat.querySelector(':scope > .mes[mesid="' + last + '"]')) throw Error('The message to delete is not mounted.');
            }
            const epoch = displayEpoch, rows = Array.from(chat.querySelectorAll<HTMLElement>(':scope > .mes'));
            const positions = rows.map(row => Number(row.getAttribute('mesid')));
            const assertRows = () => {
                active(); check();
                assertDisplayOwner(document, chat, epoch, owner, 'message deletion');
                const current = chat.querySelectorAll(':scope > .mes');
                if (current.length !== rows.length || rows.some((row, i) => row !== current[i] || row.getAttribute('mesid') !== String(positions[i]) || !owner.chat[positions[i]])) throw Error('The selected messages changed. Do not replay deletion.');
            };
            assertRows();
            return async (revision: string) => {
                assertRows();
                cancelDebouncedChatSave();
                const messages = owner.chat.filter((_, index) => !removed.has(index));
                const chatMetadata = name === undefined ? { ...owner.chatMetadata, tainted: true } : owner.chatMetadata;
                const next = freeze({ ...owner, chat: messages, chatMetadata });
                chatSnapshot = next;
                host.publish?.('/script.js', 'chat', messages);
                host.publish?.('/script.js', 'chat_metadata', chatMetadataView ?? chatMetadata);
                chat.setAttribute('data-revision', revision);
                if (name !== undefined) {
                    if (!reloadManualMessage) throw Error('Sender deletion requires an approved chat reload.');
                    await reloadManualMessage(next, active);
                    active(); check(next);
                    w.toastr?.info(reasoningText`Deleted ${ids.length} messages from ${name}`);
                    return;
                }
                for (let i = 0; i < rows.length; i++) {
                    const row = rows[i], old = positions[i];
                    if (removed.has(old)) { row.remove(); continue; }
                    const id = old > last ? old - ids.length : old;
                    row.classList.toggle('last_mes', id === messages.length - 1);
                    if (id === old) continue;
                    row.setAttribute('mesid', String(id));
                    row.querySelector('.mesIDDisplay')!.textContent = '#' + id;
                    row.querySelector('.mes_buttons')!.replaceWith(prepareMessageButtons(document, id));
                    row.querySelector('.mes_media_wrapper')?.replaceChildren();
                    row.querySelector('.mes_file_wrapper')?.replaceChildren();
                    drawMedia(messages[id], row);
                }
                refreshSwipeButtons(true);
                active(); check(next);
                assertDisplayOwner(document, chat, epoch, next, 'message deletion');
                if (tail) {
                    chat.scrollTop = chat.scrollHeight;
                    await host.eventSource.emit(host.events.MESSAGE_DELETED, messages.length);
                    active(); check(next);
                }
            };
        };
        Object.defineProperty(result, 'prepareSlashDeletion', { value: prepareSlashDeletion });
        Object.defineProperty(result, 'openDeleteMode', { value: (toolCalls: boolean) => {
            const { document, chat, owner, check } = reviewedRowsOwner('Message deletion');
            const form = document.getElementById('send_form');
            if (!form?.parentElement || !host.truncateMessages) throw Error('Delete mode requires the source composer.');
            closeDeleteMode?.();
            const epoch = displayEpoch, prior = form.style.display, bar = document.createElement('div');
            bar.id = 'dialogue_del_mes';
            const ok = document.createElement('button'), cancel = document.createElement('button');
            ok.id = 'dialogue_del_mes_ok'; cancel.id = 'dialogue_del_mes_cancel';
            ok.type = cancel.type = 'button'; ok.className = cancel.className = 'menu_button';
            ok.textContent = reasoningText`Delete`; cancel.textContent = reasoningText`Cancel`;
            bar.append(ok, cancel);
            form.before(bar); form.style.display = 'none';
            let index = -1;
            const boxes = new Map<HTMLElement, HTMLInputElement>();
            const positions = new Map<HTMLElement, string | null>();
            const select = (event: Event) => {
                const row = (event.target as Element)?.closest<HTMLElement>('.mes');
                if (!row || !boxes.has(row)) return;
                if (event.target !== boxes.get(row)) event.preventDefault();
                event.stopPropagation();
                const id = Number(row.getAttribute('mesid'));
                if (!owner.chat[id]) return;
                index = firstDeletedId(owner.chat, id, toolCalls);
                for (const [item, box] of boxes) {
                    box.checked = Number(item.getAttribute('mesid')) >= index;
                    item.classList.toggle('selected', box.checked);
                }
            };
            const close = () => {
                if (closeDeleteMode !== close) return;
                closeDeleteMode = undefined;
                chat.removeEventListener('click', select, true);
                for (const [row, box] of boxes) { row.classList.remove('selected'); box.remove(); }
                bar.remove(); form.style.display = prior;
                refreshSwipeButtons(false);
            };
            closeDeleteMode = close;
            for (const row of Array.from(chat.querySelectorAll<HTMLElement>(':scope > .mes'))) {
                const box = document.createElement('input'); box.type = 'checkbox'; box.className = 'del_checkbox';
                box.setAttribute('aria-label', reasoningText`Delete from message ${row.getAttribute('mesid')}`);
                positions.set(row, row.getAttribute('mesid')); boxes.set(row, box); row.prepend(box);
            }
            chat.addEventListener('click', select, true);
            refreshSwipeButtons(false);
            cancel.addEventListener('click', close);
            ok.addEventListener('click', () => {
                if (closeDeleteMode !== close) return;
                const from = index;
                close();
                if (from < 0) return;
                void (async () => {
                    const current = () => { check(); assertDisplayOwner(document, chat, epoch, owner, 'delete mode'); };
                    current();
                    for (const [row, id] of positions) if (row.parentElement !== chat || row.getAttribute('mesid') !== id) throw Error('Selected messages changed. Reopen delete mode.');
                    const length = owner.chat.length;
                    const saved = host.liveChatEnabled ? await prepareSlashDeletion(Array.from({ length: length - from }, (_, i) => from + i), length, undefined, () => { if (host.isManagedBrowserActive?.() === false) throw Error('Deletion owner retired.'); }, true) : undefined;
                    current();
                    await host.truncateMessages(from, length, saved);
                })().catch(host.diagnostic);
            });
        } });
        Object.defineProperty(result, 'applySlashSwipe', { value: (index: number, message: DisplayMessage, deleted: boolean, selected: boolean, revision: string) => {
            requireCanonicalChat('Slash swipe');
            const document: Document = w.document, chat = document.getElementById('chat'), epoch = displayEpoch;
            if (!host.liveChatEnabled || !(snapshot?.chatId || snapshot?.temporary) || !chatSnapshot?.bound || !chat || index !== chatSnapshot.chat.length - 1 || sourceStream || editor || reasoningOwner) throw Error('The saved swipe requires the approved idle chat.');
            const row = chat.querySelector<HTMLElement>(':scope > .mes[mesid="' + index + '"]');
            const messages = chatSnapshot.chat.slice();
            messages[index] = inheritTransientIgnore(messages[index], message);
            const chatMetadata = deleted ? { ...chatSnapshot.chatMetadata, tainted: true } : chatSnapshot.chatMetadata;
            const next: NonNullable<typeof chatSnapshot> = freeze({ ...chatSnapshot, chat: messages, chatMetadata });
            chatSnapshot = next;
            host.publish?.('/script.js', 'chat', messages);
            if (deleted) host.publish?.('/script.js', 'chat_metadata', chatMetadataView ?? chatMetadata);
            if (row) {
                // Appending/removing an inactive branch must not restart current HTML.
                if (selected) row.replaceWith(result.updateMessageElement(message, { messageId: index })[0]);
                else applyMessageState(row, message, index);
                refreshSwipeButtons(true);
            }
            assertDisplayOwner(document, chat, epoch, next, 'Slash swipe');
            chat.setAttribute('data-revision', revision);
        } });
        const createShowMoreMarker = (document: Document, chat: HTMLElement) => {
            const button = document.createElement('button');
            button.type = 'button';
            button.id = 'show_more_messages';
            button.className = 'menu_button';
            button.textContent = 'Show more messages';
            button.addEventListener('click', event => {
                event.preventDefault();
                if (showMoreMarker !== button || disposed || w.document !== document || document.defaultView !== w || w.parent !== w
                    || document.getElementById('chat') !== chat || button.parentElement !== chat) return;
                void result.showMoreMessages().catch((error: unknown) => {
                    if (!disposed && w.document === document && document.defaultView === w && w.parent === w) {
                        if (typeof host.diagnostic === 'function') host.diagnostic(error); else w.console?.error(error);
                    }
                });
            });
            return button;
        };
        const isFullyInViewport = (element: HTMLElement | null, document: Document) => {
            if (!element || typeof element.getBoundingClientRect !== 'function') return false;
            const rectangle = element.getBoundingClientRect();
            const height = Number(w.innerHeight) || document.documentElement.clientHeight;
            const width = Number(w.innerWidth) || document.documentElement.clientWidth;
            return height > 0 && width > 0 && rectangle.top >= 0 && rectangle.left >= 0 && rectangle.bottom <= height && rectangle.right <= width;
        };
        result.showMoreMessages = async (messagesToLoad: number | null = null) => {
            const document: Document | undefined = w.document;
            const ownerSnapshot = chatSnapshot;
            if (disposed || !document || document.defaultView !== w || w.parent !== w || !ownerSnapshot) return host.unsupported('showMoreMessages (isolated browser chat context is not loaded)');
            const chat = document.getElementById('chat');
            if (!chat) throw Error('Browser chat container is unavailable.');
            const epoch = beginDisplayOperation('showMoreMessages');
            try {
                const firstRow = chat.querySelector<HTMLElement>(':scope > .mes');
                const firstDisplayedMesId = firstRow?.getAttribute('mesid') ?? undefined;
                let messageId = Number(firstDisplayedMesId);
                if (Number.isNaN(messageId)) messageId = ownerSnapshot.chat.length;
                const count = messagesToLoad || w.__extensionChatLimit || Number.MAX_SAFE_INTEGER;
                const firstId = Math.max(messageId - count, 0);
                const previousHeight = chat.scrollHeight;
                const showMoreButton = document.getElementById('show_more_messages') as HTMLElement | null;
                const buttonInView = isFullyInViewport(showMoreButton, document);
                const fragment = document.createDocumentFragment();
                const messages = ownerSnapshot.chat.slice(firstId, messageId);
                messages.forEach((message, index) => {
                    mediaInput(message);
                    fragment.append(prepareRow(document, message, firstId + index));
                });
                await host.browserMacros?.flush();
                assertDisplayOwner(document, chat, epoch, ownerSnapshot, 'showMoreMessages');
                if (chat.querySelector(':scope > .mes') !== firstRow) throw Error('Browser chat rows changed during showMoreMessages.');
                if (document.getElementById('show_more_messages') !== showMoreButton) throw Error('Browser Show More marker changed during showMoreMessages.');
                messages.forEach((message, index) => drawMedia(message, fragment.children[index] as HTMLElement));
                if (showMoreButton && chat.contains(showMoreButton)) showMoreButton.after(fragment);
                else chat.prepend(fragment);
                applyParticipantTags(chat.querySelectorAll<HTMLElement>(':scope > .mes'));
                if (firstId === 0) {
                    showMoreButton?.remove();
                    if (showMoreMarker === showMoreButton) showMoreMarker = undefined;
                }
                refreshSwipeButtons(true);
                if (buttonInView) chat.scrollTop = chat.scrollHeight - previousHeight;
                await host.eventSource.emit(host.events.MORE_MESSAGES_LOADED);
            } finally { finishDisplayOperation(epoch); }
        };
        const clearDisplay = (clearData: boolean) => {
            requireCanonicalChat('clearChat');
            const document: Document | undefined = w.document;
            if (disposed || !document || w.parent !== w || document.defaultView !== w || !chatSnapshot) return host.unsupported('clearChat (isolated browser chat context is not loaded)');
            if (clearData) return host.unsupported('clearChat (mutable chat state and transcript persistence lifecycle are not bound)');
            const chat = document.getElementById('chat');
            if (!chat) throw Error('Browser chat container is unavailable.');
            closeDeleteMode?.();
            cancelDebouncedChatSave();
            cancelDebouncedMetadataSave();
            resetPendingAttachments();
            cancelAttachmentUploads();
            for (const prompt of checkpointPrompts) void prompt.completeCancelled().catch(host.diagnostic);
            if (editor) { restoreEditorSnapshot(editor); editor = undefined; assertEditorSave = undefined; }
            if (reasoningOwner) { restoreEditorSnapshot(reasoningOwner); reasoningOwner = undefined; reasoningEditor = undefined; assertEditorSave = undefined; }
            // Clearing invalidates a redraw or page waiting on macro persistence.
            displayEpoch++;
            displayOperation = undefined;
            showMoreMarker = undefined;
            promptEntries = Object.create(null);
            extension_prompts = createPromptRegistry();
            host.publish?.('/script.js', 'extension_prompts', extension_prompts);
            media?.dispose();
            media = createMedia();
            chat.replaceChildren();
            host.clearAvatarZoom?.();
            const avatars = document.querySelectorAll('.zoomed_avatar[forChar]');
            for (let index = 0; index < avatars.length; index++) avatars[index].remove();
        };
        result.clearChat = async ({ clearData = false } = {}) => clearDisplay(clearData);
        if (host.browserDataEnabled) {
            let reloading = false;
            const reloadCurrentChat = async (signal?: AbortSignal, staged?: NonNullable<typeof chatSnapshot>, check?: () => void) => {
                if (reloading) throw Error('A chat reload is already in progress.');
                const selection = snapshot, previous = chatSnapshot, generation = generationEpoch;
                const document: Document = w.document, chat = document.getElementById('chat');
                if (!selection || !previous?.bound || !chat || (!selection.temporary && (!selection.chatId || !selection.groupId && selection.characterId === undefined))) {
                    return host.unsupported('reloadCurrentChat (an approved character or group conversation is required)');
                }
                const assertIdle = () => {
                    check?.();
                    if (signal?.aborted) throw signal.reason;
                    requireCanonicalChat('reloadCurrentChat');
                    if (saveRetired || disposed || host.isManagedBrowserActive?.() !== true || selection !== snapshot || idleGroupSnapshot
                        || staged && staged !== chatSnapshot || generation !== generationEpoch || result.isGenerating() || conditionalSave || editor || reasoningOwner || attachmentHook) {
                        throw Error('Chat reload requires the same idle approved conversation.');
                    }
                };
                assertIdle();
                const epoch = beginDisplayOperation('reloadCurrentChat');
                reloading = true;
                try {
                    await host.browserMacros?.flush();
                    assertIdle();
                    assertDisplayOwner(document, chat, epoch, previous, 'reloadCurrentChat');
                    const next: NonNullable<typeof chatSnapshot> = staged ?? await host.request('chat.snapshot', {});
                    assertIdle();
                    assertDisplayOwner(document, chat, epoch, previous, 'reloadCurrentChat');
                    if (!next.bound || !next.chat.length && !selection.temporary) return host.unsupported('reloadCurrentChat (fresh chat greetings require a separate creation lifecycle)');
                    // Preserve the current view until the approved read succeeds.
                    clearDisplay(false);
                    if (!staged) transientChatEpoch++;
                    chatSnapshot = freeze(next);
                    host.publish?.('/script.js', 'chat', next.chat);
                    host.publish?.('/script.js', 'chat_metadata', chatMetadataView ?? next.chatMetadata);
                    await result.printMessages();
                    assertIdle();
                    if (chatSnapshot !== next) throw Error('Chat changed during reload.');
                    await host.eventSource.emit(host.events.CHAT_CHANGED, selection.chatId);
                    assertIdle();
                    if (selection.characterId !== undefined && !selection.groupId) {
                        const id = selection.characterId;
                        if (chatSnapshot.chat.length === 1) {
                            await host.eventSource.emit(host.events.MESSAGE_RECEIVED, 0, 'first_message');
                            assertIdle();
                            await host.eventSource.emit(host.events.CHARACTER_MESSAGE_RENDERED, 0, 'first_message');
                            assertIdle();
                        }
                        void host.eventSource.emit(host.events.CHAT_LOADED, { detail: { id, character: selection.characters[id] } }).catch(host.diagnostic);
                    }
                    refreshSwipeButtons(false);
                } finally {
                    finishDisplayOperation(epoch);
                    reloading = false;
                }
            };
            reloadManualMessage = (next, check) => reloadCurrentChat(undefined, next, check);
            result.reloadCurrentChat = () => reloadCurrentChat();
            Object.defineProperty(result, 'isTemporaryChat', { value: () => snapshot?.temporary === true });
            Object.defineProperty(result, 'reloadSlashChat', { value: reloadCurrentChat });
        }
        result.printMessages = async () => {
            const document: Document | undefined = w.document;
            const ownerSnapshot = chatSnapshot;
            if (disposed || !document || w.parent !== w || document.defaultView !== w || !ownerSnapshot) return host.unsupported('printMessages (isolated browser chat context is not loaded)');
            const chat = document.getElementById('chat');
            if (!chat) throw Error('Browser chat container is unavailable.');
            const epoch = beginDisplayOperation('printMessages');
            try {
                const fragment = document.createDocumentFragment();
                const limit = Number.isSafeInteger(w.__extensionChatLimit) && w.__extensionChatLimit > 0 ? w.__extensionChatLimit : Number.MAX_SAFE_INTEGER;
                const firstId = Math.max(0, ownerSnapshot.chat.length - limit);
                const marker = firstId > 0 ? createShowMoreMarker(document, chat) : undefined;
                if (marker) fragment.append(marker);
                for (let index = firstId; index < ownerSnapshot.chat.length; index++) {
                    fragment.append(prepareRow(document, ownerSnapshot.chat[index], index));
                    mediaInput(ownerSnapshot.chat[index]);
                }
                await host.browserMacros?.flush();
                assertDisplayOwner(document, chat, epoch, ownerSnapshot, 'printMessages');
                media?.dispose();
                media = createMedia();
                chat.replaceChildren(fragment);
                applyParticipantTags(chat.querySelectorAll<HTMLElement>(':scope > .mes'));
                showMoreMarker = marker;
                for (const row of Array.from(chat.querySelectorAll<HTMLElement>(':scope > .mes'))) drawMedia(mediaInput(ownerSnapshot.chat[Number(row.getAttribute('mesid'))]), row);
                refreshSwipeButtons(false);
                for (let index = firstId; index < ownerSnapshot.chat.length; index++) {
                    await host.eventSource.emit('TH_REQUEST_RENDER_MESSAGE', index);
                    assertDisplayOwner(document, chat, epoch, ownerSnapshot, 'printMessages');
                }
                result.scrollChatToBottom({ waitForFrame: true });
                const timeout = w.setTimeout(() => {
                    mediaScrollDelays.delete(timeout);
                    if (!disposed && w.document === document && document.getElementById('chat') === chat && w.parent === w) result.scrollOnMediaLoad();
                }, 200);
                mediaScrollDelays.add(timeout);
            } finally { finishDisplayOperation(epoch); }
        };
        Object.defineProperty(result, 'renderInitialChat', { value: async (mounted: unknown) => {
            if (!Array.isArray(mounted)) throw Error('Invalid initial browser chat rows.');
            if (!mounted.length) return;
            const document: Document | undefined = w.document;
            const ownerSnapshot = chatSnapshot;
            if (disposed || !document || w.parent !== w || document.defaultView !== w || !ownerSnapshot) return host.unsupported('initial source display (isolated browser chat context is not loaded)');
            const chat = document.getElementById('chat');
            if (!chat) throw Error('Initial browser chat container is unavailable.');
            const epoch = beginDisplayOperation('renderInitialChat');
            try {
                const indexes = new Set<number>();
                const prepared = mounted.map(item => {
                    if (!item || !Number.isSafeInteger(item.index) || item.index < 0 || indexes.has(item.index) || typeof item.isUser !== 'boolean') throw Error('Invalid initial browser message identity.');
                    indexes.add(item.index);
                    const message = ownerSnapshot.chat[item.index];
                    const row = chat.querySelector<HTMLElement>(`:scope > .mes[mesid="${item.index}"]`);
                    const text = row?.querySelector<HTMLElement>('.mes_text');
                    if (!message || !row || !text || !!message.is_user !== item.isUser || row.getAttribute('ch_name') !== message.name) throw Error('Initial browser display no longer matches its canonical message.');
                    mediaInput(message);
                    const preparedRow = prepareRow(document, message, item.index);
                    return { row, text, parent: text.parentElement, prepared: preparedRow, message, index: item.index };
                });
                const firstId = Math.min(...indexes);
                const previousMarker = chat.querySelector<HTMLElement>(':scope > #show_more_messages');
                const marker = firstId > 0 ? createShowMoreMarker(document, chat) : undefined;
                await host.browserMacros?.flush();
                assertDisplayOwner(document, chat, epoch, ownerSnapshot, 'initial source display');
                if (chat.querySelector(':scope > #show_more_messages') !== previousMarker) throw Error('Initial browser Show More marker changed during formatting.');
                for (const { row, text, parent } of prepared) if (row.parentElement !== chat || text.parentElement !== parent || row.querySelector('.mes_text') !== text) throw Error('Initial browser message DOM changed during formatting.');
                for (const { row, prepared: next, message, index } of prepared) {
                    row.replaceChildren(...Array.from(next.childNodes));
                    applyMessageState(row, message, index);
                }
                applyParticipantTags(prepared.map(({ row }) => row));
                previousMarker?.remove();
                if (marker) chat.prepend(marker);
                showMoreMarker = marker;
                // Attachment controls and pending loads belong to the retained
                // mounted row, not the detached formatting preparation.
                for (const { row, message } of prepared) drawMedia(message, row);
                result.showSwipeButtons();
            } finally { finishDisplayOperation(epoch); }
        } });
    }
    let characterDefinition: HTMLElement | undefined;
    let peekRevision = 0;
    // Private adapter: unlike the source editor/tag controls, this is a literal,
    // read-only definition inspector in the approved parent realm. It never
    // navigates the admitted conversation or persists character selection.
    Object.defineProperty(result, 'peekGroupMember', { value: async (member: string, resolveAvatar: () => Promise<unknown>) => {
        if (!host.browserDataEnabled) return host.unsupported('/member-peek (approved browser data access is not bound)');
        const document: Document = w.document;
        const hasDocument = () => {
            const sameRealm = typeof w.Document === 'function' && document instanceof w.Document;
            return sameRealm && w.document === document && document.defaultView === w && w.parent === w
                && !!document.body && document.getElementById('chat') instanceof w.HTMLElement;
        };
        if (!hasDocument()) return host.unsupported('/member-peek (actual same-realm browser chat document is not loaded)');
        const warnGenerating = () => {
            if (!generationState.isGroupGenerating) return false;
            w.toastr.warning(host.getContext().t`Cannot run /member-peek command while the group reply is generating.`);
            return true;
        };
        const current = state();
        if (!current.groupId) {
            w.toastr.warning(host.getContext().t`Cannot run /member-peek command outside of a group chat.`);
            return '';
        }
        const groupId = current.groupId, chatId = current.chatId;
        const isCurrent = () => {
            const context = host.getContext();
            return hasDocument() && chatSnapshot?.bound === true && !!chatId
                && snapshot?.groupId === groupId && snapshot?.chatId === chatId
                && context.groupId === groupId && context.chatId === chatId;
        };
        if (!isCurrent()) return host.unsupported('/member-peek (selected group chat snapshot is not loaded)');
        if (warnGenerating()) return '';
        const revision = ++peekRevision;
        const avatar = await resolveAvatar();
        if (warnGenerating() || !isCurrent() || revision !== peekRevision) return '';
        const index = typeof avatar === 'string' && avatar ? current.characters.findIndex(character => character.avatar === avatar) : -1;
        if (index < 0) {
            w.console.warn(`WARN: No group member found for argument ${member}`);
            return '';
        }
        // Source dispatches the view click without awaiting its async panel work.
        // In particular /member-peek returns an empty pipe, not the card JSON.
        void (async () => {
            await result.unshallowCharacter(index);
            if (warnGenerating() || !isCurrent() || revision !== peekRevision) return;
            const character = state().characters[index];
            const region = document.createElement('section');
            region.setAttribute('role', 'region');
            region.setAttribute('aria-label', 'Character definition');
            region.setAttribute('data-character-avatar', character.avatar);
            region.style.cssText = 'position:fixed;inset:1rem 1rem 1rem auto;width:min(38rem,calc(100vw - 2rem));box-sizing:border-box;overflow:auto;z-index:10000;padding:1rem;background:Canvas;color:CanvasText;border:1px solid currentColor;box-shadow:0 4px 24px #0004;font:inherit;';
            const heading = document.createElement('h2');
            heading.textContent = 'Character definition';
            const close = document.createElement('button');
            close.type = 'button';
            close.textContent = 'Close character definition';
            close.addEventListener('click', () => {
                if (characterDefinition !== region) return;
                ++peekRevision;
                region.remove();
                characterDefinition = undefined;
            });
            const note = document.createElement('p');
            note.textContent = 'Read-only card definition. Chat selection is unchanged. The full character editor and tag controls are not part of this view.';
            region.append(heading, close, note);
            const field = (key: string, label: string, value: unknown, parent: HTMLElement = region) => {
                const wrapper = document.createElement('label');
                wrapper.style.cssText = 'display:block;margin-block:1rem;';
                const title = document.createElement('span');
                title.textContent = label;
                const input = document.createElement('textarea');
                input.name = key;
                input.readOnly = true;
                input.value = typeof value === 'string' ? value : value == null ? '' : JSON.stringify(value, null, 2);
                input.rows = Math.min(10, Math.max(2, input.value.split('\n').length));
                input.style.cssText = 'display:block;box-sizing:border-box;width:100%;font:inherit;white-space:pre-wrap;';
                wrapper.append(title, input);
                parent.append(wrapper);
            };
            for (const [key, label] of [
                ['name', 'Name'], ['description', 'Description'], ['personality', 'Personality'], ['scenario', 'Scenario'],
                ['first_mes', 'First message'], ['mes_example', 'Message examples'], ['system_prompt', 'System prompt'],
                ['post_history_instructions', 'Post-history instructions'], ['creator', 'Creator'],
                ['character_version', 'Character version'], ['creator_notes', 'Creator notes'],
            ]) field(key, label, character[key] ?? character.data?.[key]);
            const greetings = character.alternate_greetings ?? character.data?.alternate_greetings;
            if (Array.isArray(greetings)) greetings.forEach((greeting: unknown, index: number) => field(`alternate_greetings[${index}]`, `Alternate greeting ${index + 1}`, greeting));
            const raw = document.createElement('details'), summary = document.createElement('summary');
            summary.textContent = 'Full card (raw, including opaque fields)';
            raw.append(summary);
            field('raw_card', 'Raw full card', JSON.stringify(character, null, 2), raw);
            region.append(raw);
            result.setGroupCharacter(index);
            characterDefinition?.remove();
            characterDefinition = region;
            document.body.append(region);
            await host.eventSource.emit(host.events.GROUP_UPDATED);
        })().catch((error: unknown) => host.diagnostic(error));
        return '';
    } });
    Object.defineProperty(result, 'selectionGroupId', { get: () => state().groupId });
    Object.defineProperty(result, 'characterCatalogRevision', { get: () => characterCatalogRevision });
    Object.defineProperty(result, 'updateOnlineStatus', { value: updateOnlineStatus });
    Object.defineProperty(result, 'updateGenerationState', { value: updateGenerationState });
    Object.defineProperty(result, 'acknowledgeSourceGenerationEnd', { value: () => hideStopButton(false) });
    Object.defineProperty(result, 'getGroupGenerationState', { value: () => generationState.isGroupGenerating });
    const findCharacterSync = (name: string, options?: { tags?: string[]; preferCurrent: boolean; quiet: boolean }) => {
        const current = state();
        const normalizedName = name.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
        const matches = (character: { name: string; avatar: string }) => !name || character.avatar === name
            || !!character.name && character.name.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase() === normalizedName;
        const tags = options?.tags;
        const candidates = tags?.length ? current.characters.filter(character => {
            const assigned = host.tags.getTagsList(character.avatar, false);
            return tags.every(name => assigned.some((tag: { name: string }) => tag.name === name));
        }) : current.characters;
        const preferred = options?.preferCurrent === false ? [] : current.groupId !== undefined
            ? current.groupMembers?.map(avatar => current.characters.find(character => character.avatar === avatar))
            : result.this_chid === undefined ? [] : [current.characters[result.this_chid]];
        if (!preferred || preferred.some(character => !character)) throw Error('Selected character or group member snapshot is unavailable. Reload the conversation.');
        const warn = () => {
            if (options?.quiet) console.warn('Multiple characters found for given conditions. Returning the first match.');
            else w.toastr?.warning('Multiple characters found for given conditions.');
        };
        const selected = preferred.filter(character => matches(character) && (candidates === current.characters || candidates.includes(character)));
        if (selected.length > 1) warn();
        let character = selected[0];
        if (!character && name) character = candidates.find(character => character.avatar === name || !name.endsWith('.png') && character.avatar === `${name}.png`);
        if (!character) {
            const matching = candidates.filter(matches);
            if (matching.length > 1) warn();
            character = matching[0];
        }
        return character ? { name: character.name, index: current.characters.indexOf(character) } : null;
    };
    Object.defineProperty(result, 'findCharacterSync', { value: findCharacterSync });
    Object.defineProperty(result, 'findCharacter', { value: async (name: string) => { await result.initialize(); return findCharacterSync(name); } });
    Object.defineProperty(result, 'resetAbortController', { value: () => { abortController = new AbortController(); return abortController.signal; } });
    // Change only the script-facing speaker; keep the selection and chat save owner intact.
    Object.defineProperty(result, 'beginAskSpeaker', { value: (index: number, avatar: string) => {
        const current = state();
        if (current.groupId || current.characterId === undefined || !current.chatId || current.characters[index]?.avatar !== avatar
            || askSpeaker !== undefined || result.isGenerating()) throw Error('Source /ask needs an idle selected character chat and a current speaker.');
        const publish = () => {
            host.publish?.('/script.js', 'this_chid', result.this_chid);
            host.publish?.('/script.js', 'name2', result.name2);
        };
        let restored = false;
        const restore = () => {
            if (restored) return;
            restored = true;
            askSpeaker = undefined;
            publish();
        };
        askSpeaker = index;
        try { publish(); } catch (error) { restore(); throw error; }
        return restore;
    } });
    Object.defineProperty(result, 'setGroupCharacter', { value: (index: number | undefined, blankName = false) => {
        const current = state();
        if (!current.groupId || index !== undefined && (!Number.isSafeInteger(index) || index < 0 || !current.characters[index])) throw Error('Invalid native group character scope.');
        if (index === undefined) {
            if (!idleGroupSnapshot) return;
            snapshot = idleGroupSnapshot;
            idleGroupSnapshot = undefined;
        } else {
            idleGroupSnapshot ??= current;
            snapshot = { ...idleGroupSnapshot, characterId: index };
        }
        dryRunGroupCharacter = index !== undefined && blankName;
        host.publish?.('/script.js', 'this_chid', snapshot!.characterId);
        host.publish?.('/script.js', 'name2', result.name2);
    } });
    Object.defineProperty(result, 'updateChatMetadata', { value: (metadata: Record<string, unknown>) => {
        requireCanonicalChat('updateChatMetadata');
        if (!chatSnapshot?.bound || !chatMetadataView) return host.unsupported('Persona chat metadata (live native conversation is not bound)');
        chatSnapshot = freeze({ ...chatSnapshot, chatMetadata: metadata });
        host.publish?.('/script.js', 'chat_metadata', chatMetadataView);
    } });
    const applyLiveMetadata = (patch: { narrator_name: string } | { pick_reroll_seed: number | string }) => {
        requireCanonicalChat('chat metadata update');
        if (!host.liveChatEnabled || !(snapshot?.chatId || snapshot?.temporary) || !chatSnapshot?.bound || !chatMetadataView) throw Error('Metadata update requires the complete approved live conversation.');
        chatSnapshot = freeze({ ...chatSnapshot, chatMetadata: { ...chatSnapshot.chatMetadata, ...patch } });
        host.publish?.('/script.js', 'chat_metadata', chatMetadataView);
    };
    Object.defineProperty(result, 'applyNarratorName', { value: (name: string) => applyLiveMetadata({ narrator_name: name }) });
    Object.defineProperty(result, 'applyPickSeed', { value: (seed: number | string) => applyLiveMetadata({ pick_reroll_seed: seed }) });
    Object.defineProperty(result, 'stageManualMessage', { value: (index: number, value: { message: DisplayMessage; previousLength: number; redraw: boolean; revision: string }) => {
        requireCanonicalChat('manual message publication');
        if (!host.liveChatEnabled || !(snapshot?.chatId || snapshot?.temporary) || !chatSnapshot?.bound || chatSnapshot.chat.length !== value.previousLength) throw Error('Manual message requires the complete approved live conversation.');
        const chat = chatSnapshot.chat.slice();
        chat.splice(index, 0, value.message);
        const type = value.message.extra?.type;
        const systemOutput = typeof type === 'string' && ['generic', 'help', 'slash_commands', 'formatting', 'hotkeys', 'macros'].includes(type);
        const chatMetadata = systemOutput ? chatSnapshot.chatMetadata : { ...chatSnapshot.chatMetadata, tainted: true };
        const next: NonNullable<typeof chatSnapshot> = freeze({ ...chatSnapshot, chat, chatMetadata });
        chatSnapshot = next;
        host.publish?.('/script.js', 'chat', next.chat);
        host.publish?.('/script.js', 'chat_metadata', chatMetadataView ?? next.chatMetadata);
        // System returns and help have no send/render events. Other rows await the first
        // event ACK and an owner checkpoint before displaying executable content.
        return async (check: () => void) => {
            requireCanonicalChat('manual message render');
            if (chatSnapshot !== next) throw Error('Source conversation changed before manual message render.');
            if (value.redraw) {
                if (!reloadManualMessage) throw Error('Manual message reload requires approved browser data.');
                await reloadManualMessage(next, check);
            }
            else result.addOneMessage(next.chat[index], { forceId: index });
            check();
            if (chatSnapshot !== next) throw Error('Source conversation changed during manual message render.');
            w.document.getElementById('chat')?.setAttribute('data-revision', value.revision);
        };
    } });
    Object.defineProperty(result, 'stagePersonaGreeting', { value: async (event: string, index: number, message?: DisplayMessage) => {
        requireCanonicalChat('Persona group greeting');
        if (!host.liveChatEnabled || !snapshot?.groupId || !chatSnapshot?.bound) return host.unsupported('Persona group greeting (approved live group chat required)');
        if (event === host.events.MESSAGE_RECEIVED) {
            if (!message || index !== chatSnapshot.chat.length || message.is_user !== false || message.is_system !== false) throw Error('Unexpected group greeting row.');
            if (index === 0) await result.clearChat();
            const next: NonNullable<typeof chatSnapshot> = freeze({ ...chatSnapshot, chat: [...chatSnapshot.chat, message] });
            chatSnapshot = next;
            host.publish?.('/script.js', 'chat', next.chat);
        } else {
            if (event !== host.events.CHARACTER_MESSAGE_RENDERED || index !== chatSnapshot.chat.length - 1) throw Error('Unexpected group greeting render.');
            result.addOneMessage(chatSnapshot.chat[index], { forceId: index });
        }
        await host.eventSource.emit(event, index, 'first_message');
    } });
    Object.defineProperty(result, 'publishPersonaTranscript', { value: async (value: { messages: DisplayMessage[]; metadata: Record<string, unknown>; revision: string }, redraw = false, lifecycle?: 'character' | 'group') => {
        requireCanonicalChat('automatic Persona transcript publication');
        if (!chatSnapshot?.bound || !snapshot?.chatId || !value || !Array.isArray(value.messages) || typeof value.revision !== 'string' || !value.metadata || typeof value.metadata !== 'object' || Array.isArray(value.metadata)) throw Error('Invalid native automatic Persona transcript receipt.');
        const changed = JSON.stringify(chatSnapshot.chat) !== JSON.stringify(value.messages);
        if (changed && !host.liveChatEnabled) return host.unsupported('automatic Persona transcript publication (explicit live-chat approval is required)');
        if (lifecycle === 'group' && changed) throw Error('Saved group greetings differ from the staged transcript. Inspect the conversation; do not replay it.');
        const next: NonNullable<typeof chatSnapshot> = freeze({ ...chatSnapshot, chat: lifecycle === 'group' ? chatSnapshot.chat : value.messages, chatMetadata: value.metadata });
        chatSnapshot = next;
        host.publish?.('/script.js', 'chat', next.chat);
        host.publish?.('/script.js', 'chat_metadata', chatMetadataView ?? next.chatMetadata);
        await host.browserMacros?.refresh();
        if (lifecycle === 'group') {
            if (!value.messages.length) await result.clearChat();
        } else {
            if (lifecycle === 'character') await host.eventSource.emit(host.events.MESSAGE_RECEIVED, 0, 'first_message');
            if (changed || redraw) await result.printMessages();
            if (lifecycle === 'character') await host.eventSource.emit(host.events.CHARACTER_MESSAGE_RENDERED, 0, 'first_message');
        }
        w.document?.getElementById('chat')?.setAttribute('data-revision', value.revision);
    } });
    Object.defineProperty(result, 'appendGroupUserMessage', { value: ({ messageIndex, message, metadata }: { messageIndex: number; message: DisplayMessage; metadata: Record<string, unknown> }) => {
        requireCanonicalChat('appendGroupUserMessage');
        if (!host.liveChatEnabled) return host.unsupported('source group transcript publication (explicit live-chat approval is required)');
        if (!snapshot?.groupId || !chatSnapshot?.bound || messageIndex !== chatSnapshot.chat.length || message.is_user !== true || message.is_system !== false) throw Error('Source group transcript publication does not extend the approved complete chat.');
        const next: NonNullable<typeof chatSnapshot> = freeze({ ...chatSnapshot, chat: [...chatSnapshot.chat, message], chatMetadata: metadata });
        chatSnapshot = next;
        host.publish?.('/script.js', 'chat', next.chat);
        host.publish?.('/script.js', 'chat_metadata', chatMetadataView ?? next.chatMetadata);
    } });
    Object.defineProperty(result, 'appendEmptyGroupMessage', { value: (sendDate: string) => {
        requireCanonicalChat('appendEmptyGroupMessage');
        if (!snapshot?.groupId || !chatSnapshot?.bound || typeof result.addOneMessage !== 'function') return host.unsupported('source empty group (actual selected-group chat renderer is not mounted)');
        const message: DisplayMessage = { name: 'SillyTavern System', force_avatar: 'img/five.png', is_user: false, is_system: true, send_date: sendDate, mes: 'No one hears you. <b>Hint&#58;</b> add more members to the group!', extra: { swipeable: false, type: 'empty', isSmallSys: true } };
        const index = chatSnapshot.chat.length;
        const next: NonNullable<typeof chatSnapshot> = freeze({ ...chatSnapshot, chat: [...chatSnapshot.chat, message], chatMetadata: { ...chatSnapshot.chatMetadata, tainted: true } });
        chatSnapshot = next;
        host.publish?.('/script.js', 'chat', next.chat);
        host.publish?.('/script.js', 'chat_metadata', chatMetadataView);
        result.addOneMessage(message, { forceId: index });
    } });
    Object.defineProperty(result, 'collectExtensionPrompts', { value: collectExtensionPrompts });
    Object.defineProperty(result, 'collectIgnoredMessages', { value: () => {
        const indices: number[] = [];
        chatSnapshot?.chat.forEach((message, index) => { if ((message.extra as Record<PropertyKey, unknown> | undefined)?.[ignoreSymbol]) indices.push(index); });
        return indices;
    } });
    Object.defineProperty(result, 'flushWorldInfoInjections', { value: () => {
        assertPromptOwner();
        for (const key of Object.keys(promptEntries)) {
            if (key.startsWith('customDepthWI') || key.startsWith('customWIOutlet_')) delete promptEntries[key];
        }
    } });
    Object.defineProperty(result, 'getChatSnapshot', { value: () => {
        if (!chatSnapshot) return host.unsupported('chat (complete native snapshot is not loaded)');
        return chatSnapshot;
    } });
    Object.defineProperty(result, 'initialize', { value: () => initialization ??= (async () => {
        await host.cleanup.initialize();
        const value = await host.request('characters.snapshot', {});
        const transcript = await host.request('chat.snapshot', {});
        const providerStatus = await host.request('provider.status', {});
        if (host.browserDataEnabled && host.browserDisplay) {
            participantTags = freeze(await host.request('enums.snapshot', {}));
            // Definitions are source-ordered; a later duplicate ID wins.
            for (const tag of participantTags!.tags) participantTagNames.set(tag.id, tag.name);
        }
        if (host.browserDataEnabled && host.fileAttachments) {
            const catalog = await host.request('attachments.snapshot', {});
            if (!catalog || !Array.isArray(catalog.global) || !Array.isArray(catalog.disabled) || !catalog.character || typeof catalog.character !== 'object' || Array.isArray(catalog.character) || Object.values(catalog.character).some(value => !Array.isArray(value))) throw Error('Invalid native Data Bank attachment metadata.');
            attachmentCatalog = freeze(catalog);
        }
        // A single-row refresh replaces one private slot in the current frozen
        // array; a full refresh publishes a new frozen array and keeps retained
        // snapshots unchanged. Callers cannot edit either array or its cards.
        if (host.browserDataEnabled && host.browserDisplay) {
            const rows = value.characters.slice();
            characterRows = rows;
            const characters: any[] = Array(rows.length);
            for (let index = 0; index < characters.length; index++) Object.defineProperty(characters, index, { enumerable: true, get: () => rows[index] });
            snapshot = freeze({ ...value, characters });
        } else snapshot = freeze(value);
        chatSnapshot = freeze(transcript);
        updateOnlineStatus(providerStatus);
        await host.browserMacros?.initialize();
        if (host.browserMacros) {
            // Keep retained source references live without granting metadata writes.
            // Only variables use the existing owner-bound mutable facade.
            const variables = (key: PropertyKey) => key === 'variables';
            const reject = () => { throw Error('Chat metadata is read-only; use an authorized native operation.'); };
            const get = (key: PropertyKey) => variables(key) ? host.browserMacros.getVariables('chat') : Reflect.get(chatSnapshot!.chatMetadata, key);
            chatMetadataView = new Proxy(Object.create(null), {
                get: (_target, key) => get(key),
                has: (_target, key) => variables(key) || Object.hasOwn(chatSnapshot!.chatMetadata, key),
                ownKeys: () => {
                    const keys = Reflect.ownKeys(chatSnapshot!.chatMetadata);
                    if (!keys.includes('variables')) keys.push('variables');
                    return keys;
                },
                getOwnPropertyDescriptor: (_target, key) => variables(key) || Object.hasOwn(chatSnapshot!.chatMetadata, key)
                    ? { configurable: true, enumerable: true, get: () => get(key), ...(variables(key) ? { set: value => host.browserMacros.replaceVariables('chat', value) } : {}) }
                    : undefined,
                set: (_target, key, value) => { if (!variables(key)) return reject(); host.browserMacros.replaceVariables('chat', value); return true; },
                defineProperty: reject, deleteProperty: reject, setPrototypeOf: reject, preventExtensions: reject,
            });
        }
        await host.browserDisplay?.initialize();
        initialized = true;
        initializeComposerAttachments?.();
        initializeDataBank?.();
    })() });
    return result;
}
