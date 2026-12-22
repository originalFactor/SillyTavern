import fs from 'node:fs';
import ts from 'typescript';
import { describe, expect, jest, test } from '@jest/globals';

const source = fs.readFileSync(new URL('../src/headless/extension-runtime/browser-history.ts', import.meta.url), 'utf8');
const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2017 } });
const exports = {}; new Function('exports', outputText)(exports);
const installBrowserHistory = new Function(`return (${exports.installBrowserHistory.toString()});`)();

function createHistory(dataEnabled = true, request = jest.fn(async () => [])) {
    const listeners = new Map();
    const browser = {
        Request,
        Response,
        document: undefined,
        parent: undefined,
        addEventListener: (name, callback) => listeners.set(name, callback),
    };
    browser.document = { defaultView: browser };
    browser.parent = browser;
    const bridge = installBrowserHistory(browser, { dataEnabled, request });
    return { bridge, browser, listeners, request };
}

describe('approved source chat history bridge', () => {
    test('returns source-shaped briefs and complete raw character and group rows without network fallback', async () => {
        const briefs = [{ file_name: 'Ada - 2025-01-01.jsonl', file_id: 'one', file_size: '1 KiB', chat_items: 1, mes: 'hello', last_mes: '2025-01-01' }];
        const characterRows = [{ name: 'Ada', mes: 'header' }, { name: 'Ada', mes: 'first message' }];
        const groupRows = [{ name: 'header', mes: 'group header' }, { name: 'Member', mes: 'group message' }];
        const request = jest.fn(async (operation, args) => operation === 'history.brief' ? briefs : args.kind === 'group' ? groupRows : characterRows);
        const { bridge } = createHistory(true, request);
        const nativeFetch = jest.fn(async () => new Response('native network response'));
        const sourceFetch = (input, init) => bridge.fetch(input, init) ?? nativeFetch(input, init);

        const summary = await sourceFetch('/api/characters/chats', { method: 'POST', body: JSON.stringify({ avatar_url: 'ada.png' }) });
        await expect(summary.json()).resolves.toEqual(briefs);
        expect(request).toHaveBeenNthCalledWith(1, 'history.brief', { characterId: 'ada' });

        const character = await sourceFetch('/api/chats/get', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': 'frame-only' },
            body: JSON.stringify({ ch_name: 'Ada', file_name: 'Ada - 2025-01-01', avatar_url: 'ada.png.backup' }),
        });
        await expect(character.json()).resolves.toEqual(characterRows);
        expect(request).toHaveBeenNthCalledWith(2, 'history.read', { kind: 'character', characterId: 'ada.png.backup', chatId: 'Ada - 2025-01-01' });

        const groupRequest = new Request('https://extension.invalid/api/chats/group/get', {
            method: 'POST',
            body: JSON.stringify({ id: 'group-chat-id' }),
        });
        const group = await sourceFetch(groupRequest);
        await expect(group.json()).resolves.toEqual(groupRows);
        expect(request).toHaveBeenNthCalledWith(3, 'history.read', { kind: 'group', chatId: 'group-chat-id' });
        expect(nativeFetch).not.toHaveBeenCalled();
    });

    test('denies source reads without data approval and rejects malformed or non-allowlisted requests before fallback', async () => {
        const request = jest.fn(async () => []);
        const { bridge } = createHistory(false, request);
        const nativeFetch = jest.fn(async () => new Response('network'));
        const sourceFetch = (input, init) => bridge.fetch(input, init) ?? nativeFetch(input, init);

        await expect(sourceFetch('/api/chats/group/get', { method: 'POST', body: JSON.stringify({ id: 'chat' }) })).rejects.toThrow('account-data approval');
        expect(request).not.toHaveBeenCalled();
        await expect(sourceFetch('/api/chats/group/get', { method: 'POST', body: JSON.stringify({ id: 'chat' }) })).rejects.toThrow('account-data approval');
        expect(nativeFetch).not.toHaveBeenCalled();

        const approved = createHistory(true, request).bridge;
        await expect(approved.fetch('/api/chats/get', { method: 'GET' })).rejects.toThrow('require POST');
        await expect(approved.fetch('/api/chats/get', { method: 'POST', body: '{broken' })).rejects.toThrow();
        await expect(approved.fetch('/api/chats/get', { method: 'POST', body: JSON.stringify({ ch_name: 'Ada', file_name: 'chat', avatar_url: 'ada.png', extra: true }) })).rejects.toThrow('only the source character');
        await expect(approved.fetch('/api/chats/group/get?unexpected=1', { method: 'POST', body: JSON.stringify({ id: 'chat' }) })).rejects.toThrow('exact allowlisted endpoint');
        expect(request).not.toHaveBeenCalled();

        expect(approved.fetch('/api/chats/rename', { method: 'POST', body: '{}' })).toBeUndefined();
        await sourceFetch('https://example.invalid/api/chats/get', { method: 'POST', body: '{}' });
        expect(nativeFetch).toHaveBeenCalledTimes(1);
    });

    test('rejects a successful late read after its browser owner retires', async () => {
        let finish;
        const request = jest.fn(() => new Promise(resolve => { finish = resolve; }));
        const { bridge, listeners } = createHistory(true, request);
        const pending = bridge.fetch('/api/chats/group/get', { method: 'POST', body: JSON.stringify({ id: 'group-id' }) });
        await new Promise(resolve => setImmediate(resolve));
        expect(request).toHaveBeenCalledWith('history.read', { kind: 'group', chatId: 'group-id' });
        listeners.get('pagehide')();
        finish([{ mes: 'late source data' }]);
        await expect(pending).rejects.toThrow('owner was stopped or replaced');
    });

    test('rejects invalid native responses instead of manufacturing an empty successful chat', async () => {
        const { bridge } = createHistory(true, jest.fn(async () => ({ error: true })));
        await expect(bridge.fetch('/api/chats/group/get', { method: 'POST', body: JSON.stringify({ id: 'group-id' }) })).rejects.toThrow('Invalid source history response');
    });
});
