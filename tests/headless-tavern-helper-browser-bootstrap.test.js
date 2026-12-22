import fs from 'node:fs';
import { parseHTML } from 'linkedom';
import ts from 'typescript';
import { describe, expect, jest, test } from '@jest/globals';

const source = fs.readFileSync(new URL('../src/headless/tavern-helper-browser-bootstrap.ts', import.meta.url), 'utf8');
const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } });
const audioSource = fs.readFileSync(new URL('../src/headless/tavern-helper-browser-audio-bootstrap.ts', import.meta.url), 'utf8');
const { outputText: audioOutputText } = ts.transpileModule(audioSource, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } });
const audioModule = {};
new Function('exports', audioOutputText)(audioModule);
let lastHostPayload;
let lastHostInstallers;
const chatInstaller = function installBrowserChat() {};
const audioInstaller = function installBrowserAudio() {};
const worldbookInstaller = function installBrowserWorldbook() {};
const bootstrap = {};
new Function('exports', 'require', outputText)(bootstrap, specifier => {
    if (specifier.endsWith('extension-host-contract.js')) return { EXTENSION_HOST_MODULES: [] };
    if (specifier.endsWith('extension-host.js')) return { serverExtensionBootstrap: (payload, ...installers) => { lastHostPayload = payload; lastHostInstallers = installers; return `globalThis.__hostPayload = ${JSON.stringify(payload)};`; } };
    if (specifier.endsWith('tavern-helper-browser-generation-bootstrap.js')) return { installBrowserGeneration() {} };
    if (specifier.endsWith('tavern-helper-browser-prompts-bootstrap.js')) return { installBrowserPromptInjection() {} };
    if (specifier.endsWith('extension-runtime/browser-macros.js')) return { installBrowserMacros() {} };
    if (specifier.endsWith('extension-runtime/browser-display.js')) return { installBrowserDisplay() {} };
    if (specifier.endsWith('tavern-helper-browser-library.js')) return { browserDisplayLibrary: () => '' };
    if (specifier.endsWith('tavern-helper-browser-character-bootstrap.js')) return { installBrowserCharacter() {} };
    if (specifier.endsWith('tavern-helper-browser-slash-bootstrap.js')) return { installBrowserSlash() {} };
    if (specifier.endsWith('tavern-helper-browser-presets-bootstrap.js')) return { installBrowserPresets() {} };
    if (specifier.endsWith('tavern-helper-browser-personas-bootstrap.js')) return { installBrowserPersonas() {} };
    if (specifier.endsWith('extension-runtime/browser-files.js')) return { installBrowserFiles() {} };
    if (specifier.endsWith('extension-runtime/browser-history.js')) return { installBrowserHistory() {} };
    if (specifier.endsWith('tavern-helper-browser-chat-bootstrap.js')) return { installBrowserChat: chatInstaller };
    if (specifier.endsWith('tavern-helper-browser-audio-bootstrap.js')) return { installBrowserAudio: audioInstaller };
    if (specifier.endsWith('tavern-helper-browser-worldbook-bootstrap.js')) return { installBrowserWorldbook: worldbookInstaller };
    throw new Error(`Unexpected bootstrap dependency: ${specifier}`);
});
const { browserExtensionDocument } = bootstrap;
const bundle = {
    extensionId: 'runner', name: 'runner', namespace: 'runner', version: '1.0.0', isTavernHelper: false, base: '/', entries: ['https://extension.invalid/entry.js'],
    modules: { 'https://extension.invalid/entry.js': 'globalThis.__entry = true;' }, templates: {}, css: [], html: '',
    frameLibraries: { 'https://cdn.example/library.js': 'globalThis.__library = true;' },
    libraries: { jquery: '', handlebars: '', purify: '' }, activate: 'activate',
};
const payload = (overrides = {}) => ({
    bundle,
    settings: {},
    channel: 'owner-channel',
    readOnly: true,
    locale: 'en',
    generationState: { isSendPress: false, isGroupGenerating: false },
    proxyPresetNames: ['Named'],
    promptInjectionEnabled: false,
    capabilities: ['dom', 'data'],
    nonce: '0123456789abcdef0123456789abcdef',
    ...overrides,
});

