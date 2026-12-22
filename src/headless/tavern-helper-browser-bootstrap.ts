import { EXTENSION_HOST_MODULES } from './extension-host-contract.js';
import { serverExtensionBootstrap } from './extension-host.js';
import { installBrowserGeneration } from './tavern-helper-browser-generation-bootstrap.js';
import { installBrowserPromptInjection } from './tavern-helper-browser-prompts-bootstrap.js';
import { installBrowserMacros } from './extension-runtime/browser-macros.js';
import { installBrowserDisplay } from './extension-runtime/browser-display.js';
import { browserDisplayLibrary } from './tavern-helper-browser-library.js';
import { installBrowserCharacter } from './tavern-helper-browser-character-bootstrap.js';
import { installBrowserSlash } from './tavern-helper-browser-slash-bootstrap.js';
import { installBrowserPresets } from './tavern-helper-browser-presets-bootstrap.js';
import { installBrowserPersonas } from './tavern-helper-browser-personas-bootstrap.js';
import { installBrowserFiles } from './extension-runtime/browser-files.js';
import { installBrowserHistory } from './extension-runtime/browser-history.js';
import { installBrowserChat } from './tavern-helper-browser-chat-bootstrap.js';
import { installBrowserWorldbook } from './tavern-helper-browser-worldbook-bootstrap.js';
import { installBrowserAudio } from './tavern-helper-browser-audio-bootstrap.js';

type BrowserDocumentHostPayload = Parameters<typeof serverExtensionBootstrap>[0];
export type BrowserExtensionChatMessage = { index: number; name: string; isUser: boolean; isSystem?: boolean; html: string };
export type BrowserExtensionDocumentPayload = BrowserDocumentHostPayload & {
    capabilities: readonly string[];
    nonce: string;
    chatMessages?: readonly BrowserExtensionChatMessage[];
    chatRevision?: string;
    avatarImages?: Readonly<Record<string, string>>;
    unavailablePersonaAvatar?: string;
};

