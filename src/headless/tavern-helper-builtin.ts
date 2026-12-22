import { randomUUID } from 'node:crypto';
import { imageSize } from 'image-size';

import type { NativeHelperHost } from './tavern-helper-host-types.js';
import type { NativeDisplayCommand } from './tavern-helper-display-transport.js';
import type { MessageCollection } from './prompt-runtime/compat/engine.js';
import type { HelperSelection } from './tavern-helper-runtime-types.js';
import type { HeadlessSession } from './session.js';
import { isTerminal, listGenerations } from './generation-store.js';
import { parseRegexFromString } from './world-info-runtime/compat/engine.js';
import { renderNativeMarkdown } from './native-markdown.js';
import type { NativePromptManager as SourcePromptManager, Prompt, PromptCollection } from './prompt-runtime/compat/manager.js';
export { NATIVE_MARKDOWN_POLICY } from './native-markdown.js';

const IMAGE_MAX_BYTES = 20 * 1024 * 1024;
const IMAGE_DATA_URL_MAX_CHARS = Math.ceil(IMAGE_MAX_BYTES / 3) * 4 + 64;
const IMAGE_TYPES_BY_MIME: Record<string, readonly string[]> = Object.freeze({
    'image/bmp': ['bmp'],
    'image/gif': ['gif'],
    'image/jpeg': ['jpg'],
    'image/png': ['png'],
    'image/tiff': ['tiff'],
    'image/webp': ['webp'],
});

type ParsedImageDataUrl = { mimeType: string; encoded: string; byteLength: number };
type ImageDimensions = { width: number; height: number; type?: string };

/** The local raster-image budget applied before any binary parsing. */
export const NATIVE_IMAGE_MAX_BYTES = IMAGE_MAX_BYTES;

/** Status for every member exposed by the source builtin object. */
export const NATIVE_BUILTIN_STATUS = Object.freeze({
    addOneMessage: 'native-connected-transient-message-and-swipe-visibility',
    copyText: 'native-bounded-connected-client-clipboard-write',
    duringGenerating: 'native-live-generation-query',
    getImageTokenCost: 'native-bounded-raster-estimate',
    getVideoTokenCost: 'source-fixed-estimate',
    parseRegexFromString: 'native-world-info-parser',
    promptManager: 'source-prompt-queries-preparation-and-native-snapshot',
    reloadAndRenderChatWithoutEvents: 'source-render-events-for-confirmed-native-view',
    reloadChatWithoutEvents: 'native-bounded-connected-client-refresh',
    reloadEditor: 'native-connected-world-info-editor',
    reloadEditorDebounced: 'native-connected-trailing-world-info-reload',
    renderMarkdown: 'native-safe-showdown-policy',
    renderPromptManager: 'native-connected-prompt-order-and-preview',
    renderPromptManagerDebounced: 'native-connected-trailing-prompt-render',
    saveSettings: 'flush-only',
    uuidv4: 'native',
});

export type NativeBuiltinContext = {
    session: Readonly<HeadlessSession>;
    selection: Readonly<HelperSelection>;
};

type NativePromptQueries = Pick<SourcePromptManager, 'getPromptById' | 'getPromptIndexById' | 'getPromptOrderForCharacter' | 'getPromptOrderEntry' | 'getPromptsForCharacter' | 'isPromptDisabledForActiveCharacter' | 'getActiveGroupCharacters' | 'isPromptInspectionAllowed' | 'isPromptDeletionAllowed' | 'isPromptEditAllowed' | 'isPromptToggleAllowed' | 'isValidName' | 'sanitizeName'>;

type MessageOptions = { type?: string; insertBefore?: number | null; insertAfter?: number | null; forceId?: number | null; scroll?: boolean; showSwipes?: boolean };