describe('real browser extension bootstrap document', () => {
    test.each([
        ['dom', 'network', 'send'], ['dom', 'network', 'data', 'send'], ['dom', 'network', 'generation', 'send'],
    ])('refuses source sends without independently selected data and generation approvals %j', (...capabilities) => {
        expect(() => browserExtensionDocument(payload({ capabilities }))).toThrow('Source QuickReply sends require explicit data and generation approval');
    });
    test('accepts independently selected source sending without introducing a fake source send button', () => {
        const { document } = parseHTML(browserExtensionDocument(payload({ capabilities: ['dom', 'network', 'data', 'generation', 'send'] })));
        expect(document.getElementById('send_textarea')).not.toBeNull();
        expect(document.getElementById('send_but')).toBeNull();
    });
    test('keeps untrusted bundled and chat HTML inside escaped script data with a deny-by-default policy', () => {
        const injected = '</script><img id="script-breakout" src=x onerror="alert(1)"><script id="second-breakout">alert(2)';
        const html = browserExtensionDocument(payload({
            settings: { attack: injected },
            bundle: { ...bundle, modules: { ...bundle.modules, 'https://extension.invalid/entry.js': injected }, frameLibraries: { 'https://cdn.example/library.js': injected } },
            chatMessages: [{ index: 7, name: 'Ada', isUser: false, html: injected }],
            chatRevision: 'rev-7',
        }));
        const { document } = parseHTML(html);
        expect(document.querySelector('#script-breakout')).toBeNull();
        expect(document.querySelector('#second-breakout')).toBeNull();
        expect(document.querySelectorAll('script')).toHaveLength(2);
        expect(document.getElementById('chat')).not.toBeNull();
        expect(document.getElementById('extensions_settings')).not.toBeNull();
        const csp = document.querySelector('meta[http-equiv="Content-Security-Policy"]').getAttribute('content');
        expect(csp).toContain("default-src 'none'");
        expect(csp).toContain("connect-src 'none'");
        expect(csp).toContain("worker-src 'none'");
        expect(csp).toContain("form-action 'none'");
    });

    test('resolves selected avatar pixels and fixed packaged stock paths without widening consent', () => {
        const character = 'data:image/png;base64,Y2hhcmFjdGVy';
        const persona = 'data:image/png;base64,cGVyc29uYQ==';
        const encodedName = 'A & B+%.png', encodedImage = 'data:image/png;base64,cGl4ZWxz';
        const html = browserExtensionDocument(payload({ avatarImages: { 'characters/Ada.png': character, ['characters/' + encodedName]: encodedImage, 'User Avatars/reader.png': persona }, chatMessages: [
            { index: 0, name: 'Ada', isUser: false, html: '<strong>Approved greeting</strong>' },
            { index: 1, name: 'User', isUser: true, html: '<strong>Approved user</strong>' },
            { index: 2, name: 'SillyTavern System', isUser: false, isSystem: true, html: '<strong>Approved system</strong>' },
        ] }));
        const { window, document } = parseHTML(html);
        const shim = document.querySelector('script').textContent;
        const iframePrototype = window.HTMLIFrameElement.prototype;
        const scriptPrototype = Object.getPrototypeOf(document.createElement('script'));
        const descriptors = [[iframePrototype, 'src'], [iframePrototype, 'srcdoc'], [iframePrototype, 'setAttribute'], [scriptPrototype, 'src'], [scriptPrototype, 'setAttribute']].map(([object, key]) => [object, key, Object.getOwnPropertyDescriptor(object, key)]);
        try {
        new Function('window', 'document', 'HTMLIFrameElement', 'URL', shim)(window, document, window.HTMLIFrameElement, { createObjectURL() {} });
        const rows = [...document.querySelectorAll('#chat > .mes')];
        expect(rows.map(row => row.getAttribute('mesid'))).toEqual(['0', '1', '2']);
        expect(rows.map(row => row.getAttribute('is_user'))).toEqual([null, 'true', null]);
        expect(rows.map(row => row.getAttribute('is_system'))).toEqual([null, null, 'true']);
        expect(rows.map(row => row.querySelector('.mes_text strong').textContent)).toEqual(['Approved greeting', 'Approved user', 'Approved system']);
        expect(rows.map(row => row.querySelectorAll('.swipes-counter').length)).toEqual([1, 1, 1]);
        expect(rows.map(row => row.querySelector('.swipes-counter').textContent)).toEqual(['', '', '']);
        expect(document.querySelector('#chat button, #chat .mes_swipe_picker, #chat [onclick]')).toBeNull();
        for (const url of ['characters/Ada.png', './characters/Ada.png', '/characters/Ada.png']) expect(window.__extensionAvatarUrl(url)).toBe(character);
        expect(window.__extensionThumbnailUrl('avatar', '')).toBe('/thumbnail?type=avatar&file=');
        expect(() => window.__extensionThumbnailUrl('avatar', 'missing.png')).toThrow('not included');
        expect(window.__extensionAvatarUrl('User%20Avatars/reader.png')).toBe(persona);
        for (const prefix of ['', './', '/']) {
            expect(window.__extensionAvatarUrl(prefix + 'thumbnail?type=avatar&file=Ada.png')).toBe(character);
            expect(window.__extensionAvatarUrl(prefix + 'thumbnail?file=reader.png&type=persona&t=123')).toBe(persona);
        }
        expect(window.__extensionAvatarUrl('/thumbnail?type=avatar&file=' + encodeURIComponent(encodedName))).toBe(encodedImage);
        expect(() => window.__extensionAvatarUrl('/thumbnail?type=avatar&file=A%2520%26%2520B%2B%25.png')).toThrow('not included');
        for (const url of ['/thumbnail?file=Ada.png', '/thumbnail?type=avatar', '/thumbnail?type=other&file=Ada.png', '/thumbnail?type=avatar&type=persona&file=Ada.png', '/thumbnail?type=avatar&file=Ada.png&file=reader.png']) expect(window.__extensionAvatarUrl(url)).toBe(url);
        for (const url of ['/thumbnail?type=avatar&file=missing.png', '/thumbnail?type=persona&file=missing.png']) expect(() => window.__extensionAvatarUrl(url)).toThrow('not included');
        expect(window.__extensionAvatarUrl('/thumbnail?type=avatar&file=')).toBe('/thumbnail?type=avatar&file=');
        expect(window.__extensionAvatarUrl('https://external.invalid/thumbnail?type=avatar&file=Ada.png')).toBe('https://external.invalid/thumbnail?type=avatar&file=Ada.png');
        for (const url of ['characters/missing.png', 'User%20Avatars/missing.png']) expect(() => window.__extensionAvatarUrl(url)).toThrow('not included');
        for (const url of [character, 'blob:approved-image', 'https://external.invalid/image.png']) expect(window.__extensionAvatarUrl(url)).toBe(url);
        window.__extensionSetPersonaAvatar('next.png', null);
        expect(window.__extensionThumbnailUrl('persona', 'next.png')).toBe('data:,#file=next.png');
        expect(window.__extensionAvatarUrl('User Avatars/next.png')).toBe('data:,');
        expect(() => window.__extensionSetPersonaAvatar('../next.png', null)).toThrow('identity');
        expect(() => window.__extensionSetPersonaAvatar('next.png', 'https://external.invalid/other.png')).toThrow('image');
        window.__extensionSetPersonaAvatar('next.png', character);
        expect(window.__extensionAvatarUrl('User Avatars/next.png')).toBe(character);
        expect(window.__extensionAvatarUrl('User Avatars/reader.png')).toBe(persona);
        expect(document.querySelector('meta[http-equiv="Content-Security-Policy"]').content).toContain("img-src data: blob:;");
        expect(() => window.__extensionAvatarUrl('img/five.png')).toThrow('Stock avatar pixel library is unavailable');
        const names = ['ai4.png', 'five.png', 'quill.png', 'user-default.png'];
        const stock = Object.freeze(Object.fromEntries(names.map(name => [`img/${name}`, 'data:image/png;base64,' + Buffer.from(name).toString('base64')])));
        Object.defineProperty(window, '__extensionStockAvatars', { value: stock });
        for (const name of names) {
            for (const prefix of ['', './', '/']) expect(window.__extensionAvatarUrl(prefix + 'img/' + name)).toBe(stock['img/' + name]);
            expect(window.__extensionAvatarUrl('img%2F' + name)).toBe(stock['img/' + name]);
        }
        expect(() => window.__extensionAvatarUrl('characters/unselected.png')).toThrow('not included');
        expect(() => window.__extensionAvatarUrl('User Avatars/unselected.png')).toThrow('not included');
        expect(window.__extensionAvatarUrl('img/unknown.png')).toBe('img/unknown.png');
        } finally {
            for (const [object, key, descriptor] of descriptors) { if (descriptor) Object.defineProperty(object, key, descriptor); else delete object[key]; }
        }
    });
    test('resolves root dynamic script property and attribute loads to the exact packaged library, leaving other URLs untouched', () => {
        const html = browserExtensionDocument(payload());
        const { window: domWindow, document } = parseHTML(html);
        const window = { parent: { postMessage() {} }, addEventListener() {} };
        const iframe = domWindow.HTMLIFrameElement.prototype;
        const iframeSource = Object.getOwnPropertyDescriptor(iframe, 'src');
        const iframeSrcdoc = Object.getOwnPropertyDescriptor(iframe, 'srcdoc');
        const iframeAttribute = Object.getOwnPropertyDescriptor(iframe, 'setAttribute');
        const prototype = Object.getPrototypeOf(document.createElement('script'));
        const src = Object.getOwnPropertyDescriptor(prototype, 'src');
        const attribute = Object.getOwnPropertyDescriptor(prototype, 'setAttribute');
        const sources = [];
        try {
            new Function('window', 'document', 'HTMLIFrameElement', 'URL', document.querySelector('script').textContent)(
                window, document, domWindow.HTMLIFrameElement, { createObjectURL: blob => { sources.push(blob); return `blob:library-${sources.length}`; } });
            const url = 'https://cdn.example/library.js', code = bundle.frameLibraries[url];
            window.__registerFrameLibrary(url, code);
            window.__registerFrameLibrary(url, code);
            expect(sources).toHaveLength(1);
            const property = document.createElement('script'); property.src = url;
            const attribute = document.createElement('script'); attribute.setAttribute('SRC', url);
            expect(property.getAttribute('src')).toBe('blob:library-1');
            expect(attribute.getAttribute('SRC')).toBe('blob:library-1');
            for (const unknown of [url + '?version=other', 'https://other.example/library.js']) {
                property.src = unknown; attribute.setAttribute('src', unknown);
                expect(property.src).toBe(unknown); expect(attribute.getAttribute('src')).toBe(unknown);
            }
            attribute.setAttribute('data-script-url', url);
            expect(attribute.getAttribute('data-script-url')).toBe(url);
            expect(() => window.__registerFrameLibrary(url, code + 'changed')).toThrow('cannot be replaced');
            expect(() => window.__registerFrameLibrary('https://other.example/library.js', code)).toThrow('Unregistered');
        } finally {
            if (src) Object.defineProperty(prototype, 'src', src);
            if (attribute) Object.defineProperty(prototype, 'setAttribute', attribute);
            else delete prototype.setAttribute;
            if (iframeSrcdoc) Object.defineProperty(iframe, 'srcdoc', iframeSrcdoc);
            else delete iframe.srcdoc;
            if (iframeSource) Object.defineProperty(iframe, 'src', iframeSource); else delete iframe.src;
            if (iframeAttribute) Object.defineProperty(iframe, 'setAttribute', iframeAttribute);
            else delete iframe.setAttribute;
        }
    });
    test('rewrites actual HTML Blob frame scripts and libraries while preserving non-HTML bytes', async () => {
        const { window: domWindow, document } = parseHTML(browserExtensionDocument(payload()));
        const window = { parent: { postMessage() {} }, addEventListener() {} };
        const iframe = domWindow.HTMLIFrameElement.prototype;
        const frameSrc = Object.getOwnPropertyDescriptor(iframe, 'src');
        const srcdoc = Object.getOwnPropertyDescriptor(iframe, 'srcdoc');
        const iframeAttribute = Object.getOwnPropertyDescriptor(iframe, 'setAttribute');
        const prototype = Object.getPrototypeOf(document.createElement('script'));
        const src = Object.getOwnPropertyDescriptor(prototype, 'src');
        const attribute = Object.getOwnPropertyDescriptor(prototype, 'setAttribute');
        const urls = { createObjectURL: () => 'blob:reviewed-library', revokeObjectURL() {} };
        try {
            new Function('window', 'document', 'HTMLIFrameElement', 'URL', document.querySelector('script').textContent)(window, document, domWindow.HTMLIFrameElement, urls);
            window.__registerFrameLibrary('https://cdn.example/library.js', bundle.frameLibraries['https://cdn.example/library.js']);
            const html = new window.Blob(['<script src="https://cdn.example/library.js"></scr', 'ipt><script>parent.frameEffect = true;</script><p>Frame content</p>'], { type: 'text/html' });
            expect(html).toBeInstanceOf(Blob);
            const frame = parseHTML(await html.text()).document;
            expect([...frame.querySelectorAll('script')].map(script => script.getAttribute('nonce'))).toEqual(['0123456789abcdef0123456789abcdef', '0123456789abcdef0123456789abcdef']);
            expect(frame.querySelector('script[src]').getAttribute('src')).toBe('blob:reviewed-library');
            expect(frame.querySelector('script:not([src])').textContent).toBe('parent.frameEffect = true;');
            expect(frame.querySelector('p').textContent).toBe('Frame content');
            const module = '<script>literal bytes, not HTML</script>';
            expect(await new window.Blob([module], { type: 'text/javascript' }).text()).toBe(module);
            const bytes = new Uint8Array([0, 1, 255, 13, 10]);
            expect(new Uint8Array(await new window.Blob([bytes], { type: 'video/webm' }).arrayBuffer())).toEqual(bytes);
            const url = urls.createObjectURL(html);
            const propertyFrame = document.createElement('iframe'); propertyFrame.src = url;
            expect(propertyFrame.src).toBe(url);
            expect(propertyFrame.srcdoc).toBe(await html.text());
            const attributeFrame = document.createElement('iframe'); attributeFrame.setAttribute('src', url);
            expect(attributeFrame.srcdoc).toBe(await html.text());
            urls.revokeObjectURL(url);
            const revokedFrame = document.createElement('iframe'); revokedFrame.src = url;
            expect(revokedFrame.hasAttribute('srcdoc')).toBe(false);
            propertyFrame.src = 'https://example.invalid/';
            expect(propertyFrame.hasAttribute('srcdoc')).toBe(false);
        } finally {
            if (frameSrc) Object.defineProperty(iframe, 'src', frameSrc); else delete iframe.src;
            if (src) Object.defineProperty(prototype, 'src', src);
            if (attribute) Object.defineProperty(prototype, 'setAttribute', attribute); else delete prototype.setAttribute;
            if (srcdoc) Object.defineProperty(iframe, 'srcdoc', srcdoc); else delete iframe.srcdoc;
            if (iframeAttribute) Object.defineProperty(iframe, 'setAttribute', iframeAttribute); else delete iframe.setAttribute;
        }
    });
    test('rejects a nonboolean system-role marker', () => {
        expect(() => browserExtensionDocument(payload({ chatMessages: [
            { index: 0, name: 'SillyTavern System', isUser: false, isSystem: 'true', html: 'safe text' },
        ] }))).toThrow('invalid message');
    });

    test('rejects unsupported capabilities and audio without account-data approval', () => {
        expect(() => browserExtensionDocument(payload({ capabilities: ['dom', 'network', 'audio'] }))).toThrow('explicit data approval');
        expect(() => browserExtensionDocument(payload({ capabilities: ['storage'] }))).toThrow('not implemented');
    });

    test('exposes approved native browser networking without opening document navigation', () => {
        const html = browserExtensionDocument(payload({ capabilities: ['dom', 'network'] }));
        const { document } = parseHTML(html);
        const csp = document.querySelector('meta[http-equiv="Content-Security-Policy"]').getAttribute('content');
        expect(csp).toContain('connect-src http: https: ws: wss: blob: data:');
        expect(csp).toContain("script-src 'nonce-0123456789abcdef0123456789abcdef' 'unsafe-eval' blob: http: https:");
        expect(lastHostPayload.networkEnabled).toBe(true);
        expect(csp).toContain("frame-src 'self' blob: data:;");
        expect(csp).toContain("form-action 'none'");
        expect(csp).toContain("object-src 'none'");
    });

    test('keeps managed generation separate from browser networking and requires account data', () => {
        browserExtensionDocument(payload({ capabilities: ['dom', 'network', 'data'] }));
        expect(lastHostPayload.browserGenerationEnabled).toBe(false);
        expect(lastHostPayload).not.toHaveProperty('proxyPresetNames');
        browserExtensionDocument(payload({ capabilities: ['dom', 'data', 'generation'] }));
        expect(lastHostPayload.browserGenerationEnabled).toBe(true);
        expect(lastHostPayload.networkEnabled).toBe(false);
        expect(lastHostPayload.proxyPresetNames).toEqual(['Named']);
        expect(() => browserExtensionDocument(payload({ capabilities: ['dom', 'network', 'generation'] }))).toThrow('requires account-data approval');
    });

    test('passes Audio before Worldbook after Chat while deriving authorities only from approved data', () => {
        for (const capabilities of [['dom'], ['dom', 'network', 'downloads'], ['dom', 'data'], ['dom', 'data', 'files'], ['dom', 'network', 'data', 'audio']]) {
            browserExtensionDocument(payload({ capabilities }));
            expect(lastHostInstallers).toHaveLength(13);
            expect(lastHostInstallers.at(-3)).toBe(chatInstaller);
            expect(lastHostInstallers.at(-2)).toBe(audioInstaller);
            expect(lastHostInstallers.at(-1)).toBe(worldbookInstaller);
            expect(lastHostPayload.browserContext).toBe(true);
            expect(lastHostPayload.dataEnabled).toBe(capabilities.includes('data'));
            expect(lastHostPayload.audioEnabled).toBe(capabilities.includes('audio') && capabilities.includes('data'));
            expect(lastHostPayload.browserGenerationEnabled).toBe(false);
            expect(lastHostPayload.liveChatEnabled).toBe(false);
        }
    });
    test('enables manual live chat without enabling other mutating domains', () => {
        browserExtensionDocument(payload({ capabilities: ['dom', 'network', 'data', 'live-chat'] }));
        expect(lastHostPayload).toMatchObject({ liveChatEnabled: true, filesEnabled: false, personaAutoEnabled: false, browserGenerationEnabled: false });
    });
    test.each(['generation', 'files', 'persona-auto'])('keeps live transcript rendering off unless explicitly approved for %s', domain => {
        browserExtensionDocument(payload({ capabilities: ['dom', 'network', 'data', domain] }));
        expect(lastHostPayload.liveChatEnabled).toBe(false);
        browserExtensionDocument(payload({ capabilities: ['dom', 'network', 'data', domain, 'live-chat'] }));
        expect(lastHostPayload.liveChatEnabled).toBe(true);
        expect(lastHostPayload.browserGenerationEnabled).toBe(domain === 'generation');
        expect(lastHostPayload.filesEnabled).toBe(domain === 'files');
        for (const capabilities of [['dom', 'network', 'live-chat'], ['dom', 'network', domain, 'live-chat']]) {
            const error = !capabilities.includes('data') && capabilities.includes('files') ? 'require explicit data approval'
                : !capabilities.includes('data') && capabilities.includes('persona-auto') ? 'Automatic Persona lifecycle requires explicit data approval'
                    : 'Live chat rendering requires explicit data approval';
            expect(() => browserExtensionDocument(payload({ capabilities }))).toThrow(error);
        }
    });

    test('requires explicit data approval for account file replacement and deletion', () => {
        expect(() => browserExtensionDocument(payload({ capabilities: ['dom', 'network', 'files'] }))).toThrow('require explicit data approval');
    });
    test('requires explicit data approval for automatic Persona lifecycle', () => {
        expect(() => browserExtensionDocument(payload({ capabilities: ['dom', 'network', 'persona-auto'] }))).toThrow('Automatic Persona lifecycle requires explicit data approval');
    });
    test('device downloads require their own approval, not account data or file mutation', () => {
        browserExtensionDocument(payload({ capabilities: ['dom', 'network', 'data', 'files'] }));
        expect(lastHostPayload.downloadsEnabled).toBe(false);
        browserExtensionDocument(payload({ capabilities: ['dom', 'network', 'downloads'] }));
        expect(lastHostPayload.downloadsEnabled).toBe(true);
        expect(lastHostPayload.dataEnabled).toBe(false);
        expect(lastHostPayload.filesEnabled).toBe(false);
    });

    test('rejects malformed chat snapshots before serializing a document', () => {
        expect(() => browserExtensionDocument(payload({ chatMessages: [{ index: 1, name: 'Ada', isUser: true, html: 'a' }, { index: 1, name: 'Ada', isUser: false, html: 'b' }] }))).toThrow('duplicate message index');
        expect(() => browserExtensionDocument(payload({ nonce: 'not-a-nonce' }))).toThrow('32 hexadecimal characters');
        expect(() => browserExtensionDocument(payload({ avatarImages: { '../secret.png': 'data:image/png;base64,aGVsbG8=' } }))).toThrow('avatar images');
        expect(() => browserExtensionDocument(payload({ avatarImages: { 'characters/Ada.png': 'data:image/svg+xml;base64,aGVsbG8=' } }))).toThrow('avatar images');
    });
});