// Source style.css/st-tailwind.css and QuickReply primitives, not the upstream SPA.
// A first layer lets the inspected package and caller styles override these defaults.
const SOURCE_SHELL_STYLE = `@layer source-shell {
    :root {
        color-scheme: dark;
        --transparent: transparent;
        --black30a: rgba(0, 0, 0, .3); --black50a: rgba(0, 0, 0, .5); --black70a: rgba(0, 0, 0, .7);
        --white20a: rgba(255, 255, 255, .2); --white30a: rgba(255, 255, 255, .3); --white100: white;
        --grey10: rgb(25, 25, 25); --grey30: rgb(75, 75, 75); --grey50: rgb(125, 125, 125);
        --grey5020a: rgba(125, 125, 125, .2); --grey5050a: rgba(125, 125, 125, .5);
        --crimson70a: rgba(100, 0, 0, .7); --crimson-hover: rgba(150, 50, 50, .5); --warning: rgba(255, 0, 0, .9);
        --SmartThemeBodyColor: rgb(220, 220, 210); --SmartThemeEmColor: rgb(145, 145, 145);
        --SmartThemeUnderlineColor: rgb(188, 231, 207); --SmartThemeQuoteColor: rgb(225, 138, 36);
        --SmartThemeBlurTintColor: rgb(23, 23, 23); --SmartThemeChatTintColor: rgb(23, 23, 23);
        --SmartThemeShadowColor: rgba(0, 0, 0, .5); --SmartThemeBorderColor: rgba(0, 0, 0, .5);
        --interactable-outline-color: var(--white100);
        --mainFontSize: 15px; --mainFontFamily: sans-serif; --monoFontFamily: 'Courier New', Consolas, monospace;
        --animation-duration-2x: 200ms;
    }
    body { margin: 0; padding: 12px; color: var(--SmartThemeBodyColor); background: var(--SmartThemeBlurTintColor); font: var(--mainFontSize)/1.4 var(--mainFontFamily); }
    #dialogue_del_mes { display: flex; justify-content: center; gap: .75em; padding-block: .5em; }
    #chat > .mes > .del_checkbox { width: 1.25em; height: 1.25em; cursor: pointer; }
    #chat > .mes.selected:has(> .del_checkbox) { outline: 2px solid var(--SmartThemeQuoteColor, currentColor); outline-offset: -2px; }
    body.bubblechat .mes { padding: 10px; border-radius: 10px; margin-bottom: 5px; border: 1px solid var(--SmartThemeBorderColor); background-color: var(--SmartThemeBotMesBlurTintColor, rgba(60, 60, 60, .3)); }
    body.bubblechat .mes[is_user="true"] { background-color: var(--SmartThemeUserMesBlurTintColor, var(--black30a)); }
    body.documentstyle #chat .mes:not(.last_mes) { padding: 5px 10px 0; }
    body.documentstyle .last_mes { padding-top: 0; }
    body.documentstyle #chat .mes .mes_text { padding: 0; margin-left: 20px; }
    body.documentstyle #chat .mes .mes_block { margin-right: 30px; }
    body.documentstyle #chat .last_mes .mes_text { min-height: 70px; }
    body.documentstyle #chat .last_mes .swipe_left { left: 5px; }
    body.documentstyle #chat .mes .mesAvatarWrapper, body.documentstyle #chat .mes .mes_block .ch_name :is(.name_text, .timestamp, .timestamp-icon),
    body.documentstyle .mes:not(.last_mes) .ch_name .mes_buttons { display: none !important; }
    body.documentstyle #chat .mes_block .ch_name { min-height: unset; }
    button, input, select, textarea { font: inherit; }
    .flex-container { display: flex; gap: 5px; flex-wrap: wrap; }
    .justifySpaceBetween { justify-content: space-between; }
    .alignItemsBaseline { align-items: baseline !important; }
    .alignitemscenter, .alignItemsCenter { align-items: center; }
    .flex1 { flex: 1; }
    .flexGap5 { gap: 5px; }
    .interactable { border-radius: 5px; }
    .interactable:focus-visible { outline: 1px solid var(--interactable-outline-color); }
    .text_pole { background: var(--black30a); color: var(--SmartThemeBodyColor); border: 1px solid var(--SmartThemeBorderColor); border-radius: 5px; font-family: var(--mainFontFamily); padding: 3px 5px; width: 100%; margin: 5px 0; height: fit-content; }
    .menu_button { color: var(--SmartThemeBodyColor); background: var(--SmartThemeBlurTintColor); border: 1px solid var(--SmartThemeBorderColor); border-radius: 5px; padding: 3px 5px; width: min-content; cursor: pointer; margin: 5px 0; transition: var(--animation-duration-2x); display: flex; align-items: center; justify-content: center; text-align: center; }
    .menu_button_icon { display: flex; align-items: center; width: fit-content; gap: 5px; }
    .menu_button_icon span { font-size: calc(var(--mainFontSize) * .9); }
    .menu_button:not(.disabled):not([disabled]):hover, .menu_button:not(.disabled):not([disabled]).active { background: var(--white30a); }
    .menu_button.disabled, .menu_button[disabled] { opacity: .5; cursor: not-allowed; pointer-events: none; }
    .icon-svg { fill: currentColor; width: auto; height: 14px; aspect-ratio: 1; place-self: center; }
    .mes_reasoning_header > .icon-svg { display: none; }
    .popup { display: flex; flex-direction: column; max-width: 100%; max-height: 100%; color: var(--SmartThemeBodyColor); background: var(--SmartThemeBlurTintColor); border: 1px solid var(--SmartThemeBorderColor); border-radius: 10px; padding: 10px; box-shadow: 0 0 20px var(--SmartThemeShadowColor); }
    .popup.action-loader-modal > .popup-content { flex: 1; display: grid; place-items: center; margin: 0; outline: none; }
    .popup.action-loader-modal::backdrop { background: rgb(0 0 0 / 52%); }
    #loader #load-spinner { width: 2rem; height: 2rem; border: 3px solid currentColor; border-right-color: transparent; border-radius: 50%; animation: loader-turn .85s linear infinite; }
    #loader #load-spinner::before { content: none; }
    @keyframes loader-turn { to { transform: rotate(1turn); } }
    @media (prefers-reduced-motion: reduce) { #loader #load-spinner { animation: none; } }
    .action-loader-toast { display: flex; align-items: center; gap: .75rem; }
    .action-loader-message { flex: 1; overflow-wrap: anywhere; }
    .action-loader-stop { padding: .35rem .65rem; color: inherit; background: transparent; border: 1px solid currentColor; border-radius: .35rem; cursor: pointer; }
    .action-loader-stop:hover, .action-loader-stop:focus-visible { background: rgb(0 0 0 / 25%); }
    .popup:has(.dataBankAttachments) { width: min(52rem, 94dvw); }
    .popup:has(.dataBankAttachments) > .popup-content { flex: 1; }
    .dataBankAttachments, .bankNotepad { text-align: left; overflow-wrap: anywhere; }
    .bankNotepad .text_pole { box-sizing: border-box; }
    .dataBankAttachments h2 { margin: 0 0 .5rem; }
    .dataBankAttachments :is(h3, .bankActions, .bankFilters, .attachmentListItem, .bankBulk:not([hidden])) { display: flex; align-items: center; flex-wrap: wrap; gap: .4rem; }
    .dataBankAttachments h3 { margin: 1rem 0 .4rem; color: var(--SmartThemeUnderlineColor); font-size: 1.05em; }
    .dataBankAttachments :is(h3 span, .attachmentSearch, .bankFile) { min-width: 0; flex: 1 1 10rem; }
    .dataBankAttachments :is(button, select, input[type=search]) { color: inherit; border: 1px solid var(--white20a); border-radius: 5px; background: var(--grey10); padding: .28rem .5rem; }
    .dataBankAttachments button { cursor: pointer; font-size: .92rem; }
    .dataBankAttachments button:hover { background: var(--grey30); }
    .dataBankAttachments .attachmentListItem { padding: .45rem 0; border-top: 1px solid var(--white20a); }
    .dataBankAttachments .attachmentListItemName { display: block; max-width: 100%; background: transparent; border: 0; text-align: left; padding: .15rem 0; font-size: 1em; overflow-wrap: anywhere; text-decoration: underline; text-underline-offset: 3px; }
    .bankFile small { margin-right: .6rem; opacity: .8; }
    .dataBankAttachments .bankDisabled, .bankStatus { color: var(--SmartThemeQuoteColor); }
    .dataBankAttachments .deleteAttachmentButton, .bankBulk .bulkActionDelete { color: #ffb7ac; }
    .bankBulk, .bankStatus:not(:empty) { margin-top: .55rem; }
    #qr--bar { outline: none; margin: 0; display: flex; align-items: center; justify-content: center; width: 100%; max-width: 100%; overflow-x: auto; order: 1; position: relative; }
    #qr--bar > .qr--buttons, #qr--popout > .qr--body > .qr--buttons { --qr--color: transparent; margin: 0; padding: 0; display: flex; justify-content: center; flex-wrap: wrap; gap: 5px; width: 100%; }
    #qr--bar > .qr--buttons > .qr--buttons, #qr--popout > .qr--body > .qr--buttons > .qr--buttons { display: contents; }
    #qr--bar > .qr--buttons .qr--button, #qr--popout > .qr--body > .qr--buttons .qr--button { border-radius: 10px; margin: 3px 0; position: relative; }
    @media (prefers-reduced-motion: reduce) { :root { --animation-duration-2x: 0ms; } }
}`;

