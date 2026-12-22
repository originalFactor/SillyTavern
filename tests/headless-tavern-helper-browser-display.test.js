import fs from 'node:fs';
import ts from 'typescript';
import showdown from 'showdown';
import createDOMPurify from 'dompurify';
import * as css from '@adobe/css-tools';
import { parseHTML } from 'linkedom';
import { describe, expect, jest, test } from '@jest/globals';

const source = fs.readFileSync(new URL('../src/headless/extension-runtime/browser-display.ts', import.meta.url), 'utf8');
const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } });
const exported = {};
new Function('exports', outputText)(exported);
// Exercise exactly the self-contained factory shape serialized by the browser
// bootstrap, not a module closure that could hide missing runtime dependencies.
const installBrowserDisplay = new Function(`return (${exported.installBrowserDisplay.toString()});`)();
const settings = () => ({ powerUser: {
    autoFixGeneratedMarkdown: false, encodeTags: false, allowName2Display: true,
    showUserPromptBias: false, userPromptBias: '', reasoningPrefix: '<think>',
    reasoningSuffix: '</think>', markdownEscapeStrings: '', forbidExternalMedia: true,
    externalMediaAllowedOverrides: [], externalMediaForbiddenOverrides: [],
    creatorNotesGlobalStyleAvatars: [], chatDisplay: 0, chatDisplayRevision: 'a'.repeat(64),
} });
function fixture(snapshot = settings(), selection = {}) {
    const { window } = parseHTML('<html><body><div class="mes_text">Keep mounted content</div></body></html>');
    const chat = Object.freeze([Object.freeze({ mes: 'Hello {{user}}', name: 'Ada', is_user: false, is_system: false })]);
    const context = Object.freeze({ chat, characters: Object.freeze([]), name1: 'User', name2: 'SillyTavern System', ...selection });
    const request = jest.fn(async () => snapshot);
    const host = {
        request, unsupported: reason => { throw Error(reason); }, getContext: () => context,
        substituteParams: jest.fn(text => text.replaceAll('{{user}}', context.name1)),
        regex: { getRegexedString: jest.fn(text => text), regex_placement: { USER_INPUT: 1, AI_OUTPUT: 2, SLASH_COMMAND: 3, REASONING: 6 } },
        cleanup: { fixMarkdown: jest.fn(text => text) },
    };
    const w = {
        console: { warn: jest.fn(), error: jest.fn() }, showdown,
        // This is the actual installed DOMPurify. Linkedom is intentionally NOT
        // patched to impersonate a supported browser. Rendering is covered by
        // the parent's real-Chrome sourceProbe; node tests must fail closed.
        DOMPurify: createDOMPurify(window), document: window.document,
        __extensionDisplayLibrary: { css },
    };
    return { api: installBrowserDisplay(w, host), w, host, context, chat, request };
}
const base = { ch_name: 'Ada', isSystem: false, isUser: false, messageId: 1, isReasoning: false };