describe('source browser audio helper bridge', () => {
    test('deduplicates imports, skips existing URLs and lowercases selected channels', async () => {
        const state = {
            settings: { revision: 'settings-1', enabled: true, bgm: { enabled: true, mode: 'repeat_all', muted: false, volume: 100 }, ambient: { enabled: true, mode: 'repeat_all', muted: false, volume: 100 } },
            playlist: { revision: 'playlist-1', bgm: [{ title: 'Existing', url: '/existing.ogg' }], ambient: [] },
            current: { bgm: { src: '', title: '', playing: false, progress: 0 }, ambient: { src: '', title: '', playing: false, progress: 0 } },
        };
        const calls = [];
        const host = { enabled: true, async request(operation, args) {
            calls.push({ operation, args });
            if (operation === 'audio.snapshot') return structuredClone(state);
            if (operation === 'audio.settings.save') {
                for (const channel of ['bgm', 'ambient']) if (args[channel]) Object.assign(state.settings[channel], args[channel]);
                state.settings.revision = `settings-${calls.length}`;
                return structuredClone(state.settings);
            }
            if (operation === 'audio.playlist.save') {
                const { channel, playlist, operation: method } = args;
                state.playlist = { ...state.playlist, revision: `playlist-${calls.length}`, [channel]: method === 'append' ? [...state.playlist[channel], ...playlist] : playlist };
                return structuredClone(state.playlist);
            }
            if (operation === 'audio.command') {
                const { channel, action, track, importTracks } = args;
                if (importTracks) state.playlist = { ...state.playlist, revision: `playlist-${calls.length}`, [channel]: [...state.playlist[channel], ...importTracks] };
                state.current[channel] = { src: track?.url ?? state.current[channel].src, title: track?.title ?? state.current[channel].title, playing: action !== 'pause', progress: 0 };
                return structuredClone(state);
            }
            throw new Error(`Unexpected audio request ${operation}`);
        } };
        const window = { TavernHelper: {}, addEventListener() {} };
        const adapter = audioModule.installBrowserAudio(window, host);
        await adapter.initialize();
        expect(calls.map(call => call.operation)).toEqual(['audio.snapshot']);

        await window.TavernHelper.audioImport({ type: 'bgm', play: false }, ' /existing.ogg, /new.ogg, /new.ogg ');
        expect(calls.at(-1)).toEqual({ operation: 'audio.playlist.save', args: {
            expectedRevision: 'playlist-1', channel: 'bgm', playlist: [{ url: '/new.ogg', title: 'new' }], operation: 'append',
        } });
        const afterAppend = calls.length;
        await window.TavernHelper.audioImport({ type: 'bgm', play: false }, '/existing.ogg,/new.ogg');
        expect(calls).toHaveLength(afterAppend);

        await window.TavernHelper.audioImport({ type: 'ambient', play: 'false' }, '/ambient.ogg');
        expect(calls.at(-1)).toEqual({ operation: 'audio.command', args: {
            action: 'play', channel: 'ambient', track: { url: '/ambient.ogg', title: 'ambient' }, importTracks: [{ url: '/ambient.ogg', title: 'ambient' }],
        } });
        await window.TavernHelper.audioSelect({ type: 'BGM' }, '/existing.ogg');
        expect(calls.at(-1)).toEqual({ operation: 'audio.command', args: {
            action: 'select', channel: 'bgm', track: { url: '/existing.ogg', title: 'Existing' },
        } });
        const beforeInvalidChannel = calls.length;
        await expect(window.TavernHelper.audioSelect({ type: 'invalid' }, '/invalid.ogg')).rejects.toThrow('Audio channel must be bgm or ambient.');
        expect(calls).toHaveLength(beforeInvalidChannel);
        for (const [mode, expected] of [['single', 'repeat_one'], ['repeat', 'repeat_all'], ['random', 'shuffle'], ['stop', 'play_one_and_stop']]) {
            expect(await window.TavernHelper.audioMode({ type: 'bgm', mode })).toBe('');
            expect(window.TavernHelper.getAudioSettings('bgm').mode).toBe(expected);
        }
        const beforeInvalidMode = calls.length;
        for (const input of [{ type: 'bgm', mode: 'invalid' }, { type: 'bgm', mode: 'constructor' }, { type: 'bgm', mode: 'SINGLE' }, { type: 'bgm' }, { type: 'BGM', mode: 'single' }]) {
            expect(await window.TavernHelper.audioMode(input)).toBe('');
        }
        expect(calls).toHaveLength(beforeInvalidMode);
        expect(window.TavernHelper.getAudioSettings('bgm').mode).toBe('play_one_and_stop');
        adapter.dispose();
    });
    test('source controllers normalize range strings, share model commands and discard late updates after unmount', async () => {
        const model = { src: '/one.wav', playing: false, progress: 0, enabled: true, playlist: [{ title: 'One', url: '/one.wav' }, { title: 'Two', url: '/two.wav' }] };
        const current = { src: model.src, title: 'One', playing: false, progress: 0 };
        const state = { settings: { revision: 'r', enabled: true }, playlist: null, current: { bgm: current, ambient: { src: '', title: '', playing: false, progress: 0 } } };
        const watchers = [], commands = [];
        const watch = (read, callback) => { const item = { read, callback, stop: jest.fn() }; watchers.push(item); return item.stop; };
        let settle;
        const window = { TavernHelper: {}, addEventListener() {} };
        const adapter = audioModule.installBrowserAudio(window, { enabled: true, async request(operation, args) {
            if (operation === 'audio.command') {
                commands.push(args);
                if (args.action === 'seek') current.progress = args.progress;
                if (args.action === 'load') { current.src = args.track.url; current.playing = false; }
                if (args.action === 'resume') { await new Promise(resolve => { settle = resolve; }); current.playing = true; }
            }
            return structuredClone(state);
        } });
        await adapter.initialize();
        const stop = window.__extensionBindAudioController('bgm', model, watch, () => true);
        const duplicate = window.__extensionBindAudioController('bgm', model, watch, () => true);
        try {
            expect(watchers).toHaveLength(3); expect(commands).toEqual([]);
            model.progress = '50'; watchers[2].callback('50');
            for (let i = 0; i < 12; i++) await Promise.resolve();
            expect(commands).toEqual([{ action: 'seek', channel: 'bgm', progress: 50 }]); expect(model.progress).toBe(50);
            model.src = '/two.wav'; watchers[0].callback(model.src);
            for (let i = 0; i < 12; i++) await Promise.resolve();
            expect(commands.at(-1)).toEqual({ action: 'load', channel: 'bgm', track: model.playlist[1] });
            model.playing = true; watchers[1].callback(true);
            for (let i = 0; i < 4; i++) await Promise.resolve();
            stop(); expect(watchers[0].stop).not.toHaveBeenCalled(); duplicate();
            model.playing = false; settle();
            for (let i = 0; i < 12; i++) await Promise.resolve();
            expect(model.playing).toBe(false); expect(watchers.every(item => item.stop.mock.calls.length === 1)).toBe(true);
        } finally { adapter.dispose(); }
    });
    const createSettingsBridge = async (beforeSave, beforeSnapshot) => {
        const settings = { revision: 'settings-1', enabled: true, bgm: { enabled: true, mode: 'repeat_all', muted: false, volume: 50 }, ambient: { enabled: true, mode: 'play_one_and_stop', muted: false, volume: 50 } };
        const state = { settings, playlist: null, current: { bgm: { src: '', title: '', playing: false, progress: 0 }, ambient: { src: '', title: '', playing: false, progress: 0 } } };
        const calls = [];
        const window = { TavernHelper: {}, addEventListener() {} };
        const adapter = audioModule.installBrowserAudio(window, { enabled: true, async request(operation, args) {
            if (operation === 'audio.snapshot' || operation === 'audio.command') {
                const value = structuredClone(state);
                await beforeSnapshot?.(operation, value);
                return value;
            }
            if (operation !== 'audio.settings.save') throw Error(`Unexpected operation ${operation}`);
            calls.push(args);
            if (args.expectedRevision !== settings.revision) throw Error('Audio settings revision conflict');
            await beforeSave?.(calls.length);
            if (args.enabled !== undefined) settings.enabled = args.enabled;
            for (const channel of ['bgm', 'ambient']) if (args[channel]) {
                Object.assign(settings[channel], args[channel]);
                if (args[channel].volume !== undefined) settings[channel].volume = Math.max(0, Math.min(100, args[channel].volume));
            }
            settings.revision = `settings-${calls.length + 1}`;
            return structuredClone(settings);
        } });
        await adapter.initialize();
        return { helper: window.TavernHelper, adapter, calls, settings };
    };

    test.each([undefined, '', 'Explicit title'])('fills caller playAudio title before a rejected browser command (title=%s)', async title => {
        let rejectCommand;
        const gate = new Promise((_resolve, reject) => { rejectCommand = reject; });
        const { helper, adapter } = await createSettingsBridge(undefined, async operation => { if (operation === 'audio.command') await gate; });
        const audio = { url: '/song.live.mp3', ...(title === undefined ? {} : { title }), opaque: { keep: true } };
        const expected = title || 'song';
        const pending = helper.playAudio('bgm', audio);
        expect(audio).toEqual({ url: '/song.live.mp3', title: expected, opaque: { keep: true } });
        rejectCommand(Error('Playback denied'));
        await expect(pending).rejects.toThrow('Playback denied');
        expect(audio.title).toBe(expected);
        adapter.dispose();
        const retired = { url: '/retired.mp3' };
        expect(() => helper.playAudio('bgm', retired)).toThrow('stopped');
        expect(retired).toEqual({ url: '/retired.mp3' });
    });

    test('orders overlapping audio settings writes across channels and master state using each receipt revision', async () => {
        let release, entered;
        const started = new Promise(resolve => { entered = resolve; });
        const gate = new Promise(resolve => { release = resolve; });
        const { helper, adapter, calls } = await createSettingsBridge(async ordinal => { if (ordinal === 1) { entered(); await gate; } });
        const patch = { volume: 120, muted: undefined, ignored: () => { throw Error('Unknown source fields must not cross the bridge'); } };
        const first = helper.setAudioSettings('bgm', patch);
        patch.volume = 1;
        const second = helper.setAudioSettings('ambient', { muted: true });
        const third = helper.setAudioMasterSettings({ enabled: false });
        const fourth = helper.audioMode({ type: 'bgm', mode: 'random' });
        await started;
        expect(calls).toEqual([{ expectedRevision: 'settings-1', bgm: { volume: 120 } }]);
        // A player acknowledgement replaces the snapshot while the settings reply is pending.
        await helper.pauseAudio('bgm');
        release();
        await Promise.all([first, second, third, fourth]);
        expect(calls).toEqual([
            { expectedRevision: 'settings-1', bgm: { volume: 120 } },
            { expectedRevision: 'settings-2', ambient: { muted: true } },
            { expectedRevision: 'settings-3', enabled: false },
            { expectedRevision: 'settings-4', bgm: { mode: 'shuffle' } },
        ]);
        expect(helper.getAudioSettings('bgm')).toEqual({ enabled: true, mode: 'shuffle', muted: false, volume: 100 });
        expect(helper.getAudioSettings('ambient').muted).toBe(true);
        expect(helper.getAudioMasterSettings()).toEqual({ enabled: false });
        await helper.setAudioSettings('bgm', { ignored: true, volume: undefined });
        await helper.setAudioSettings('ambient', {});
        expect(calls).toHaveLength(4);
        await helper.setAudioSettings('bgm', { volume: -20 });
        expect(helper.getAudioSettings('bgm').volume).toBe(0);
        expect(calls.at(-1)).toEqual({ expectedRevision: 'settings-5', bgm: { volume: -20 } });
        adapter.dispose();
    });

    test.each(['failed receipt', 'disposed realm'])('fences queued audio settings after %s without replay or local publication', async reason => {
        let release, entered;
        const started = new Promise(resolve => { entered = resolve; });
        const gate = new Promise(resolve => { release = resolve; });
        const failure = Error('Saved outcome is unknown. Do not replay.');
        const { helper, adapter, calls } = await createSettingsBridge(async () => { entered(); await gate; if (reason === 'failed receipt') throw failure; });
        const first = helper.setAudioSettings('bgm', { volume: 10 });
        const second = helper.setAudioSettings('ambient', { volume: 20 });
        const results = Promise.allSettled([first, second]);
        await started;
        if (reason === 'disposed realm') adapter.dispose();
        release();
        const receipts = await results;
        expect(receipts.map(result => result.status)).toEqual(['rejected', 'rejected']);
        expect(receipts[1].reason).toBe(receipts[0].reason);
        expect(String(receipts[0].reason)).toContain(reason === 'failed receipt' ? 'Saved outcome is unknown' : 'realm has stopped');
        expect(calls).toEqual([{ expectedRevision: 'settings-1', bgm: { volume: 10 } }]);
        if (reason === 'failed receipt') {
            expect(helper.getAudioSettings('bgm').volume).toBe(50);
            await expect(helper.setAudioSettings('bgm', { volume: 30 })).rejects.toBe(failure);
            expect(calls).toHaveLength(1);
            adapter.dispose();
        } else expect(() => helper.getAudioSettings('bgm')).toThrow('realm has stopped');
    });

    test('keeps external revision conflicts visible without refreshing or replaying queued audio settings', async () => {
        const { helper, adapter, calls, settings } = await createSettingsBridge();
        settings.revision = 'externally-edited';
        const results = await Promise.allSettled([
            helper.setAudioSettings('bgm', { volume: 10 }),
            helper.setAudioSettings('ambient', { volume: 20 }),
        ]);
        expect(results.map(result => result.status)).toEqual(['rejected', 'rejected']);
        expect(String(results[0].reason)).toContain('revision conflict');
        expect(results[1].reason).toBe(results[0].reason);
        expect(calls).toEqual([{ expectedRevision: 'settings-1', bgm: { volume: 10 } }]);
        expect(helper.getAudioSettings('bgm').volume).toBe(50);
        expect(settings.revision).toBe('externally-edited');
        expect(settings.ambient.volume).toBe(50);
        adapter.dispose();
    });

    test.each([
        ['audio.command', false], ['audio.snapshot', false],
        ['audio.command', true], ['audio.snapshot', true],
    ])('keeps settings receipts ahead of a late %s reply (disposed=%s)', async (operation, dispose) => {
        let delay = false, release, entered;
        const started = new Promise(resolve => { entered = resolve; });
        const gate = new Promise(resolve => { release = resolve; });
        const { helper, adapter, calls } = await createSettingsBridge(undefined, async (kind, value) => {
            if (!delay || kind !== operation) return;
            value.current.bgm = { src: '/playing.ogg', title: 'Playing', playing: true, progress: 12 };
            entered(); await gate;
        });
        delay = true;
        const pending = operation === 'audio.command' ? helper.pauseAudio('bgm') : adapter.initialize();
        const outcome = Promise.allSettled([pending]);
        await started;
        await helper.setAudioSettings('bgm', { volume: 75 });
        if (dispose) adapter.dispose();
        release();
        const [result] = await outcome;
        if (dispose) {
            expect(result.status).toBe('rejected');
            expect(String(result.reason)).toContain('realm has stopped');
            expect(() => helper.getAudioSettings('bgm')).toThrow('realm has stopped');
        } else {
            expect(result.status).toBe('fulfilled');
            expect(helper.getAudioSettings('bgm').volume).toBe(75);
            expect(helper.getCurrentAudio('bgm')).toEqual({ src: '/playing.ogg', title: 'Playing', playing: true, progress: 12 });
            await helper.setAudioSettings('ambient', { muted: true });
            expect(calls.at(-1)).toEqual({ expectedRevision: 'settings-2', ambient: { muted: true } });
            adapter.dispose();
        }
    });

    test.each(['progress', 'finished', 'automatic next track'])('observes %s without another audio command and stops polling an idle consumer', async kind => {
        jest.useFakeTimers();
        const state = {
            settings: { revision: 'settings-1', enabled: true, bgm: { enabled: true, mode: 'repeat_all', muted: false, volume: 50 }, ambient: { enabled: true, mode: 'repeat_all', muted: false, volume: 50 } },
            playlist: null,
            current: { bgm: { src: '/first.ogg', title: 'First', playing: true, progress: 0 }, ambient: { src: '', title: '', playing: false, progress: 0 } },
        };
        const calls = [], window = { TavernHelper: {}, addEventListener() {} };
        const adapter = audioModule.installBrowserAudio(window, { enabled: true, async request(operation) { calls.push(operation); return structuredClone(state); } });
        try {
            await adapter.initialize();
            await jest.advanceTimersByTimeAsync(10_000);
            expect(calls).toEqual(['audio.snapshot']);
            expect(window.TavernHelper.getCurrentAudio('bgm').src).toBe('/first.ogg');
            state.current.bgm = kind === 'progress' ? { ...state.current.bgm, progress: 37 }
                : kind === 'finished' ? { ...state.current.bgm, playing: false, progress: 100 }
                    : { src: '/next.ogg', title: 'Next', playing: true, progress: 1 };
            await jest.advanceTimersByTimeAsync(1000);
            expect(window.TavernHelper.getCurrentAudio('bgm')).toEqual(state.current.bgm);
            await jest.advanceTimersByTimeAsync(10_000);
            const count = calls.length;
            await jest.advanceTimersByTimeAsync(10_000);
            expect(calls).toHaveLength(count);
            expect(calls.every(operation => operation === 'audio.snapshot')).toBe(true);
        } finally { adapter.dispose(); jest.useRealTimers(); }
    });

    test.each(['command receipt', 'pagehide', 'freeze'])('fences a pending single-flight telemetry observation after %s', async action => {
        jest.useFakeTimers();
        let release;
        const gate = new Promise(resolve => { release = resolve; });
        const state = { settings: { revision: 'settings-1' }, playlist: null, current: { bgm: { src: '/first.ogg', title: 'First', playing: true, progress: 0 }, ambient: { src: '', title: '', playing: false, progress: 0 } } };
        const events = {}, calls = [], window = { TavernHelper: {}, addEventListener(name, callback) { events[name] = callback; } };
        const adapter = audioModule.installBrowserAudio(window, { enabled: true, async request(operation) {
            calls.push(operation);
            if (operation === 'audio.snapshot' && calls.length > 1) { await gate; return structuredClone(state); }
            const value = structuredClone(state);
            if (operation === 'audio.command') value.current.bgm = { src: '/paused.ogg', title: 'Paused', playing: false, progress: 42 };
            return value;
        } });
        try {
            await adapter.initialize();
            window.TavernHelper.getCurrentAudio('bgm');
            await jest.advanceTimersByTimeAsync(1000);
            for (let index = 0; index < 10; index++) window.TavernHelper.getCurrentAudio('bgm');
            await jest.advanceTimersByTimeAsync(3000);
            expect(calls).toEqual(['audio.snapshot', 'audio.snapshot']);
            if (action === 'command receipt') await window.TavernHelper.pauseAudio('bgm');
            else events[action]();
            release();
            await jest.advanceTimersByTimeAsync(0);
            if (action === 'command receipt') expect(window.TavernHelper.getCurrentAudio('bgm')).toEqual({ src: '/paused.ogg', title: 'Paused', playing: false, progress: 42 });
            else {
                expect(() => window.TavernHelper.getCurrentAudio('bgm')).toThrow('realm has stopped');
                await jest.advanceTimersByTimeAsync(10_000);
                expect(calls).toEqual(['audio.snapshot', 'audio.snapshot']);
            }
        } finally { release(); adapter.dispose(); jest.useRealTimers(); }
    });

    test('reports failed telemetry reads instead of silently returning stale playback and resumes only read observations', async () => {
        jest.useFakeTimers();
        const state = { settings: { revision: 'settings-1' }, playlist: null, current: { bgm: { src: '/first.ogg', title: 'First', playing: true, progress: 0 }, ambient: { src: '', title: '', playing: false, progress: 0 } } };
        let fail = false;
        const calls = [], window = { TavernHelper: {}, addEventListener() {} };
        const failure = Error('Audio telemetry unavailable');
        const adapter = audioModule.installBrowserAudio(window, { enabled: true, async request(operation) { calls.push(operation); if (fail) throw failure; return structuredClone(state); } });
        try {
            await adapter.initialize();
            window.TavernHelper.getCurrentAudio('bgm');
            fail = true;
            await jest.advanceTimersByTimeAsync(1000);
            await jest.advanceTimersByTimeAsync(10_000);
            expect(calls).toEqual(['audio.snapshot', 'audio.snapshot']);
            expect(() => window.TavernHelper.getCurrentAudio('bgm')).toThrow(failure);
            fail = false;
            state.current.bgm.progress = 62;
            await jest.advanceTimersByTimeAsync(1000);
            expect(window.TavernHelper.getCurrentAudio('bgm').progress).toBe(62);
            expect(calls).toEqual(['audio.snapshot', 'audio.snapshot', 'audio.snapshot']);
        } finally { adapter.dispose(); jest.useRealTimers(); }
    });

    test('keeps inspected settings and playlist revisions when refreshing current playback', async () => {
        jest.useFakeTimers();
        let observations = 0;
        const calls = [], window = { TavernHelper: {}, addEventListener() {} };
        const settings = { revision: 'settings-inspected', bgm: { volume: 50 } };
        const playlist = { revision: 'playlist-inspected', bgm: [{ url: '/first.ogg', title: 'First' }], ambient: [] };
        const adapter = audioModule.installBrowserAudio(window, { enabled: true, async request(operation, args) {
            calls.push({ operation, args });
            if (operation === 'audio.snapshot') {
                observations++;
                return { settings: observations === 1 ? structuredClone(settings) : { revision: 'settings-new', bgm: { volume: 99 } },
                    playlist: observations === 1 ? structuredClone(playlist) : { revision: 'playlist-new', bgm: [], ambient: [] },
                    current: { bgm: { src: '/first.ogg', title: 'First', playing: true, progress: observations * 10 }, ambient: { src: '', title: '', playing: false, progress: 0 } } };
            }
            return operation === 'audio.settings.save' ? structuredClone(settings) : structuredClone(playlist);
        } });
        try {
            await adapter.initialize();
            window.TavernHelper.getCurrentAudio('bgm');
            await jest.advanceTimersByTimeAsync(1000);
            expect(window.TavernHelper.getCurrentAudio('bgm').progress).toBe(20);
            expect(window.TavernHelper.getAudioSettings('bgm').volume).toBe(50);
            expect(window.TavernHelper.getAudioList('bgm')).toEqual(playlist.bgm);
            await window.TavernHelper.setAudioSettings('bgm', { volume: 60 });
            await window.__extensionSaveAudioPlaylist('ambient', [{ title: 'Edited', url: '/edited.ogg' }]);
            expect(calls.at(-1)).toEqual({ operation: 'audio.playlist.save', args: { expectedRevision: 'playlist-inspected', channel: 'ambient', playlist: [{ title: 'Edited', url: '/edited.ogg' }], operation: 'replace' } });
            await window.TavernHelper.replaceAudioList('bgm', []);
            expect(calls.slice(-3)).toEqual([
                { operation: 'audio.settings.save', args: { expectedRevision: 'settings-inspected', bgm: { volume: 60 } } },
                { operation: 'audio.playlist.save', args: { expectedRevision: 'playlist-inspected', channel: 'ambient', playlist: [{ title: 'Edited', url: '/edited.ogg' }], operation: 'replace' } },
                { operation: 'audio.playlist.save', args: { expectedRevision: 'playlist-inspected', channel: 'bgm', playlist: [], operation: 'replace' } },
            ]);
        } finally { adapter.dispose(); jest.useRealTimers(); }
    });
});