const IMPLEMENTED_CAPABILITIES: Record<string, true> = { dom: true, data: true, network: true, audio: true, generation: true, 'live-chat': true, 'persona-auto': true, files: true, downloads: true, send: true };
export const MAX_BROWSER_CHAT_MESSAGES = 500;
const MAX_BROWSER_AVATAR_IMAGES = 34; // 32 group members, the source catalog-first avatar and selected Persona.
export const MAX_BROWSER_AVATAR_BYTES = 24 * 1024 * 1024;
const MAX_CHAT_MESSAGES = MAX_BROWSER_CHAT_MESSAGES;
const MAX_CHAT_HTML_BYTES = 8 * 1024 * 1024;

function scriptJson(value: unknown): string {
    const json = JSON.stringify(value);
    if (json === undefined) throw new TypeError('Browser extension document contains a value that cannot be serialized.');
    return json.replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
}

function validateCapabilities(capabilities: readonly string[]): void {
    if (!Array.isArray(capabilities) || capabilities.length > 32) throw new TypeError('Browser extension capabilities must be a bounded string list.');
    for (const capability of capabilities) {
        if (typeof capability !== 'string' || capability.length > 64) throw new TypeError('Browser extension capabilities must be a bounded string list.');
        if (!Object.hasOwn(IMPLEMENTED_CAPABILITIES, capability)) throw new Error(`Browser extension capability "${capability}" is not implemented by the real browser realm.`);
    }
    if (capabilities.includes('files') && !capabilities.includes('data')) throw new TypeError('Account file mutations require explicit data approval.');
    if (capabilities.includes('persona-auto') && !capabilities.includes('data')) throw new TypeError('Automatic Persona lifecycle requires explicit data approval.');
    if (capabilities.includes('audio') && !capabilities.includes('data')) throw new TypeError('Native browser audio requires explicit data approval.');
    if (capabilities.includes('send') && (!capabilities.includes('data') || !capabilities.includes('generation'))) throw new TypeError('Source QuickReply sends require explicit data and generation approval.');
    if (capabilities.includes('live-chat') && !capabilities.includes('data')) throw new TypeError('Live chat rendering requires explicit data approval.');
}

