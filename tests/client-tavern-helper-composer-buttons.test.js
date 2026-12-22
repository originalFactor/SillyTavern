import { createRequire } from 'node:module';
import { parseHTML } from 'linkedom';
import fs from 'node:fs';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';

const clientRequire = createRequire(new URL('../client/package.json', import.meta.url));
const React = clientRequire('react');
const { act } = React;
const source = fs.readFileSync(new URL('../client/components/tavern-helper-composer-buttons.tsx', import.meta.url), 'utf8');
const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
});
const componentModule = {};
new Function('exports', 'require', outputText)(componentModule, specifier => {
    if (specifier === 'react') return React;
    if (specifier === 'react/jsx-runtime') return clientRequire('react/jsx-runtime');
    if (specifier === '@/lib/i18n') return { useI18n: () => ({ t: value => value }) };
    if (specifier === '@/lib/tavern-helper') return { assertTavernHelperRuntimeStatus: value => value };
    throw Error(`Unexpected component dependency ${specifier}`);
});
const { TavernHelperComposerButtons } = componentModule;
let originalDocument, originalWindow, root, container;

const runtime = (active, selection) => ({
    available: true,
    mode: 'native',
    active,
    scripts: [],
    ...(active ? { executionId: 'execution-1' } : {}),
    selection,
});

beforeEach(() => {
    jest.useFakeTimers({ now: 1000 });
    originalDocument = globalThis.document;
    originalWindow = globalThis.window;
    const dom = parseHTML('<html><body><div id="root"></div></body></html>');
    Object.defineProperty(dom.document, 'hidden', { configurable: true, value: false });
    globalThis.document = dom.document;
    globalThis.window = dom.window;
    globalThis.IS_REACT_ACT_ENVIRONMENT = true;
    container = dom.document.querySelector('#root');
    root = clientRequire('react-dom/client').createRoot(container);
});

afterEach(async () => {
    if (root) await act(async () => root.unmount());
    root = undefined;
    if (originalDocument === undefined) delete globalThis.document;
    else globalThis.document = originalDocument;
    if (originalWindow === undefined) delete globalThis.window;
    else globalThis.window = originalWindow;
    delete globalThis.IS_REACT_ACT_ENVIRONMENT;
    jest.useRealTimers();
});

describe('QuickReply runtime refresh transitions', () => {
    test('reports matching native activation and retirement, but not a runtime bound to another chat', async () => {
        const selection = { kind: 'character', id: 'Ada.png', chatId: 'chat-1' };
        const statuses = [
            runtime(false, { characterId: 'Ada.png', chatId: 'chat-1' }),
            runtime(true, { characterId: 'Ada.png', chatId: 'chat-1' }),
            runtime(true, { characterId: 'Ada.png', chatId: 'chat-2' }),
            runtime(false, { characterId: 'Ada.png', chatId: 'chat-1' }),
        ];
        const api = jest.fn(async path => {
            if (path !== '/tavern-helper/runtime') throw Error(`Unexpected request ${path}`);
            return statuses.shift() ?? runtime(false, selection);
        });
        const onRuntimeActiveChange = jest.fn();
        await act(async () => root.render(React.createElement(TavernHelperComposerButtons, { api, selection, disabled: false, onRuntimeActiveChange })));
        expect(onRuntimeActiveChange.mock.calls).toEqual([[false]]);

        await act(async () => { jest.advanceTimersByTime(1500); await Promise.resolve(); });
        expect(onRuntimeActiveChange.mock.calls).toEqual([[false], [true]]);
        await act(async () => { jest.advanceTimersByTime(1500); await Promise.resolve(); });
        expect(onRuntimeActiveChange.mock.calls).toEqual([[false], [true], [false]]);
        await act(async () => { jest.advanceTimersByTime(1500); await Promise.resolve(); });
        expect(onRuntimeActiveChange.mock.calls).toEqual([[false], [true], [false]]);
    });
});