describe('source-derived browser MessageFormatter singleton', () => {
    test('shares its real registry and format function, with source stages and priorities', () => {
        const { api } = fixture(), formatter = api.MessageFormatter;
        expect(formatter.stage).toBe(api.formatting_stage);
        expect(formatter.order).toBe(api.hook_order);
        expect(formatter.format).toBe(api.messageFormatting);
        expect(formatter.stage).toEqual({ BEFORE_REGEX: 'beforeRegex', AFTER_REGEX: 'afterRegex', AFTER_MARKDOWN: 'afterMarkdown' });
        expect(formatter.order).toEqual({ EARLIEST: 0, EARLY: 10, NORMAL: 50, LATE: 90, LATEST: 100 });
        const observations = [];
        formatter.addHook((text, context) => { observations.push(context); return text + 'late'; }, { stage: 'beforeRegex', order: 90 });
        formatter.addHook(text => text + 'early:', { stage: 'beforeRegex', order: 10 });
        expect(formatter.runStage('beforeRegex', 'raw:', base)).toBe('raw:early:late');
        expect(observations).toEqual([{ ...base, stage: 'beforeRegex' }]);
        expect(Object.isFrozen(observations[0])).toBe(true);
        expect(base).not.toHaveProperty('stage');
        expect(formatter.runStage('afterRegex', 'untouched', base)).toBe('untouched');
    });

    test('preserves stable equal-priority registration and defaults to afterMarkdown', () => {
        const { MessageFormatter: formatter } = fixture().api;
        formatter.addHook(text => text + 'A');
        formatter.addHook(text => text + 'B');
        formatter.addHook(text => text + '0', { order: formatter.order.EARLIEST });
        expect(formatter.runStage('afterMarkdown', '<p>x</p>', base)).toBe('<p>x</p>0AB');
        expect(formatter.runStage('beforeRegex', 'raw', base)).toBe('raw');
        const otherRealm = fixture().api.MessageFormatter;
        expect(otherRealm.runStage('afterMarkdown', 'separate', base)).toBe('separate');
    });

    test('rejects invalid registration synchronously instead of pretending hooks work', () => {
        const formatter = fixture().api.MessageFormatter;
        for (const fn of [null, undefined, {}, 'not a hook']) expect(() => formatter.addHook(fn)).toThrow('hook must be a function');
        expect(() => formatter.addHook(async text => text)).toThrow('must be synchronous');
        expect(() => formatter.addHook(text => text, { stage: 'afterSanitize' })).toThrow('unknown stage');
    });

    test('logs and ignores throwing, Promise and non-string hooks but continues in order', () => {
        const { api, w } = fixture(), formatter = api.MessageFormatter;
        formatter.addHook(() => { throw Error('extension hook failed'); }, { order: 0 });
        formatter.addHook(() => Promise.resolve('not synchronous'), { order: 10 });
        formatter.addHook(() => 17, { order: 20 });
        formatter.addHook((text, context) => { expect(Object.isFrozen(context)).toBe(true); return text + 'safe'; }, { order: 30 });
        expect(formatter.runStage('afterMarkdown', 'previous:', base)).toBe('previous:safe');
        expect(w.console.error).toHaveBeenCalledWith("[MessageFormatter] Hook error at stage 'afterMarkdown':", expect.objectContaining({ message: 'extension hook failed' }));
        expect(w.console.warn).toHaveBeenCalledTimes(2);
        expect(w.console.warn.mock.calls[0][0]).toContain('a Promise');
        expect(w.console.warn.mock.calls[1][0]).toContain('number');
    });

    test('does not rewrite canonical transcript objects while running registered hooks', () => {
        const { api, chat, context } = fixture();
        const before = JSON.stringify(chat);
        api.MessageFormatter.addHook((text, metadata) => text.replace('{{user}}', context.name1) + ':' + metadata.ch_name);
        expect(api.MessageFormatter.runStage('afterMarkdown', chat[0].mes, base)).toBe('Hello User:Ada');
        expect(JSON.stringify(chat)).toBe(before);
        expect(Object.isFrozen(chat[0])).toBe(true);
    });
});

describe('source style module boundaries', () => {
    test('preserves source regex matching without rendering or reading settings', () => {
        const { api, request, w } = fixture();
        const css = '.probe { content: "原文 & <"; }';
        expect(api.encodeStyleTags(`<STYLE>${css}</STYLE>`)).toBe(`<custom-style>${encodeURIComponent(css)}</custom-style>`);
        expect(api.encodeStyleTags('<style></style>')).toBe('<style></style>');
        expect(api.encodeStyleTags('<style media="screen">untouched</style>')).toBe('<style media="screen">untouched</style>');
        // Source .+ can cross an empty tag to the next closing tag; do not normalize it.
        expect(api.encodeStyleTags('<style></style><style media="screen">untouched</style>')).toBe(`<custom-style>${encodeURIComponent('</style><style media="screen">untouched')}</custom-style>`);
        expect(request).not.toHaveBeenCalled();
        expect(w.document.body.textContent).toBe('Keep mounted content');
    });

    test.each(['decodeStyleTags', 'getCurrentEntityId', 'isExternalMediaAllowed', 'formatCreatorNotes'])('%s rejects before an approved display snapshot is loaded', method => {
        const { api, request } = fixture();
        expect(() => api[method]('<custom-style>%</custom-style>')).toThrow('display settings snapshot is not loaded');
        expect(request).not.toHaveBeenCalled();
    });
});