export type NativeBuiltinOptions = {
    addOneMessage?: (source: object, message: NonNullable<NativeDisplayCommand['message']>, showSwipes: boolean, assertOwner: () => void) => void;
    /** Wait for the host's existing queued persistence; this is not a settings mutator. */
    flushSettings?: () => Promise<void>;
    /** Optional authoritative query when the caller already has a core live-generation observation. */
    isSelectedChatGenerating?: (context: NativeBuiltinContext) => boolean;
    /** An explicitly named, read-only native prompt snapshot bridge. */
    promptManagerSnapshot?: () => unknown | Promise<unknown>;
    promptMessages?: () => MessageCollection | null;
    /** Schedule against the current display lease, without returning preview data. */
    renderPromptManager?: (preview: boolean, debounced: boolean, assertOwner: () => void) => void;
    reloadEditor?: (file: string, loadIfNotSelected: boolean, debounced: boolean, assertOwner: () => void) => void;
    /** Prepare a detached source collection using this runtime's macro context. */
    promptCollection?: (generationType?: unknown) => PromptCollection;
    /** Prepare one caller-owned prompt without collection enables or triggers. */
    preparePrompt?: (prompt: Partial<Prompt>, original?: unknown) => Prompt;
    /** Read a fresh detached source settings view, or just the selected group descriptor. */
    promptManagerQueries?: (groupOnly: boolean) => NativePromptQueries;
    /** Await a confirmed bounded clipboard write through the connected native display. */
    copyText?: (text: string) => Promise<void>;
    /** Refresh the committed client view; optional render callbacks must recheck this owner guard. */
    reloadChat?: (render: boolean, assertActive: () => void) => Promise<void>;
};
export interface NativePromptManager extends NativePromptQueries {
    readonly messages: MessageCollection | null;
    readonly tokenUsage: number | undefined;
    readonly overriddenPrompts: string[];
    render(afterTryGenerate?: boolean): void;
    renderDebounced(afterTryGenerate?: boolean): void;
    getSnapshot(): Promise<unknown>;
    getPromptCollection(generationType?: unknown): PromptCollection;
    preparePrompt(prompt: Partial<Prompt>, original?: unknown): Prompt;
}

export interface NativeBuiltinApi {
    addOneMessage(message: Record<string, unknown>, options?: MessageOptions): void;
    copyText(text: string): Promise<void>;
    duringGenerating(): boolean;
    getImageTokenCost(dataUrl: string, quality: 'low' | 'auto' | 'high'): Promise<number>;
    getVideoTokenCost(dataUrl: string): Promise<number>;
    parseRegexFromString(input: string): RegExp | null;
    promptManager: NativePromptManager;
    reloadAndRenderChatWithoutEvents(): Promise<void>;
    reloadChatWithoutEvents(): Promise<void>;
    reloadEditor(file: string, loadIfNotSelected?: boolean): void;
    reloadEditorDebounced(file: string, loadIfNotSelected?: boolean): void;
    renderMarkdown(markdown: string): string;
    renderPromptManager: NativePromptManager['render'];
    renderPromptManagerDebounced: NativePromptManager['renderDebounced'];
    saveSettings(): Promise<void>;
    uuidv4(): string;
}

type OwnerGuard = {
    session: HeadlessSession;
    handle: string;
    root: string;
    selection: HelperSelection;
};

function captureOwner(host: NativeHelperHost): OwnerGuard {
    host.assertActive();
    const session = host.session();
    return { session, handle: session.handle, root: session.directories.root, selection: { ...host.selection() } };
}

function recheckOwner(host: NativeHelperHost, guard: OwnerGuard) {
    host.assertActive();
    const session = host.session();
    const selection = host.selection();
    if (session.handle !== guard.handle || session.directories.root !== guard.root || guard.selection.presetName !== selection.presetName || guard.selection.characterId !== selection.characterId || guard.selection.groupId !== selection.groupId || guard.selection.chatId !== selection.chatId) {
        throw new Error('Tavern Helper owner or selection changed while the builtin operation was pending.');
    }
}

function unsupported(name: string): never {
    throw new Error(`Native builtin ${name} is unsupported in headless mode.`);
}

