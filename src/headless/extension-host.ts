import { EXTENSION_HOST_MODULES, extensionHostStartupModules } from './extension-host-contract.js';
import { installExtensionRuntime } from './extension-runtime/core.js';
import { restorePromptMessages } from './prompt-messages.js';
import { event_types } from './extension-runtime/events.js';
import { installExtensionCompatibility } from './extension-runtime/compatibility.js';
import { installExtensionOpenAI } from './extension-runtime/openai.js';
import { installExtensionPresets } from './extension-runtime/presets.js';
import { installExtensionRegex } from './extension-runtime/regex.js';
import { installExtensionScript } from './extension-runtime/script.js';
import { installExtensionMedia } from './extension-runtime/media.js';
import { installBrowserDataBank } from './extension-runtime/browser-data-bank.js';
import { installExtensionCleanup } from './extension-runtime/cleanup.js';
import { installExtensionStorage } from './extension-runtime/storage.js';
import { PRESET_SETTING_KEYS, PRESET_SETTING_CONTROLS } from './preset-mapping.js';
import { createNativeFunctionToolRegistry } from './tavern-helper-function-tools.js';
import type { installBrowserGeneration } from './tavern-helper-browser-generation-bootstrap.js';
import type { installBrowserPromptInjection } from './tavern-helper-browser-prompts-bootstrap.js';
import type { installBrowserMacros } from './extension-runtime/browser-macros.js';
import type { installBrowserDisplay } from './extension-runtime/browser-display.js';
import type { installBrowserCharacter } from './tavern-helper-browser-character-bootstrap.js';
import type { installBrowserSlash, BrowserSlashFacade, BrowserReasoningMutationInput, BrowserSlashExecutionDiagnostic } from './tavern-helper-browser-slash-bootstrap.js';
import type { installBrowserPresets, BrowserPresetFacade } from './tavern-helper-browser-presets-bootstrap.js';
import type { installBrowserPersonas } from './tavern-helper-browser-personas-bootstrap.js';
import type { installBrowserFiles, BrowserSourceFileBridge } from './extension-runtime/browser-files.js';
import type { installBrowserHistory, BrowserSourceHistoryBridge } from './extension-runtime/browser-history.js';
import type { installBrowserChat } from './tavern-helper-browser-chat-bootstrap.js';
import type { installBrowserWorldbook } from './tavern-helper-browser-worldbook-bootstrap.js';
import type { installBrowserAudio } from './tavern-helper-browser-audio-bootstrap.js';
import { uploadSourceTextAttachments, type SourceMediaAttachment, type SourceTextAttachment, type SourceTextAttachmentWindow } from './source-text-attachments.js';
import { installBrowserAvatarZoom } from './extension-runtime/avatar-zoom.js';
import { installBrowserWorldInfo } from './tavern-helper-browser-world-info-bootstrap.js';
import { createWorldInfoGraphCodec } from './world-info-runtime/callback-graph.js';
import { WorldInfoTimedEffects } from './world-info-runtime/compat/engine.js';
import { extractSourceEpub } from './source-epub.js';
import { extractSourcePdf } from './source-pdf.js';
type ExtensionGenerationState = { isSendPress: boolean; isGroupGenerating: boolean };
type ExtensionHostInboundMessage = { channel?: unknown; type?: unknown; value?: unknown; id?: unknown; error?: unknown; messages?: unknown; revision?: unknown };

export type ExtensionBundle = {
  extensionId: string; name: string; namespace: string; version: string; isTavernHelper: boolean; base: string; entries: string[];
  modules: Record<string, string>; templates: Record<string, string>; css: string[]; html: string;
  frameLibraries?: Record<string, string>;
  libraries: { jquery: string; handlebars: string; purify: string; readability?: string; fflate?: string; pdfjs?: string; lodash?: string; fuse?: string; moment?: string; bowser?: string; morphdom?: string; hljs?: string; popper?: string; showdown?: string; cropper?: string; toastr?: string; avatars?: string; fontawesome?: string; modelIcons?: string }; activate: string | null;
};

