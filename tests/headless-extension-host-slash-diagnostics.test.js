import fs from 'node:fs';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { parseHTML } from 'linkedom';
import { describe, expect, jest, test } from '@jest/globals';

const source = fs.readFileSync(new URL('../src/headless/extension-host.ts', import.meta.url), 'utf8');
const implementation = {};
new Function('exports', 'require', ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText)(implementation, () => ({}));

function fixture() {
    const { window, document } = parseHTML('<html><body></body></html>');
    const remove = jest.fn();
    const error = jest.fn(() => ({ length: 1, remove }));
    const callGenericPopup = jest.fn(() => new Promise(() => {}));
    const sanitize = jest.fn(html => html);
    window.toastr = { error };
    window.DOMPurify = { sanitize };
    const popup = { callGenericPopup, POPUP_TYPE: { TEXT: 1 } };
    const install = () => ({ eventSource: {}, events: {}, utils: {
        escapeHtml: text => text.replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]),
    }, i18n: {}, popup });
    const compatibility = () => Object.fromEntries([
        '/scripts/power-user.js', '/scripts/personas.js', '/scripts/reasoning.js', '/scripts/slash-commands.js', '/scripts/tokenizers.js',
        '/scripts/slash-commands/SlashCommandParser.js', '/scripts/slash-commands/SlashCommandAbortController.js', '/scripts/slash-commands/SlashCommandScope.js',
        '/scripts/slash-commands/SlashCommandClosureResult.js',
        '/scripts/slash-commands/SlashCommandBreakController.js',
        '/scripts/slash-commands/SlashCommandExecutor.js', '/scripts/slash-commands/SlashCommandBreakPoint.js',
        '/scripts/slash-commands/SlashCommandNamedArgumentAssignment.js', '/scripts/slash-commands/SlashCommandUnnamedArgumentAssignment.js',
    ].map(name => [name, {}]));
    const installHost = runInNewContext(`(${implementation.installServerExtensionHost.toString()})`, { window, document, parent: window, setTimeout, clearTimeout });
    const captured = Error('Diagnostic consumer captured');
    let host;
    // Stop at this installer boundary; no extension entry or unrelated startup runs.
    expect(() => installHost({ bundle: { name: 'test', extensionId: 'test/slash-ui', namespace: 'test', version: '1', isTavernHelper: false,
        base: '/', entries: [], modules: {}, templates: {}, css: [], html: '', libraries: {}, activate: null },
        channel: 'slash-ui', settings: {}, readOnly: true, locale: 'en', events: {}, hostModules: [], startupModules: [], presetSettingKeys: {},
        generationState: { isSendPress: false, isGroupGenerating: false }, promptInjectionEnabled: false, browserContext: true, dataEnabled: true },
    install, compatibility, () => ({}), () => ({}), () => ({ '/scripts/extensions/regex/engine.js': {} }), () => ({}), () => ({}),
    undefined, undefined, undefined, undefined, undefined, (_window, value) => { host = value; throw captured; })).toThrow(captured);
    return { host, window, document, error, remove, callGenericPopup, popup, sanitize };
}