function parseImageDataUrl(dataUrl: string): ParsedImageDataUrl {
    if (typeof dataUrl !== 'string') throw new TypeError('Image input must be a bounded local base64 data URL.');
    if (dataUrl.length > IMAGE_DATA_URL_MAX_CHARS) throw new RangeError(`Image data URL exceeds the ${IMAGE_MAX_BYTES}-byte native limit.`);

    const match = /^data:(image\/(?:bmp|gif|jpeg|png|tiff|webp));base64,/i.exec(dataUrl);
    if (!match) throw new TypeError('Only supported local raster image data URLs are accepted.');

    const mimeType = match[1].toLowerCase();
    const encoded = dataUrl.slice(match[0].length);
    if (encoded.length === 0) throw new TypeError('Image data URL has no image bytes.');
    if (encoded.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)) {
        throw new TypeError('Image data URL has invalid base64 bytes.');
    }
    const padding = encoded.endsWith('==') ? 2 : encoded.endsWith('=') ? 1 : 0;
    const byteLength = encoded.length / 4 * 3 - padding;
    if (!Number.isSafeInteger(byteLength) || byteLength < 1) throw new TypeError('Image data URL has invalid base64 bytes.');
    if (byteLength > IMAGE_MAX_BYTES) throw new RangeError(`Image data URL exceeds the ${IMAGE_MAX_BYTES}-byte native limit.`);

    return { mimeType, encoded, byteLength };
}

function getImageDimensions(parsed: ParsedImageDataUrl): ImageDimensions {
    const bytes = Buffer.from(parsed.encoded, 'base64');
    if (bytes.byteLength !== parsed.byteLength) throw new TypeError('Image data URL has invalid base64 bytes.');

    let dimensions: ImageDimensions;
    try {
        dimensions = imageSize(bytes);
    } catch {
        throw new TypeError('Image data URL does not contain a valid supported image.');
    }

    if (!IMAGE_TYPES_BY_MIME[parsed.mimeType]?.includes(String(dimensions.type ?? '').toLowerCase())) {
        throw new TypeError('Image data URL MIME type does not match its image bytes.');
    }
    if (!Number.isSafeInteger(dimensions.width) || dimensions.width <= 0 || !Number.isSafeInteger(dimensions.height) || dimensions.height <= 0) {
        throw new TypeError('Image dimensions must be positive safe integers.');
    }
    return dimensions;
}

async function getImageTokenCost(dataUrl: string, quality: 'low' | 'auto' | 'high'): Promise<number> {
    // Source low quality is a constant estimate: never inspect or decode the input.
    if (quality === 'low') return 85;
    const parsed = parseImageDataUrl(dataUrl);

    const dimensions = getImageDimensions(parsed);
    if (quality === 'auto' && dimensions.width <= 512 && dimensions.height <= 512) return 85;

    // Preserve the source implementation's two successive shortest-side scales
    // and its round/ceil ordering, including its documented algorithm mismatch.
    const firstScale = 2048 / Math.min(dimensions.width, dimensions.height);
    const scaledWidth = Math.round(dimensions.width * firstScale);
    const scaledHeight = Math.round(dimensions.height * firstScale);
    const secondScale = 768 / Math.min(scaledWidth, scaledHeight);
    const finalWidth = Math.round(scaledWidth * secondScale);
    const finalHeight = Math.round(scaledHeight * secondScale);
    const squares = Math.ceil(finalWidth / 512) * Math.ceil(finalHeight / 512);
    return 85 + 170 * squares;
}

function isLiveGeneration(host: NativeHelperHost, options: NativeBuiltinOptions) {
    const guard = captureOwner(host);
    let active: boolean;
    if (options.isSelectedChatGenerating) {
        active = options.isSelectedChatGenerating({ session: guard.session, selection: guard.selection });
        if (typeof active !== 'boolean') throw new TypeError('The selected-chat generation query must return a boolean.');
    } else {
        const { characterId, groupId, chatId } = guard.selection;
        if (!(groupId ?? characterId) || !chatId) return false;
        const matches = (targetKind: 'character' | 'group') => {
            let before = '';
            for (;;) {
                const page = listGenerations(guard.session.handle, guard.session.directories, {
                    ...(targetKind === 'character' ? { characterId } : {}), chatId, limit: 100, unresolvedOnly: true, targetKind, before,
                });
                if (page.generations.some(generation => generation.chatId === chatId && !isTerminal(generation.status))) return true;
                if (!page.hasMore || !page.nextBefore) return false;
                before = page.nextBefore;
            }
        };
        active = matches(groupId ? 'group' : 'character');
    }
    recheckOwner(host, guard);
    return active;
}

