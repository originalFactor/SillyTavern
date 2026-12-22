import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { parseHTML } from 'linkedom';
import { describe, expect, test } from '@jest/globals';

function load(relative, dependencies = {}) {
    const { outputText } = ts.transpileModule(fs.readFileSync(new URL(relative, import.meta.url), 'utf8'), {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    });
    const exports = {};
    new Function('exports', 'require', outputText)(exports, name => {
        if (Object.hasOwn(dependencies, name)) return dependencies[name];
        throw Error(`Unexpected dependency: ${name}`);
    });
    return exports;
}
const root = fileURLToPath(new URL('..', import.meta.url));
const { installExtensionRuntime } = load('../src/headless/extension-runtime/core.ts');
const { fontAwesomeBrowserLibrary } = load('../src/headless/fontawesome-library.ts', {
    'node:fs': fs, 'node:path': path, '../server-directory.js': { serverDirectory: root },
});
function fixture({ packaged = true, files } = {}) {
    const { window, document } = parseHTML('<!doctype html><html><head></head><body></body></html>');
    window.HTMLElement.prototype.showModal = function () { this.open = true; };
    window.HTMLElement.prototype.close = function () { this.open = false; };
    // Linkedom's window proxy forwards defineProperty to the Jest global realm.
    const libraryWindow = {};
    if (packaged) new Function('window', fontAwesomeBrowserLibrary())(libraryWindow);
    const diagnostics = [];
    const runtime = installExtensionRuntime(window, {
        clean: value => value, unsupported: name => { throw Error(name); }, diagnostic: error => diagnostics.push(error),
        getFontAwesome: () => files ?? libraryWindow.__extensionFontAwesome,
    }, {}, 'en-US');
    return { window, document, files: libraryWindow.__extensionFontAwesome, ...runtime, diagnostics };
}