function validateChatMessages(messages: readonly BrowserExtensionChatMessage[] | undefined): readonly BrowserExtensionChatMessage[] {
    if (messages === undefined) return [];
    if (!Array.isArray(messages) || messages.length > MAX_CHAT_MESSAGES) throw new TypeError('Browser extension chat view exceeds its message limit.');
    let totalBytes = 0;
    const indexes = new Set<number>();
    for (const message of messages) {
        if (!message || typeof message !== 'object' || !Number.isSafeInteger(message.index) || message.index < 0 || typeof message.name !== 'string' || message.name.length > 256 || typeof message.isUser !== 'boolean' || (message.isSystem !== undefined && typeof message.isSystem !== 'boolean') || typeof message.html !== 'string') {
            throw new TypeError('Browser extension chat view contains an invalid message.');
        }
        if (indexes.has(message.index)) throw new TypeError('Browser extension chat view contains a duplicate message index.');
        indexes.add(message.index);
        for (let index = 0; index < message.html.length; index++) {
            const code = message.html.charCodeAt(index);
            if (code < 0x80) totalBytes++;
            else if (code < 0x800) totalBytes += 2;
            else if (code >= 0xd800 && code <= 0xdbff && index + 1 < message.html.length && message.html.charCodeAt(index + 1) >= 0xdc00 && message.html.charCodeAt(index + 1) <= 0xdfff) { totalBytes += 4; index++; }
            else totalBytes += 3;
            if (totalBytes > MAX_CHAT_HTML_BYTES) throw new RangeError('Browser extension chat view exceeds its HTML size limit.');
        }
    }
    return messages;
}

