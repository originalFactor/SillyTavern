import fs from 'node:fs';
import ts from 'typescript';
import hljs from 'highlight.js';
import { parseHTML } from 'linkedom';
import { describe, expect, test } from '@jest/globals';

const source = fs.readFileSync(new URL('../src/headless/extension-runtime/compatibility.ts', import.meta.url), 'utf8');
const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } });
const exports = {};
new Function('exports', outputText)(exports);
const grammarSource = fs.readFileSync(new URL('../src/headless/extension-runtime/stscript-language.ts', import.meta.url), 'utf8');
const grammar = {};
new Function('exports', ts.transpileModule(grammarSource, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText)(grammar);
function fixture() {
    const { window, document } = parseHTML('<html><body></body></html>');
    const highlighted = [];
    window.hljs = { highlightElement(code) { highlighted.push(code.textContent); code.classList.add('hljs'); } };
    const modules = exports.installExtensionCompatibility(window, {
        unsupported: name => { throw Error(`Unsupported: ${name}`); },
        request: () => { throw Error('Help read account data'); }, extensionName: 'demo', thirdParty: true,
        i18n: { t: (parts, ...values) => parts.reduce((result, part, index) => result + part + (values[index] ?? ''), '') },
    });
    const { SlashCommand } = modules['/scripts/slash-commands/SlashCommand.js'];
    const { SlashCommandArgument, SlashCommandNamedArgument } = modules['/scripts/slash-commands/SlashCommandArgument.js'];
    const { SlashCommandParser } = modules['/scripts/slash-commands/SlashCommandParser.js'];
    const callback = () => { throw Error('Help executed command or enum provider'); };
    const command = SlashCommand.fromProps({ name: 'describe', aliases: ['d', 'desc'], returns: 'string', rawQuotes: true, callback,
        helpString: '<p>Read <strong>literal {{incvar::notRun}}</strong></p><pre><code>/pass hello</code></pre>',
        namedArgumentList: [
            SlashCommandNamedArgument.fromProps({ name: 'mode', description: '<b>Output mode</b>', typeList: ['string'], enumList: ['short', 'full'], isRequired: true, defaultValue: 'short', acceptsMultiple: true, enumProvider: callback }),
            SlashCommandNamedArgument.fromProps({ name: 'count', description: 'Count', typeList: ['number'], isRequired: true, defaultValue: 0 }),
        ], unnamedArgumentList: [SlashCommandArgument.fromProps({ description: '<i>Input</i>', typeList: ['string', 'closure'], enumProvider: callback })],
    });
    return { window, document, highlighted, command, SlashCommand, SlashCommandParser,
        SlashCommandBrowser: modules['/scripts/slash-commands/SlashCommandBrowser.js'].SlashCommandBrowser };
}
function browserFixture() {
    const view = fixture(), { window, document, SlashCommandParser, SlashCommand, command, SlashCommandBrowser } = view;
    SlashCommandParser.commands = Object.create(null);
    SlashCommandParser.addCommandObject(command);
    SlashCommandParser.addCommandObject(SlashCommand.fromProps({ name: 'Alpha', helpString: 'Different help' }));
    window.HTMLElement.prototype.getBoundingClientRect = () => ({ top: 0 });
    const browser = new SlashCommandBrowser(); browser.renderInto(document.body);
    const query = value => { browser.search.value = value; browser.search.dispatchEvent(new window.Event('input')); };
    const visible = () => browser.cmdList.filter(cmd => !browser.itemMap[cmd.name].classList.contains('isFiltered')).map(cmd => cmd.name);
    return { ...view, browser, query, visible };
}

describe('source SlashCommand help DOM', () => {
    test('renders literal summary text, per-character names, source markers and static choices without callbacks', () => {
        const { command } = fixture(), item = command.renderHelpItem('d');
        expect(item.tagName).toBe('LI'); expect(item.className).toBe('item');
        expect([...item.children].map(child => child.className)).toEqual(['type monospace', 'specs', 'stopgap', 'help']);
        expect(item.querySelector('.type').textContent).toBe('[/]');
        expect(item.querySelector('.name').textContent).toBe('/d'); expect(item.querySelector('.name > span').textContent).toBe('d');
        const args = [...item.querySelectorAll('.argument')];
        expect(args.map(arg => arg.className)).toEqual(['argument namedArgument optional multiple', 'argument namedArgument', 'argument unnamedArgument optional']);
        expect([...args[0].querySelectorAll('.argument-enum')].map(value => value.textContent)).toEqual(['short', 'full']);
        expect(args[0].querySelector('.argument-types')).toBeNull();
        expect([...args[2].querySelectorAll('.argument-type')].map(value => value.textContent)).toEqual(['string', 'closure']);
        expect(item.querySelector('.returns').textContent).toBe('string');
        expect(item.querySelector('.helpContent').textContent).toBe('Read literal {{incvar::notRun}}/pass hello');
        expect(item.querySelector('.helpContent').children.length).toBe(0); expect(item.querySelector('.aliases')).toBeNull();
    });
    test('renders detailed HTML, defaults including zero, alias exclusions, quote intent and highlighted source examples', () => {
        const { command, highlighted } = fixture(), details = command.renderHelpDetails('d');
        expect(details.nodeType).toBe(11); expect(details.querySelector('.name').textContent).toBe('/d');
        expect(details.querySelector('.name').title).toBe('Command name');
        expect([...details.querySelectorAll('.argument-default')].map(value => value.textContent)).toEqual(['short', '0']);
        expect(details.querySelector('.argument-description b').textContent).toBe('Output mode');
        expect(details.querySelector('.argument-description i').textContent).toBe('Input');
        expect(details.querySelector('.namedArgument').title).toBe('Named argument');
        expect(details.querySelector('.unnamedArgument').title).toBe('Optional unnamed argument');
        expect(details.querySelector('.argument-enums').title).toBe('Named argument - Accepted values');
        expect(details.querySelector('.argument-types').title).toBe('Named argument - Accepted types');
        expect([...details.querySelectorAll('.alias')].map(alias => alias.textContent)).toEqual(['/describe', '/desc']);
        expect(details.querySelector('.returns').title).toBe('Return value');
        expect(details.querySelector('.rawQuotes').title).toContain('Pass raw=false');
        expect(details.querySelector('.help strong').textContent).toBe('literal {{incvar::notRun}}');
        expect(details.querySelector('pre > code').className).toBe('language-stscript hljs');
        expect(highlighted).toEqual(['/pass hello']);
    });
    test.each(['renderHelpItem', 'renderHelpDetails'])('%s returns detached deep clones and caches each requested key separately', method => {
        const { command, document, highlighted } = fixture();
        const first = command[method]('d'); document.body.append(first);
        document.querySelector('.name').textContent = 'Changed DOM'; document.querySelector('.help').replaceChildren();
        command.helpString = '<p>Changed command</p>';
        const second = command[method]('d');
        expect(second.querySelector('.name').textContent).toBe('/d'); expect(second.querySelector('.help').textContent).toContain('literal {{incvar::notRun}}');
        expect(command[method]().querySelector('.name').textContent).toBe('/describe');
        expect(command[method]('desc').querySelector('.help').textContent).toBe('Changed command');
        if (method === 'renderHelpDetails') expect(highlighted).toEqual(['/pass hello']);
    });
    test.each([
        ['core', false, false, 'source fa-solid isCore fa-star-of-life', 'Core'],
        ['builtin extension', true, false, 'source fa-solid isExtension fa-cubes isCore', 'Extension\nCore\ndemo'],
        ['third party', true, true, 'source fa-solid isExtension fa-cubes isThirdParty', 'Extension\nThird Party\ndemo'],
    ])('shows %s provenance', (_name, extension, thirdParty, classes, title) => {
        const { command, SlashCommandParser } = fixture();
        if (extension) { SlashCommandParser.addCommandObject(command); command.isThirdParty = thirdParty; }
        const icon = command.renderHelpDetails().querySelector('.source');
        expect(icon.className).toBe(classes); expect(icon.title).toBe(title);
    });
    test('retains source void/no-details defaults and omits absent aliases, raw quote and default markers', () => {
        const { SlashCommand } = fixture(), command = SlashCommand.fromProps({ name: 'plain' });
        const details = command.renderHelpDetails();
        expect(details.querySelector('.returns').textContent).toBe('void'); expect(details.querySelector('.returns').title).toBe('Command does not return anything');
        expect(details.querySelector('.help').textContent).toBe('NO DETAILS');
        expect(details.querySelector('.aliases')).toBeNull(); expect(details.querySelector('.rawQuotes')).toBeNull(); expect(details.querySelector('.argument-default')).toBeNull();
    });
    test.each(['missing', 'throws'])('does not cache partial help after a %s highlighter and can retry rendering', failure => {
        const { command, window, highlighted } = fixture(), highlight = window.hljs.highlightElement;
        window.hljs = failure === 'missing' ? undefined : { highlightElement() { throw Error('Highlighter failed'); } };
        expect(() => command.renderHelpDetails('d')).toThrow(failure === 'missing' ? 'browser highlighter is unavailable' : 'Highlighter failed');
        window.hljs = { highlightElement: highlight };
        expect(command.renderHelpDetails('d').querySelector('code').classList.contains('hljs')).toBe(true);
        expect(highlighted).toEqual(['/pass hello']);
    });
    test('highlights nested source closures, comments, pipes, quoted arguments and macro literals without interpreting them', () => {
        const highlighter = hljs.newInstance(); grammar.registerStscriptLanguage(highlighter);
        const code = '/let x {: /pass mode="full" {{incvar::notRun}} | /# comment | /abort :} || /:x';
        const { document } = parseHTML('<html><body></body></html>'), block = document.createElement('code');
        block.innerHTML = highlighter.highlight(code, { language: 'stscript' }).value;
        expect(block.textContent).toBe(code);
        for (const selector of ['.hljs-closure', '.hljs-comment', '.hljs-abort', '.hljs-pipe', '.hljs-pipebreak', '.hljs-property', '.hljs-string', '.hljs-variable']) expect(block.querySelector(selector)).not.toBeNull();
        expect(block.querySelector('.hljs-comment').textContent).toContain('/# comment');
        expect(block.querySelector('.hljs-variable').textContent).toContain('/let');
    });
    test.each([
        ['dsc', ['describe']], ['"literal {{incvar::notRun}}"', ['describe']],
        ['"Output mode"', ['describe']], ['"short"', ['describe']], ['"closure"', ['describe']],
        ['"desc"', ['describe']], ['"OUTPUT MODE"', []], ['"missing" dsc', ['describe']],
        ['[', []], ['mode"', ['describe']], ['', ['Alpha', 'describe']],
    ])('filters source names/aliases/static arguments and HTML metadata for %s without callbacks', (input, expected) => {
        const view = browserFixture(); view.query(input); expect(view.visible()).toEqual(expected);
        expect(view.browser.cmdList.map(cmd => cmd.name)).toEqual(['Alpha', 'describe']);
        expect(view.browser.dom.querySelectorAll('.item')).toHaveLength(2);
    });
    test('opens, toggles and switches details and closes them on filtering without mutating cached help', () => {
        const { browser, query, highlighted, window } = browserFixture();
        const click = name => browser.itemMap[name].dispatchEvent(new window.Event('click'));
        click('describe'); const details = browser.details;
        expect(details.querySelector('.name').textContent).toBe('/describe'); expect(highlighted).toEqual(['/pass hello']);
        click('describe'); expect(browser.details).toBeNull(); expect(details.isConnected).toBe(false);
        click('describe'); expect(browser.details).toBe(details); expect(highlighted).toHaveLength(1);
        click('Alpha'); expect(details.isConnected).toBe(false); expect(browser.details.querySelector('.name').textContent).toBe('/Alpha');
        query('dsc'); expect(browser.details).toBeNull(); expect(browser.dom.querySelector('.autoComplete-detailsWrap')).toBeNull();
    });
    test('owns one Ctrl-F listener across remounts, ignores historical messages and releases on ancestor removal', async () => {
        const { browser, window, document } = browserFixture();
        let focused = 0; browser.search.focus = () => { focused++; };
        const key = options => { const event = new window.Event('keydown', { cancelable: true }); Object.assign(event, { key: 'F', ctrlKey: true, ...options }); window.dispatchEvent(event); return event.defaultPrevented; };
        expect(key()).toBe(true); expect(focused).toBe(1);
        browser.renderInto(document.body); expect(key()).toBe(true); expect(focused).toBe(2);
        expect(key({ shiftKey: true })).toBe(false); expect(key({ altKey: true })).toBe(false);
        const message = document.createElement('div'); message.className = 'mes'; document.body.append(message); browser.renderInto(message);
        expect(key()).toBe(false); expect(focused).toBe(2);
        message.classList.add('last_mes'); expect(key()).toBe(true); expect(focused).toBe(3);
        message.remove(); await new Promise(resolve => setTimeout(resolve, 0));
        expect(browser.release).toBeUndefined(); expect(key()).toBe(false); expect(focused).toBe(3);
        browser.renderInto(document.body); expect(key()).toBe(true); expect(focused).toBe(4);
    });
});