describe('source browser Slash diagnostic UI', () => {
    test.each(['parser', 'execution'])('presents the %s toast immediately with escaped literal details opened only on click', type => {
        const f = fixture();
        const message = '<img src=x onerror=alert(1)> & "message"';
        const hint = '/fail <svg onload=alert(2)>\n</pre><script>bad()</script> & \'hint\'';
        expect(f.host.executionDiagnostic(message, { type, line: 0, column: 3, hint })).toBeUndefined();
        expect(f.error).toHaveBeenCalledTimes(1);
        const [html, title, options] = f.error.mock.calls[0];
        expect(title).toBe(type === 'parser' ? 'SlashCommandParserError' : 'SlashCommandExecutionError');
        expect(options).toMatchObject({ escapeHtml: false, timeOut: 10000, onclick: expect.any(Function) });
        expect(f.callGenericPopup).not.toHaveBeenCalled();
        expect(f.sanitize).toHaveBeenCalledTimes(1);
        const content = f.document.createElement('div');
        content.innerHTML = html;
        expect(content.querySelector('img, svg, script')).toBeNull();
        expect(content.firstElementChild.textContent).toBe(message);
        expect(content.querySelector('pre').textContent).toBe(hint);
        expect(content.textContent).toContain('Line: 0 Column: 3');
        const pendingPopup = options.onclick();
        expect(pendingPopup).toBeInstanceOf(Promise);
        expect(f.remove).toHaveBeenCalledTimes(1);
        expect(f.remove.mock.invocationCallOrder[0]).toBeLessThan(f.callGenericPopup.mock.invocationCallOrder[0]);
        expect(f.callGenericPopup).toHaveBeenCalledWith(f.sanitize.mock.calls[0][0], 1, '', { allowHorizontalScrolling: true, allowVerticalScrolling: true });
        expect(f.callGenericPopup.mock.calls[0][0]).not.toContain('Click to see details');
    });

    test.each(['parser', 'execution'])('presents terminal %s failures with the exact upstream execution title and safe clickable details', type => {
        const f = fixture();
        const message = '<img src=x onerror=alert(1)> & "terminal"';
        const hint = '/fail </pre><svg onload=alert(2)> & \'hint\'';
        expect(f.host.executionError(Error(message), { type, line: 0, column: 3, hint })).toBeUndefined();
        expect(f.error).toHaveBeenCalledTimes(1);
        const [html, title, options] = f.error.mock.calls[0];
        expect(title).toBe('Slash Command Execution Error');
        expect(options).toEqual({ escapeHtml: false, timeOut: 10000, onclick: expect.any(Function) });
        expect(f.callGenericPopup).not.toHaveBeenCalled();
        const content = f.document.createElement('div'); content.innerHTML = html;
        expect(content.querySelector('img, svg, script')).toBeNull();
        expect(content.firstElementChild.textContent).toBe(message); expect(content.querySelector('pre').textContent).toBe(hint);
        expect(content.textContent).toContain('Line: 0 Column: 3');
        const popupDismissal = options.onclick();
        expect(popupDismissal).toBeInstanceOf(Promise);
        expect(f.remove).toHaveBeenCalledTimes(1);
        expect(f.remove.mock.invocationCallOrder[0]).toBeLessThan(f.callGenericPopup.mock.invocationCallOrder[0]);
        expect(f.callGenericPopup).toHaveBeenCalledTimes(1);
        expect(f.callGenericPopup).toHaveBeenCalledWith(f.sanitize.mock.calls[0][0], 1, '', { allowHorizontalScrolling: true, allowVerticalScrolling: true });
        expect(f.callGenericPopup.mock.calls[0][0]).not.toContain('Click to see details');
    });

    test.each([undefined, { type: 'execution' }])('uses literal escaped generic terminal errors without requiring a popup (%#)', diagnostic => {
        const f = fixture(); delete f.popup.callGenericPopup;
        expect(f.host.executionError(Error('<literal & error>'), diagnostic)).toBeUndefined();
        expect(f.error).toHaveBeenCalledWith('<literal & error>', undefined, { escapeHtml: true, timeOut: 10000 });
        expect(f.sanitize).not.toHaveBeenCalled();
    });

    test.each([
        { type: 'execution', line: 1, column: 0 },
        { type: 'execution', hint: '<literal hint>' },
    ])('preserves terminal position-only and hint-only details (%#)', diagnostic => {
        const f = fixture();
        expect(f.host.executionError(Error('failure'), diagnostic)).toBeUndefined();
        const [html, title, options] = f.error.mock.calls[0];
        expect(title).toBe('Slash Command Execution Error'); expect(options.timeOut).toBe(10000);
        const content = f.document.createElement('div'); content.innerHTML = html;
        if (diagnostic.hint) expect(content.querySelector('pre').textContent).toBe(diagnostic.hint);
        else expect(content.textContent).toContain('Line: 1 Column: 0');
        expect(f.callGenericPopup).not.toHaveBeenCalled();
    });

    test('uses a simple escaped execution toast when no source position or hint exists', () => {
        const f = fixture();
        expect(f.host.executionDiagnostic('<literal error>', { type: 'execution' })).toBeUndefined();
        expect(f.error).toHaveBeenCalledWith('<literal error>', undefined, { escapeHtml: true, timeOut: 10000 });
        expect(f.sanitize).not.toHaveBeenCalled();
        expect(f.callGenericPopup).not.toHaveBeenCalled();
    });

    test.each(['missing toast', 'failed toast', 'empty toast', 'suppressed toast', 'missing popup'])('fails presentation visibly for %s', failure => {
        const f = fixture();
        if (failure === 'missing toast') delete f.window.toastr;
        else if (failure === 'failed toast') f.error.mockImplementation(() => { throw Error('renderer failed'); });
        else if (failure === 'empty toast') f.error.mockReturnValue({ length: 0 });
        else if (failure === 'suppressed toast') f.error.mockReturnValue(undefined);
        else delete f.popup.callGenericPopup;
        expect(() => f.host.executionDiagnostic('failed', { type: 'parser', line: 1, column: 1, hint: '/bad' })).toThrow(/unavailable|not presented|renderer/);
        expect(f.callGenericPopup).not.toHaveBeenCalled();
    });

    test.each(['missing toast', 'failed toast', 'empty toast', 'suppressed toast', 'missing popup'])('rejects terminal presentation for %s instead of reporting a displayed failure', failure => {
        const f = fixture();
        if (failure === 'missing toast') delete f.window.toastr;
        else if (failure === 'failed toast') f.error.mockImplementation(() => { throw Error('renderer failed'); });
        else if (failure === 'empty toast') f.error.mockReturnValue({ length: 0 });
        else if (failure === 'suppressed toast') f.error.mockReturnValue(undefined);
        else delete f.popup.callGenericPopup;
        expect(() => f.host.executionError(Error('failed'), { type: 'execution', line: 1, column: 1, hint: '/bad' })).toThrow(/unavailable|not presented|renderer/);
        expect(f.callGenericPopup).not.toHaveBeenCalled();
    });
});
