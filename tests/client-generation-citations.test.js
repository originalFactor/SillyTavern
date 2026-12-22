import fs from 'node:fs';
import { createRequire } from 'node:module';
import { parseHTML } from 'linkedom';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';

const clientRequire = createRequire(new URL('../client/package.json', import.meta.url));
const React = clientRequire('react');
const { act } = React;
function loadClientModule(path, dependencies = {}) {
    const source = fs.readFileSync(new URL('../client/' + path, import.meta.url), 'utf8');
    const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } });
    const exports = {};
    new Function('exports', 'require', outputText)(exports, specifier => {
        if (specifier === 'react') return React;
        if (specifier === 'react/jsx-runtime') return clientRequire('react/jsx-runtime');
        if (Object.hasOwn(dependencies, specifier)) return dependencies[specifier];
        throw Error(`Unexpected dependency ${specifier}`);
    });
    return exports;
}
const citationHelpers = loadClientModule('lib/generation-citations.ts');
const { GenerationCitations } = loadClientModule('components/generation-citations.tsx', { '@/lib/generation-citations': citationHelpers });
let originalDocument, originalWindow, root, container;

beforeEach(() => {
    originalDocument = globalThis.document;
    originalWindow = globalThis.window;
    const dom = parseHTML('<html><body><div id="root"></div></body></html>');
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
});

describe('generation citation presentation', () => {
    test('renders cited text and only opens credential-free HTTP(S) sources safely', async () => {
        await act(async () => root.render(React.createElement(GenerationCitations, {
            label: 'Sources', sourceLabel: 'Source', citations: [
                { url: 'https://example.invalid/article?q=1', title: 'Example source', citedText: 'A cited excerpt.' },
                { url: 'javascript:alert(1)', title: '<literal unsafe source>', citedText: 'Untrusted quote.' },
                { url: 'https://user:password@example.invalid/private', title: 'Credential URL' },
            ],
        })));
        const links = [...container.querySelectorAll('a')];
        expect(links).toHaveLength(1);
        expect(links[0].getAttribute('href')).toBe('https://example.invalid/article?q=1');
        expect(links[0].getAttribute('target')).toBe('_blank');
        expect(links[0].getAttribute('rel')).toBe('noopener noreferrer');
        expect(container.textContent).toContain('A cited excerpt.');
        expect(container.textContent).toContain('<literal unsafe source>');
        expect(container.querySelector('script')).toBeNull();
    });
});
