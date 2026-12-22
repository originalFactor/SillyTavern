import type { Config, DOMPurify } from 'dompurify';

type DisplayPower = {
    autoFixGeneratedMarkdown: boolean; encodeTags: boolean; allowName2Display: boolean;
    showUserPromptBias: boolean; userPromptBias: string; reasoningPrefix: string;
    reasoningSuffix: string; markdownEscapeStrings: string; forbidExternalMedia: boolean;
    externalMediaAllowedOverrides: readonly string[]; externalMediaForbiddenOverrides: readonly string[];
    creatorNotesGlobalStyleAvatars: readonly string[]; chatDisplay: number; chatDisplayRevision: string;
};
type DisplaySnapshot = { character?: { id: string; avatar: string; name: string }; groupId?: string; powerUser: DisplayPower };
type FormattingBase = { ch_name: string; isSystem: boolean; isUser: boolean; messageId: number; isReasoning: boolean };
type FormattingHook = (text: string, context: Readonly<FormattingBase & { stage: string }>) => unknown;
type CssRule = { type?: string; selectors?: string[]; declarations?: { value: string }[]; rules?: CssRule[] };
type CssAst = { stylesheet?: CssRule };
type CssLibrary = { parse(text: string): CssAst; stringify(ast: CssAst): string };
type MarkdownExtension = { type: string; regex?: RegExp; replace?: (match: string, tag: string, italic: string) => string; filter?: (text: string) => string };
type MarkdownConverter = { makeHtml(text: string): string; addExtension(extension: MarkdownExtension[], name: string): void };
type ShowdownLibrary = { Converter: new (options: Record<string, unknown>) => MarkdownConverter };
type RendererDependencies = { showdown: ShowdownLibrary; purifier: DOMPurify; css: CssLibrary; document: Document };
type DisplayWindow = {
    document: Document; Element: typeof Element; HTMLUnknownElement: typeof HTMLUnknownElement;
    HTMLMediaElement: typeof HTMLMediaElement; NodeFilter: typeof NodeFilter;
    location: Pick<Location, 'origin'>; console: Pick<Console, 'warn' | 'error'>;
    showdown?: ShowdownLibrary; DOMPurify?: DOMPurify; __extensionDisplayLibrary?: { css?: CssLibrary };
};
type DisplayHost = {
    unsupported(reason: string): never;
    request(operation: string, args: Record<string, unknown>): Promise<unknown>;
    getContext(): {
        chat: readonly { is_system?: boolean; extra?: { type?: string } }[];
        characters: readonly { avatar: string; name: string }[];
        name1: string; name2: string; groupId?: string;
    } | undefined;
    substituteParams(text: string, name1?: string, name2?: string): string;
    regex: { getRegexedString(text: string, placement: number, options: { characterOverride: string; isMarkdown: boolean; depth?: number }): string; regex_placement: Record<string, number> };
    cleanup: { fixMarkdown(text: string, forDisplay: boolean): string };
};

