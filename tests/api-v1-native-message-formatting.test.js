import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterAll, beforeAll, describe, expect, jest, test } from '@jest/globals';
import { parseHTML } from 'linkedom';
import { router } from '../dist/src/endpoints/api-v1.js';
import { highlightNativeCodeBlocks, renderNativeMarkdown, NATIVE_MARKDOWN_POLICY } from '../dist/src/headless/native-markdown.js';
import { createNativeBuiltinApi, NATIVE_MARKDOWN_POLICY as builtinPolicy } from '../dist/src/headless/tavern-helper-builtin.js';
import { writeSettings } from '../dist/src/headless/session.js';
import { write as writeCard } from '../dist/src/character-card-parser.js';
import { setConfigFilePath } from '../dist/src/util.js';
import { serverDirectory } from '../dist/src/server-directory.js';

const allowedTags = new Set('a b blockquote br code del div em h1 h2 h3 h4 h5 h6 hr i li ol p pre s span strong sub sup table tbody td th thead tr ul'.split(' '));
function safeFragment(html) {
    const { document } = parseHTML('<html><body></body></html>');
    document.body.innerHTML = html;
    for (const element of document.body.querySelectorAll('*')) {
        expect(allowedTags.has(element.localName)).toBe(true);
        const attributes = Array.from(element.attributes);
        if (element.localName === 'code' && attributes.length === 1) {
            expect(attributes[0].name).toBe('class');
            expect(attributes[0].value.split(/\s+/).every(className => /^language-[a-z0-9_+#.-]{1,32}$/i.test(className))).toBe(true);
        } else expect(attributes.length).toBe(0);
    }
    return document.body;
}

describe('one fixed native Markdown policy', () => {
    test('builtin and transcript renderer share actual semantic Markdown, not escaped source', () => {
        expect(builtinPolicy).toMatchObject({ name: 'native-safe-showdown-v1', sourceEquivalent: false });
        expect(NATIVE_MARKDOWN_POLICY).toMatchObject({ name: 'native-safe-showdown-v1', sourceEquivalent: false });
        const api = createNativeBuiltinApi({});
        expect(safeFragment(api.renderMarkdown('**builtin bold**')).querySelector('strong').textContent).toBe('builtin bold');
        const markdown = '# Heading\n\n**bold** and *emphasis* and ~~deleted~~\n\n> quote\n\n- first\n- second\n\n```js\nconst x = "<safe>";\n```\n\n| A | B |\n| --- | --- |\n| one | two |';
        const body = safeFragment(renderNativeMarkdown(markdown));
        for (const tag of ['h1', 'strong', 'em', 'del', 'blockquote', 'ul', 'li', 'pre', 'code', 'table', 'thead', 'tbody', 'th', 'td']) expect(body.querySelector(tag)).not.toBeNull();
        expect(body.querySelector('code').textContent).toContain('<safe>');
        expect(body.querySelector('code').className).toBe('language-js');
        expect(body.querySelector('h1').textContent).toBe('Heading');
        expect(renderNativeMarkdown('')).toBe('');
        expect(() => renderNativeMarkdown(null)).toThrow(TypeError);
    });

    test('highlights bounded code blocks while retaining only generated highlight classes', () => {
        const html = highlightNativeCodeBlocks('<pre><code class="language-json">{"answer":42}</code></pre><img src="https://example.invalid" onerror="alert(1)">');
        const { document } = parseHTML(`<html><body>${html}</body></html>`);
        const code = document.querySelector('pre code');
        expect(code.className).toBe('hljs language-json');
        expect(code.querySelector('.hljs-number')?.textContent).toBe('42');
        expect(document.querySelector('img')).toBeNull();
        for (const element of document.body.querySelectorAll('*')) {
            for (const attribute of Array.from(element.attributes)) {
                expect(attribute.name).toBe('class');
                expect(attribute.value.split(/\s+/).every(className => /^(?:hljs|hljs-[a-z0-9_-]+|language-[a-z0-9_+#.-]{1,32})$/i.test(className))).toBe(true);
            }
        }
        const oversized = highlightNativeCodeBlocks(`<pre><code>${'x'.repeat(65537)}</code></pre>`);
        expect(oversized).not.toContain('class="hljs"');
        for (const marker of ['html>', '<head>', '<body']) {
            const frontend = highlightNativeCodeBlocks(`<pre><code>${marker}</code></pre>`);
            expect(frontend).not.toContain('class="hljs"');
        }
    });

    test.each([
        '<script>discard-script</script><style>discard-style</style><iframe src="https://example.invalid">discard-frame</iframe>',
        '<svg><a href="https://example.invalid">discard-svg</a></svg><math><mtext>discard-math</mtext></math>',
        '<form action="https://example.invalid"><strong>discard-form</strong></form><object data="https://example.invalid">discard-object</object>',
        '<audio src="https://example.invalid">discard-audio</audio><video poster="https://example.invalid">discard-video</video><template><strong>discard-template</strong></template>',
        '<img src="https://example.invalid" onerror="alert(1)"><link rel="stylesheet" href="https://example.invalid"><meta http-equiv="refresh" content="0;https://example.invalid"><base href="https://example.invalid">',
        '[remote](https://example.invalid) [active](javascript:alert%281%29) ![image](https://example.invalid/image.png)',
        '<strong id="x" class="y" style="background:url(https://example.invalid)" onclick="alert(1)">kept</strong><a href="data:text/html,payload" target="_blank">link</a>',
        '<!-- hidden --><unknown-element onload="alert(1)"><em>kept</em></unknown-element>\n\n&lt;img src=x onerror=alert(1)&gt;',
    ])('drops attributes and active/embed subtrees without remote loading (case %#)', markdown => {
        const network = jest.spyOn(globalThis, 'fetch').mockImplementation(() => { throw new Error('Unexpected network access.'); });
        try {
            const html = renderNativeMarkdown(markdown);
            const body = safeFragment(html);
            expect(body.textContent).not.toContain('discard-');
            expect(html).not.toContain('<!--');
            expect(network).not.toHaveBeenCalled();
        } finally { network.mockRestore(); }
    });
});

let root, directories, server, base, previousEnabled;
const digest = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const rule = (placement, findRegex, replaceString, extra = {}) => ({ placement: [placement], findRegex, replaceString, trimStrings: [], markdownOnly: true, ...extra });
const attack = '<img src="https://example.invalid/a" onerror="alert(1)"><script>discard-regex</script><strong onclick="alert(1)">safe</strong>';
const replacement = '**view {{incvar::views}}** ' + attack;
const reasoningReplacement = '*thought* [remote](https://example.invalid) ' + attack;
async function request(route, body) {
    const response = await fetch(base + route, body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { status: response.status, value: await response.json() };
}
function files(directory) {
    return fs.readdirSync(directory, { withFileTypes: true }).flatMap(entry => entry.isDirectory() ? files(path.join(directory, entry.name)) : [path.join(directory, entry.name)]);
}

beforeAll(async () => {
    previousEnabled = process.env.SILLYTAVERN_API_V1_ENABLED;
    process.env.SILLYTAVERN_API_V1_ENABLED = 'true';
    setConfigFilePath(path.join(serverDirectory, 'default/config.yaml'));
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-native-formatting-'));
    directories = { root, worlds: path.join(root, 'worlds'), characters: path.join(root, 'characters'), chats: path.join(root, 'chats'), groups: path.join(root, 'groups'), groupChats: path.join(root, 'group-chats') };
    for (const directory of Object.values(directories)) fs.mkdirSync(directory, { recursive: true });
    fs.mkdirSync(path.join(directories.chats, 'Aria'));
    fs.writeFileSync(path.join(directories.characters, 'Aria.png'), writeCard(fs.readFileSync(path.join(serverDirectory, 'default/content/default_Seraphina.png')), JSON.stringify({ name: 'Aria' }), { preserveSpec: true }));
    fs.writeFileSync(path.join(directories.groups, 'Display.json'), JSON.stringify({ name: 'Display', members: ['Aria.png'], disabled_members: [], chats: ['Chat'], chat_id: 'Chat' }));
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.user = { profile: { handle: 'native-formatting' }, directories }; next(); });
    app.use('/api/v1', router);
    server = await new Promise(resolve => { const value = app.listen(0, '127.0.0.1', () => resolve(value)); });
    base = `http://127.0.0.1:${server.address().port}/api/v1`;
});
afterAll(async () => {
    if (server) {
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
    }
    if (root) fs.rmSync(root, { recursive: true, force: true });
    if (previousEnabled === undefined) delete process.env.SILLYTAVERN_API_V1_ENABLED;
    else process.env.SILLYTAVERN_API_V1_ENABLED = previousEnabled;
});

describe('revision-bound formatted transcript projections', () => {
    test.each([
        ['character POST', false, false, false],
        ['character GET', false, false, true],
        ['group with header', true, false, false],
        ['headerless group', true, true, false],
    ])('%s sanitizes after depth-aware regex without modifying storage', async (_name, group, headerless, get) => {
        writeSettings(directories, {
            username: 'Reader', main_api: 'openai', oai_settings: {}, power_user: { context: { story_string: '{{description}}' } },
            extension_settings: { variables: { global: { untouched: 'yes' } }, regex: [
                rule(2, '/raw/g', replacement, { minDepth: 1, maxDepth: 1 }),
                rule(6, '/trace/g', reasoningReplacement, { minDepth: 1, maxDepth: 1 }),
            ] },
        });
        const file = group ? path.join(directories.groupChats, 'Chat.jsonl') : path.join(directories.chats, 'Aria', 'Chat.jsonl');
        const rows = [
            ...(headerless ? [] : [{ chat_metadata: { variables: { views: 0 }, opaque: 'keep' } }]),
            { name: 'Aria', original_avatar: 'Aria.png', is_user: false, mes: 'raw', extra: { reasoning: 'trace', opaque: 'keep' } },
            { name: 'System', is_system: true, mes: '**hidden**' },
            { name: 'Reader', is_user: true, mes: '**latest**' },
        ];
        const raw = rows.map(row => ' ' + JSON.stringify(row)).join('\r\n') + '\r\n';
        fs.writeFileSync(file, raw);
        const before = new Map(files(root).map(name => [name, fs.readFileSync(name)]));
        const paging = headerless ? { before: 1, limit: 1 } : { after: 0, limit: 1 };
        const route = group ? '/groups/Display/chats/Chat/render' : '/chats/Chat/render';
        const writers = [
            ...['writeFileSync', 'appendFileSync', 'renameSync', 'unlinkSync'].map(name => jest.spyOn(fs, name)),
            ...['writeFile', 'appendFile', 'rename', 'unlink'].map(name => jest.spyOn(fs.promises, name)),
        ];
        try {
            for (let attempt = 0; attempt < 2; attempt++) {
                const result = get ? await request('/chats/Chat?characterId=Aria&render=true&after=0&limit=1') : await request(route, { ...(group ? {} : { characterId: 'Aria' }), ...paging });
                expect(result.status).toBe(200);
                expect(result.value).toMatchObject({ revision: digest(raw), headerPresent: !headerless, formattingPolicy: 'native-safe-showdown-v1', total: rows.length });
                expect(result.value.messages).toHaveLength(1);
                expect(result.value.messages[0]).toMatchObject({ index: headerless ? 0 : 1, mes: 'raw', extra: { reasoning: 'trace', opaque: 'keep' } });
                const row = result.value.messages[0];
                const view = group ? result.value.views[0] : { display: row.native_display, displayReasoning: row.native_display_reasoning, html: row.native_display_html, reasoningHtml: row.native_display_reasoning_html };
                expect(view.display).toBe('**view 1** ' + attack);
                expect(view.displayReasoning).toBe(reasoningReplacement);
                expect(view.html).toBe(renderNativeMarkdown(view.display));
                expect(view.reasoningHtml).toBe(renderNativeMarkdown(view.displayReasoning));
                expect(safeFragment(view.html).querySelector('strong').textContent).toBe('view 1');
                expect(safeFragment(view.reasoningHtml).querySelector('em').textContent).toBe('thought');
                expect(view.html + view.reasoningHtml).not.toContain('discard-regex');
                const warnings = group ? result.value.warnings : row.native_regex_warnings;
                expect(warnings.join(' ')).toContain('never save');
            }
            for (const writer of writers) expect(writer).not.toHaveBeenCalled();
        } finally { for (const writer of writers) writer.mockRestore(); }
        expect(files(root).sort()).toEqual([...before.keys()].sort());
        for (const [name, bytes] of before) expect(fs.readFileSync(name)).toEqual(bytes);
    });
});

test.each([false, true])('HTML stays bound to the parsed revision during concurrent replacement (group=%s)', async group => {
    writeSettings(directories, {
        username: 'Reader', main_api: 'openai', oai_settings: {},
        extension_settings: { regex: [rule(2, '/raw/g', '**original**'), rule(6, '/trace/g', '*original thought*')] },
    });
    const file = group ? path.join(directories.groupChats, 'Chat.jsonl') : path.join(directories.chats, 'Aria', 'Chat.jsonl');
    const rows = [{ chat_metadata: {} }, { name: 'Aria', original_avatar: 'Aria.png', is_user: false, mes: 'raw', extra: { reasoning: 'trace' } }];
    const before = rows.map(row => JSON.stringify(row)).join('\r\n') + '\r\n';
    const after = JSON.stringify(rows[0]) + '\n' + JSON.stringify({ ...rows[1], mes: '**replacement**', extra: { reasoning: '*replacement thought*' } });
    fs.writeFileSync(file, before);
    const read = fs.readFileSync;
    let changed = false;
    const spy = jest.spyOn(fs, 'readFileSync').mockImplementation((...args) => {
        const bytes = read(...args);
        if (!changed && args[0] === file) {
            changed = true;
            fs.writeFileSync(file, after);
        }
        return bytes;
    });
    let result;
    try {
        result = await request(group ? '/groups/Display/chats/Chat/render' : '/chats/Chat/render', { ...(group ? {} : { characterId: 'Aria' }), after: 0, limit: 1 });
    } finally { spy.mockRestore(); }
    expect(changed).toBe(true);
    expect(result.status).toBe(200);
    expect(result.value.revision).toBe(digest(before));
    expect(result.value.messages[0].mes).toBe('raw');
    const html = group ? result.value.views[0].html : result.value.messages[0].native_display_html;
    const reasoningHtml = group ? result.value.views[0].reasoningHtml : result.value.messages[0].native_display_reasoning_html;
    expect(html).toContain('<strong>original</strong>');
    expect(reasoningHtml).toContain('<em>original thought</em>');
    expect(html + reasoningHtml).not.toContain('replacement');
    expect(fs.readFileSync(file, 'utf8')).toBe(after);
});

test.each([false, true])('empty rendered pages still identify their formatting policy (group=%s)', async group => {
    const file = group ? path.join(directories.groupChats, 'Chat.jsonl') : path.join(directories.chats, 'Aria', 'Chat.jsonl');
    const raw = group ? '' : JSON.stringify({ chat_metadata: {} });
    fs.writeFileSync(file, raw);
    const result = await request(group ? '/groups/Display/chats/Chat/render' : '/chats/Chat/render', { ...(group ? {} : { characterId: 'Aria' }), after: 0 });
    expect(result.status).toBe(200);
    expect(result.value).toMatchObject({ formattingPolicy: 'native-safe-showdown-v1', revision: digest(raw), messages: [] });
    if (group) expect(result.value.views).toEqual([]);
    expect(fs.readFileSync(file, 'utf8')).toBe(raw);
});