function createPromptManager(host: NativeHelperHost, options: NativeBuiltinOptions): NativePromptManager {
    const query = <T>(read: (manager: NativePromptQueries) => T, groupOnly = false): T => {
        const guard = captureOwner(host);
        if (!options.promptManagerQueries) throw new Error('Native promptManager queries are unavailable.');
        const result = read(options.promptManagerQueries(groupOnly));
        recheckOwner(host, guard);
        return result;
    };
    const render = (preview: boolean, debounced: boolean) => {
        const owner = captureOwner(host);
        if (!options.renderPromptManager) throw new Error('Native builtin renderPromptManager requires a connected display callback.');
        options.renderPromptManager(preview === true, debounced, () => recheckOwner(host, owner));
    };
    const facade = Object.freeze({
        get messages() {
            const guard = captureOwner(host);
            const messages = options.promptMessages?.() ?? null;
            recheckOwner(host, guard);
            return messages;
        },
        get tokenUsage() {
            const guard = captureOwner(host);
            const messages = options.promptMessages?.() ?? null;
            recheckOwner(host, guard);
            return messages?.getTokens();
        },
        get overriddenPrompts() {
            const guard = captureOwner(host);
            const messages = options.promptMessages?.() as (MessageCollection & { overriddenPrompts?: string[] }) | undefined;
            recheckOwner(host, guard);
            return structuredClone(messages?.overriddenPrompts ?? []);
        },
        render: (afterTryGenerate = true) => render(afterTryGenerate, false),
        renderDebounced: (afterTryGenerate = true) => render(afterTryGenerate, true),
        getPromptById: (identifier: unknown) => query(manager => manager.getPromptById(identifier)),
        getPromptIndexById: (identifier: unknown) => query(manager => manager.getPromptIndexById(identifier)),
        getPromptOrderForCharacter: (character: unknown) => query(manager => manager.getPromptOrderForCharacter(character)),
        getPromptOrderEntry: (character: unknown, identifier: unknown) => query(manager => manager.getPromptOrderEntry(character, identifier)),
        getPromptsForCharacter: (character: unknown, onlyEnabled = false) => query(manager => manager.getPromptsForCharacter(character, onlyEnabled)),
        isPromptDisabledForActiveCharacter: (identifier: unknown) => query(manager => manager.isPromptDisabledForActiveCharacter(identifier)),
        getActiveGroupCharacters: () => query(manager => manager.getActiveGroupCharacters(), true),
        isPromptInspectionAllowed: (prompt: Prompt) => query(manager => manager.isPromptInspectionAllowed(prompt)),
        isPromptDeletionAllowed: (prompt: Prompt) => query(manager => manager.isPromptDeletionAllowed(prompt)),
        isPromptEditAllowed: (prompt: Prompt) => query(manager => manager.isPromptEditAllowed(prompt)),
        isPromptToggleAllowed: (prompt: Prompt) => query(manager => manager.isPromptToggleAllowed(prompt)),
        isValidName: (name: string) => query(manager => manager.isValidName(name)),
        sanitizeName: (name: string) => query(manager => manager.sanitizeName(name)),
        preparePrompt(prompt: Partial<Prompt>, original?: unknown) {
            const guard = captureOwner(host);
            if (!options.preparePrompt) throw new Error('Native promptManager preparation is unavailable.');
            const prepared = options.preparePrompt(prompt, original);
            recheckOwner(host, guard);
            return prepared;
        },
        getPromptCollection(generationType?: unknown) {
            const guard = captureOwner(host);
            if (!options.promptCollection) throw new Error('Native promptManager collection is unavailable.');
            const collection = options.promptCollection(generationType);
            recheckOwner(host, guard);
            return collection;
        },
        async getSnapshot() {
            if (!options.promptManagerSnapshot) throw new Error('Native promptManager snapshot is unavailable.');
            const guard = captureOwner(host);
            const snapshot = await options.promptManagerSnapshot();
            recheckOwner(host, guard);
            return structuredClone(snapshot);
        },
    });
    return new Proxy(facade, {
        get(target, property, receiver) {
            if (Reflect.has(target, property)) return Reflect.get(target, property, receiver);
            if (typeof property === 'symbol') return Reflect.get(target, property, receiver);
            return unsupported(`promptManager.${property}`);
        },
        set() { return unsupported('promptManager mutation'); },
        defineProperty() { return unsupported('promptManager mutation'); },
        deleteProperty() { return unsupported('promptManager mutation'); },
    });
}