/** Builds a deterministic, opaque-origin HTML document for the real browser extension runtime. */
export function browserExtensionDocument(payload: BrowserExtensionDocumentPayload): string {
    validateCapabilities(payload.capabilities);
    if (payload.capabilities.includes('generation') && !payload.capabilities.includes('data')) throw new TypeError('Managed browser generation requires account-data approval.');
    if (!/^[0-9a-f]{32}$/i.test(payload.nonce)) throw new TypeError('Browser extension document nonce must be 32 hexadecimal characters.');
    if (payload.chatRevision !== undefined && (typeof payload.chatRevision !== 'string' || payload.chatRevision.length > 256)) throw new TypeError('Browser extension chat revision is invalid.');

    const messages = validateChatMessages(payload.chatMessages);
    const avatarImages = payload.avatarImages ?? {};
    if (Object.keys(avatarImages).length > MAX_BROWSER_AVATAR_IMAGES || Object.values(avatarImages).reduce((bytes, url) => bytes + (typeof url === 'string' ? Buffer.byteLength(url) : 0), 0) > MAX_BROWSER_AVATAR_BYTES || Object.entries(avatarImages).some(([file, url]) => !/^(?:characters\/[^/\\\0]{1,512}|User Avatars\/[^/\\\0]{0,512})$/.test(file) || typeof url !== 'string' || url.length > 6 * 1024 * 1024 || !/^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/.test(url))) throw new TypeError('Invalid or oversized native browser avatar images. Nothing has been truncated.');
    if (payload.unavailablePersonaAvatar !== undefined && (typeof payload.unavailablePersonaAvatar !== 'string' || !/^[^/\\\0]{1,512}$/.test(payload.unavailablePersonaAvatar))) throw new TypeError('Invalid unavailable Persona image identity.');
    const nonce = payload.nonce.toLowerCase();
    const networkEnabled = payload.capabilities.includes('network');
    const channel = scriptJson(payload.channel);
    const scriptNonce = scriptJson(nonce);
    const allowedModuleUrls = [...new Set([
        ...Object.keys(payload.bundle.modules),
        ...EXTENSION_HOST_MODULES.map(path => `https://extension.invalid${path}`),
    ])];
    const allowedFrameLibraryUrls = Object.keys(payload.bundle.frameLibraries ?? {});
    const initialMessages = scriptJson(messages);
    const initialRevision = scriptJson(payload.chatRevision ?? '');

    const shim = `(() => {
const expectedChannel = ${channel};
const nonce = ${scriptNonce};
const allowedModules = new Set(${scriptJson(allowedModuleUrls)});
const allowedFrameLibraries = new Set(${scriptJson(allowedFrameLibraryUrls)});
const moduleSources = Object.create(null);
const avatarImages = ${scriptJson(avatarImages)};
// An inspected missing identity has no pixels. Keep its file fragment for
// source callers without sending a relative image request to the host.
const unavailablePersonaAvatar = ${scriptJson(payload.unavailablePersonaAvatar ?? null)};
if (unavailablePersonaAvatar !== null) avatarImages['User Avatars/' + unavailablePersonaAvatar] = 'data:,';
window.__extensionSetPersonaAvatar = (file, image) => {
    if (typeof file !== 'string' || !file.length || file.length > 512 || file.includes('/') || file.includes(String.fromCharCode(92)) || file.includes(String.fromCharCode(0))) throw new TypeError('Invalid native Persona avatar identity.');
    if (image !== null && (typeof image !== 'string' || image.length > 6 * 1024 * 1024 || !/^data:image\\/png;base64,[A-Za-z0-9+/]+={0,2}$/.test(image))) throw new TypeError('Invalid native Persona avatar image.');
    avatarImages['User Avatars/' + file] = image ?? 'data:,';
};
window.__extensionChatLimit = ${MAX_BROWSER_CHAT_MESSAGES};
window.__extensionThumbnailUrl = (type, file) => {
    if (type !== 'avatar' && type !== 'persona' || typeof file !== 'string') throw new TypeError('Unsupported native avatar identity.');
    // Source iframe rendering asks for the empty identity when the catalog is
    // empty. Preserve its missing-image URL; do not invent pixels or grant a file.
    if (type === 'avatar' && file === '') return '/thumbnail?type=avatar&file=';
    const key = (type === 'avatar' ? 'characters/' : 'User Avatars/') + file;
    if (!Object.hasOwn(avatarImages, key)) throw new Error('Avatar was not included in this selected browser context.');
    return avatarImages[key] + '#file=' + encodeURIComponent(file);
};
function avatarPath(url) {
    const path = String(url).trim().replace(/^\\.\\//, '').replace(/^\\//, '');
    if (!path.startsWith('thumbnail?')) return decodeURIComponent(path);
    const query = new URLSearchParams(path.slice('thumbnail?'.length));
    const type = query.get('type'), file = query.get('file');
    if ((type !== 'avatar' && type !== 'persona') || file === null || query.getAll('type').length !== 1 || query.getAll('file').length !== 1) throw new TypeError('Unsupported native avatar identity.');
    if (type === 'avatar' && file === '') return path;
    return (type === 'avatar' ? 'characters/' : 'User Avatars/') + file;
}
function avatarImage(url) {
    try {
        const key = avatarPath(url);
        if (Object.hasOwn(avatarImages, key)) return avatarImages[key];
        const stock = window.__extensionStockAvatars;
        return stock && Object.hasOwn(stock, key) ? stock[key] : null;
    } catch { return null; }
}
window.__extensionAvatarUrl = url => {
    if (typeof url !== 'string' || /^(?:data:|blob:|https?:)/i.test(url)) return url;
    const image = avatarImage(url);
    if (image) return image;
    let path;
    try { path = avatarPath(url); } catch { return url; }
    if (/^(?:characters|User Avatars)\\//.test(path)) throw new Error('Avatar was not included in this selected browser context.');
    if (/^img\\/(?:ai4|five|quill|user-default)\\.png$/.test(path)) throw new Error('Stock avatar pixel library is unavailable.');
    return url;
};
function rewriteAvatarCss(css) {
    return String(css).replace(/url\\((['"]?)([^)]*?)\\1\\)/gi, (match, _quote, url) => {
        const image = avatarImage(url);
        return image ? 'url("' + image + '")' : match;
    });
}
const moduleUrls = new Map();
const frameLibraryUrls = new Map();
const inboundTypes = new Set(['provider-status', 'generation-state', 'collect-prompts', 'result', 'chat-view']);
const outboundTypes = new Set(['diagnostic', 'dirty', 'resource', 'save', 'ready', 'prompt-snapshot', 'realm-lifecycle']);
const handlers = new Set();
const embedding = window.parent;
const maxBridgeBytes = 32 * 1024 * 1024;
function withinMessageLimit(value) {
    let text;
    try { text = JSON.stringify(value); } catch { return false; }
    if (typeof text !== 'string' || text.length > maxBridgeBytes) return false;
    let bytes = 0;
    for (let index = 0; index < text.length; index++) {
        const code = text.charCodeAt(index);
        if (code < 0x80) bytes++;
        else if (code < 0x800) bytes += 2;
        else if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length && text.charCodeAt(index + 1) >= 0xdc00 && text.charCodeAt(index + 1) <= 0xdfff) { bytes += 4; index++; }
        else bytes += 3;
        if (bytes > maxBridgeBytes) return false;
    }
    return true;
}
const embeddingFacade = Object.freeze({
    postMessage(message) {
        if (!message || typeof message !== 'object' || !outboundTypes.has(message.type) || !withinMessageLimit(message)) return false;
        embedding.postMessage({ ...message, channel: expectedChannel }, '*');
        return true;
    },
    onMessage(listener) {
        if (typeof listener !== 'function') throw new TypeError('Extension message listener must be a function.');
        handlers.add(listener);
        return () => handlers.delete(listener);
    },
});
Object.defineProperty(window, '__extensionEmbedding', { value: embeddingFacade, configurable: false, writable: false });
Object.defineProperty(window, 'parent', { value: window, configurable: false, writable: false });
window.addEventListener('message', event => {
    if (event.source !== embedding) return;
    event.stopImmediatePropagation();
    const message = event.data;
    if (!message || typeof message !== 'object' || message.channel !== expectedChannel || !inboundTypes.has(message.type) || !withinMessageLimit(message)) return;
    for (const listener of [...handlers]) {
        try { listener(message); } catch (error) { console.error('Extension host message handler failed.', error); }
    }
}, true);
function notifyLifecycle(type) {
    try { embedding.postMessage({ channel: expectedChannel, type: 'realm-lifecycle', event: type }, '*'); } catch { /* parent teardown */ }
}
window.addEventListener('pagehide', () => notifyLifecycle('pagehide'), { once: true });
window.addEventListener('freeze', () => notifyLifecycle('freeze'), { once: true });
window.__extensionModuleSources = moduleSources;
window.__registerModule = (specifier, source) => {
    if (typeof specifier !== 'string' || !allowedModules.has(specifier) || typeof source !== 'string') throw new Error('Unregistered extension module.');
    if (moduleUrls.has(specifier)) {
        if (moduleSources[specifier] !== source) throw new Error('Extension module registration cannot be replaced.');
        return;
    }
    const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
    moduleSources[specifier] = source;
    moduleUrls.set(specifier, url);
};
window.__registerFrameLibrary = (specifier, source) => {
    if (typeof specifier !== 'string' || !allowedFrameLibraries.has(specifier) || typeof source !== 'string') throw new Error('Unregistered iframe library.');
    if (frameLibraryUrls.has(specifier)) {
        if (frameLibraryUrls.get(specifier).source !== source) throw new Error('Iframe library registration cannot be replaced.');
        return;
    }
    const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
    frameLibraryUrls.set(specifier, { source, url });
};
// VueUse's root panel loader assigns script.src dynamically, outside srcdoc.
// Reuse only the exact reviewed library mappings; other URLs retain browser policy.
const scriptPrototype = Object.getPrototypeOf(document.createElement('script'));
const scriptSrc = Object.getOwnPropertyDescriptor(scriptPrototype, 'src');
const scriptSetAttribute = scriptPrototype.setAttribute;
function localScriptUrl(value) {
    const url = String(value);
    return frameLibraryUrls.get(url)?.url ?? url;
}
if (scriptSrc && scriptSrc.set && scriptSrc.get) {
    Object.defineProperty(scriptPrototype, 'src', {
        configurable: true, enumerable: scriptSrc.enumerable,
        get() { return scriptSrc.get.call(this); },
        set(value) { scriptSrc.set.call(this, localScriptUrl(value)); },
    });
}
scriptPrototype.setAttribute = function(name, value) {
    if (String(name).toLowerCase() === 'src') value = localScriptUrl(value);
    return scriptSetAttribute.call(this, name, value);
};
let importMapInstalled = false;
function installImportMap() {
    if (importMapInstalled) return;
    const imports = Object.create(null);
    for (const [specifier, url] of moduleUrls) imports[specifier] = url;
    const script = document.createElement('script');
    script.type = 'importmap';
    script.nonce = nonce;
    script.textContent = JSON.stringify({ imports });
    document.head.append(script);
    importMapInstalled = true;
}
window.__extensionImport = specifier => {
    if (typeof specifier !== 'string' || !moduleUrls.has(specifier)) return Promise.reject(new Error('Unregistered extension entry module.'));
    installImportMap();
    return import(specifier);
};
function rewriteSrcdoc(source) {
    const template = document.createElement('template');
    template.innerHTML = String(source);
    for (const style of template.content.querySelectorAll('style')) style.textContent = rewriteAvatarCss(style.textContent);
    for (const element of template.content.querySelectorAll('[style]')) element.setAttribute('style', rewriteAvatarCss(element.getAttribute('style')));
    for (const image of template.content.querySelectorAll('img[src]')) {
        const avatar = avatarImage(image.getAttribute('src'));
        if (avatar) image.setAttribute('src', avatar);
    }
    for (const script of template.content.querySelectorAll('script')) {
        script.nonce = nonce;
        script.setAttribute('nonce', nonce);
        const original = script.getAttribute('src');
        const local = original && frameLibraryUrls.get(original);
        if (local) script.setAttribute('src', local.url);
    }
    const container = document.createElement('div');
    container.append(template.content);
    return container.innerHTML;
}
// HTML Blob navigation from an opaque data origin cannot load its parent's
// blob scripts. Retain source URL ownership/revocation while navigating known
// HTML through srcdoc, which inherits the source root's origin.
const NativeBlob = Blob;
const frameHtml = new WeakMap();
const frameHtmlUrls = new Map();
window.Blob = class Blob extends NativeBlob {
    constructor(parts = [], options = {}) {
        const html = typeof options.type === 'string' && options.type.toLowerCase() === 'text/html' && Array.isArray(parts) && parts.every(part => typeof part === 'string') ? rewriteSrcdoc(parts.join('')) : undefined;
        if (html !== undefined) {
            parts = [html];
        }
        super(parts, options);
        if (html !== undefined) frameHtml.set(this, html);
    }
};
const nativeCreateObjectURL = URL.createObjectURL.bind(URL);
const nativeRevokeObjectURL = URL.revokeObjectURL?.bind(URL);
URL.createObjectURL = blob => {
    const url = nativeCreateObjectURL(blob);
    const html = frameHtml.get(blob);
    if (html !== undefined) frameHtmlUrls.set(url, html);
    return url;
};
URL.revokeObjectURL = url => {
    frameHtmlUrls.delete(String(url));
    nativeRevokeObjectURL?.(url);
};
const iframePrototype = HTMLIFrameElement.prototype;
const srcdoc = Object.getOwnPropertyDescriptor(iframePrototype, 'srcdoc');
const iframeSrc = Object.getOwnPropertyDescriptor(iframePrototype, 'src');
function navigateFrame(frame, value) {
    const html = frameHtmlUrls.get(String(value));
    if (html !== undefined && srcdoc?.set) srcdoc.set.call(frame, html);
    else if (frame.hasAttribute('srcdoc')) frame.removeAttribute('srcdoc');
}
if (iframeSrc?.set && iframeSrc.get) {
    Object.defineProperty(iframePrototype, 'src', {
        configurable: true, enumerable: iframeSrc.enumerable,
        get() { return iframeSrc.get.call(this); },
        set(value) { navigateFrame(this, value); iframeSrc.set.call(this, value); },
    });
}
if (srcdoc && srcdoc.set && srcdoc.get) {
    Object.defineProperty(iframePrototype, 'srcdoc', {
        configurable: true, enumerable: srcdoc.enumerable,
        get() { return srcdoc.get.call(this); },
        set(value) { srcdoc.set.call(this, rewriteSrcdoc(value)); },
    });
}
const originalSetAttribute = iframePrototype.setAttribute;
iframePrototype.setAttribute = function(name, value) {
    if (String(name).toLowerCase() === 'src') navigateFrame(this, value);
    if (String(name).toLowerCase() === 'srcdoc') value = rewriteSrcdoc(value);
    return originalSetAttribute.call(this, name, value);
};
function mountChatMessages(input, revision) {
    if (!Array.isArray(input) || input.length > ${MAX_CHAT_MESSAGES}) throw new TypeError('Invalid native chat view.');
    const indexes = new Set();
    const fragment = document.createDocumentFragment();
    const mounted = [];
    for (const message of input) {
        if (!message || typeof message !== 'object' || !Number.isSafeInteger(message.index) || message.index < 0 || typeof message.name !== 'string' || message.name.length > 256 || typeof message.isUser !== 'boolean' || (message.isSystem !== undefined && typeof message.isSystem !== 'boolean') || typeof message.html !== 'string') throw new TypeError('Invalid native chat message.');
        if (indexes.has(message.index)) throw new TypeError('Duplicate native chat message index.');
        indexes.add(message.index);
        const item = document.createElement('div');
        item.className = message.isUser ? 'mes user_mes' : 'mes';
        item.setAttribute('mesid', String(message.index));
        if (message.isUser) item.setAttribute('is_user', 'true');
        if (message.isSystem) item.setAttribute('is_system', 'true');
        item.setAttribute('ch_name', message.name);
        const text = document.createElement('div');
        text.className = 'mes_text';
        text.innerHTML = message.html;
        item.append(text);
        // Real source refreshOneMessage owns the selected swipe text. Keep a
        // read-only target, not unbridged swipe or generation action buttons.
        const counter = document.createElement('span');
        counter.className = 'swipes-counter';
        item.append(counter);
        fragment.append(item);
        mounted.push({ index: message.index, isUser: message.isUser });
    }
    const chat = document.getElementById('chat');
    if (!chat) throw new Error('Native chat container is unavailable.');
    chat.replaceChildren(fragment);
    if (typeof revision === 'string' && revision.length <= 256) chat.setAttribute('data-revision', revision);
    else chat.removeAttribute('data-revision');
    return mounted;
}
window.__mountExtensionChat = mountChatMessages;
window.__initialExtensionChatEvents = mountChatMessages(${initialMessages}, ${initialRevision});
})();`;

    const hostPayload: BrowserDocumentHostPayload = {
        bundle: payload.bundle,
        startupModules: payload.startupModules,
        settings: payload.settings,
        channel: payload.channel,
        readOnly: payload.readOnly,
        locale: payload.locale,
        generationState: payload.generationState,
        promptInjectionEnabled: payload.promptInjectionEnabled,
        networkEnabled,
        audioEnabled: payload.capabilities.includes('audio') && payload.capabilities.includes('data'),
        browserContext: true,
        dataEnabled: payload.capabilities.includes('data'),
        ...(payload.capabilities.includes('data') ? { quickReplyCombined: payload.quickReplyCombined } : {}),
        personaAutoEnabled: payload.capabilities.includes('persona-auto') && payload.capabilities.includes('data'),
        filesEnabled: payload.capabilities.includes('files') && payload.capabilities.includes('data'),
        downloadsEnabled: payload.capabilities.includes('downloads'),
        browserGenerationEnabled: payload.capabilities.includes('generation') && payload.capabilities.includes('data'),
        browserSendEnabled: payload.capabilities.includes('send'),
        liveChatEnabled: payload.capabilities.includes('live-chat') && payload.capabilities.includes('data'),
        ...(payload.capabilities.includes('generation') && payload.capabilities.includes('data') ? { proxyPresetNames: payload.proxyPresetNames } : {}),
    };
    const hostProgram = browserDisplayLibrary() + '\n;' + serverExtensionBootstrap(hostPayload, installBrowserGeneration, installBrowserPromptInjection, installBrowserMacros, installBrowserDisplay, installBrowserCharacter, installBrowserSlash, installBrowserPresets, installBrowserPersonas, installBrowserFiles, installBrowserHistory, installBrowserChat, installBrowserAudio, installBrowserWorldbook);
    const loader = `(() => { const script = document.createElement('script'); script.nonce = ${scriptNonce}; script.textContent = ${scriptJson(hostProgram)}; document.head.append(script); script.remove(); })();`;
    const csp = [
        "default-src 'none'",
        `script-src 'nonce-${nonce}' 'unsafe-eval' blob:${networkEnabled ? ' http: https:' : ''}`,
        `style-src 'unsafe-inline' blob:${networkEnabled ? ' http: https:' : ''}`,
        `img-src data: blob:${networkEnabled ? ' http: https:' : ''}`,
        `font-src data: blob:${networkEnabled ? ' http: https:' : ''}`,
        `connect-src ${networkEnabled ? 'http: https: ws: wss: blob: data:' : "'none'"}`,
        `media-src ${networkEnabled ? 'data: blob: http: https:' : "'none'"}`,
        "object-src 'none'",
        `worker-src ${networkEnabled ? 'blob: http: https:' : "'none'"}`,
        "base-uri 'none'",
        "form-action 'none'",
        "frame-src 'self' blob: data:",
        "child-src 'self' blob: data:",
    ].join('; ');
    return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp}"><style nonce="${nonce}">${SOURCE_SHELL_STYLE}#script_pause,#script_stop{display:none}#form_sheld.isExecutingCommandsFromChatInput #script_pause,#form_sheld.isExecutingCommandsFromChatInput #script_stop{display:inline-block}#script_pause .script-resume{display:none}#form_sheld.script_paused #script_pause .script-pause{display:none}#form_sheld.script_paused #script_pause .script-resume{display:inline}#send_textarea{background-image:linear-gradient(90deg,color-mix(in srgb,currentColor,transparent 85%) var(--prog,0%),transparent var(--prog,0%))}</style></head><body><div id="top-settings-holder"><main id="extensions_settings"></main></div><div id="top-bar"><details><summary>Extension tools</summary><div id="extensionsMenu"></div></details></div><button type="button" id="option_settings" hidden aria-expanded="true" aria-controls="top-settings-holder top-bar">Show extension panels</button>
<select hidden id="chat_display" aria-label="Chat display"><option value="0">Flat</option><option value="1">Bubbles</option><option value="2">Document</option></select>
<div id="movingDivs"></div><div id="chat"></div><div id="form_sheld"><form id="send_form" aria-label="Script controls"><label for="send_textarea">Script message input</label><textarea id="send_textarea" name="script_message" aria-label="Script message input"></textarea><button type="button" id="script_pause"><span class="script-pause">Pause script</span><span class="script-resume">Resume script</span></button><button type="button" id="script_stop">Stop script</button></form></div><script nonce="${nonce}">${shim}</script><script nonce="${nonce}">${loader}</script></body></html>`;
}