describe('strict browser display initialization with actual source libraries', () => {
    test('rejects unsupported real DOMPurify without falling back to unsanitized or native Markdown', async () => {
        const { api, w, chat, request, host } = fixture(), before = JSON.stringify(chat), html = w.document.body.innerHTML;
        expect(w.showdown.Converter).toBe(showdown.Converter);
        expect(w.DOMPurify.isSupported).not.toBe(true);
        const first = api.initialize();
        expect(api.initialize()).toBe(first);
        await expect(first).rejects.toThrow('real Showdown and supported DOMPurify are required');
        expect(request.mock.calls).toEqual([['display.snapshot', {}]]);
        expect(() => api.messageFormatting(chat[0].mes, 'Ada', false, false, 0)).toThrow('snapshot is not loaded');
        expect(() => api.reloadMarkdownProcessor()).toThrow('snapshot is not loaded');
        expect(host.substituteParams).not.toHaveBeenCalled();
        expect(host.regex.getRegexedString).not.toHaveBeenCalled();
        expect(w.document.body.innerHTML).toBe(html);
        expect(JSON.stringify(chat)).toBe(before);
    });

    test.each(Object.keys(settings().powerUser))('does not guess missing required setting %s', async key => {
        const value = settings();
        delete value.powerUser[key];
        await expect(fixture(value).api.initialize()).rejects.toThrow(key + ' setting is unavailable or invalid');
    });

    test.each([
        null, {}, { powerUser: [] },
        { powerUser: { ...settings().powerUser, encodeTags: 'false' } },
        { powerUser: { ...settings().powerUser, userPromptBias: null } },
        { powerUser: { ...settings().powerUser, externalMediaAllowedOverrides: [42] } },
        { powerUser: { ...settings().powerUser, creatorNotesGlobalStyleAvatars: [true] } },
        { powerUser: { ...settings().powerUser, chatDisplay: '2' } },
        { powerUser: { ...settings().powerUser, chatDisplayRevision: 'invalid' } },
        { ...settings(), character: { id: 'ada', name: 'Ada' } },
        { ...settings(), groupId: '' }, { ...settings(), groupId: 12 },
        { ...settings(), groupId: 'team', character: { id: 'ada', avatar: 'ada.png', name: 'Ada' } },
    ])('rejects malformed display snapshots before creating a converter: %j', async value => {
        const { api, w } = fixture(value);
        Object.defineProperty(w, 'showdown', { get() { throw Error('must not inspect renderer dependencies for invalid settings'); } });
        await expect(api.initialize()).rejects.toThrow(/display settings snapshot|setting is unavailable or invalid|display character is invalid|display group is invalid/);
    });

    test.each([
        { approved: undefined, selected: 'team' },
        { approved: 'team', selected: undefined },
        { approved: 'team', selected: 'other' },
    ])('rejects a mismatched group selection before rendering: %j', async ({ approved, selected }) => {
        const { api, w, chat, host } = fixture({ ...settings(), groupId: approved }, { groupId: selected });
        const before = JSON.stringify(chat), html = w.document.body.innerHTML;
        Object.defineProperty(w, 'showdown', { get() { throw Error('must not inspect renderer before group identity validation'); } });
        await expect(api.initialize()).rejects.toThrow('approved display group no longer matches the canonical selection');
        expect(host.substituteParams).not.toHaveBeenCalled();
        expect(host.regex.getRegexedString).not.toHaveBeenCalled();
        expect(w.document.body.innerHTML).toBe(html);
        expect(JSON.stringify(chat)).toBe(before);
    });

    test('honors data-gated rejection without retrying requests or reading dependencies', async () => {
        const { api, request, w } = fixture();
        request.mockRejectedValue(Error('account-data approval revoked'));
        Object.defineProperty(w, 'showdown', { get() { throw Error('must not inspect renderer before account-data approval'); } });
        await expect(api.initialize()).rejects.toThrow('account-data approval revoked');
        await expect(api.initialize()).rejects.toThrow('account-data approval revoked');
        expect(request).toHaveBeenCalledTimes(1);
    });
});