// Browser-only serialized factory. Authorities: compat-source/upstream/script.js
// reloadMarkdownProcessor/messageFormatting and the matching upstream release's
// scripts/{showdown-underscore,showdown-exclusion,message-formatter,chats}.js.
// Keep every runtime dependency inside this function for factory serialization.
export function installBrowserDisplay(w: DisplayWindow, host: DisplayHost) {
    let initialization: Promise<void> | undefined;
    let snapshot: DisplaySnapshot;
    let converter: MarkdownConverter;
    let dependencies: RendererDependencies | undefined;
    let ready = false;
    const unavailable = (reason: string): never => {
        host.unsupported(`messageFormatting (${reason})`);
        throw Error(`messageFormatting (${reason})`);
    };
    const formatting_stage = { BEFORE_REGEX: 'beforeRegex', AFTER_REGEX: 'afterRegex', AFTER_MARKDOWN: 'afterMarkdown' };
    const hook_order = { EARLIEST: 0, EARLY: 10, NORMAL: 50, LATE: 90, LATEST: 100 };
    // A real per-realm singleton, shared by format() and all three pipeline stages.
    // Hook ordering, immutable metadata, and exception/non-string handling mirror
    // upstream's registry; there is deliberately no post-sanitization stage.
    const hooks = new Map<string, { fn: FormattingHook; order: number }[]>(Object.values(formatting_stage).map(stage => [stage, []]));
    const MessageFormatter = {
        stage: formatting_stage,
        order: hook_order,
        addHook(fn: FormattingHook, { stage = formatting_stage.AFTER_MARKDOWN, order = hook_order.NORMAL } = {}) {
            if (typeof fn !== 'function') throw new TypeError('MessageFormatter: hook must be a function');
            if (fn.constructor?.name === 'AsyncFunction') throw new TypeError(`MessageFormatter: hook registered for stage '${stage}' must be synchronous — async functions are not supported`);
            if (!hooks.has(stage)) throw new RangeError(`MessageFormatter: unknown stage '${stage}'`);
            hooks.get(stage)!.push({ fn, order });
        },
        runStage(stage: string, mes: string, base: FormattingBase) {
            const bucket = hooks.get(stage);
            if (!bucket?.length) return mes;
            const context = Object.freeze({ ...base, stage });
            for (const { fn } of bucket.slice().sort((a, b) => a.order - b.order)) {
                try {
                    const result = fn(mes, context);
                    if (typeof result === 'string') mes = result;
                    else w.console.warn(`[MessageFormatter] Hook at stage '${stage}' returned ${result instanceof Promise ? 'a Promise (hook may be async)' : typeof result} instead of a string. The hook's return value has been ignored.`);
                } catch (error) {
                    w.console.error(`[MessageFormatter] Hook error at stage '${stage}':`, error);
                }
            }
            return mes;
        },
        format: messageFormatting,
    };
    function context() {
        const value = host.getContext();
        if (!value || !Array.isArray(value.chat) || !Array.isArray(value.characters) || typeof value.name1 !== 'string' || typeof value.name2 !== 'string') return unavailable('canonical chat, characters and names are not bound');
        if (value.chat.some(message => !message || typeof message !== 'object' || Array.isArray(message))) return unavailable('canonical chat contains an invalid message');
        if ((value.groupId || undefined) !== snapshot?.groupId) return unavailable('approved display group no longer matches the canonical selection');
        if (snapshot?.character && !value.characters.some(character => character?.avatar === snapshot.character!.avatar && character.name === snapshot.character!.name)) return unavailable('approved display character no longer matches the canonical catalog');
        return value;
    }
    function assertDependencies(): RendererDependencies {
        if (typeof w.showdown?.Converter !== 'function' || typeof w.DOMPurify?.sanitize !== 'function' || typeof w.DOMPurify?.addHook !== 'function' || w.DOMPurify.isSupported !== true) return unavailable('real Showdown and supported DOMPurify are required');
        if (typeof w.__extensionDisplayLibrary?.css?.parse !== 'function' || typeof w.__extensionDisplayLibrary?.css?.stringify !== 'function') return unavailable('source CSS parser/stringifier is not bound');
        if (!w.document || typeof w.document.createTreeWalker !== 'function' || typeof w.document.createDocumentFragment !== 'function' || typeof w.Element !== 'function' || typeof w.HTMLUnknownElement !== 'function' || typeof w.HTMLMediaElement !== 'function' || typeof w.NodeFilter?.SHOW_TEXT !== 'number' || typeof w.location?.origin !== 'string') return unavailable('browser sanitizer DOM dependencies are unavailable');
        if (typeof host.substituteParams !== 'function' || typeof host.cleanup?.fixMarkdown !== 'function' || typeof host.regex?.getRegexedString !== 'function') return unavailable('source macro, cleanup or regex dependency is unavailable');
        for (const key of ['REASONING', 'USER_INPUT', 'SLASH_COMMAND', 'AI_OUTPUT']) {
            if (!Number.isInteger(host.regex.regex_placement?.[key])) return unavailable(`regex placement ${key} is unavailable`);
        }
        if (dependencies && (dependencies.showdown !== w.showdown || dependencies.purifier !== w.DOMPurify || dependencies.css !== w.__extensionDisplayLibrary.css || dependencies.document !== w.document)) return unavailable('initialized renderer dependencies changed; reload the extension');
        return { showdown: w.showdown, purifier: w.DOMPurify, css: w.__extensionDisplayLibrary.css, document: w.document };
    }
    function validateSnapshot(value: unknown): DisplaySnapshot {
        if (!value || typeof value !== 'object' || Array.isArray(value) || !('powerUser' in value) || !value.powerUser || typeof value.powerUser !== 'object' || Array.isArray(value.powerUser)) return unavailable('display settings snapshot is invalid');
        const power = value.powerUser;
        if (!('autoFixGeneratedMarkdown' in power) || typeof power.autoFixGeneratedMarkdown !== 'boolean') return unavailable('autoFixGeneratedMarkdown setting is unavailable or invalid');
        if (!('encodeTags' in power) || typeof power.encodeTags !== 'boolean') return unavailable('encodeTags setting is unavailable or invalid');
        if (!('allowName2Display' in power) || typeof power.allowName2Display !== 'boolean') return unavailable('allowName2Display setting is unavailable or invalid');
        if (!('showUserPromptBias' in power) || typeof power.showUserPromptBias !== 'boolean') return unavailable('showUserPromptBias setting is unavailable or invalid');
        if (!('forbidExternalMedia' in power) || typeof power.forbidExternalMedia !== 'boolean') return unavailable('forbidExternalMedia setting is unavailable or invalid');
        if (!('userPromptBias' in power) || typeof power.userPromptBias !== 'string') return unavailable('userPromptBias setting is unavailable or invalid');
        if (!('reasoningPrefix' in power) || typeof power.reasoningPrefix !== 'string') return unavailable('reasoningPrefix setting is unavailable or invalid');
        if (!('reasoningSuffix' in power) || typeof power.reasoningSuffix !== 'string') return unavailable('reasoningSuffix setting is unavailable or invalid');
        if (!('markdownEscapeStrings' in power) || typeof power.markdownEscapeStrings !== 'string') return unavailable('markdownEscapeStrings setting is unavailable or invalid');
        if (!('externalMediaAllowedOverrides' in power) || !Array.isArray(power.externalMediaAllowedOverrides) || !power.externalMediaAllowedOverrides.every((item: unknown): item is string => typeof item === 'string')) return unavailable('externalMediaAllowedOverrides setting is unavailable or invalid');
        if (!('externalMediaForbiddenOverrides' in power) || !Array.isArray(power.externalMediaForbiddenOverrides) || !power.externalMediaForbiddenOverrides.every((item: unknown): item is string => typeof item === 'string')) return unavailable('externalMediaForbiddenOverrides setting is unavailable or invalid');
        if (!('creatorNotesGlobalStyleAvatars' in power) || !Array.isArray(power.creatorNotesGlobalStyleAvatars) || !power.creatorNotesGlobalStyleAvatars.every((item: unknown): item is string => typeof item === 'string')) return unavailable('creatorNotesGlobalStyleAvatars setting is unavailable or invalid');
        if (!('chatDisplay' in power) || ![0, 1, 2].includes(power.chatDisplay as number)) return unavailable('chatDisplay setting is unavailable or invalid');
        if (!('chatDisplayRevision' in power) || typeof power.chatDisplayRevision !== 'string' || !/^[a-f0-9]{64}$/.test(power.chatDisplayRevision)) return unavailable('chatDisplayRevision setting is unavailable or invalid');
        const selected = 'character' in value ? value.character : undefined;
        let character: DisplaySnapshot['character'];
        if (selected !== undefined) {
            if (!selected || typeof selected !== 'object' || !('id' in selected) || typeof selected.id !== 'string' || !('avatar' in selected) || typeof selected.avatar !== 'string' || !('name' in selected) || typeof selected.name !== 'string') return unavailable('approved display character is invalid');
            character = Object.freeze({ id: selected.id, avatar: selected.avatar, name: selected.name });
        }
        const selectedGroup = 'groupId' in value ? value.groupId : undefined;
        if (selectedGroup !== undefined && (typeof selectedGroup !== 'string' || !selectedGroup || character)) return unavailable('approved display group is invalid');
        return Object.freeze({ character, groupId: selectedGroup as string | undefined, powerUser: Object.freeze({
            autoFixGeneratedMarkdown: power.autoFixGeneratedMarkdown, encodeTags: power.encodeTags,
            allowName2Display: power.allowName2Display, showUserPromptBias: power.showUserPromptBias,
            forbidExternalMedia: power.forbidExternalMedia, userPromptBias: power.userPromptBias,
            reasoningPrefix: power.reasoningPrefix, reasoningSuffix: power.reasoningSuffix,
            markdownEscapeStrings: power.markdownEscapeStrings,
            externalMediaAllowedOverrides: Object.freeze(power.externalMediaAllowedOverrides.slice()),
            externalMediaForbiddenOverrides: Object.freeze(power.externalMediaForbiddenOverrides.slice()),
            creatorNotesGlobalStyleAvatars: Object.freeze(power.creatorNotesGlobalStyleAvatars.slice()),
            chatDisplay: power.chatDisplay as number, chatDisplayRevision: power.chatDisplayRevision as string,
        }) });
    }
    function getCurrentEntityId() {
        if (!ready) return unavailable('display settings snapshot is not loaded');
        context();
        return snapshot.groupId ?? snapshot.character?.avatar ?? null;
    }
    function isExternalMediaAllowed() {
        getCurrentEntityId();
        return mediaAllowed();
    }
    function mediaAllowed() {
        const power = snapshot.powerUser;
        const entityId = snapshot.groupId ?? snapshot.character?.avatar;
        if (!entityId) return !power.forbidExternalMedia;
        if (power.externalMediaAllowedOverrides.includes(entityId)) return true;
        if (power.externalMediaForbiddenOverrides.includes(entityId)) return false;
        return !power.forbidExternalMedia;
    }
    function canUseNegativeLookbehind() {
        try { new RegExp('(?<!_)'); return true; } catch { return false; }
    }
    function createConverter() {
        const underscore = canUseNegativeLookbehind() ? [{
            type: 'output',
            regex: new RegExp('(<code(?:\\s+[^>]*)?>[\\s\\S]*?<\\/code>|<style(?:\\s+[^>]*)?>[\\s\\S]*?<\\/style>)|\\b(?<!_)_(?!_)(.*?)(?<!_)_(?!_)\\b', 'gi'),
            replace: (match: string, tagContent: string, italicContent: string) => tagContent ? match : italicContent ? '<em>' + italicContent + '</em>' : match,
        }] : [];
        const result = new dependencies!.showdown.Converter({
            emoji: true, literalMidWordUnderscores: true, parseImgDimensions: true,
            tables: true, underline: true, simpleLineBreaks: true, strikethrough: true,
            disableForced4SpacesIndentedSublists: true, extensions: [underscore],
        });
        if (typeof result.makeHtml !== 'function' || typeof result.addExtension !== 'function') return unavailable('Showdown converter is invalid');
        const exclusion = snapshot.powerUser.markdownEscapeStrings ? [{
            type: 'lang',
            filter: (text: string) => {
                const escaped = host.substituteParams(snapshot.powerUser.markdownEscapeStrings).split(',').filter((element: string) => element.length > 0)
                    .map((element: string) => `(${element.split('').map(char => `\\${char}`).join('')})`);
                if (!escaped.length) return text;
                const expression = new RegExp(`^(${escaped.join('|')})\n`, 'gm');
                return text.replace(expression, match => match.replace(expression, `\u0000${match} \n`));
            },
        }] : [];
        result.addExtension(exclusion, 'exclusion');
        return result;
    }
    function reloadMarkdownProcessor() {
        if (!ready) return unavailable('display settings snapshot is not loaded');
        assertDependencies();
        context();
        return converter = createConverter();
    }
    function installSanitizerHooks() {
        const purifier = dependencies!.purifier;
        purifier.addHook('afterSanitizeAttributes', node => {
            if ('target' in node) { node.setAttribute('target', '_blank'); node.setAttribute('rel', 'noopener'); }
        });
        purifier.addHook('uponSanitizeAttribute', (node, data, config) => {
            if (!('MESSAGE_SANITIZE' in config) || !config.MESSAGE_SANITIZE) return;
            if ('MESSAGE_ALLOW_SYSTEM_UI' in config && config.MESSAGE_ALLOW_SYSTEM_UI && node.classList.contains('menu_button') && ['BUTTON', 'DIV'].includes(node.nodeName)) return;
            if (data.attrName === 'class' && data.attrValue) {
                data.attrValue = data.attrValue.split(' ').map((value: string) => value.startsWith('fa-') || value.startsWith('note-') || value === 'monospace' ? value : 'custom-' + value).join(' ');
            }
        });
        purifier.addHook('uponSanitizeElement', (node, _data, config) => {
            if (!('MESSAGE_SANITIZE' in config) || !config.MESSAGE_SANITIZE) return;
            if (node instanceof w.HTMLUnknownElement) {
                node.innerHTML = node.innerHTML.trim();
                const candidates: Text[] = [];
                const walker = w.document.createTreeWalker(node, w.NodeFilter.SHOW_TEXT);
                while (walker.nextNode()) {
                    // SHOW_TEXT guarantees a Text node in a real browser tree walker.
                    const textNode = walker.currentNode as Text;
                    if (!textNode.data.includes('\n') || textNode.parentElement?.closest('pre')) continue;
                    candidates.push(textNode);
                }
                for (const textNode of candidates) {
                    const fragment = w.document.createDocumentFragment();
                    const parts = textNode.data.split('\n');
                    parts.forEach((part: string, index: number) => {
                        if (part.length) fragment.appendChild(w.document.createTextNode(part));
                        if (index < parts.length - 1) fragment.appendChild(w.document.createElement('br'));
                    });
                    textNode.replaceWith(fragment);
                }
            }
            if (mediaAllowed() || !(node instanceof w.Element)) return;
            if (!['AUDIO', 'VIDEO', 'SOURCE', 'TRACK', 'EMBED', 'OBJECT', 'IMG'].includes(node.tagName)) return;
            const external = (url: string) => (url.indexOf('://') > 0 || url.indexOf('//') === 0) && !url.startsWith(w.location.origin);
            const src = node.getAttribute('src'), data = node.getAttribute('data'), srcset = node.getAttribute('srcset');
            let blocked = false;
            if (srcset) {
                for (const candidate of srcset.split(',')) {
                    if (external(candidate.trim().split(' ')[0])) { node.remove(); blocked = true; break; }
                }
            }
            if (src && external(src)) { node.remove(); blocked = true; }
            if (data && external(data)) { node.remove(); blocked = true; }
            if (blocked && node instanceof w.HTMLMediaElement) { node.autoplay = false; node.pause(); }
            // The upstream toast/accountStorage acknowledgement is a UI side effect,
            // not part of formatted HTML; this read-only renderer does not persist it.
        });
    }
    function encodeStyleTags(text: string) {
        return text.replaceAll(/<style>(.+?)<\/style>/gims, (_match: string, style: string) => `<custom-style>${encodeURIComponent(style)}</custom-style>`);
    }
    function decodeStyleTags(text: string, { prefix }: { prefix?: string } = { prefix: '.mes_text ' }) {
        const css = dependencies!.css;
        const allowed = mediaAllowed();
        function sanitizeSimpleSelector(selector: string): string {
            return selector.split(/\s+/).map(part => part.replace(/\.([\w-]+)/g, (match, className) => className.startsWith('custom-') ? match : `.custom-${className}`)).join(' ');
        }
        function sanitizeSelector(selector: string): string {
            const pseudoRegex = new RegExp(':(has|not|where|is|matches|any)\\(([^)]+)\\)', 'g');
            return sanitizeSimpleSelector(selector.replace(pseudoRegex, (_match, pseudoClass, content) => `:${pseudoClass}(${sanitizeSimpleSelector(content)})`));
        }
        function sanitizeRuleSet(rule: CssRule) {
            if (Array.isArray(rule.selectors)) rule.selectors = rule.selectors.map((selector: string) => selector ? prefix + sanitizeSelector(selector) : selector);
            if (!allowed && Array.isArray(rule.declarations) && rule.declarations.length) rule.declarations = rule.declarations.filter(declaration => !declaration.value.includes('://'));
            if (Array.isArray(rule.rules)) {
                rule.rules = rule.rules.filter(child => child.type !== 'import');
                for (const child of rule.rules) sanitizeRuleSet(child);
            }
        }
        return text.replaceAll(/<custom-style>(.+?)<\/custom-style>/gms, (_match, style) => {
            try {
                const cleaned = decodeURIComponent(style).replaceAll(/<br\/>/g, '');
                const ast = css.parse(cleaned);
                if (ast?.stylesheet) sanitizeRuleSet(ast.stylesheet);
                return `<style>${css.stringify(ast).replace(/<\//g, '<\\/')}</style>`;
            } catch (error) { return `CSS ERROR: ${error}`; }
        });
    }
    function formatCreatorNotes(text: string, avatarId?: string) {
        getCurrentEntityId();
        assertDependencies();
        const globalStyles = avatarId && snapshot.powerUser.creatorNotesGlobalStyleAvatars.includes(String(avatarId));
        const config = { RETURN_DOM: false, RETURN_DOM_FRAGMENT: false, RETURN_TRUSTED_TYPE: false, MESSAGE_SANITIZE: true, ADD_TAGS: ['custom-style'] };
        let html = converter.makeHtml(host.substituteParams(text));
        html = encodeStyleTags(html);
        html = dependencies!.purifier.sanitize(html, config);
        return decodeStyleTags(html, { prefix: globalStyles ? '' : '#creator_notes_spoiler ' });
    }
    const escapeHtml = (text: string) => text.replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!);
    function messageFormatting(mes: string, ch_name: string, isSystem: boolean, isUser: boolean, messageId: number, sanitizerOverrides: Config = {}, isReasoning = false): string {
        if (!mes) return '';
        if (typeof mes !== 'string') throw new TypeError('messageFormatting requires a string message.');
        if (!ready) return unavailable('display settings snapshot is not loaded');
        assertDependencies();
        const { chat } = context();
        const power = snapshot.powerUser;
        if (Number(messageId) === 0 && !isSystem && !isUser && !isReasoning) {
            mes = host.substituteParams(mes, undefined, ch_name);
            // Deliberate read-only divergence from script.js: never assign chat[0].mes.
            // Rendered greeting substitution is not transcript persistence authority.
        }
        if (ch_name === 'Note' && isSystem && !isUser) isSystem = false;
        if (isSystem && ch_name !== 'SillyTavern System') isSystem = false;
        const bias = power.userPromptBias && host.substituteParams(power.userPromptBias);
        if (!power.showUserPromptBias && ch_name && !isUser && !isSystem && bias && mes.startsWith(bias)) mes = mes.slice(bias.length);
        const base = { ch_name, isSystem, isUser, messageId, isReasoning };
        if (!isSystem) {
            const placement = isReasoning ? host.regex.regex_placement.REASONING : isUser ? host.regex.regex_placement.USER_INPUT : chat[messageId]?.extra?.type === 'narrator' ? host.regex.regex_placement.SLASH_COMMAND : host.regex.regex_placement.AI_OUTPUT;
            const usable = chat.map((message, index) => ({ message, index })).filter(entry => !entry.message.is_system);
            const index = usable.findIndex(entry => entry.index === Number(messageId));
            const depth = messageId >= 0 && index !== -1 ? usable.length - index - 1 : undefined;
            mes = MessageFormatter.runStage(formatting_stage.BEFORE_REGEX, mes, base);
            mes = host.regex.getRegexedString(mes, placement, { characterOverride: ch_name, isMarkdown: true, depth });
            mes = MessageFormatter.runStage(formatting_stage.AFTER_REGEX, mes, base);
        }
        if (power.autoFixGeneratedMarkdown) mes = host.cleanup.fixMarkdown(mes, true);
        if (!isSystem && power.encodeTags) mes = canUseNegativeLookbehind() ? mes.replaceAll('<', '&lt;').replace(new RegExp('(?<!^|\\n\\s*)>', 'g'), '&gt;') : mes.replaceAll('<', '&lt;').replaceAll('>', '&gt;');
        for (const marker of [power.reasoningPrefix, power.reasoningSuffix]) {
            if (marker && marker.trim().length && mes.includes(marker)) mes = mes.replace(marker, escapeHtml(marker));
        }
        if (!isSystem) {
            if (!power.encodeTags) mes = mes.replace(/<([^>]+)>/g, (_match: string, contents: string) => '<' + contents.replace(/"/g, '\ufffe') + '>');
            mes = mes.replace(/<style>[\s\S]*?<\/style>|```[\s\S]*?```|~~~[\s\S]*?~~~|``[\s\S]*?``|`[\s\S]*?`|(".*?")|(\u201C.*?\u201D)|(\u00AB.*?\u00BB)|(\u300C.*?\u300D)|(\u300E.*?\u300F)|(\uFF02.*?\uFF02)/gim,
                (match: string, ...groups: unknown[]) => groups.slice(0, 6).some(Boolean) ? '<q>' + match + '</q>' : match);
            if (!power.encodeTags) mes = mes.replace(/\ufffe/g, '"');
            mes = mes.replaceAll('\\begin{align*}', '$$').replaceAll('\\end{align*}', '$$');
            mes = converter.makeHtml(mes);
            mes = mes.replace(/<code(.*)>[\s\S]*?<\/code>/g, (match: string) => match.replace(/\n/gm, '\u0000')).replace(/\u0000/g, '\n').trim();
            mes = mes.replace(/<code(.*)>[\s\S]*?<\/code>/g, (match: string) => match.replace(/&amp;/g, '&'));
            mes = MessageFormatter.runStage(formatting_stage.AFTER_MARKDOWN, mes, base);
        }
        if (!power.allowName2Display && ch_name && !isUser && !isSystem) mes = mes.replace(new RegExp(`(^|\n)${String(ch_name).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}:`, 'g'), '$1');
        const config = { RETURN_DOM: false, RETURN_DOM_FRAGMENT: false, RETURN_TRUSTED_TYPE: false, MESSAGE_SANITIZE: true, ADD_TAGS: ['custom-style'], ...sanitizerOverrides };
        mes = encodeStyleTags(mes);
        mes = dependencies!.purifier.sanitize(mes, config);
        if (typeof mes !== 'string') return unavailable('sanitizer overrides did not return HTML text');
        return decodeStyleTags(mes);
    }
    function applyChatDisplay(mode: number, notify = false): void {
        w.document.body.classList.toggle('bubblechat', mode === 1);
        w.document.body.classList.toggle('documentstyle', mode === 2);
        const select = w.document.querySelector<HTMLSelectElement>('#chat_display');
        if (select) {
            select.value = String(mode);
            if (notify) select.dispatchEvent(new Event('change', { bubbles: true }));
        }
    }
    async function setChatDisplay(mode: number, signal?: AbortSignal): Promise<void> {
        if (!ready || ![0, 1, 2].includes(mode)) return unavailable('chat display mode requires an approved display snapshot and source mode');
        if (signal?.aborted) throw signal.reason;
        const result = await host.request('display.mode.set', { mode, expectedRevision: snapshot.powerUser.chatDisplayRevision });
        if (!result || typeof result !== 'object' || !('mode' in result) || result.mode !== mode || !('revision' in result) || typeof result.revision !== 'string' || !/^[a-f0-9]{64}$/.test(result.revision)) return unavailable('chat display save receipt is invalid');
        snapshot = Object.freeze({ ...snapshot, powerUser: Object.freeze({ ...snapshot.powerUser, chatDisplay: mode, chatDisplayRevision: result.revision }) });
        applyChatDisplay(mode, true);
    }
    function getChatDisplaySetting(): number {
        if (!ready) return unavailable('display settings snapshot is not loaded');
        return snapshot.powerUser.chatDisplay;
    }
    function initialize(): Promise<void> {
        return initialization ??= (async () => {
            const value = await host.request('display.snapshot', {});
            snapshot = validateSnapshot(value);
            context();
            dependencies = assertDependencies();
            converter = createConverter();
            installSanitizerHooks();
            applyChatDisplay(snapshot.powerUser.chatDisplay);
            ready = true;
        })();
    }
    function updateCharacter(avatar: string, name: string): void {
        if (snapshot.character?.avatar === avatar) snapshot = Object.freeze({ ...snapshot, character: Object.freeze({ ...snapshot.character, name }) });
    }
    return { initialize, messageFormatting, reloadMarkdownProcessor, MessageFormatter, formatting_stage, hook_order,
        encodeStyleTags, getCurrentEntityId, isExternalMediaAllowed,
        updateCharacter,
        setChatDisplay, getChatDisplaySetting,
        formatCreatorNotes,
        decodeStyleTags: (...args: Parameters<typeof decodeStyleTags>) => {
            getCurrentEntityId();
            assertDependencies();
            return decodeStyleTags(...args);
        },
    };
}