// Serialized into the WASM guest. It must not close over parent/Node state.
export function installServerExtensionHost(payload: { bundle: ExtensionBundle; settings: unknown; channel: string; readOnly: boolean; locale: string; events: Record<string, string>; hostModules: readonly string[]; startupModules: readonly string[]; presetSettingKeys: Record<string, string>; presetSettingControls?: typeof PRESET_SETTING_CONTROLS; generationState: ExtensionGenerationState; promptInjectionEnabled: boolean; networkEnabled?: boolean; browserGenerationEnabled?: boolean; browserSendEnabled?: boolean; liveChatEnabled?: boolean; personaAutoEnabled?: boolean; browserContext?: boolean; dataEnabled?: boolean; audioEnabled?: boolean; filesEnabled?: boolean; downloadsEnabled?: boolean; quickReplyCombined?: boolean; proxyPresetNames?: readonly string[] }, install: typeof installExtensionRuntime, compatibility: typeof installExtensionCompatibility, openai: typeof installExtensionOpenAI, presets: typeof installExtensionPresets, regex: typeof installExtensionRegex, script: typeof installExtensionScript, cleanupRuntime: typeof installExtensionCleanup, browserGeneration?: typeof installBrowserGeneration, browserPrompts?: typeof installBrowserPromptInjection, browserMacros?: typeof installBrowserMacros, browserDisplay?: typeof installBrowserDisplay, browserCharacter?: typeof installBrowserCharacter, browserSlash?: typeof installBrowserSlash, browserPresets?: typeof installBrowserPresets, browserPersonas?: typeof installBrowserPersonas, media?: typeof installExtensionMedia, browserFiles?: typeof installBrowserFiles, browserHistory?: typeof installBrowserHistory, browserChat?: typeof installBrowserChat, browserAudio?: typeof installBrowserAudio, browserWorldbook?: typeof installBrowserWorldbook, avatarZoom?: typeof installBrowserAvatarZoom, browserWorldInfo?: typeof installBrowserWorldInfo, worldInfoGraph?: typeof createWorldInfoGraphCodec, worldInfoTimedEffects?: typeof WorldInfoTimedEffects, uploadAttachments?: typeof uploadSourceTextAttachments, createFunctionTools?: typeof createNativeFunctionToolRegistry, dataBank?: typeof installBrowserDataBank, extractEpub?: typeof
extractSourceEpub, extractPdf?: typeof extractSourcePdf) {
    const { bundle, channel } = payload;
    const w = window as any;
    for (const [url, source] of Object.entries(bundle.frameLibraries ?? {})) w.__registerFrameLibrary(url, source);
    const metadataUrl = 'https://gitlab.com/api/v4/projects/novi028%2FJS-Slash-Runner/repository/files/manifest.json/raw?ref=main';
    const nativeFetch = typeof w.fetch === 'function' ? w.fetch.bind(w) : undefined;
    let sourceFiles: BrowserSourceFileBridge | undefined;
    let managedPresets: BrowserPresetFacade | undefined;
    let mediaDeletionCurrent: { url: string; isCurrent: () => boolean } | undefined;
    let mediaDeletionQueue = Promise.resolve();
    const withMediaDeletion = (url: string, isCurrent: () => boolean, remove: () => Promise<boolean>) => {
        const task = mediaDeletionQueue.then(async () => {
            if (!isCurrent()) return false;
            mediaDeletionCurrent = { url, isCurrent };
            try { return await remove(); }
            finally { mediaDeletionCurrent = undefined; }
        });
        mediaDeletionQueue = task.then(() => {}, () => {});
        return task;
    };
    let sourceHistory: BrowserSourceHistoryBridge | undefined;
    w.fetch = (input: unknown, init?: unknown) => {
        const managedHistory = sourceHistory?.fetch(input, init as RequestInit | undefined);
        if (managedHistory) return managedHistory;
        const managed = sourceFiles?.fetch(input, init as RequestInit | undefined);
        if (managed) return managed;
        const url = String(input);
        if (bundle.isTavernHelper && url === metadataUrl) {
            const body = JSON.stringify({ version: bundle.version });
            return Promise.resolve({ ok: true, status: 200, statusText: 'OK', text: async () => body, json: async () => JSON.parse(body) });
        }
        if (payload.networkEnabled && nativeFetch) return nativeFetch(input, init);
        return Promise.reject(new Error('Use the extension host resource APIs for server access.'));
    };
    const embedding = w.__extensionEmbedding;
    const send = (type: string, data: unknown = {}) => embedding?.postMessage ? embedding.postMessage({ channel, type, ...data as object }) : parent.postMessage({ channel, type, ...data as object }, '*');
    const diagnostic = (error: unknown) => send('diagnostic', { message: error instanceof Error ? error.message : String(error), stack: error instanceof Error ? error.stack?.slice(0, 4096) : undefined });
    window.addEventListener('error', event => diagnostic(event.error ?? event.message));
    window.addEventListener('unhandledrejection', event => { event.preventDefault(); diagnostic(event.reason); });
    const unsupported = (name: string) => { throw new Error(`Unsupported extension host API: ${name}`); };
    const clean = (html: string) => w.DOMPurify.sanitize(html, { FORBID_TAGS: ['style', 'iframe', 'form', 'meta', 'base', 'link'], FORBID_ATTR: ['src', 'srcset', 'action', 'formaction', 'target'] });
    document.addEventListener('click', event => { if ((event.target as Element)?.closest('a')) event.preventDefault(); }, true);
    document.addEventListener('submit', event => event.preventDefault(), true);
    const clone = (value: unknown) => JSON.parse(JSON.stringify(value));
    const extensionSettings = Object.assign(Object.create(null), { [bundle.namespace]: clone(payload.settings) });
    if (payload.browserContext && payload.dataEnabled && payload.quickReplyCombined !== undefined) {
        // UI metadata, not an additional persistable settings namespace.
        Object.defineProperty(extensionSettings, 'quickReplyV2', { value: { isCombined: payload.quickReplyCombined } });
    }
    let baseline = clone(payload.settings);
    let timer: ReturnType<typeof setTimeout>;
    let personaSettingsHeld = false, settingsSavePending = false;
    let serial = Promise.resolve();
    let nextId = 0;
    const pending = new Map<number, { resolve:(value: any) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>();
    let receiveProviderStatus: ((value: unknown) => void) | undefined;
    let collectPrompts: (() => Promise<unknown>) | undefined;
    let collectingPrompts = false;
    let receiveGenerationState: ((value: unknown) => void) | undefined;
    let mountChat: ((messages: unknown, revision: unknown) => unknown) | undefined;
    let emitRenderedMessages: ((messages: unknown) => Promise<void>) | undefined;
    let flushRegexImports: (() => Promise<void>) | undefined;
    const handleMessage = (input: unknown) => {
        if (!input || typeof input !== 'object' || Array.isArray(input)) return;
        const data = input as ExtensionHostInboundMessage;
        if (data.channel !== channel) return;
        if (data.type === 'provider-status') { receiveProviderStatus?.(data.value); return; }
        if (data.type === 'generation-state') { receiveGenerationState?.(data.value); return; }
        if (data.type === 'collect-prompts') {
            const id = data.id;
            if (typeof id !== 'number' || !Number.isSafeInteger(id) || collectingPrompts || !collectPrompts) return;
            collectingPrompts = true;
            void (async () => {
                try { send('prompt-snapshot', { id, value: await collectPrompts!() }); } catch (error) { send('prompt-snapshot', { id, error: error instanceof Error ? error.message : 'Extension prompt capture failed.' }); } finally { collectingPrompts = false; }
            })();
            return;
        }
        if (data.type === 'chat-view') {
            if (!mountChat || !emitRenderedMessages || !Array.isArray(data.messages)) return;
            try { void emitRenderedMessages(mountChat(data.messages, data.revision)).catch(diagnostic); } catch (error) { diagnostic(error); }
            return;
        }
        if (data.type !== 'result' || typeof data.id !== 'number' || !Number.isSafeInteger(data.id)) return;
        const request = pending.get(data.id);
        if (!request) return;
        clearTimeout(request.timer); pending.delete(data.id);
        if (typeof data.error === 'string') request.reject(new Error(data.error));
        else request.resolve(data.value);
    };
    if (typeof embedding?.onMessage === 'function') embedding.onMessage(handleMessage);
    else window.addEventListener('message', event => { if (event.source === parent) handleMessage(event.data); });
    const request = async (type: string, data: object) => {
        // Synchronous imports and revocations stage locally first. Drain their
        // mutation before another bridge call uses an obsolete settings snapshot.
        if (!(type === 'resource' && 'operation' in data && (data.operation === 'regex.import-raw' || data.operation === 'regex.source.revoke'))) await flushRegexImports?.();
        return new Promise<any>((resolve, reject) => {
            if (pending.size >= 16) return reject(new Error('Too many pending extension host requests.'));
            const id = ++nextId;
            const timeout = setTimeout(() => { pending.delete(id); reject(new Error('Extension host request timed out. Inspect server state before retrying a write.')); }, 30000);
            pending.set(id, { resolve, reject, timer: timeout }); send(type, { id, ...data });
        });
    };
    w.__extensionRequest = (operation: string, args: object) => request('resource', { operation, args });
    const save = () => {
        clearTimeout(timer);
        settingsSavePending = false;
        send('dirty', { dirty: true });
        // Serialize saves, but never retry a failed mutation or continue a failed queue.
        serial = serial.then(async () => {
            await macros?.flush();
            if (payload.readOnly) unsupported('settings writes (read-only)');
            if (Object.keys(extensionSettings).some(key => key !== bundle.namespace && !(macros && key === 'variables'))) unsupported('settings writes outside the declared settings namespace');
            const snapshot = clone(extensionSettings[bundle.namespace]);
            if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) unsupported('non-object settings namespace');
            if (Object.keys(baseline).some(key => !Object.hasOwn(snapshot, key))) unsupported('settings key deletion');
            const patch = Object.fromEntries(Object.entries(snapshot).filter(([key, value]) => JSON.stringify(value) !== JSON.stringify(baseline[key])));
            if (Object.keys(patch).length) {
                const result = await request('save', { patch });
                baseline = clone(result.settings);
            }
            send('dirty', { dirty: JSON.stringify(extensionSettings[bundle.namespace]) !== JSON.stringify(baseline) });
        });
        serial.catch(diagnostic);
        return serial;
    };
    const saveDebounced = () => {
        send('dirty', { dirty: true });
        settingsSavePending = true;
        clearTimeout(timer);
        if (!personaSettingsHeld) timer = setTimeout(() => { void save(); }, 300);
    };
    const holdPersonaSettings = () => {
        if (personaSettingsHeld) throw Error('Persona settings publication is already pending.');
        personaSettingsHeld = true;
        clearTimeout(timer);
        return (completed: boolean) => {
            personaSettingsHeld = false;
            // Only an acknowledged lifecycle may schedule a new deferred save.
            // A failed/uncertain lifecycle retains the dirty draft without replay.
            if (completed && settingsSavePending) saveDebounced();
        };
    };
    const runtime = install(w, {
        unsupported, clean, diagnostic,
        downloadsEnabled: payload.browserContext === true && payload.downloadsEnabled === true,
        getFontAwesome: () => w.__extensionFontAwesome,
        shouldSendOnEnter: () => payload.browserContext === true && payload.dataEnabled === true ? modules['/scripts/RossAscends-mods.js'].shouldSendOnEnter() : false,
        getCropWantResize: () => macros ? !macros.getCharacterCardFieldSetting('never_resize_avatars') : unsupported('Popup.CROP (browser settings are not bound)'),
    }, payload.events, payload.locale);
    const { eventSource, events, utils, i18n, popup } = runtime;
    const chatMount = w.__mountExtensionChat;
    if (typeof chatMount === 'function') mountChat = chatMount;
    emitRenderedMessages = async (mounted: unknown) => {
        if (!Array.isArray(mounted)) return;
        for (const item of mounted) {
            if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
            const message = item as { index?: unknown; isUser?: unknown };
            if (typeof message.index !== 'number' || !Number.isSafeInteger(message.index) || typeof message.isUser !== 'boolean') continue;
            await eventSource.emit(message.isUser ? events.USER_MESSAGE_RENDERED : events.CHARACTER_MESSAGE_RENDERED, message.index);
        }
    };
    const render = (extension: string, template: string, data: object = {}, sanitize = true, localize = true) => {
        if (![bundle.name, bundle.extensionId, `third-party/${bundle.name}`].includes(extension)) unsupported(`cross-extension template: ${extension}`);
        const file = template.endsWith('.html') ? template : `${template}.html`;
        if (!Object.hasOwn(bundle.templates, file)) unsupported(`template not packaged: ${file}`);
        const rendered = w.Handlebars.compile(bundle.templates[file])(data);
        // The frame CSP still applies when upstream callers explicitly opt out of sanitizing.
        const html = sanitize ? clean(rendered) : rendered;
        return localize ? i18n.applyLocale(html) : html;
    };
    const configured = (payload as typeof payload & { toolRecursionLimit?: number }).toolRecursionLimit;
    const initialToolRecursionLimit = typeof configured === 'number' && Number.isSafeInteger(configured) && configured >= 1 && configured <= 50 ? configured : 5;
    const functionTools = createFunctionTools?.(initialToolRecursionLimit, () => {
        const openai = modules['/scripts/openai.js'];
        return { mainApi: modules['/scripts/reasoning.js'].getMainApi(), settings: openai.getToolCallingSettings(), model: openai.getChatCompletionModel() };
    }, undefined, () => {
        try {
            const openai = modules['/scripts/openai.js'];
            const value = openai.getToolCallingSettings().tool_call_recurse_limit;
            return Number.isSafeInteger(value) && value >= 1 && value <= 50 ? value : 5;
        } catch {
            return 5;
        }
    });
    const functionToolDocument = w.document, functionToolParent = w.parent;
    let functionToolsStopped = false;
    const directToolToasts = new Set<{ remove(): void }>();
    const assertDirectToolsActive = () => {
        if (functionToolsStopped || w.document !== functionToolDocument || functionToolDocument.defaultView !== w || w.parent !== functionToolParent) unsupported('function tool batch (owning browser realm stopped or changed)');
    };
    const withDirectTools = async <T>(operation: () => T | Promise<T>): Promise<T> => {
        assertDirectToolsActive();
        try { return await operation(); }
        finally { assertDirectToolsActive(); }
    };
    const retireDirectTools = () => {
        functionToolsStopped = true;
        functionTools?.resetRecurseLimit?.();
        for (const toast of directToolToasts) toast.remove();
        directToolToasts.clear();
    };
    w.addEventListener('pagehide', retireDirectTools, { once: true });
    w.addEventListener('freeze', retireDirectTools, { once: true });
    const functionToolErrorRecord = (error: unknown): { name: unknown; message: unknown } => {
        if (error instanceof Error) return { name: error.cause ?? error.name, message: error.message };
        if (error && typeof error === 'object') {
            const name = 'cause' in error && error.cause !== undefined ? error.cause : 'name' in error ? error.name : undefined;
            const message = 'message' in error ? error.message : undefined;
            if (message !== undefined || name !== undefined) return { name, message };
        }
        return { name: undefined, message: String(error) };
    };
    const showFunctionToolErrors = (errors: { name: unknown; message: unknown }[]) => {
        assertDirectToolsActive();
        const details = clean(errors.map(error => utils.escapeHtml(`${error.name}: ${error.message}`)).join('<br>'));
        assertDirectToolsActive();
        let toast: { length: number; remove(): void };
        toast = w.toastr.error('An error occurred while invoking function tools. Click here for more details.', 'Tool Calling', {
            escapeHtml: true, timeOut: 5000, preventDuplicates: false,
            onHidden: () => directToolToasts.delete(toast),
            onclick: () => {
                try {
                    assertDirectToolsActive();
                    directToolToasts.delete(toast);
                    toast.remove();
                    void popup.Popup.show.text('Tool Calling Errors', details, { allowHorizontalScrolling: true, allowVerticalScrolling: true }).catch(diagnostic);
                } catch (error) { diagnostic(error); }
            },
        });
        if (!toast?.length) throw Error('The source function tool error toast was not presented.');
        directToolToasts.add(toast);
    };
    const context: any = {
        extensionSettings, extension_settings: extensionSettings, extensionId: bundle.extensionId,
        eventSource, eventTypes: events, event_types: events,
        symbols: Object.freeze({ ignore: Symbol.for('ignore') }),
        saveSettingsDebounced: saveDebounced, saveSettings: save,
        renderExtensionTemplate: render, renderExtensionTemplateAsync: async (...args: Parameters<typeof render>) => render(...args),
        // In upstream these edit character cards, not extension settings.
        writeExtensionField: () => unsupported('writeExtensionField (character mutation)'),
        writeExtensionFieldBulk: () => unsupported('writeExtensionFieldBulk (character mutation)'),
        uuidv4: utils.uuidv4,
        ...i18n, ...popup,
    };
    // Missing fields stay undefined for upstream-style feature detection. Known
    // privileged methods reject explicitly when called, rather than appearing usable.
    for (const name of ['getRequestHeaders', 'generate', 'generateQuietPrompt', 'generateRaw', 'generateRawData', 'saveChat', 'saveMetadata', 'saveMetadataDebounced', 'writeExtensionField', 'writeExtensionFieldBulk', 'executeSlashCommands', 'executeSlashCommandsWithOptions']) {
        if (!Object.hasOwn(context, name)) context[name] = () => unsupported(name);
    }
    context.registerFunctionTool = (...args: Parameters<ReturnType<typeof createNativeFunctionToolRegistry>['register']>) => { assertDirectToolsActive(); if (!functionTools) return unsupported('function tool registration'); functionTools.register(...args); };
    context.unregisterFunctionTool = (name: unknown) => { assertDirectToolsActive(); if (!functionTools) return unsupported('function tool registration'); functionTools.unregister(name); };
    let installToolSlashCommands: (() => void) | undefined;
    if (functionTools) context.ToolManager = Object.freeze({
        get RECURSE_LIMIT() { assertDirectToolsActive(); return functionTools.RECURSE_LIMIT; },
        set RECURSE_LIMIT(value: number) { assertDirectToolsActive(); functionTools.setRecurseLimit(value); },
        initToolSlashCommands: () => {
            assertDirectToolsActive();
            if (payload.browserContext !== true || payload.dataEnabled !== true || managedSlash?.isActive() !== true) return unsupported('ToolManager.initToolSlashCommands (approved managed browser invocation is not active)');
            if (!installToolSlashCommands) return unsupported('ToolManager.initToolSlashCommands (source tool commands are not installed)');
            installToolSlashCommands();
        },
        get tools() {
            return functionTools.toolDefinitions({ assertActive: assertDirectToolsActive, run: withDirectTools });
        },
        isToolCallingSupported: (settings: Record<string, any> | null = null, model: string | null = null) => { assertDirectToolsActive(); return functionTools.isToolCallingSupported(settings, model); },
        canPerformToolCalls: (type: string, settings: Record<string, any> | null = null, model: string | null = null) => { assertDirectToolsActive(); return functionTools.canPerformToolCalls(type, settings, model); },
        registerFunctionTool: context.registerFunctionTool,
        unregisterFunctionTool: context.unregisterFunctionTool,
        getDisplayName: (name: string) => { assertDirectToolsActive(); return functionTools.getDisplayName(name); },
        isStealthTool: (name: string) => { assertDirectToolsActive(); return functionTools.isStealthTool(name); },
        formatToolCallMessage: (name: string, parameters: unknown) => withDirectTools(() => functionTools.formatToolCallMessage(name, parameters)),
        invokeFunctionTool: (name: string, parameters: unknown) => withDirectTools(() => functionTools.invokeFunctionTool(name, parameters)),
        hasToolCalls: (data: unknown) => { assertDirectToolsActive(); return functionTools.hasToolCalls(data); },
        parseToolCalls: (toolCalls: any[][], parsed: unknown, toolSignatures: Record<string, unknown> = {}) => { assertDirectToolsActive(); return functionTools.parseToolCalls(toolCalls, parsed, toolSignatures); },
        registerFunctionToolsOpenAI: async (data: { tools?: unknown; tool_choice?: unknown }) => {
            const prepared = {};
            await withDirectTools(() => functionTools.registerFunctionToolsOpenAI(prepared, { assertActive: assertDirectToolsActive }));
            assertDirectToolsActive();
            Object.assign(data, prepared);
        },
        invokeFunctionTools: (data: unknown, options?: { reasoningText?: string | null }) => functionTools.invokeFunctionTools(data, options, {
            assertActive: assertDirectToolsActive,
            begin(message) {
                assertDirectToolsActive();
                const toast = w.toastr.info(message, 'Tool Calling', { escapeHtml: true, timeOut: 0, extendedTimeOut: 0, preventDuplicates: false });
                if (!toast?.length) throw Error('The source function tool progress toast was not presented.');
                directToolToasts.add(toast);
                return () => { directToolToasts.delete(toast); toast.remove(); };
            },
        }),
        saveFunctionToolInvocations: async (invocations: unknown) => {
            if (!Array.isArray(invocations) || invocations.length === 0) return;
            assertDirectToolsActive();
            return await modules['/script.js'].saveFunctionToolInvocations(invocations);
        },
        showToolCallError: (errors: Error[]) => {
            assertDirectToolsActive();
            if (!Array.isArray(errors)) throw new TypeError('Tool errors must be an array.');
            showFunctionToolErrors(errors.map(error => functionToolErrorRecord(error)));
        },
    });
    if (context.ToolManager) {
        context.isToolCallingSupported = context.ToolManager.isToolCallingSupported;
        context.canPerformToolCalls = context.ToolManager.canPerformToolCalls;
    }
    const proxy = context;
    w.SillyTavern = { getContext: () => proxy, getContextAsync: async () => proxy };
    w.extension_settings = extensionSettings;
    w.saveSettingsDebounced = saveDebounced;
    const blocked = (name: string) => (..._args: any[]) => unsupported(name);
    const bindings: Map<string, Array<(value: any) => void>> = new Map();
    const publish = (file: string, name: string, value: any) => {
        for (const update of bindings.get(`${file}:${name}`) ?? []) update(value);
        if (file === '/scripts/personas.js' && name === 'user_avatar') {
            for (const update of bindings.get(`/script.js:${name}`) ?? []) update(value);
        }
    };
    let extensionCatalog: { names: string[]; types: Record<string, string>; enabled?: Record<string, boolean> } | undefined;
    type AvatarSettings = { revision: string; movingUI: boolean; movingUIState: Record<string, Record<string, string | number>>; zoomed_avatar_magnification: boolean };
    let avatarSettings: AvatarSettings | undefined;
    let avatarPopup: ReturnType<typeof installBrowserAvatarZoom> | undefined;
    let avatarStopped = false;
    let avatarWrites: Promise<void> = Promise.resolve();
    const avatarDocument = w.document, avatarParent = w.parent;
    const assertAvatarActive = () => {
        if (avatarStopped || payload.browserContext !== true || payload.dataEnabled !== true || w.document !== avatarDocument || avatarDocument.defaultView !== w || w.parent !== avatarParent) return unsupported('source avatar display (owning browser realm stopped or changed)');
    };
    const setAvatarSettings = (value: AvatarSettings) => {
        assertAvatarActive();
        if (!value || typeof value.revision !== 'string' || typeof value.movingUI !== 'boolean' || typeof value.zoomed_avatar_magnification !== 'boolean' || !value.movingUIState || typeof value.movingUIState !== 'object' || Array.isArray(value.movingUIState)) throw Error('Invalid source avatar display settings receipt. Inspect state; do not retry geometry writes.');
        for (const geometry of Object.values(value.movingUIState)) Object.freeze(geometry);
        Object.freeze(value.movingUIState);
        avatarSettings = Object.freeze(value);
    };
    const readAvatarSettings = () => {
        assertAvatarActive();
        if (!avatarSettings) return unsupported('source avatar display (approved settings snapshot is not loaded)');
        return avatarSettings;
    };
    const saveAvatarGeometry = (id: string, geometry: Record<string, string | number>) => {
        assertAvatarActive();
        const snapshot = { ...geometry };
        const operation = avatarWrites.then(async () => {
            const settings = readAvatarSettings();
            const result = await request('resource', { operation: 'avatar-ui.geometry', args: { id, geometry: snapshot, expectedRevision: settings.revision } });
            assertAvatarActive();
            setAvatarSettings(result);
        });
        // A failed/uncertain write permanently poisons this queue; later pointer
        // operations must never replay it or overwrite an uninspected result.
        avatarWrites = operation;
        return operation;
    };
    const retireAvatars = () => { avatarStopped = true; avatarPopup?.dispose(); };
    const quickReplyButtonUi = payload.startupModules.includes('/scripts/extensions/quick-reply/src/ui/ButtonUi.js');
    if (payload.browserContext === true && payload.dataEnabled === true && (avatarZoom || quickReplyButtonUi)) {
        w.addEventListener('pagehide', retireAvatars, { once: true });
        w.addEventListener('freeze', retireAvatars, { once: true });
    }
    let managedSlash: BrowserSlashFacade | undefined;
    let prepareSlashAvatar: (fields: Record<string, string>, signal: AbortSignal) => Promise<void>;
    let createCard: ReturnType<typeof installBrowserCharacter>['createCard'] | undefined;
    let updateCard: ReturnType<typeof installBrowserCharacter>['updateCard'] | undefined;
    let replaceEditedCard: ((index: number, previous: object, row: Record<string, unknown>) => object) | undefined;
    let duplicateCharacter: ReturnType<typeof installBrowserCharacter>['duplicate'] | undefined;
    let removeCharacter: ReturnType<typeof installBrowserCharacter>['remove'] | undefined;
    let onSourceGenerationStop: (() => void) | undefined;
    let onSourceAbortControllerChanged: ((signal: AbortSignal | null) => void) | undefined;
    let regenerateSourceGroup: ((signal?: AbortSignal) => Promise<string | undefined>) | undefined;
    let askSourceCharacter: ReturnType<typeof installBrowserGeneration>['askSourceCharacter'] | undefined;
    let sendQuickReply: ((signal: AbortSignal) => Promise<void>) | undefined;
    let sourceStreamSignal: AbortSignal | undefined;
    const sourceReasoningEvents = Object.create(eventSource);
    sourceReasoningEvents.emit = (event: string, ...args: unknown[]) => {
        const signal = event === events.STREAM_REASONING_DONE ? sourceStreamSignal : undefined;
        if (!signal) return eventSource.emit(event, ...args);
        return new Promise((resolve, reject) => {
            const abort = () => reject(Error('Source reasoning stream callback was cancelled.'));
            if (signal.aborted) { abort(); return; }
            signal.addEventListener('abort', abort, { once: true });
            Promise.resolve().then(() => {
                if (signal.aborted) throw Error('Source reasoning stream callback was cancelled.');
                return eventSource.emit(event, ...args);
            }).then(value => {
                if (signal.aborted) abort(); else resolve(value);
            }, reject).finally(() => signal.removeEventListener('abort', abort));
        });
    };
    // Source util/stream-fadein.js: segment non-code text, then morph the owned
    // element so unchanged streamed words retain their existing DOM identity.
    const applyReasoningStreamFadeIn = (element: HTMLElement, html: string) => {
        if (element.ownerDocument !== w.document || typeof w.morphdom !== 'function') return unsupported('source stream fade-in (owning browser DOM and morphdom are not bound)');
        const target = element.cloneNode(false) as HTMLElement;
        target.innerHTML = html;
        if (typeof w.Intl?.Segmenter === 'function') {
            const segmenter = new w.Intl.Segmenter('en-US', { granularity: 'word' });
            const walker = w.document.createTreeWalker(target, w.NodeFilter.SHOW_TEXT);
            const nodes: Text[] = [];
            while (walker.nextNode()) {
                const node = walker.currentNode as Text;
                if (!node.parentElement?.closest('pre, code') && !/^\s*$/.test(node.data)) nodes.push(node);
            }
            for (const node of nodes) {
                const fragment = w.document.createDocumentFragment();
                for (const segment of segmenter.segment(node.data)) {
                    const span = w.document.createElement('span');
                    span.innerText = segment.segment;
                    span.className = 'text_segment';
                    fragment.appendChild(span);
                }
                node.replaceWith(fragment);
            }
        }
        w.morphdom(element, target);
    };
    type ChangeDataBank = (action: string, target: string, row: { name: string; url: string }, command?: EventTarget & { signal: { aborted: boolean } }) => Promise<void>;
    let changeDataBank: ChangeDataBank | undefined;
    let retireLoaders: (() => void) | undefined;
    const modules: Record<string, Record<string, any>> = {
        ...compatibility(w, { unsupported, eventSource: sourceReasoningEvents, events, publish, popup, utils, i18n, clean,
            browserDataEnabled: payload.browserContext === true && payload.dataEnabled === true,
            getExtensionCatalog: payload.startupModules.includes('/scripts/extensions.js') ? () => {
                if (!extensionCatalog?.enabled || !managedSlash?.isActive()) return unsupported('Extension queries require a live, approved browser catalog.');
                return extensionCatalog;
            } : undefined,
            galleryRequest: payload.browserContext && payload.dataEnabled && payload.filesEnabled ? async (operation: 'gallery.list' | 'media.read', args: object) => {
                if (!managedSlash?.isActive()) return unsupported('Gallery requires an active approved browser');
                const result = await request('resource', { operation, args });
                if (!managedSlash.isActive()) return unsupported('Gallery was retired');
                return result;
            } : undefined,
            isLoaderActive: () => managedSlash?.isActive() === true,
            renderPromptManager: (refresh: boolean) => modules['/scripts/openai.js'].promptManager.render(refresh),
            bindLoaderRetirement: (retire: () => void) => { retireLoaders = retire; },
            evaluateMacros: (content: unknown, env: unknown, postProcessFn?: unknown) => {
                if (!browserData || !macros || !managedSlash?.isActive()) return unsupported('SillyTavern.macros.evaluateMacros requires active browser data approval');
                return macros.evaluateMacros(content, env, postProcessFn);
            },
            getAuthorNoteSettings: () => {
                if (!browserData || !macros || !managedSlash?.isActive()) return unsupported('Author\'s Note requires active browser data approval');
                return macros.getAuthorNoteSettings();
            },
            getDataBank: (write = false) => {
                if (!browserData || !managedSlash?.isActive() || write && !payload.filesEnabled) return unsupported('Data Bank commands require active browser data access and files approval for writes');
                return modules['/scripts/chats.js'];
            },
            changeDataBank: (...args: Parameters<ChangeDataBank>) => changeDataBank ? changeDataBank(...args) : unsupported('Data Bank attachment changes are not bound'),
            functionTools,
            getToolManager: () => context.ToolManager ?? unsupported('ToolManager (function tool registry is not bound)'),
            setToolSlashCommandsInstaller: (installer: () => void) => { installToolSlashCommands = installer; },
            assertFunctionTools: () => {
                assertDirectToolsActive();
                if (!browserData || managedSlash?.isActive() !== true || !functionTools) return unsupported('function tool commands (approved managed browser invocation is not active)');
            },
            get tags() { return modules['/scripts/tags.js']; },
            isSlashClosure: (value: unknown) => managedSlash?.isClosure(value) ?? false,
            createSlashScope: (parent?: unknown) => managedSlash ? managedSlash.createScope(parent) : unsupported('SlashCommandScope (source browser Slash scope factory is not bound)'),
            bindSlashAvatar: (prepare: typeof prepareSlashAvatar) => { prepareSlashAvatar = prepare; },
            avatarFilePickerEnabled: payload.filesEnabled === true,
            getAvatarResizeDisabled: () => macros ? macros.getCharacterCardFieldSetting('never_resize_avatars') : unsupported('Avatar resize settings are unavailable'),
            async previewSlashAvatar(avatar: string) {
                if (!browserData || !managedSlash?.isActive()) return unsupported('Avatar preview requires active browser data approval');
                const result = await request('resource', { operation: 'characters.source-avatar', args: { avatar } });
                if (!managedSlash.isActive() || result?.fresh !== true || typeof result.image !== 'string' || !result.image.startsWith('data:image/png;base64,')) throw Error('No fresh avatar preview.');
                return result.image;
            },
            async createSlashCharacter(prepare: () => Promise<Record<string, string>>, select: boolean) {
                if (!browserData || !createCard || !managedSlash?.isActive()) return unsupported('/char-create requires approved account data and active Slash execution');
                const receipt = await createCard(prepare, select);
                for (const warning of receipt.warnings) w.toastr.warning(warning, undefined, { escapeHtml: true });
                return receipt.avatar;
            },
            async updateSlashCharacter(index: number, previous: { avatar: string; name: string }, prepare: () => Promise<Record<string, string> | null>, signal: AbortSignal) {
                if (!browserData || !updateCard || !replaceEditedCard || !managedSlash?.isActive()) return unsupported('/char-update requires approved account data and active Slash execution');
                const active = () => {
                    if (signal.aborted || !managedSlash?.isActive() || modules['/script.js'].characters[index] !== previous) throw Error('Character edit cancelled or target changed. Inspect saved state; do not replay it.');
                };
                const row = await updateCard(previous.avatar, previous.name, prepare, active);
                active();
                if (!row) return previous.avatar;
                const character = replaceEditedCard(index, previous, row);
                await eventSource.emit(events.CHARACTER_EDITED, { detail: { id: String(index), character } });
                return previous.avatar;
            },
            async duplicateCharacter(avatar: string, select: boolean) {
                if (!browserData || !duplicateCharacter || !managedSlash?.isActive()) return unsupported('/char-duplicate requires approved account data and active Slash execution');
                const receipt = await duplicateCharacter(avatar, select);
                const next = receipt.newAvatar;
                await eventSource.emit(events.CHARACTER_DUPLICATED, receipt);
                return next;
            },
            async deleteCharacter(index: number, character: { name: string; avatar: string }, deleteChats: boolean, confirm: () => Promise<boolean>, signal: AbortSignal) {
                if (!browserData || !removeCharacter || !managedSlash?.isActive()) return unsupported('/char-delete requires approved account data and active Slash execution');
                const active = () => {
                    if (signal.aborted || !managedSlash?.isActive()) throw Error('/char-delete was cancelled. Inspect saved state; do not replay it.');
                };
                const chats = await removeCharacter(character.avatar, character.name, deleteChats, async () => {
                    active();
                    const accepted = await confirm();
                    active();
                    return accepted;
                });
                if (!chats) return 'false';
                active();
                for (const name of chats) {
                    await eventSource.emit(events.CHAT_DELETED, name);
                    active();
                }
                await eventSource.emit(events.CHARACTER_DELETED, { id: index, character });
                return 'true';
            },
            findCharacter: (name: string, options?: { tags?: string[]; preferCurrent: boolean; quiet: boolean }) => {
                if (payload.browserContext !== true || payload.dataEnabled !== true) return unsupported('source character lookup (approved browser data is not bound)');
                return modules['/script.js'].findCharacterSync(name, options);
            },
            openSourceChat: (target: { index: number } | { groupId: string }, chatId?: string, signal?: AbortSignal) => {
                if (!browserData || managedSlash?.isActive() !== true) return unsupported('source navigation (approved browser owner is not active)');
                return modules['/script.js'].openSourceChat(target, chatId, signal);
            },
            sourceChat: {
                getFirstDisplayedMessageId: () => modules['/script.js'].getFirstDisplayedMessageId(),
                showMoreMessages: (count: number) => modules['/script.js'].showMoreMessages(count),
            },
            sourceGeneration: {
                assertActive: () => {
                    if (!browserData || managedSlash?.isActive() !== true) return unsupported('source generation (approved browser owner is not active)');
                },
                assertAsk() {
                    if (!browserData || !payload.browserSendEnabled || !payload.browserGenerationEnabled || !payload.liveChatEnabled || !askSourceCharacter || managedSlash?.isActive() !== true) {
                        return unsupported('/ask requires active data, generation, send and live-chat approval');
                    }
                },
                async ask(index: number, avatar: string, signal: AbortSignal) {
                    if (!askSourceCharacter || signal.aborted) throw Error('Source /ask is unavailable or cancelled.');
                    const restore = modules['/script.js'].beginAskSpeaker(index, avatar);
                    try {
                        eventSource.on(events.MESSAGE_RECEIVED, restore);
                        return await askSourceCharacter(avatar, signal);
                    } finally {
                        eventSource.removeListener(events.MESSAGE_RECEIVED, restore);
                        restore();
                    }
                },
                isGenerating: () => modules['/script.js'].isGenerating(),
                generate: (type: string, options: Record<string, unknown>) => modules['/script.js'].Generate(type, options),
                regenerateGroup: (signal?: AbortSignal) => regenerateSourceGroup ? regenerateSourceGroup(signal) : unsupported('regenerateGroup (approved browser source generation is not bound)'),
                stopGeneration: () => modules['/script.js'].stopGeneration(),
                generateQuietPrompt: (params: unknown, signal?: AbortSignal) => modules['/script.js'].generateQuietPrompt(params, signal),
                generateRaw: (params: unknown) => modules['/script.js'].generateRaw(params),
                deactivateSendButtons: () => modules['/script.js'].deactivateSendButtons(),
                activateSendButtons: () => modules['/script.js'].activateSendButtons(),
                addEphemeralStoppingString: (value: string) => modules['/scripts/power-user.js'].addEphemeralStoppingString(value),
                flushEphemeralStoppingStrings: () => modules['/scripts/power-user.js'].flushEphemeralStoppingStrings(),
                findCharacter: async (name: string) => {
                    if (payload.browserContext !== true || payload.dataEnabled !== true) return unsupported('source character lookup (approved browser data is not bound)');
                    return modules['/script.js'].findCharacter(name);
                },
            },
            mutateGroupMember: (action: 'enable' | 'disable' | 'up' | 'down' | 'add' | 'remove', member: string) => payload.browserContext === true && payload.dataEnabled === true && managedSlash
                ? managedSlash.mutateGroupMember(action, member) : unsupported('group member mutation (approved managed browser context is not bound)'),
            mutateTag: (action: 'add' | 'remove', name: string | undefined, tagName: string) => payload.browserContext === true && payload.dataEnabled === true && managedSlash
                ? managedSlash.mutateTag(action, name, tagName) : unsupported('tag mutation (approved managed browser context is not bound)'),
            previewTagImport: (name?: string, mode?: string) => payload.browserContext === true && payload.dataEnabled === true && managedSlash
                ? managedSlash.previewTagImport(name, mode) : unsupported('tag import (approved managed browser context is not bound)'),
            importTags: (name: string | undefined, mode: string | undefined, revision: string, decision: Parameters<BrowserSlashFacade['importTags']>[3]) => payload.browserContext === true && payload.dataEnabled === true && managedSlash
                ? managedSlash.importTags(name, mode, revision, decision) : unsupported('tag import (approved managed browser context is not bound)'),
            isTagImportActive: () => managedSlash?.isActive() === true,
            peekGroupMember: (member: string) => {
                if (payload.browserContext !== true || payload.dataEnabled !== true || !managedSlash) return unsupported('/member-peek (approved managed browser definition view is not bound)');
                return modules['/script.js'].peekGroupMember(member, async () => {
                    // In a strict quoted source value pipes are already literal;
                    // only quote-adjacent backslash runs and macro braces escape.
                    const quoted = member.replace(/(\\*)"/g, '$1$1\\"').replace(/\\+$/g, '$&$&').replace(/[{}]/g, '\\$&');
                    const result = await managedSlash!.executeSlashCommandsWithOptions(`/member-get field=avatar "${quoted}"`, { parserFlags: { 1: true } });
                    return (result as { pipe?: unknown } | null)?.pipe;
                });
            },
            mutateReasoning: (input: BrowserReasoningMutationInput, onSaved?: (revision: string) => void, signal?: AbortSignal) => payload.browserContext === true && payload.dataEnabled === true && managedSlash
                ? managedSlash.mutateReasoning(input, onSaved, signal) : unsupported('reasoning mutation (approved managed browser context is not bound)'),
            prepareSlashReasoning: (index: number, value: string, collapse?: boolean) => modules['/script.js'].prepareSlashReasoning(index, value, collapse),
            editMessageSender: (index: number, field: 'name' | 'role', value: string, signal?: AbortSignal) => {
                if (!payload.browserContext || !payload.dataEnabled || !managedSlash) return unsupported('message sender (approved managed browser context is not bound)');
                const onSaved = payload.liveChatEnabled ? modules['/script.js'].prepareSlashSender(index, signal) : undefined;
                return managedSlash.editMessageSender(index, field, value, onSaved, signal);
            },
            hideChatMessageRange: (start: number, end: number, unhide: boolean, name: string, signal?: AbortSignal) => modules['/script.js'].hideChatMessageRange(start, end, unhide, name, signal),
            mutateTokenizer: (name: string, abortController?: unknown) => payload.browserContext === true && payload.dataEnabled === true && managedSlash
                ? managedSlash.mutateTokenizer(name, abortController) : unsupported('tokenizer selection (approved managed browser context is not bound)'),
            isTokenizerActive: () => payload.browserContext === true && payload.dataEnabled === true && managedSlash?.isActive() === true,
            liveChatEnabled: payload.browserContext === true && payload.dataEnabled === true && payload.liveChatEnabled === true,
            sendSystemMessage: (text: string, signal: AbortSignal, topic?: string) => payload.browserContext === true && payload.dataEnabled === true && managedSlash
                ? managedSlash.sendSystemMessage(text, signal, topic) : unsupported('system message publication (approved managed browser context is not bound)'),
            getSlashRegexedString: (text: string) => {
                const engine = modules['/scripts/extensions/regex/engine.js'];
                return engine.getRegexedString(text, engine.regex_placement.SLASH_COMMAND);
            },
            sendNarratorMessage: (text: string, options: { name?: string; at?: string; compact?: string }, signal: AbortSignal) => payload.browserContext === true && payload.dataEnabled === true && managedSlash
                ? managedSlash.sendNarratorMessage(text, options, signal) : unsupported('narrator message publication (approved managed browser context is not bound)'),
            sendCommentMessage: (text: string, options: { at?: string; compact?: string }, signal: AbortSignal) => payload.browserContext === true && payload.dataEnabled === true && managedSlash
                ? managedSlash.sendCommentMessage(text, options, signal) : unsupported('comment message publication (approved managed browser context is not bound)'),
            sendManualMessage: (role: 'user' | 'assistant', text: string, options: Parameters<BrowserSlashFacade['sendManualMessage']>[2], signal: AbortSignal) => payload.browserContext === true && payload.dataEnabled === true && managedSlash
                ? managedSlash.sendManualMessage(role, text, options, signal) : unsupported('manual message publication (approved managed browser context is not bound)'),
            async forceSave(signal: AbortSignal) {
                const script = modules['/script.js'];
                const assertOwner = () => {
                    if (signal.aborted || !browserData || !managedSlash?.isActive() || personaSettingsHeld) throw Error('/forcesave requires an active browser data owner with idle Persona settings.');
                };
                assertOwner();
                await save();
                assertOwner();
                if (script.getCurrentChatId() || script.isTemporaryChat?.()) {
                    modules['/scripts/extensions.js'].cancelDebouncedMetadataSave();
                    await script.saveChatConditional();
                    assertOwner();
                }
            },
            reloadSlashChat: (signal: AbortSignal) => payload.browserContext === true && payload.dataEnabled === true && managedSlash
                ? modules['/script.js'].reloadSlashChat(signal) : unsupported('chat reload (approved managed browser context is not bound)'),
            setChatDisplay: (mode: number, signal: AbortSignal) => managedSlash?.isActive() && display
                ? display.setChatDisplay(mode, signal) : unsupported('chat display mutation (approved managed browser context is not bound)'),
            getChatDisplaySetting: payload.browserContext === true && payload.dataEnabled === true ? () => display
                ? display.getChatDisplaySetting() : unsupported('chat display setting (approved browser context is not bound)') : undefined,
            rerollPick: (input: string, signal: AbortSignal) => payload.browserContext === true && payload.dataEnabled === true && managedSlash
                ? managedSlash.rerollPick(input, signal) : unsupported('pick seed update (approved managed browser context is not bound)'),
            setNarratorName: (name: string, signal: AbortSignal) => payload.browserContext === true && payload.dataEnabled === true && managedSlash
                ? managedSlash.setNarratorName(name, signal) : unsupported('narrator-name update (approved managed browser context is not bound)'),
            getSendOnEnter: () => macros ? macros.getSendOnEnterSetting() : unsupported('send_on_enter (browser settings are not bound)'),
            getTokenizerModel: () => macros ? macros.getTokenizerModel() : unsupported('getTokenizerModel (approved browser snapshot is not bound)'),
            getMessageTokenCountEnabled: () => macros ? macros.getMessageTokenCountEnabled() : unsupported('message_token_count_enabled (browser settings are not bound)'),
            getTimestampModelIconEnabled: () => macros ? macros.getTimestampModelIconEnabled() : unsupported('timestamp_model_icon (browser settings are not bound)'),
            getChatScrollSetting: (name: 'auto_scroll_chat_to_bottom' | 'waifuMode') => macros ? macros.getChatScrollSetting(name) : unsupported(`${name} (browser settings are not bound)`),
            getMediaDisplaySetting: () => macros ? macros.getMediaDisplaySetting() : unsupported('media_display (browser settings are not bound)'),
            getMessageEditSettings: payload.browserContext === true && payload.dataEnabled === true ? () => macros ? macros.getMessageEditSettings() : unsupported('message editor settings (browser snapshots are not bound)') : undefined,
            getAvatarSetting: payload.browserContext === true && payload.dataEnabled === true && (avatarZoom || quickReplyButtonUi) ? (name: 'movingUI' | 'movingUIState' | 'zoomed_avatar_magnification') => readAvatarSettings()[name] : undefined,
            saveAvatarGeometry: payload.browserContext === true && payload.dataEnabled === true && (avatarZoom || quickReplyButtonUi) ? saveAvatarGeometry : undefined,
            isQuickReplyUiActive: () => payload.browserContext === true && payload.dataEnabled === true && managedSlash?.isActive() === true,
            isMobile: () => modules['/scripts/RossAscends-mods.js'].isMobile(),
            readVariables: (scope: 'chat' | 'global') => macros ? macros.getVariables(scope) : unsupported('Slash variables (browser snapshots are not bound)'),
            executePersonaLock: async (type: string, state: 'on' | 'off' | 'toggle') => {
                if (!browserData || !managedSlash?.isActive()) return unsupported('Persona lock requires an approved browser data owner.');
                const result = await managedSlash.executeSlashCommandsWithOptions('/persona-lock type=' + type + ' ' + state, { handleExecutionErrors: false, handleParserErrors: false }) as { pipe?: string };
                if (result?.pipe !== 'true' && result?.pipe !== 'false') throw Error('Missing Persona lock result. Inspect the saved state before continuing.');
                return result.pipe === 'true';
            },
            updateChatMetadata: (metadata: Record<string, unknown>) => modules['/script.js'].updateChatMetadata(metadata),
            personaAutoEnabled: payload.browserContext === true && payload.dataEnabled === true && payload.personaAutoEnabled === true,
            flushPersonaWrites: save,
            holdPersonaSettings,
            flushPersonaMacros: () => macros?.flush(), refreshPersonaMacros: () => macros?.refresh(),
            stagePersonaGreeting: (event: string, index: number, message?: unknown) => modules['/script.js'].stagePersonaGreeting(event, index, message),
            publishPersonaTranscript: (value: unknown, redraw: boolean, lifecycle?: 'character' | 'group') => modules['/script.js'].publishPersonaTranscript(value, redraw, lifecycle),
            buildAvatarList: (...args: any[]) => modules['/script.js'].buildAvatarList(...args),
            favsToHotswap: () => {
                if (!browserData || !managedSlash?.isActive() || typeof modules['/script.js'].favsToHotswap !== 'function') return unsupported('favsToHotswap (approved character navigation is not active)');
                return modules['/script.js'].favsToHotswap();
            },
            baseChatReplace: (...args: any[]) => modules['/script.js'].baseChatReplace(...args),
            getGroupCharacterCardsLazy: (group: Record<string, unknown>, characterId: unknown) => macros ? macros.getGroupCharacterCardsLazy(group, characterId) : unsupported('group cards (browser macro snapshots are not bound)'),
            sourceGroups: payload.browserContext === true && payload.dataEnabled === true,
            isSourceGroupActive: () => managedSlash?.isActive() === true,
            getGroupGenerating: () => modules['/script.js'].getGroupGenerationState(),
            getGroupAvatar: (group: unknown) => {
                if (!browserData || typeof modules['/script.js'].getGroupAvatar !== 'function') return unsupported('getGroupAvatar (approved browser catalog is not bound)');
                return modules['/script.js'].getGroupAvatar(group);
            },
            getGroupBlock: (group: unknown) => {
                if (!browserData || typeof modules['/script.js'].getGroupBlock !== 'function') return unsupported('getGroupBlock (approved browser catalog is not bound)');
                return modules['/script.js'].getGroupBlock(group);
            },
            getChatCompletionModel: () => modules['/scripts/openai.js'].getChatCompletionModel(),
            getReasoningRegexedString: (value: string) => {
                const engine = modules['/scripts/extensions/regex/engine.js'];
                return engine.getRegexedString(value, engine.regex_placement.REASONING);
            },
            formatReasoningMessage: (text: string, messageId: number) => modules['/script.js'].messageFormatting(text, '', false, false, messageId, {}, true),
            applyReasoningStreamFadeIn,
            sourcePersonas: payload.browserContext === true && payload.dataEnabled === true, getContext: () => proxy, getChatSnapshot: () => {
                const snapshot = modules['/script.js'].getChatSnapshot();
                return snapshot.bound ? snapshot : undefined;
            }, extensionName: bundle.name, thirdParty: bundle.extensionId.includes('/'), request: (operation: string, args: object) => request('resource', { operation, args }) }),
        ...openai(w, { unsupported, popup, t: i18n.t, renderTemplateAsync: (...args: any[]) => modules['/scripts/templates.js'].renderTemplateAsync(...args), isDataURL: utils.isDataURL, getBase64Async: utils.getBase64Async, getImageSizeFromDataURL: utils.getImageSizeFromDataURL, getVideoDurationFromDataURL: utils.getVideoDurationFromDataURL, getAudioDurationFromDataURL: utils.getAudioDurationFromDataURL, createThumbnail: utils.createThumbnail, countText: (text: string) => modules['/scripts/tokenizers.js'].getTokenCount(text),
            getPromptContext: () => {
                if (payload.browserContext !== true || payload.dataEnabled !== true || !macros) return unsupported('promptManager.getPromptCollection (approved browser macro context is not bound)');
                return modules['/script.js'].getPromptManagerContext();
            },
            getPromptClasses: () => modules['/scripts/PromptManager.js'], substituteParams: (...args: any[]) => modules['/script.js'].substituteParams(...args),
            diagnostic,
            presetSettingControls: payload.presetSettingControls,
            promptDisplay: payload.browserContext && payload.dataEnabled ? () => {
                const script = modules['/script.js'];
                return { active: managedSlash?.isActive() === true, main_api: script.main_api,
                    busy: script.is_send_press || script.getGroupGenerationState(), canPreview: payload.browserGenerationEnabled === true,
                    preview: () => script.Generate('normal', {}, true) };
            } : undefined,
            request: (operation: string, args: object) => request('resource', { operation, args }) }),
        ...presets(w, { unsupported, settingKeys: payload.presetSettingKeys, request: (operation: string, args: object) => request('resource', { operation, args }),
            popup, isPresetActive: () => managedPresets?.isActive() === true,
            selectPreset: payload.browserContext === true && payload.dataEnabled === true ? (name: string) => {
                if (!managedPresets) return unsupported('PresetManager.selectPreset (browser lifecycle is not bound)');
                return managedPresets.loadPreset(name);
            } : undefined,
            selectTemplate: payload.browserContext === true && payload.dataEnabled === true ? (...args: Parameters<BrowserPresetFacade['selectTemplate']>) => {
                if (!managedPresets) return unsupported('PresetManager.selectPreset (browser template lifecycle is not bound)');
                return managedPresets.selectTemplate(...args);
            } : undefined,
            deleteSourcePreset: payload.browserContext === true && payload.dataEnabled === true ? (...args: Parameters<BrowserPresetFacade['deleteSourcePreset']>) => {
                if (!managedPresets) return unsupported('PresetManager.deletePreset (browser lifecycle is not bound)');
                return managedPresets.deleteSourcePreset(...args);
            } : undefined,
            renameSourcePreset: payload.browserContext === true && payload.dataEnabled === true ? (...args: Parameters<BrowserPresetFacade['renameSourcePreset']>) => {
                if (!managedPresets) return unsupported('PresetManager.renamePreset (browser lifecycle is not bound)');
                return managedPresets.renameSourcePreset(...args);
            } : undefined,
            updateSourcePresetList: payload.browserContext === true && payload.dataEnabled === true ? (...args: Parameters<BrowserPresetFacade['updateSourcePresetList']>) => {
                if (!managedPresets) return unsupported('PresetManager.updateList (browser lifecycle is not bound)');
                return managedPresets.updateSourcePresetList(...args);
            } : undefined,
            writePresetExtension: payload.browserContext === true && payload.dataEnabled === true ? (...args: Parameters<BrowserPresetFacade['writePresetExtension']>) => {
                if (!managedPresets) return unsupported('PresetManager.writePresetExtensionField (browser lifecycle is not bound)');
                return managedPresets.writePresetExtension(...args);
            } : undefined,
            saveSourcePreset: payload.browserContext === true && payload.dataEnabled === true ? (...args: Parameters<BrowserPresetFacade['saveSourcePreset']>) => {
                if (!managedPresets) return unsupported('PresetManager.savePreset (browser lifecycle is not bound)');
                return managedPresets.saveSourcePreset(...args);
            } : undefined }),
        ...regex(w, { unsupported, regexFromString: utils.regexFromString, browserContext: payload.browserContext === true && payload.dataEnabled === true, getContext: () => proxy, hasNativeChat: () => modules['/script.js'].getChatSnapshot().bound,
            extensionSettings, diagnostic, uuidv4: utils.uuidv4,
            getPresetManager: () => modules['/scripts/preset-manager.js'].getPresetManager(),
            substituteParams: (...args: any[]) => modules['/script.js'].substituteParams(...args), substituteParamsExtended: (...args: any[]) => modules['/script.js'].substituteParamsExtended(...args),
            request: (operation: string, args: object) => request('resource', { operation, args }) }),
        '/scripts/st-context.js': { getContext: () => proxy, getContextAsync: async () => proxy, default: () => proxy },
        '/scripts/extensions.js': {
            getContext: () => proxy, extension_settings: extensionSettings,
            get extensionNames() { if (!extensionCatalog) return unsupported('extensionNames (catalog snapshot is not loaded)'); return [...extensionCatalog.names]; },
            get extensionTypes() { if (!extensionCatalog) return unsupported('extensionTypes (catalog snapshot is not loaded)'); return { ...extensionCatalog.types }; },
            renderExtensionTemplate: render, renderExtensionTemplateAsync: context.renderExtensionTemplateAsync,
            writeExtensionField: context.writeExtensionField, writeExtensionFieldBulk: context.writeExtensionFieldBulk,
            saveMetadataDebounced: context.saveMetadataDebounced,
            // Retain the earlier host aliases for installed settings extensions.
            saveSettingsDebounced: saveDebounced, saveSettings: save,
        },
        '/script.js': {
            eventSource, event_types: events, saveSettingsDebounced: saveDebounced, saveSettings: save,
            getRequestHeaders: blocked('getRequestHeaders'), Generate: blocked('Generate'),
            generate: blocked('generate'), generateQuietPrompt: blocked('generateQuietPrompt'),
            generateRaw: blocked('generateRaw'), generateRawData: blocked('generateRawData'),
        },
        '/lib.js': { DOMPurify: w.DOMPurify, Readability: w.Readability, isProbablyReaderable: w.isProbablyReaderable, Handlebars: w.Handlebars, lodash: w._, Fuse: w.Fuse, moment: w.moment, Bowser: w.bowser, morphdom: w.morphdom, hljs: w.hljs,
            default: { DOMPurify: w.DOMPurify, Readability: w.Readability, isProbablyReaderable: w.isProbablyReaderable, Handlebars: w.Handlebars, lodash: w._, Fuse: w.Fuse, moment: w.moment, Bowser: w.bowser, morphdom: w.morphdom, hljs: w.hljs } },
        '/lib/eventemitter.js': { EventEmitter: runtime.EventEmitter },
        '/scripts/events.js': { eventSource, event_types: events },
        '/scripts/event-types.js': { event_types: events },
        '/scripts/utils.js': utils,
        '/scripts/popup.js': popup,
        '/scripts/chats.js': {
            ATTACHMENT_SOURCE: Object.freeze({ GLOBAL: 'global', CHARACTER: 'character', CHAT: 'chat' }),
            registerFileConverter: blocked('registerFileConverter (approved browser file access is not bound)'),
            uploadFileAttachmentToServer: blocked('uploadFileAttachmentToServer (approved browser file access is not bound)'),
            deleteAttachment: blocked('deleteAttachment (approved browser file access is not bound)'),
            getFileAttachment: blocked('getFileAttachment (approved browser data access is not bound)'),
            appendFileContent: blocked('appendFileContent (approved browser data access is not bound)'),
            hasPendingFileAttachment: blocked('hasPendingFileAttachment (approved browser data access is not bound)'),
            populateFileAttachment: blocked('populateFileAttachment (approved browser file access is not bound)'),
            getDataBankAttachments: blocked('getDataBankAttachments (approved browser data access is not bound)'),
            getDataBankAttachmentsForSource: blocked('getDataBankAttachmentsForSource (approved browser data access is not bound)'),
            uploadFileAttachment: blocked('uploadFileAttachment (approved browser file access is not bound)'),
            deleteFileFromServer: blocked('deleteFileFromServer (approved browser file access is not bound)'),
            deleteMediaFromServer: blocked('deleteMediaFromServer (approved browser file access is not bound)'),
            hideChatMessageRange: blocked('hideChatMessageRange (approved browser data access is not bound)'),
            hideChatMessage: blocked('hideChatMessage (approved browser data access is not bound)'),
            unhideChatMessage: blocked('unhideChatMessage (approved browser data access is not bound)'),
            encodeStyleTags: blocked('encodeStyleTags (approved browser data access is not bound)'),
            formatCreatorNotes: blocked('formatCreatorNotes (approved browser data access is not bound)'),
            decodeStyleTags: blocked('decodeStyleTags (approved browser data access is not bound)'),
            getCurrentEntityId: blocked('getCurrentEntityId (approved browser data access is not bound)'),
            isExternalMediaAllowed: blocked('isExternalMediaAllowed (approved browser data access is not bound)'),
        },
        '/scripts/i18n.js': i18n,
        '/scripts/templates.js': {
            renderTemplate: (name: string, data: object, sanitize = true, localize = true, fullPath = false) => {
                if (!fullPath && name === 'quotaError') {
                    const html = '<h3><span data-i18n="Encountered an error while processing your request.">Encountered an error while processing your request.</span><br>\n    <span data-i18n="Check you have credits available on your">Check you have credits available on your</span>\n    <a href="https://platform.openai.com/account/usage" target="_blank" data-i18n="OpenAI account quora_error">OpenAI account</a><span data-i18n="dot quota_error">.</span><br>\n    <span data-i18n="If you have sufficient credits, please try again later.">If you have sufficient credits, please try again later.</span></h3>\n';
                    const rendered = sanitize ? clean(html) : html;
                    return localize ? i18n.applyLocale(rendered) : rendered;
                }
                if (!fullPath) return unsupported(`host template: ${name}`);
                const url = new URL(name, bundle.base);
                if (!url.href.startsWith(bundle.base)) return unsupported(`cross-extension template: ${name}`);
                return render(bundle.name, decodeURIComponent(url.href.slice(bundle.base.length)), data, sanitize, localize);
            },
            renderTemplateAsync: async (...args: any[]) => modules['/scripts/templates.js'].renderTemplate(...args),
        },
    };
    const browserData = payload.browserContext === true && payload.dataEnabled === true;
    sourceHistory = browserHistory?.(w, { dataEnabled: browserData, request: (operation, args) => request('resource', { operation, args }) });
    sourceFiles = browserFiles?.(w, { dataEnabled: browserData, writeEnabled: browserData && payload.filesEnabled === true,
        request: (operation, args) => request('resource', { operation, args }), emitFileDeleted: url => eventSource.emit(events.FILE_ATTACHMENT_DELETED, url),
        emitMediaDeleted: async url => {
            const active = mediaDeletionCurrent?.url === url ? mediaDeletionCurrent : undefined;
            if (active && !active.isCurrent()) return false;
            await eventSource.emit(events.MEDIA_ATTACHMENT_DELETED, url);
            return active ? active.isCurrent() : true;
        } });
    if (browserData && sourceFiles) {
        modules['/script.js'].getRequestHeaders = sourceFiles.getRequestHeaders;
        context.getRequestHeaders = sourceFiles.getRequestHeaders;
        modules['/scripts/chats.js'].uploadFileAttachment = sourceFiles.uploadFileAttachment;
        Object.assign(utils, { saveBase64AsFile: sourceFiles.saveBase64AsFile });
        modules['/scripts/chats.js'].deleteFileFromServer = sourceFiles.deleteFileFromServer;
        modules['/scripts/chats.js'].deleteMediaFromServer = sourceFiles.deleteMediaFromServer;
    }
    const macros = browserData && browserMacros ? browserMacros(w, { unsupported, diagnostic, locale: payload.locale, getContext: () => proxy, getPersonaDescription: () => modules['/scripts/power-user.js'].power_user.persona_description,
        getIsMobile: () => modules['/scripts/RossAscends-mods.js'].isMobile(),
        request: (operation: string, args: object) => request('resource', { operation, args }) }) : undefined;
    // Preserve accessor descriptors: spreading the script adapter would eagerly
    // read native state before its dependencies have initialized.
    const cleanup = cleanupRuntime(w, {
        unsupported, getContext: () => proxy, reasoning: modules['/scripts/reasoning.js'], regex: modules['/scripts/extensions/regex/engine.js'], browserMacros: macros,
        hasNativeChat: () => modules['/script.js'].getChatSnapshot().bound,
        request: (operation: string, args: object) => request('resource', { operation, args }),
    });
    Object.assign(modules['/scripts/power-user.js'], {
        collapseNewlines: cleanup.collapseNewlines, fixMarkdown: cleanup.fixMarkdown,
        getCustomStoppingStrings: cleanup.getCustomStoppingStrings,
        addEphemeralStoppingString: cleanup.addEphemeralStoppingString,
        flushEphemeralStoppingStrings: () => { if (!macros) return unsupported('flushEphemeralStoppingStrings (browser generation stopping state is not bound)'); cleanup.flushEphemeralStoppingStrings(); },
    });
    Object.assign(utils, { trimToEndSentence: cleanup.trimToEndSentence });
    if (macros) {
        Object.assign(modules['/scripts/macros.js'], { evaluateMacros: macros.evaluateMacros, MacrosParser: macros.MacrosParser });
        const variables = Object.freeze(Object.defineProperty({}, 'global', {
            enumerable: true, configurable: false,
            get: () => macros.getVariables('global'),
            set: value => macros.replaceVariables('global', value),
        }));
        Object.defineProperty(extensionSettings, 'variables', { value: variables, enumerable: true });
    }
    const display = browserData && browserDisplay ? browserDisplay(w, { unsupported, cleanup, getContext: () => proxy, regex: modules['/scripts/extensions/regex/engine.js'] as Parameters<typeof installBrowserDisplay>[1]['regex'],
        substituteParams: (...args: any[]) => modules['/script.js'].substituteParams(...args), request: (operation: string, args: object) => request('resource', { operation, args }) }) : undefined;
    if (display) context.messageFormatter = display.MessageFormatter;
    if (display) {
        const { encodeStyleTags, decodeStyleTags, getCurrentEntityId, isExternalMediaAllowed, formatCreatorNotes } = display;
        Object.assign(modules['/scripts/chats.js'], { encodeStyleTags, decodeStyleTags, getCurrentEntityId, isExternalMediaAllowed, formatCreatorNotes });
    }
    type Converter = (file: File) => string | Promise<string>;
    const converters = new Map<string, Converter>();
    const builtins = new Set(['text/html', 'text/markdown', 'application/pdf', 'application/epub+zip',
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'application/vnd.openxmlformats-officedocument.presentationml.presentation',
        'application/vnd.oasis.opendocument.text', 'application/vnd.oasis.opendocument.presentation', 'application/vnd.oasis.opendocument.spreadsheet']);
    const converterDocument = w.document;
    let convertersRetired = false;
    const officeTypes = new Set([
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'application/vnd.openxmlformats-officedocument.presentationml.presentation',
        'application/vnd.oasis.opendocument.text', 'application/vnd.oasis.opendocument.presentation', 'application/vnd.oasis.opendocument.spreadsheet',
    ]);
    const documentUtils = Object.assign(utils, {
        extractTextFromEpub: (file: Blob) => extractEpub ? extractEpub(w, file) : unsupported('extractTextFromEpub (bundled EPUB converter is not bound)'),
        extractTextFromPDF: (file: Blob) => extractPdf ? extractPdf(w, file) : unsupported('extractTextFromPDF (bundled PDF converter is not bound)'),
        extractTextFromOffice: async (file: Blob) => {
            const probe: unknown = await request('resource', { operation: 'office.probe', args: {} });
            if (!probe || typeof probe !== 'object' || !('ok' in probe) || probe.ok !== true) throw Error('Importing Office documents requires a server plugin. Please refer to the documentation for more information.');
            if (!file || typeof file.arrayBuffer !== 'function' || !Number.isSafeInteger(file.size) || file.size < 0 || file.size > 4 * 1024 * 1024) throw Error('Invalid Office document: input exceeds 4 MiB');
            const bytes = new Uint8Array(await file.arrayBuffer());
            if (bytes.length > 4 * 1024 * 1024) throw Error('Invalid Office document: input exceeds 4 MiB');
            let binary = '';
            for (let index = 0; index < bytes.length; index++) binary += String.fromCharCode(bytes[index]);
            const type = typeof file.type === 'string' && file.type ? file.type : 'application/octet-stream';
            const parsed: unknown = await request('resource', { operation: 'office.parse', args: { data: `data:${type};base64,${w.btoa(binary)}` } });
            if (!parsed || typeof parsed !== 'object' || !('ok' in parsed) || parsed.ok !== true || !('text' in parsed) || typeof parsed.text !== 'string') throw Error('Failed to parse the Office document');
            let text = parsed.text.replace(/\r/g, '').replace(/\t/g, ' ').replace(/\u00A0/g, ' ');
            text = text.replace(/\n{4,}/g, '\n\n\n\n');
            text = text.split('\n').map((line: string) => /^\s+$/.test(line) ? '' : line).join('\n');
            return text.replace(/ {2,}/g, ' ').trim();
        },
    });
    const assertConverterOwner = () => {
        if (convertersRetired || w.document !== converterDocument || converterDocument.defaultView !== w || managedSlash && !managedSlash.isActive()) unsupported('file converter (owning browser realm stopped or changed)');
    };
    const findConverter = (type: string) => {
        let builtin: ((file: Blob) => Promise<string>) | undefined;
        if (type === 'application/epub+zip' && extractEpub) builtin = documentUtils.extractTextFromEpub;
        else if (type === 'application/pdf' && extractPdf) builtin = documentUtils.extractTextFromPDF;
        else if (officeTypes.has(type)) builtin = documentUtils.extractTextFromOffice;
        if (builtin) return async (file: File) => {
            assertConverterOwner();
            const text = await builtin(file);
            assertConverterOwner();
            return text;
        };
        if (builtins.has(type)) return;
        for (const [key, convert] of converters) {
            if (key && (key === type || key.endsWith('*') && type.startsWith(key.slice(0, -1)))) return async (file: File) => {
                assertConverterOwner();
                const text = await convert(file);
                assertConverterOwner();
                return text;
            };
        }
    };
    const convertHtml = (text: string) => utils.getReadableText(new w.DOMParser().parseFromString(w.DOMPurify.sanitize(text), 'text/html'));
    const uploadTextAttachments = browserData && payload.filesEnabled === true && uploadAttachments ? (files: FileList, signal: AbortSignal, resetComposer = true) => uploadAttachments(w as SourceTextAttachmentWindow, files, utils.getStringHash, modules['/scripts/chats.js'].uploadFileAttachment, signal, convertHtml, undefined, false, findConverter, resetComposer) : undefined;
    if (uploadTextAttachments) {
        const retire = () => { convertersRetired = true; converters.clear(); };
        w.addEventListener('pagehide', retire, { once: true });
        w.addEventListener('freeze', retire, { once: true });
        modules['/scripts/chats.js'].registerFileConverter = (mimeType: string, converter: Converter) => {
            assertConverterOwner();
            if (typeof mimeType !== 'string' || typeof converter !== 'function') { w.console.error('Invalid converter registration'); return; }
            if (builtins.has(mimeType) || converters.has(mimeType)) { w.console.error('Converter already registered'); return; }
            converters.set(mimeType, converter);
        };
    }
    const uploadMessageAttachments = uploadTextAttachments && uploadAttachments && sourceFiles ? async (files: FileList, subFolder: string, signal: AbortSignal) => {
        const media: SourceMediaAttachment[] = [];
        const uploaded = await uploadAttachments(w as SourceTextAttachmentWindow, files, utils.getStringHash, sourceFiles!.uploadFileAttachment, signal,
            convertHtml, { upload: sourceFiles!.saveBase64AsFile, subFolder, attachments: media }, false, findConverter, false);
        return { files: uploaded, media };
    } : undefined;
    type ComposerUploadResult = { files: SourceTextAttachment[]; media: SourceMediaAttachment[]; finish?(consume: boolean): void };
    type ComposerUpload = (signal: AbortSignal, generation: boolean) => Promise<ComposerUploadResult | undefined>;
    let takeComposerAttachments: ComposerUpload | undefined;
    const generationUploads = new WeakMap<AbortSignal, ComposerUploadResult>();
    const takeGenerationAttachments = async (input: HTMLInputElement, signal: AbortSignal) => {
        const previous = generationUploads.get(signal);
        if (previous) return previous.files;
        const selected = input.files!;
        const result = takeComposerAttachments ? await takeComposerAttachments(signal, true)
            : { files: await uploadTextAttachments!(selected, signal, false), media: [], finish(consume: boolean) {
                if (consume && !signal.aborted && input === w.document.getElementById('file_form_input') && input.files === selected) input.form?.reset();
            } };
        if (result) generationUploads.set(signal, result);
        return result?.files ?? [];
    };
    const finishGenerationAttachments = (signal: AbortSignal, consume: boolean) => {
        const upload = generationUploads.get(signal);
        generationUploads.delete(signal);
        upload?.finish?.(consume);
    };
    Object.defineProperties(modules['/script.js'], Object.getOwnPropertyDescriptors(script(w, {
        utils, unsupported, diagnostic, cleanup, tags: modules['/scripts/tags.js'], browserDataEnabled: browserData, browserMacros: macros, browserDisplay: display, eventSource, events, publish, promptInjectionEnabled: payload.promptInjectionEnabled, getContext: () => proxy,
        bindEditedCard: (replace: typeof replaceEditedCard) => { replaceEditedCard = replace; },
        getIsMobile: () => modules['/scripts/RossAscends-mods.js'].isMobile(),
        getSourceGroups: () => modules['/scripts/group-chats.js'].groups,
        getEntitySortSettings: () => macros ? macros.getEntitySortSettings() : unsupported('Character sorting settings are not bound'),
        downloadsEnabled: payload.browserContext === true && payload.downloadsEnabled === true,
        editRegex: modules['/scripts/extensions/regex/engine.js'],
        getMessageEditSettings: browserData ? () => macros ? macros.getMessageEditSettings() : unsupported('message editor settings (browser snapshots are not bound)') : undefined,
        getMessageTokenCountEnabled: () => macros ? macros.getMessageTokenCountEnabled() : unsupported('message_token_count_enabled (browser settings are not bound)'),
        getTimestampModelIconEnabled: () => macros ? macros.getTimestampModelIconEnabled() : unsupported('timestamp_model_icon (browser settings are not bound)'),
        prepareRawChat: (messages: unknown, metadata: unknown) => managedChat ? managedChat.prepareRawChat(messages, metadata) : unsupported('saveChat (mutable chat state and transcript persistence lifecycle are not bound)'),
        captureToolInvocations: (invocations: unknown) => managedChat ? managedChat.captureToolInvocations(invocations) : unsupported('saveFunctionToolInvocations (approved browser chat access is not bound)'),
        toolInvocationMetadata: () => {
            assertDirectToolsActive();
            if (modules['/scripts/reasoning.js'].getMainApi() !== 'openai') return unsupported('saveFunctionToolInvocations (only Chat Completion source metadata is bound)');
            const openai = modules['/scripts/openai.js'];
            return { api: openai.getToolCallingSettings().chat_completion_source || 'openai', model: openai.getChatCompletionModel() };
        },
        bindMetadataSave: (schedule: () => void, cancel: () => void) => {
            context.saveMetadataDebounced = schedule;
            modules['/scripts/extensions.js'].saveMetadataDebounced = schedule;
            modules['/scripts/extensions.js'].cancelDebouncedMetadataSave = cancel;
        },
        executeSlashCommandsOnChatInput: browserData && browserSlash ? (message: string, options: object) => managedSlash
            ? managedSlash.executeSlashCommandsOnChatInput(message, options) : unsupported('processCommands (approved source chat-input commands are not bound)') : undefined,
        branchChat: browserData && browserSlash ? (index: number) => managedSlash
            ? managedSlash.branchChat(index) : unsupported('branchChat (approved source branch creation is not bound)') : undefined,
        createCheckpoint: browserData && browserSlash ? (index: number, name: string) => managedSlash
            ? managedSlash.createCheckpoint(index, name) : unsupported('createCheckpoint (approved source checkpoint creation is not bound)') : undefined,
        renameChat: browserData && browserSlash ? (oldFileName: string, newName: string) => managedSlash
            ? managedSlash.renameChat(oldFileName, newName) : unsupported('renameChat (approved source chat renaming is not bound)') : undefined,
        clearAvatarZoom: () => avatarPopup?.clear(),
        filesEnabled: payload.filesEnabled === true,
        uploadTextAttachments,
        uploadMessageAttachments,
        setComposerUpload: (take?: ComposerUpload) => { takeComposerAttachments = take; },
        hasFileConverter: (type?: string) => type === undefined ? converters.size > 0 : Boolean(findConverter(type)),
        setDataBankChange: (change: ChangeDataBank) => { changeDataBank = change; },
        uploadDataBankAttachment: uploadTextAttachments && uploadAttachments ? async (file: File, signal: AbortSignal) => {
            const uploaded = await uploadAttachments(w as SourceTextAttachmentWindow, { 0: file, length: 1 } as unknown as FileList, utils.getStringHash, modules['/scripts/chats.js'].uploadFileAttachment, signal,
                convertHtml, undefined, true, findConverter);
            return uploaded[0];
        } : undefined,
        withMediaDeletion,
        unlinkMessageMedia: browserData && payload.filesEnabled === true && payload.liveChatEnabled === true && browserSlash ? (messageId: number, mediaIndex: number, all: boolean, onContinued?: (result: { remaining: number }) => unknown | Promise<unknown>) => managedSlash
            ? managedSlash.unlinkMessageMedia(messageId, mediaIndex, all, onContinued) : unsupported('message media unlink (approved managed browser context is not bound)') : undefined,
        browserHistory: browserData ? sourceHistory : undefined,
        liveChatEnabled: browserData && payload.liveChatEnabled === true,
        browserMedia: browserData && display ? media : undefined, popup, fileAttachments: modules['/scripts/chats.js'],
        dataBank: browserData ? dataBank : undefined,
        navigateMedia: browserData ? (messageId: number, message: Record<string, unknown>, direction: 'left' | 'right') => managedSlash
            ? managedSlash.navigateMedia(messageId, message, direction) : unsupported('media navigation (approved managed browser context is not bound)') : undefined,
        setMediaDisplay: browserData ? (messageId: number, display: 'list' | 'gallery') => managedSlash
            ? managedSlash.setMediaDisplay(messageId, display) : unsupported('media display (approved managed browser context is not bound)') : undefined,
        setMediaCaption: browserData ? (messageId: number, mediaIndex: number, caption: string) => managedSlash
            ? managedSlash.setMediaCaption(messageId, mediaIndex, caption) : unsupported('media caption (approved managed browser context is not bound)') : undefined,
        truncateMessages: browserData ? (index: number, length: number, saved?: (revision: string) => Promise<void>) => managedSlash
            ? managedSlash.truncateMessages(index, length, saved) : unsupported('message deletion (approved managed browser context is not bound)') : undefined,
        setMessageVisibility: browserData ? (messageIds: number[], hidden: boolean, onSaved?: (revision: string) => void, signal?: AbortSignal) => managedSlash
            ? managedSlash.setMessageVisibility(messageIds, hidden, onSaved, signal) : unsupported('message visibility (approved managed browser context is not bound)') : undefined,
        removeMessageFile: browserData && payload.filesEnabled === true && browserSlash ? (messageId: number, fileIndex: number, onContinued?: (result: { remaining: number; deleted: boolean; url: string }) => unknown | Promise<unknown>) => managedSlash
            ? managedSlash.removeMessageFile(messageId, fileIndex, payload.liveChatEnabled === true ? onContinued : undefined) : unsupported('message file removal (approved managed browser context is not bound)') : undefined,
        emitFileAttachmentDeleted: async (url: string) => {
            if (payload.browserContext !== true || payload.dataEnabled !== true || payload.filesEnabled !== true || payload.liveChatEnabled !== true || !managedSlash?.isActive()) return false;
            try { await eventSource.emit(events.FILE_ATTACHMENT_DELETED, url); return true; } catch (error) { w.toastr?.error(String(error), 'Could not delete file'); w.console?.error('Could not delete file', error); return false; }
        },
        getChatScrollSetting: (name: 'auto_scroll_chat_to_bottom' | 'waifuMode') => macros ? macros.getChatScrollSetting(name) : unsupported(`${name} (browser settings are not bound)`),
        getMediaDisplaySetting: () => macros ? macros.getMediaDisplaySetting() : unsupported('media_display (browser settings are not bound)'),
        isManagedBrowserActive: () => managedSlash?.isActive() === true,
        onSourceGenerationStop: () => onSourceGenerationStop?.(),
        onSourceAbortControllerChanged: (signal: AbortSignal | null) => onSourceAbortControllerChanged?.(signal),
        request: (operation: string, args: object) => request('resource', { operation, args }),
        personas: modules['/scripts/personas.js'], reasoning: modules['/scripts/reasoning.js'], openai: modules['/scripts/openai.js'],
        sendUserMessage: browserData ? (text: string, options: Parameters<BrowserSlashFacade['sendManualMessage']>[2]) => {
            if (!managedSlash) return unsupported('sendMessageAsUser (approved managed browser context is not bound)');
            return managedSlash.sendManualMessage('user', text, options);
        } : undefined,
    })));
    modules['/scripts/swipe-picker.js'] = modules['/script.js'].swipePickerModule;
    collectPrompts = () => modules['/script.js'].collectExtensionPrompts();
    receiveProviderStatus = value => modules['/script.js'].updateOnlineStatus(value);
    if (browserGeneration) {
        if (!browserPrompts) throw new Error('The browser persistent prompt runtime is missing.');
        let managedActive = false;
        let sourceGroupActive = false;
        let sourceCallbackSignal: AbortSignal | undefined;
        // Preparation and rendering use distinct callbacks but share the invocation's signal.
        const groupDrafts = new WeakMap<AbortSignal, { input: HTMLTextAreaElement; text: string }>();
        const ordinaryDrafts = new WeakMap<AbortSignal, { input: HTMLTextAreaElement; text: string; changed: boolean; release(): void }>();
        const commitInput = (signal: AbortSignal) => {
            const draft = ordinaryDrafts.get(signal);
            ordinaryDrafts.delete(signal);
            draft?.release();
            finishGenerationAttachments(signal, true);
            if (draft && !draft.changed && !signal.aborted && draft.input === w.document.getElementById('send_textarea') && draft.input.value === draft.text) {
                draft.input.value = '';
                draft.input.dispatchEvent(new w.Event('input', { bubbles: true }));
            }
        };
        let providerState = payload.generationState;
        const publishGenerationState = () => modules['/script.js'].updateGenerationState({ isSendPress: providerState.isSendPress || managedActive, isGroupGenerating: providerState.isGroupGenerating || sourceGroupActive });
        receiveGenerationState = value => {
            if (!value || typeof value !== 'object' || !('isSendPress' in value) || typeof value.isSendPress !== 'boolean' || !('isGroupGenerating' in value) || typeof value.isGroupGenerating !== 'boolean') throw Error('Invalid native generation state.');
            providerState = { isSendPress: value.isSendPress, isGroupGenerating: value.isGroupGenerating };
            publishGenerationState();
        };
        if (!browserWorldInfo || !worldInfoGraph || !worldInfoTimedEffects) throw new Error('The browser World Info graph runtime is missing.');
        const worldInfo = browserWorldInfo(eventSource, worldInfoGraph, worldInfoTimedEffects, () => {
            if (payload.browserGenerationEnabled !== true) unsupported('World Info force activation (generation and data approval required)');
        });
        const assertToolUiActive = () => {
            assertDirectToolsActive();
            if (payload.browserGenerationEnabled !== true) unsupported('function tool notifications (generation approval required)');
        };
        const generation = browserGeneration(w, { enabled: payload.browserGenerationEnabled === true, proxyPresetNames: payload.proxyPresetNames, eventSource, diagnostic,
            applyPromptMessages: browserData && macros ? (layout, chat) => modules['/scripts/openai.js'].applyPromptMessages(layout, chat) : undefined,
            collectExtensionPrompts: signal => modules['/script.js'].collectExtensionPrompts(signal),
            readIgnoredMessages: () => modules['/script.js'].collectIgnoredMessages(),
            worldInfo,
            functionTools,
            toolUi: {
                begin(message, signal) {
                    assertToolUiActive();
                    if (signal.aborted) throw Error('Function tool notification was cancelled.');
                    const toast = w.toastr.info(message, 'Tool Calling', { escapeHtml: true, timeOut: 0, extendedTimeOut: 0, tapToDismiss: false, closeButton: false, preventDuplicates: false });
                    if (!toast?.length) throw Error('The source function tool progress toast was not presented.');
                    return () => { toast.remove(); };
                },
                errors(errors) {
                    assertToolUiActive();
                    showFunctionToolErrors(errors);
                },
            },
            source: browserData && macros ? {
                getMainApi: () => modules['/script.js'].main_api,
                hasBackendConnection: () => modules['/script.js'].online_status !== 'no_connection',
                processCommands: async signal => {
                    const input = w.document.querySelector('#send_textarea');
                    if (!(input instanceof w.HTMLTextAreaElement)) return unsupported('source Generate actual textarea is not mounted');
                    const script = modules['/script.js'];
                    const interrupted = await script.processCommands(String(input.value));
                    if (signal.aborted) throw Error('Source command preprocessing was cancelled.');
                    return interrupted;
                },
                writeImpersonateInput: text => {
                    assertDirectToolsActive();
                    if (!sourceCallbackSignal || sourceCallbackSignal.aborted) throw Error('Source impersonation input callback was cancelled or released.');
                    const input = w.document.querySelector('#send_textarea');
                    if (!(input instanceof w.HTMLTextAreaElement)) return unsupported('source impersonation actual textarea is not mounted');
                    input.value = text;
                    input.dispatchEvent(new w.Event('input', { bubbles: true }));
                },
                takeInput: async (type, automaticTrigger, signal) => {
                    const input = w.document.querySelector('#send_textarea');
                    if (!(input instanceof w.HTMLTextAreaElement)) return unsupported('source Generate actual textarea is not mounted');
                    if (ordinaryDrafts.has(signal)) throw Error('Source Generate input was already prepared. It cannot be replayed.');
                    const value = input.value;
                    if (value.length > 1_048_576) return unsupported('source Generate input exceeds its bound');
                    if (signal.aborted) throw Error('Source Generate input handoff was cancelled.');
                    const cancel = () => { release(); ordinaryDrafts.delete(signal); finishGenerationAttachments(signal, false); };
                    const release = () => { signal.removeEventListener('abort', cancel); input.removeEventListener('input', changed); };
                    const draft = { input, text: value, changed: false, release };
                    const changed = () => { draft.changed = true; };
                    ordinaryDrafts.set(signal, draft);
                    input.addEventListener('input', changed);
                    signal.addEventListener('abort', cancel, { once: true });
                    try {
                        const fileInput = w.document.getElementById('file_form_input');
                        if (fileInput && !(fileInput instanceof w.HTMLInputElement)) return unsupported('source Generate actual file input is not mounted');
                        const files = !automaticTrigger && (type === 'normal' || value.length > 0) && fileInput?.files?.length
                            && (type === 'continue' || !modules['/script.js'].extractMessageBias(value) || value.replace(/\{\{[\s\S]*?\}\}/gm, '').trim().length > 0)
                            ? await takeGenerationAttachments(fileInput, signal) : [];
                        if (signal.aborted) throw Error('Source Generate input handoff was cancelled.');
                        return files.length ? { input: value, files } : value;
                    } catch (error) { cancel(); throw error; }
                },
                commitInput,
                peekInput: () => {
                    const input = w.document.querySelector('#send_textarea');
                    if (!(input instanceof w.HTMLTextAreaElement)) return unsupported('source group actual textarea is not mounted');
                    if (input.value.length > 1_048_576) return unsupported('source group input exceeds its bound');
                    return input.value;
                },
                shouldAutoContinue: async messageChunk => {
                    const autoContinue = macros ? macros.getAutoContinueSetting() : unsupported('source group auto-continue (browser settings are not bound)');
                    const script = modules['/script.js'];
                    const input = w.document.querySelector('#send_textarea');
                    if (!(input instanceof w.HTMLTextAreaElement)) return unsupported('source group actual textarea is not mounted');
                    if (!autoContinue.enabled || typeof messageChunk !== 'string' || messageChunk.trim().length <= 5
                        // The merged is_send_press also owns this outer managed
                        // wrapper; only the actual per-turn source UI is unblocked here.
                        || w.document.body.dataset.generating === 'true' || script.abortController?.signal.aborted || autoContinue.target_length <= 0
                        || script.main_api === 'openai' && !autoContinue.allow_chat_completions || input.value.length) return false;
                    const last = script.chat.at(-1);
                    return !!last && await modules['/scripts/tokenizers.js'].getTokenCountAsync(last.mes, 0) < autoContinue.target_length;
                },
                createRawPrompt: (...args) => modules['/script.js'].createRawPrompt(...args),
                getStoppingStrings: (isContinue = false, isImpersonate = false) => cleanup.getStoppingStrings(isImpersonate, isContinue, modules['/script.js'].main_api),
                cleanUpMessage: options => cleanup.cleanUpMessage(options),
                processReasoning: text => {
                    const regex = modules['/scripts/extensions/regex/engine.js'];
                    let reasoning = regex.getRegexedString(text, regex.regex_placement.REASONING);
                    if (modules['/scripts/power-user.js'].power_user.trim_spaces) reasoning = reasoning.trim();
                    return reasoning;
                },
                trimToEndSentence: cleanup.trimToEndSentence,
                removeReasoningFromString: text => modules['/scripts/reasoning.js'].removeReasoningFromString(text),
                withCallback: (identity, run, refresh, signal) => macros.withGenerationCallback(identity, async () => {
                    const previous = sourceCallbackSignal;
                    sourceCallbackSignal = signal;
                    try { await run(); }
                    finally { sourceCallbackSignal = previous; }
                }, refresh, signal),
                deactivateSendButtons: () => modules['/script.js'].deactivateSendButtons(),
                activateSendButtons: generationEnded => {
                    if (generationEnded) modules['/script.js'].acknowledgeSourceGenerationEnd();
                    return modules['/script.js'].activateSendButtons();
                },
                setGenerationProgress: progress => modules['/script.js'].setGenerationProgress(progress),
                flushWorldInfoInjections: () => modules['/script.js'].flushWorldInfoInjections(),
                setGroupCharacter: (index, blankName) => modules['/script.js'].setGroupCharacter(index, blankName),
                resetAbortController: () => modules['/script.js'].resetAbortController(),
                publishOrdinaryTranscript: payload.liveChatEnabled === true ? async (owner, value, checkpoint) => {
                    await checkpoint();
                    const script = modules['/script.js'];
                    script.publishOrdinaryTranscript(owner, value);
                } : undefined,
                stream: payload.liveChatEnabled === true ? {
                    begin: (owner, value) => modules['/script.js'].beginSourceStream(owner, value),
                    end: owner => modules['/script.js'].endSourceStream(owner),
                    getMessage: id => modules['/script.js'].getChatSnapshot().chat[id],
                    createReasoningHandler: started => new modules['/scripts/reasoning.js'].ReasoningHandler(started),
                    withSignal: async (signal, run) => {
                        if (sourceStreamSignal) throw Error('Another owned source stream callback is active.');
                        sourceStreamSignal = signal;
                        let abort = () => {};
                        const cancelled = new Promise<never>((_resolve, reject) => {
                            abort = () => reject(Error('Source stream callback was cancelled.'));
                            signal.addEventListener('abort', abort, { once: true });
                            if (signal.aborted) abort();
                        });
                        try {
                            return await Promise.race([Promise.resolve().then(() => {
                                if (signal.aborted) throw Error('Source stream callback was cancelled.');
                                return run();
                            }), cancelled]);
                        } finally {
                            signal.removeEventListener('abort', abort);
                            if (sourceStreamSignal === signal) sourceStreamSignal = undefined;
                        }
                    },
                    settings: async () => {
                        const snapshot: unknown = await request('resource', { operation: 'macro.snapshot', args: {} });
                        if (!snapshot || typeof snapshot !== 'object' || !('context' in snapshot)) return unsupported('source stream settings (projected source context is not bound)');
                        const context = snapshot.context;
                        if (!context || typeof context !== 'object' || !('powerUser' in context)) return unsupported('source stream settings (projected source power-user context is not bound)');
                        const power = context.powerUser;
                        if (!power || typeof power !== 'object' || !('streaming_fps' in power) || !('stream_fade_in' in power) || typeof power.stream_fade_in !== 'boolean') return unsupported('source stream settings (projected source power-user context is invalid)');
                        return { fps: power.streaming_fps, fadeIn: power.stream_fade_in, countTokens: macros.getMessageTokenCountEnabled() };
                    },
                    format: (text, message, id) => modules['/script.js'].messageFormatting(text, message.name, message.is_system, message.is_user, id, {}, false),
                    render: (id, html, fadeIn) => {
                        const element = w.document.querySelector(`#chat .mes[mesid="${id}"] .mes_text`);
                        if (!(element instanceof w.HTMLElement)) return unsupported('source stream body (owned staged message DOM is not mounted)');
                        if (fadeIn) applyReasoningStreamFadeIn(element, html);
                        else element.innerHTML = html;
                    },
                    timer: (id, started, finished, tokens, duration, firstToken) => {
                        const row = w.document.querySelector(`#chat .mes[mesid="${id}"]`);
                        if (!(row instanceof w.HTMLElement)) return unsupported('source stream timer (owned staged message DOM is not mounted)');
                        if (typeof w.moment !== 'function') return unsupported('source stream timer (source moment is not bound)');
                        const start = w.moment(started), finish = w.moment(finished), seconds = finish.diff(start, 'seconds', true);
                        const timer = row.querySelector('.mes_timer');
                        if (timer) {
                            timer.textContent = isNaN(seconds) || seconds < 0 ? '' : `${seconds.toFixed(1)}s`;
                            timer.title = [
                                `Generation queued: ${start.format('HH:mm:ss D MMM YYYY')}`,
                                `Reply received: ${finish.format('HH:mm:ss D MMM YYYY')}`,
                                `Time to generate: ${seconds} seconds`,
                                firstToken ? `Time to first token: ${firstToken / 1000} seconds` : '',
                                duration !== null && duration > 0 ? `Time to think: ${duration / 1000} seconds` : '',
                                tokens > 0 ? `Token rate: ${Number(tokens / seconds).toFixed(3)} t/s` : '',
                            ].filter(Boolean).join('\n').trim();
                        }
                        const counter = row.querySelector('.tokenCounterDisplay');
                        if (tokens && counter) counter.textContent = `${tokens}t`;
                    },
                    countTokens: text => modules['/scripts/tokenizers.js'].getTokenCountAsync(text, 0),
                    finishCodeBlocks: id => {
                        const row = w.document.querySelector(`#chat .mes[mesid="${id}"]`);
                        if (!(row instanceof w.HTMLElement)) return unsupported('source stream code blocks (owned staged message DOM is not mounted)');
                        modules['/script.js'].addCopyToCodeBlocks(w.jQuery(row));
                    },
                    parseSwipes: (swipes, info, duration) => modules['/scripts/reasoning.js'].parseReasoningInSwipes(swipes, info, duration),
                    hideSwipes: id => {
                        // beginSourceStream/deactivateSendButtons already hide
                        // navigation; source hideCounters applies to the staged tail.
                        const row = w.document.querySelector(`#chat .mes[mesid="${id}"]`);
                        if (!(row instanceof w.HTMLElement)) return unsupported('source stream swipes (owned staged message DOM is not mounted)');
                        const counter = row.querySelector('.swipes-counter');
                        if (counter) counter.hidden = true;
                    },
                    finishSwipes: id => {
                        const row = w.document.querySelector(`#chat .mes[mesid="${id}"]`);
                        if (!(row instanceof w.HTMLElement)) return unsupported('source stream swipes (owned staged message DOM is not mounted)');
                        const message = modules['/script.js'].getChatSnapshot().chat[id];
                        const counter = row.querySelector('.swipes-counter');
                        if (counter) {
                            counter.textContent = `${message.swipe_id + 1}\u200b/\u200b${message.swipes.length}`;
                            counter.hidden = false;
                        }
                    },
                    scroll: () => modules['/script.js'].scrollChatToBottom({ waitForFrame: true }),
                } : undefined,
                prepareGroupUserInput: async signal => {
                    const input = w.document.querySelector('#send_textarea');
                    if (!(input instanceof w.HTMLTextAreaElement)) return unsupported('source quiet empty activation (actual send textarea is not mounted)');
                    const text = String(input.value), script = modules['/script.js'], regex = modules['/scripts/extensions/regex/engine.js'];
                    if (text.length > 1_048_576) return unsupported('source group input exceeds its bound');
                    const fileInput = w.document.getElementById('file_form_input');
                    if (fileInput && !(fileInput instanceof w.HTMLInputElement)) return unsupported('source quiet empty activation file input is not mounted');
                    const files = fileInput?.files?.length
                        ? await takeGenerationAttachments(fileInput, signal) : [];
                    if (signal.aborted) throw Error('Source empty-activation input handoff was cancelled.');
                    script.setGroupCharacter(undefined);
                    const bias = script.getBiasStrings(text, 'quiet');
                    let message = script.substituteParams(regex.getRegexedString(text, regex.regex_placement.USER_INPUT));
                    const sendDate = modules['/scripts/RossAscends-mods.js'].getMessageTimeStamp();
                    const power = modules['/scripts/power-user.js'].power_user;
                    const tokenCount = power.message_token_count_enabled ? await modules['/scripts/tokenizers.js'].getTokenCountAsync(message, 0) : undefined;
                    if (signal.aborted) throw Error('Source empty-activation input handoff was cancelled.');
                    if (bias.messageBias) message = message.replace(/\{\{[\s\S]*?\}\}/gm, '').trim();
                    if (payload.liveChatEnabled === true) groupDrafts.set(signal, { input, text });
                    else if (input.value === text) {
                        input.value = '';
                        input.dispatchEvent(new w.Event('input', { bubbles: true }));
                    }
                    return { input: text, text: message, messageBias: bias.messageBias, sendDate, ...(tokenCount === undefined ? {} : { tokenCount }), ...(files.length ? { files } : {}) };
                },
                publishGroupUserMessage: async (value, checkpoint, signal) => {
                    const draft = groupDrafts.get(signal);
                    groupDrafts.delete(signal);
                    await checkpoint();
                    finishGenerationAttachments(signal, true);
                    const script = modules['/script.js'];
                    script.appendGroupUserMessage(value);
                    await eventSource.emit(events.MESSAGE_SENT, value.messageIndex);
                    await checkpoint();
                    script.addOneMessage(script.chat[value.messageIndex], { forceId: value.messageIndex });
                    await eventSource.emit(events.USER_MESSAGE_RENDERED, value.messageIndex);
                    await checkpoint();
                    if (draft && !signal.aborted && draft.input === w.document.getElementById('send_textarea') && draft.input.value === draft.text) {
                        draft.input.value = '';
                        draft.input.dispatchEvent(new w.Event('input', { bubbles: true }));
                    }
                },
                showEmptyGroupMessage: config => {
                    modules['/script.js'].appendEmptyGroupMessage(modules['/scripts/RossAscends-mods.js'].getMessageTimeStamp());
                    let result: string | undefined;
                    if (config.trimToSentence) result = cleanup.trimToEndSentence(result);
                    if (config.removeReasoning) result = modules['/scripts/reasoning.js'].removeReasoningFromString(result);
                    return result;
                },
                flush: async () => { await macros.flush(); },
            } : undefined,
            beforeAdmission: async () => { await macros?.flush(); },
            request: (operation: string, args: object) => request('resource', { operation, args }),
            getEphemeralStoppingStrings: macros ? cleanup.getEphemeralStoppingStrings : undefined,
            flushEphemeralStoppingStrings: cleanup.flushEphemeralStoppingStrings,
            onActiveChange: active => {
                managedActive = active;
                publishGenerationState();
            },
            onGroupActiveChange: active => {
                sourceGroupActive = active;
                publishGenerationState();
            },
        }, browserPrompts);
        onSourceGenerationStop = generation.stopSourceQuietGenerations;
        onSourceAbortControllerChanged = generation.setSourceAbortSignal;
        modules['/script.js'].generateRawData = generation.generateSourceRawData;
        modules['/script.js'].generateRaw = generation.generateSourceRaw;
        modules['/script.js'].generateQuietPrompt = generation.generateSourceQuiet;
        modules['/script.js'].Generate = generation.generateSourceOrdinary;
        regenerateSourceGroup = generation.regenerateSourceGroup;
        askSourceCharacter = generation.askSourceCharacter;
        let quickReplySending = false;
        sendQuickReply = async signal => {
            if (!browserData || payload.browserSendEnabled !== true || payload.browserGenerationEnabled !== true || managedSlash?.isActive() !== true) return unsupported('source QuickReply sending requires data, send and generation approval');
            if (quickReplySending || modules['/script.js'].is_send_press || signal.aborted) return;
            const script = modules['/script.js'], input = w.document.querySelector('#send_textarea');
            if (!(input instanceof w.HTMLTextAreaElement)) return unsupported('source QuickReply actual textarea is not mounted');
            const last = script.chat.at(-1);
            const type = macros?.getContinueOnSendSetting() && !modules['/scripts/chats.js'].hasPendingFileAttachment() && input.value === ''
                && !script.selected_group && last && !last.is_user && !last.is_system ? 'continue' : 'normal';
            quickReplySending = true;
            // QuickReplySet clicks the source button without awaiting Generate. Its
            // independent generation lifetime must not inherit the Slash DSL deadline.
            void generation.generateSourceOrdinary(type, { signal }, false).catch(diagnostic).finally(() => { quickReplySending = false; });
        };
        context.generateRawData = generation.generateSourceRawData;
        context.generateRaw = generation.generateSourceRaw;
        context.generateQuietPrompt = generation.generateSourceQuiet;
        context.generate = generation.generateSourceOrdinary;
        // The source button also calls script.stopGeneration(), but that global
        // notification is not authority over Helper's separate controllers.
        w.document.addEventListener('click', (event: MouseEvent) => {
            if (event.target instanceof w.Element && (event.target as Element).closest('#mes_stop')) generation.stopBoundGenerations();
        });
    } else receiveGenerationState = value => modules['/script.js'].updateGenerationState(value);
    if (browserCharacter) {
        const character = browserCharacter(w, { enabled: browserData, request: (operation, args) => request('resource', { operation, args }) });
        createCard = character.createCard;
        updateCard = character.updateCard;
        duplicateCharacter = character.duplicate;
        removeCharacter = character.remove;
        context.writeExtensionField = async (id: unknown, field: unknown, value: unknown, affectMemory = true) => {
            if (!browserData || field !== 'tavern_helper' || typeof affectMemory !== 'boolean'
                || (typeof id !== 'string' && typeof id !== 'number') || proxy.characterId === undefined || String(id) !== String(proxy.characterId)) {
                return unsupported('writeExtensionField (only inspected selected-character Helper settings are supported)');
            }
            const selected = proxy.characters?.[Number(id)];
            if (!selected || typeof selected.avatar !== 'string') return unsupported('writeExtensionField (selected character is unavailable)');
            await character.writeSettings(selected.avatar, value);
        };
    }
    const presentSlashError = (message: string, executionDiagnostic?: BrowserSlashExecutionDiagnostic, terminal = false) => {
        if (typeof w.toastr?.error !== 'function') throw new Error('The source Slash diagnostic toast UI is unavailable.');
        let toast: { length: number; remove(): void } | undefined;
        if (!executionDiagnostic || executionDiagnostic.type === 'execution' && executionDiagnostic.line === undefined && executionDiagnostic.hint === undefined) {
            toast = w.toastr.error(message, undefined, { escapeHtml: true, timeOut: 10000 });
        } else {
            if (typeof popup.callGenericPopup !== 'function') throw new Error('The source Slash diagnostic details popup is unavailable.');
            const position = executionDiagnostic.line === undefined ? '' : `<div>Line: ${executionDiagnostic.line} Column: ${executionDiagnostic.column}</div>`;
            const hint = executionDiagnostic.hint === undefined ? '' : `<pre style="text-align:left;">${utils.escapeHtml(executionDiagnostic.hint)}</pre>`;
            const details = clean(`<div>${utils.escapeHtml(message)}</div>${position}${hint}`);
            toast = w.toastr.error(`${details}<p>Click to see details</p>`, terminal ? 'Slash Command Execution Error' : executionDiagnostic.type === 'parser' ? 'SlashCommandParserError' : 'SlashCommandExecutionError', {
                escapeHtml: false, timeOut: 10000,
                onclick: () => {
                    // Relocating a hovered toast into the dialog can cancel its fade and obscure the controls.
                    toast!.remove();
                    return popup.callGenericPopup(details, popup.POPUP_TYPE.TEXT, '', { allowHorizontalScrolling: true, allowVerticalScrolling: true });
                },
            });
        }
        if (!toast || !toast.length) throw new Error('The source Slash diagnostic toast was not presented.');
    };
    managedSlash = browserSlash?.(w, {
        enabled: browserData, SlashCommandParser: modules['/scripts/slash-commands/SlashCommandParser.js'].SlashCommandParser, eventSource,
        takeManualAttachments: uploadMessageAttachments ? async signal => {
            if (takeComposerAttachments) return takeComposerAttachments(signal, false);
            if (w.document.getElementById('file_form_input')) throw Error('The source attachment picker is not available.');
        } : undefined,
        retireLoaders,
        SlashCommandAbortController: modules['/scripts/slash-commands/SlashCommandAbortController.js'].SlashCommandAbortController,
        SlashCommandBreakController: modules['/scripts/slash-commands/SlashCommandBreakController.js'].SlashCommandBreakController,
        SlashCommandClosureResult: modules['/scripts/slash-commands/SlashCommandClosureResult.js'].SlashCommandClosureResult,
        SlashCommandExecutor: modules['/scripts/slash-commands/SlashCommandExecutor.js'].SlashCommandExecutor,
        SlashCommandBreakPoint: modules['/scripts/slash-commands/SlashCommandBreakPoint.js'].SlashCommandBreakPoint,
        SlashCommandNamedArgumentAssignment: modules['/scripts/slash-commands/SlashCommandNamedArgumentAssignment.js'].SlashCommandNamedArgumentAssignment,
        SlashCommandUnnamedArgumentAssignment: modules['/scripts/slash-commands/SlashCommandUnnamedArgumentAssignment.js'].SlashCommandUnnamedArgumentAssignment,
        SlashCommandScope: modules['/scripts/slash-commands/SlashCommandScope.js'].SlashCommandScope,
        SlashCommandScopeVariableExistsError: modules['/scripts/slash-commands/SlashCommandScope.js'].SlashCommandScopeVariableExistsError,
        SlashCommandScopeVariableNotFoundError: modules['/scripts/slash-commands/SlashCommandScope.js'].SlashCommandScopeVariableNotFoundError,
        request: (operation, args) => request('resource', { operation, args }),
        beforeStart: async () => { await macros?.flush(); },
        beforeCallback: async () => { await macros?.refresh(); },
        afterCallback: async () => { await macros?.flush(); },
        substituteComposer: macros?.substituteParams,
        sendComposer: browserData && payload.browserSendEnabled === true && payload.browserGenerationEnabled === true ? signal => {
            if (!sendQuickReply) return Promise.reject(Error('The source QuickReply generation adapter is unavailable.'));
            return sendQuickReply(signal);
        } : undefined,
        retireMacros: () => { macros?.retire(); },
        openDeleteMode: browserData ? toolCalls => modules['/script.js'].openDeleteMode(toolCalls) : undefined,
        chooseBackground: browserData && payload.browserGenerationEnabled ? (quietPrompt, signal) => modules['/script.js'].generateQuietPrompt({ quietPrompt }, signal) : undefined,
        selectPersona: browserData ? async (id, revision, active) => {
            const personas = modules['/scripts/personas.js'];
            if (personas.inspectPersonaLock('default') !== revision) throw Error('Persona selection is stale.');
            await personas.setUserAvatar(id, {}, active);
            active();
            return personas.inspectPersonaLock('default');
        } : undefined,
        applyPersonaName: browserData ? (...args) => modules['/scripts/personas.js'].applyPersonaName(...args) : undefined,
        inspectPersonaLock: browserData ? type => modules['/scripts/personas.js'].inspectPersonaLock(type) : undefined,
        applyPersonaCatalog: browserData ? (...args) => modules['/scripts/personas.js'].applyPersonaCatalog(...args) : undefined,
        applyPersonaLock: browserData ? (...args) => modules['/scripts/personas.js'].applyPersonaLock(...args) : undefined,
        preparePersonaAvatar: browserData ? async (avatar, crop, signal) => {
            const fields = { avatar, avatarPromptResize: String(crop) };
            await prepareSlashAvatar(fields, signal);
            return fields.avatar ?? null;
        } : undefined,
        confirmPersona: browserData ? async (text, signal) => {
            const dialog = new popup.Popup(popup.Popup.BuildTextWithHeader('Are you sure?', utils.escapeHtml(text)), popup.POPUP_TYPE.CONFIRM);
            const dismiss = () => { void dialog.completeCancelled().catch(diagnostic); };
            signal.addEventListener('abort', dismiss, { once: true });
            try { return await dialog.show() === popup.POPUP_RESULT.AFFIRMATIVE; }
            finally { signal.removeEventListener('abort', dismiss); }
        } : undefined,
        preparePersonaSync: browserData && payload.liveChatEnabled === true ? (...args) => modules['/script.js'].preparePersonaSync(...args) : undefined,
        prepareSlashDeletion: browserData && payload.liveChatEnabled === true ? (...args) => modules['/script.js'].prepareSlashDeletion(...args) : undefined,
        applySlashSwipe: browserData && payload.liveChatEnabled === true ? (...args) => modules['/script.js'].applySlashSwipe(...args) : undefined,
        stageManualMessage: browserData && payload.liveChatEnabled === true ? (index, value) => modules['/script.js'].stageManualMessage(index, value) : undefined,
        applyNarratorName: browserData && payload.liveChatEnabled === true ? name => modules['/script.js'].applyNarratorName(name) : undefined,
        applyPickSeed: browserData && payload.liveChatEnabled === true ? seed => modules['/script.js'].applyPickSeed(seed) : undefined,
        afterExecution: async () => { await macros?.refresh(); },
        afterPresetSave: saved => modules['/scripts/preset-manager.js'].applySavedPreset(saved),
        withPresetChange: (name, emit) => modules['/scripts/preset-manager.js'].withPresetChange(name, emit),
        applyPromptOrder: browserData ? order => modules['/scripts/openai.js'].applyPromptOrder(order) : undefined,
        applySavedPresetState: state => {
            modules['/scripts/preset-manager.js'].applySavedPresetState(state.presets);
            modules['/scripts/openai.js'].applySavedPresetState(state.openai, state.controls);
        },
        applicationStarted: completion => modules['/scripts/openai.js'].observePresetApplication(completion),
        chatInputState: (executing, controller) => {
            publish('/scripts/slash-commands.js', 'isExecutingCommandsFromChatInput', executing);
            publish('/scripts/slash-commands.js', 'commandsFromChatInputAbortController', controller);
        },
        executionError: (error, executionDiagnostic) => presentSlashError(error.message, executionDiagnostic, true),
        executionDiagnostic: (message, executionDiagnostic) => presentSlashError(message, executionDiagnostic),
    });
    if (managedSlash) {
        const module = modules['/scripts/slash-commands.js'];
        for (const name of ['executeSlashCommandsWithOptions', 'executeSlashCommandsOnChatInput', 'activateScriptButtons', 'deactivateScriptButtons', 'pauseScriptExecution', 'stopScriptExecution'] as const) module[name] = managedSlash[name];
        Object.defineProperties(module, {
            isExecutingCommandsFromChatInput: { enumerable: true, get: () => managedSlash!.isExecutingCommandsFromChatInput },
            commandsFromChatInputAbortController: { enumerable: true, get: () => managedSlash!.commandsFromChatInputAbortController },
        });
    }
    if (browserPresets) managedPresets = browserPresets(w, { enabled: browserData, mutate: managedSlash?.mutatePreset,
        selectPreset: name => modules['/scripts/preset-manager.js'].selectPreset(name),
        saveAndLoad: managedSlash?.saveSourcePreset, deleteSource: managedSlash?.deleteSourcePreset, renameSource: managedSlash?.renameSourcePreset, updateSourceList: managedSlash?.updateSourcePresetList, request: (operation, args) => request('resource', { operation, args }) });
    if (browserPersonas) browserPersonas(w, { enabled: browserData, request: (operation, args) => request('resource', { operation, args }) });
    const managedChat = browserChat?.(w, {
        enabled: browserData, request: (operation, args) => request('resource', { operation, args }),
        async refreshTemporary() {
            if (!modules['/script.js'].isTemporaryChat?.()) return;
            await macros?.refresh();
            await modules['/script.js'].reloadSlashChat();
        },
    });
    const worldbook = browserWorldbook?.(w, {
        enabled: browserData,
        readChatBinding: () => {
            const script = modules['/script.js'];
            if (!script.getCurrentChatId()) throw new Error('未打开任何聊天, 不可获取聊天世界书');
            const binding = script.chat_metadata.world_info;
            const existing = binding === undefined ? '' : binding;
            return modules['/scripts/world-info.js'].world_names.includes(existing) ? existing : null;
        },
        request: (operation, args) => request('resource', { operation, args }),
    });
    const managedAudio = browserData ? browserAudio?.(w, { enabled: payload.audioEnabled === true, request: (operation, args) => request('resource', { operation, args }) }) : undefined;
    flushRegexImports = modules['/scripts/extensions/regex/engine.js'].flushRawImports;
    receiveGenerationState(payload.generationState);
    Object.defineProperty(modules['/scripts/extensions.js'], 'initialize', { value: async () => { extensionCatalog = await request('resource', { operation: 'extensions.catalog', args: {} }); } });
    for (const file of ['/scripts/PromptManager.js', '/scripts/slash-commands/SlashCommand.js', '/scripts/slash-commands/SlashCommandArgument.js', '/scripts/slash-commands/SlashCommandEnumValue.js', '/scripts/slash-commands/SlashCommandParser.js']) Object.assign(context, modules[file]);
    context.executeSlashCommands = modules['/scripts/slash-commands.js'].executeSlashCommands;
    context.executeSlashCommandsWithOptions = modules['/scripts/slash-commands.js'].executeSlashCommandsWithOptions;
    if (managedSlash) context.executeSlashCommandsOnChatInput = managedSlash.executeSlashCommandsOnChatInput;
    if (browserData) {
        context.loader = modules['/scripts/action-loader.js'].loader;
        Object.assign(context, modules['/scripts/loader.js']);
    }
    context.getTokenizerModel = modules['/scripts/tokenizers.js'].getTokenizerModel;
    context.getTokenCount = modules['/scripts/tokenizers.js'].getTokenCount;
    context.getTokenCountAsync = modules['/scripts/tokenizers.js'].getTokenCountAsync;
    context.chatCompletionSettings = modules['/scripts/openai.js'].oai_settings;
    Object.defineProperty(context, 'textCompletionSettings', { enumerable: browserData,
        get: () => macros ? macros.getTextCompletionSettings() : unsupported('textCompletionSettings (approved browser data is not bound)') });
    context.powerUserSettings = modules['/scripts/power-user.js'].power_user;
    context.getPresetManager = modules['/scripts/preset-manager.js'].getPresetManager;
    context.getChatCompletionModel = modules['/scripts/openai.js'].getChatCompletionModel;
    Object.defineProperty(context, 'userAvatar', { enumerable: browserData, get: () => modules['/scripts/personas.js'].user_avatar });
    Object.defineProperty(context, 'mainApi', { enumerable: browserData, get: () => modules['/script.js'].main_api });
    Object.defineProperty(context, 'maxContext', { enumerable: browserData,
        get: () => macros ? macros.getTokenLimit('rawMaxContext') : unsupported('maxContext (approved browser snapshot is not bound)') });
    context.getCurrentChatId = modules['/script.js'].getCurrentChatId;
    Object.defineProperties(context, {
        characters: { enumerable: browserData, get: () => modules['/script.js'].characters },
        groups: { enumerable: browserData, get: () => modules['/scripts/group-chats.js'].groups },
        characterCatalogRevision: { enumerable: browserData, get: () => modules['/script.js'].characterCatalogRevision },
        characterId: { enumerable: browserData, get: () => modules['/script.js'].this_chid },
        groupId: { enumerable: browserData, get: () => modules['/script.js'].selectionGroupId },
        chatId: { enumerable: browserData, get: () => modules['/script.js'].getCurrentChatId() },
        chat: { enumerable: browserData, get: () => modules['/script.js'].chat },
        chatMetadata: { enumerable: browserData, get: () => modules['/script.js'].chat_metadata },
        name1: { enumerable: browserData, get: () => modules['/script.js'].name1 },
        name2: { enumerable: browserData, get: () => modules['/script.js'].name2 },
        extensionPrompts: { enumerable: browserData, get: () => modules['/script.js'].extension_prompts },
        onlineStatus: { enumerable: browserData, get: () => modules['/script.js'].online_status },
    });
    context.timestampToMoment = utils.timestampToMoment;
    for (const name of ['humanizedDateTime', 'isMobile', 'shouldSendOnEnter']) context[name] = modules['/scripts/RossAscends-mods.js'][name];
    context.getCharacterSource = modules['/script.js'].getCharacterSource;
    context.printMessages = modules['/script.js'].printMessages;
    context.isGenerating = modules['/script.js'].isGenerating;
    for (const name of ['saveChatConditional', 'saveMetadata', 'activateSendButtons', 'deactivateSendButtons', 'saveCharacterDebounced', 'substituteParams', 'substituteParamsExtended', 'stopGeneration', 'getCharacters', 'getThumbnailUrl', 'messageFormatting', 'addOneMessage', 'setExtensionPrompt', 'selectCharacterById', 'openCharacterChat', 'reloadCurrentChat', 'renameChat', 'clearChat', 'unshallowCharacter', 'getCharacterCardFields']) context[name] = modules['/script.js'][name];
    if (browserData) context.openGroupChat = modules['/scripts/group-chats.js'].openGroupChat;
    // Upstream's context.saveChat is the conditional dispatcher, not the raw
    // character-only saveChat export (which rejects group chats upstream).
    context.saveChat = modules['/script.js'].saveChatConditional;
    w.__extensionHost = { context: proxy, modules, render, unsupported, subscribe: (file: string, name: string, update: (value: any) => void) => {
        const key = `${file}:${name}`; const list = bindings.get(key) ?? []; list.push(update); bindings.set(key, list);
    } };
    for (const file of payload.hostModules) {
        const exports = Object.keys(modules[file]).map(name => name === 'default' ? 'export default m.default;' : Object.getOwnPropertyDescriptor(modules[file], name)?.get ? `export let ${name}=m.${name}; window.__extensionHost.subscribe(${JSON.stringify(file)},${JSON.stringify(name)},value=>${name}=value);` : `export const ${name}=m.${name};`).join('\n');
        w.__extensionModuleSources[`https://extension.invalid${file}`] = `const m=window.__extensionHost.modules[${JSON.stringify(file)}];\n${exports}`;
    }
    Object.assign(w.__extensionModuleSources, bundle.modules);
    for (const [name, source] of Object.entries(w.__extensionModuleSources)) (w as any).__registerModule(name, source);
    const root = document.getElementById('extensions_settings')!;
    const container = document.createElement('div'); container.id = `${bundle.name.replace(/[^\w-]/g, '_')}_container`; root.append(container);
    if (bundle.html) container.innerHTML = clean(bundle.html);
    const style = document.createElement('style'); style.textContent = bundle.css.join('\n'); document.head.append(style);
    void (async () => {
        const initializers = Object.entries(modules).filter(([file, module]) => payload.startupModules.includes(file) && typeof module.initialize === 'function');
        // The parent accepts four resource operations at once. More adapters must
        // not turn successful startup into a fifth concurrent request rejection.
        for (let offset = 0; offset < initializers.length; offset += 4) await Promise.all(initializers.slice(offset, offset + 4).map(([, module]) => module.initialize()));
        if (browserData && payload.audioEnabled && managedAudio) await managedAudio.initialize();
        if (browserData) await worldbook?.initialize();
        if (browserData && ((avatarZoom && browserDisplay) || quickReplyButtonUi)) {
            setAvatarSettings(await request('resource', { operation: 'avatar-ui.snapshot', args: {} }));
            if (avatarZoom && browserDisplay) {
                avatarPopup = avatarZoom(w, {
                    getSettings: readAvatarSettings, getCharacters: () => modules['/script.js'].characters,
                    isPersona: (file: string) => Object.hasOwn(modules['/scripts/power-user.js'].power_user.personas, file),
                    getUserAvatar: (file: string) => modules['/scripts/personas.js'].getUserAvatar(file),
                    isMobile: () => modules['/scripts/RossAscends-mods.js'].isMobile(),
                    assertActive: assertAvatarActive, saveGeometry: saveAvatarGeometry, eventSource, diagnostic,
                });
            }
        }
        let activated = !bundle.activate;
        for (const entry of bundle.entries) {
            const loaded = await w.__extensionImport(entry);
            if (bundle.activate && typeof loaded[bundle.activate] === 'function') { await loaded[bundle.activate](); activated = true; }
        }
        if (!activated) unsupported(`activate hook: ${bundle.activate}`);
        // Legacy extensions initialize through jQuery ready rather than exported hooks.
        await new Promise<void>(resolve => w.$(() => resolve()));
        await eventSource.emit(events.EXTENSION_SETTINGS_LOADED);
        await eventSource.emit(events.APP_INITIALIZED);
        await modules['/script.js'].renderInitialChat?.(w.__initialExtensionChatEvents);
        await eventSource.emit(events.APP_READY);
        await emitRenderedMessages(w.__initialExtensionChatEvents);
        send('ready');
        // An interactive Persona chooser is not a startup handshake: allow the
        // parent to acknowledge the realm before waiting for a user decision.
        if (browserData && payload.personaAutoEnabled) await modules['/scripts/personas.js'].startAutomaticLifecycle();
    })().catch(diagnostic);
    window.addEventListener('pagehide', () => { clearTimeout(timer); });
}

export function serverExtensionBootstrap(payload: Omit<Parameters<typeof installServerExtensionHost>[0], 'events' | 'hostModules' | 'presetSettingKeys' | 'startupModules'> & { startupModules?: readonly string[] }, browserGeneration?: typeof installBrowserGeneration, browserPrompts?: typeof installBrowserPromptInjection, browserMacros?: typeof installBrowserMacros, browserDisplay?: typeof installBrowserDisplay, browserCharacter?: typeof installBrowserCharacter, browserSlash?: typeof installBrowserSlash, browserPresets?: typeof installBrowserPresets, browserPersonas?: typeof installBrowserPersonas, browserFiles?: typeof installBrowserFiles, browserHistory?: typeof installBrowserHistory, browserChat?: typeof installBrowserChat, browserAudio?: typeof installBrowserAudio, browserWorldbook?: typeof installBrowserWorldbook) {
    const data = { ...payload, events: event_types, hostModules: EXTENSION_HOST_MODULES, startupModules: payload.startupModules ?? extensionHostStartupModules(payload.bundle.modules), presetSettingKeys: PRESET_SETTING_KEYS, presetSettingControls: PRESET_SETTING_CONTROLS };
    return `(${installExtensionStorage.toString()})(window);\n` + Object.values(payload.bundle.libraries).map(source => String(source)).join('\n;\n') + `\n;(${installServerExtensionHost.toString()})(${JSON.stringify(data)}, ${installExtensionRuntime.toString()}, ${installExtensionCompatibility.toString()}, ((w, host) => (${installExtensionOpenAI.toString()})(w, host, ${restorePromptMessages.toString()})), ${installExtensionPresets.toString()}, ${installExtensionRegex.toString()}, ${installExtensionScript.toString()}, ${installExtensionCleanup.toString()}, ${browserGeneration ? browserGeneration.toString() : 'undefined'}, ${browserPrompts ? browserPrompts.toString() : 'undefined'}, ${browserMacros ? browserMacros.toString() : 'undefined'}, ${browserDisplay ? browserDisplay.toString() : 'undefined'}, ${browserCharacter ? browserCharacter.toString() : 'undefined'}, ${browserSlash ? browserSlash.toString() : 'undefined'}, ${browserPresets ? browserPresets.toString() : 'undefined'}, ${browserPersonas ? browserPersonas.toString() : 'undefined'}, ${installExtensionMedia.toString()}, ${browserFiles ? browserFiles.toString() : 'undefined'}, ${browserHistory ? browserHistory.toString() : 'undefined'}, ${browserChat ? browserChat.toString() : 'undefined'}, ${browserAudio ? browserAudio.toString() : 'undefined'}, ${browserWorldbook ? browserWorldbook.toString() : 'undefined'}, ${installBrowserAvatarZoom.toString()}, ${installBrowserWorldInfo.toString()}, ${createWorldInfoGraphCodec.toString()}, ${WorldInfoTimedEffects.toString()}, ${uploadSourceTextAttachments.toString()}, ${createNativeFunctionToolRegistry.toString()}, ${payload.browserContext && payload.dataEnabled ? installBrowserDataBank.toString() : 'undefined'}, ${extractSourceEpub.toString()}, ${extractSourcePdf.toString()});`;
}