describe('offline source Font Awesome picker', () => {
    test('packages unchanged selector CSS and exact WOFF2 bytes without external font URLs', async () => {
        const f = fixture(), files = f.files;
        expect(Object.isFrozen(files)).toBe(true);
        expect(files['fontawesome.min.css']).toBe(fs.readFileSync(path.join(root, 'default/content/source-fontawesome/fontawesome.min.css'), 'utf8'));
        const font = files['solid.min.css'].match(/url\(data:font\/woff2;base64,([^)]+)\)/)[1];
        expect(Buffer.from(font, 'base64').equals(fs.readFileSync(path.join(root, 'default/content/source-fontawesome/fa-solid-900.woff2')))).toBe(true);
        expect(files['solid.min.css']).not.toMatch(/url\((?!data:)/);
        const selected = f.utils.showFontAwesomePicker();
        expect([...f.document.head.querySelectorAll('style')].some(style => style.textContent.includes(`data:font/woff2;base64,${font}`))).toBe(true);
        f.document.querySelector('.popup-controls [data-result="0"]').click();
        await expect(selected).resolves.toBeNull();
    });

    test('returns the complete source CSS content inventory in selector and alias order, isolated from caller mutations', async () => {
        const f = fixture();
        const style = f.document.createElement('style'); style.textContent = f.files['fontawesome.min.css'];
        f.document.head.append(style);
        const expected = [...style.sheet.cssRules].filter(rule => rule.style?.content)
            .map(rule => rule.selectorText.split(/,\s*/).map(selector => selector.split(/::?before/)[0].slice(1)));
        const icons = await f.utils.fetchFa();
        expect(icons).toEqual(expected);
        expect(icons).toHaveLength(1391);
        expect(icons[0]).toEqual(['fa-0']);
        expect(icons.at(-1)).toEqual(['fa-level-up-alt', 'fa-turn-up']);
        expect(icons).toContainEqual(['fa-chevron-circle-right', 'fa-circle-chevron-right']);
        icons[0][0] = 'fa-injected'; icons.pop();
        expect(await f.utils.fetchFaFile('fontawesome.min.css')).toEqual(expected);
        await expect(f.utils.fetchFaFile('solid.min.css')).resolves.toEqual([]);
        await expect(f.utils.fetchFaFile('../unpackaged.css')).rejects.toThrow('not packaged');
    });

    test('filters by alternate aliases and selects the first source alias with an actual glyph class and accessible name', async () => {
        const f = fixture(), result = f.utils.showFontAwesomePicker();
        const query = f.document.querySelector('.faQuery');
        query.value = 'CIRCLE-CHEVRON-RIGHT'; query.dispatchEvent(new f.window.Event('input'));
        const visible = [...f.document.querySelectorAll('.faPicker button')].filter(button => !button.hidden);
        expect(visible.map(button => button.className)).toEqual(['menu_button fa-solid fa-chevron-circle-right']);
        expect(visible[0].getAttribute('aria-label')).toBe('chevron-circle-right, circle-chevron-right');
        expect(visible[0].textContent).toBe('');
        visible[0].click();
        await expect(result).resolves.toBe('fa-chevron-circle-right');
        expect(f.document.querySelector('dialog')).toBeNull();
        expect(f.diagnostics).toEqual([]);
    });

    test.each(['empty', 'cancel', 'escape'])('distinguishes %s from an icon selection', async action => {
        const f = fixture(), result = f.utils.showFontAwesomePicker();
        if (action === 'escape') f.document.querySelector('dialog').dispatchEvent(new f.window.Event('cancel', { cancelable: true }));
        else f.document.querySelector(`.popup-controls [data-result="${action === 'empty' ? 1 : 0}"]`).click();
        await expect(result).resolves.toBe(action === 'empty' ? '' : null);
    });

    test('fails without a packaged or valid default inventory rather than presenting substitute icons', async () => {
        const missing = fixture({ packaged: false });
        await expect(missing.utils.showFontAwesomePicker()).rejects.toThrow('default icon inventory');
        expect(missing.document.querySelector('dialog')).toBeNull();
        const empty = fixture({ files: { 'fontawesome.min.css': '.fa-empty{color:red}', 'solid.min.css': 'x{}' } });
        await expect(empty.utils.showFontAwesomePicker()).rejects.toThrow('default icon inventory is empty');
        expect(empty.document.querySelector('dialog')).toBeNull();
        expect(() => fixture({ files: { 'solid.min.css': 'x{}' } })).toThrow('Packaged Font Awesome styles are unavailable');
    });

    test('snapshots custom aliases across concurrent pickers and preserves custom empty-list behavior without the library', async () => {
        const f = fixture({ packaged: false }), custom = [['fa-pen', 'fa-pencil']];
        const first = f.utils.showFontAwesomePicker(custom);
        custom[0][0] = 'fa-trash'; custom[0].push('fa-mutated'); custom.push(['fa-star']);
        const second = f.utils.showFontAwesomePicker([]);
        const dialogs = [...f.document.querySelectorAll('dialog')];
        expect(dialogs[0].querySelectorAll('.faPicker button')).toHaveLength(1);
        const query = dialogs[0].querySelector('.faQuery'); query.value = 'pencil'; query.dispatchEvent(new f.window.Event('input'));
        const option = dialogs[0].querySelector('.faPicker button'); expect(option.hidden).toBe(false);
        dialogs[1].querySelector('.popup-controls [data-result="1"]').click();
        option.click();
        await expect(first).resolves.toBe('fa-pen'); await expect(second).resolves.toBe('');
    });

    test.each([{}, ['fa-pen'], [[]], [['bad']], [['fa-<script>']], [[null]], [new Array(1)], new Array(1),
        Array.from({ length: 4097 }, () => ['fa-pen']), [Array(33).fill('fa-pen')], [['fa-' + 'x'.repeat(126)]]])('rejects invalid or oversized custom lists before opening a modal (%p)', async list => {
        const f = fixture({ packaged: false });
        await expect(f.utils.showFontAwesomePicker(list)).rejects.toThrow('Invalid or oversized');
        expect(f.document.querySelector('dialog')).toBeNull();
    });
});