/** Construct the headless-safe subset of the JS-Slash-Runner builtin surface. */
export function createNativeBuiltinApi(host: NativeHelperHost, options: NativeBuiltinOptions = {}): NativeBuiltinApi {
    const promptManager = createPromptManager(host, options);
    const reloadEditor = (file: string, loadIfNotSelected: boolean, debounced: boolean) => {
        const owner = captureOwner(host);
        if (!options.reloadEditor) throw new Error('Native builtin reloadEditor requires a connected display callback.');
        options.reloadEditor(file, loadIfNotSelected === true, debounced, () => recheckOwner(host, owner));
    };
    const reloadChat = async (render: boolean) => {
        const guard = captureOwner(host);
        if (!guard.selection.characterId || guard.selection.groupId || !guard.selection.chatId) return;
        if (!options.reloadChat) throw new Error('Native builtin reloadChatWithoutEvents requires a connected display refresh callback.');
        const assertActive = () => recheckOwner(host, guard);
        if (options.flushSettings) {
            await options.flushSettings();
            assertActive();
        }
        await options.reloadChat(render, assertActive);
        assertActive();
    };
    return {
        addOneMessage(source, { type, insertAfter, insertBefore, forceId, scroll = true, showSwipes = true } = {}) {
            const owner = captureOwner(host);
            if (!options.addOneMessage) throw new Error('Native builtin addOneMessage requires a connected display callback.');
            const { name = '', is_user, is_system } = source;
            const mes = (source.extra as { display_text?: unknown } | undefined)?.display_text || source.mes;
            if (typeof name !== 'string' || name.length > 256 || typeof mes !== 'string' || mes.length > 65_536 || typeof scroll !== 'boolean' || typeof showSwipes !== 'boolean') throw new TypeError('Invalid native display message.');
            const message: NonNullable<NativeDisplayCommand['message']> = { name, mes, isUser: Boolean(is_user), isSystem: Boolean(is_system), swipe: type === 'swipe', scroll };
            const indexes = { forceId, insertAfter, insertBefore };
            for (const key of ['forceId', 'insertAfter', 'insertBefore'] as const) {
                const id = indexes[key];
                if (id == null) continue;
                if (!Number.isSafeInteger(id) || id < 0 || id > 10_000) throw new RangeError('Invalid native display message index.');
                message[key] = id;
            }
            if (message.swipe) {
                source.swipe_id ??= 0;
                source.swipes ??= [source.mes];
            }
            recheckOwner(host, owner);
            options.addOneMessage(source, message, showSwipes, () => recheckOwner(host, owner));
        },
        async copyText(text: string) {
            if (typeof text !== 'string' || text.length > 65_536) throw new Error('Native builtin copyText requires text up to 65536 characters.');
            if (!options.copyText) throw new Error('Native builtin copyText requires a connected display clipboard callback.');
            const guard = captureOwner(host);
            await options.copyText(text);
            recheckOwner(host, guard);
        },
        duringGenerating: () => isLiveGeneration(host, options),
        getImageTokenCost,
        getVideoTokenCost: async (_dataUrl: string) => 1000,
        parseRegexFromString,
        promptManager,
        async reloadAndRenderChatWithoutEvents() { await reloadChat(true); },
        reloadChatWithoutEvents: () => reloadChat(false),
        reloadEditor: (file, loadIfNotSelected = false) => reloadEditor(file, loadIfNotSelected, false),
        reloadEditorDebounced: (file, loadIfNotSelected = false) => reloadEditor(file, loadIfNotSelected, true),
        renderMarkdown: renderNativeMarkdown,
        renderPromptManager: promptManager.render,
        renderPromptManagerDebounced: promptManager.renderDebounced,
        async saveSettings() {
            if (!options.flushSettings) throw new Error('Native builtin saveSettings requires the host persistence flush callback.');
            const guard = captureOwner(host);
            await options.flushSettings();
            recheckOwner(host, guard);
        },
        uuidv4: () => randomUUID(),
    };
}
