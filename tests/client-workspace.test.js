import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { beforeEach, describe, expect, jest, test } from '@jest/globals';

function clientModule(file) {
    const source = fs.readFileSync(new URL('../client/lib/' + file, import.meta.url), 'utf8');
    const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } });
    const exports = {};
    new Function('exports', 'require', outputText)(exports, specifier => {
        if (!specifier.startsWith('./')) throw Error(`Unexpected client module dependency: ${specifier}`);
        return clientModule(specifier.slice(2) + '.ts');
    });
    return exports;
}
const workspace = clientModule('workspace.ts');
const tavernHelper = clientModule('tavern-helper.ts');

describe('browser plan message identities', () => {
    const browser = clientModule('tavern-helper-browser.ts');
    const inspection = message => {
        const hash = 'a'.repeat(64);
        return {
            plan: { bundleDigest: hash, bridgeVersion: 'browser-v1', selection: { characterId: 'Ada', chatId: 'main' }, scripts: [], chat: { revision: hash, contentDigest: hash } },
            planDigest: hash, package: { extensionId: 'local/JS-Slash-Runner', version: '4.12.2' }, scripts: [],
            chatMessages: [{ index: 0, name: 'Ada', isUser: false, html: '<p>Reviewed</p>', ...message }],
            grant: { revision: hash, plan: null, planDigest: null, capabilities: [] }, owner: null,
            availableCapabilities: ['dom', 'network', 'data'], requiredCapabilities: ['dom', 'network', 'data'], formattingPolicy: 'native-safe-showdown-v1',
        };
    };
    test.each([true, false, undefined])('retains optional system identity %s in an inspected chat plan', isSystem => {
        expect(browser.assertBrowserExecutionInspection(inspection({ isSystem })).chatMessages[0].isSystem).toBe(isSystem);
    });
    test.each(['true', 'false', 1, 0, null, {}])('refuses non-boolean system identity %j before a realm can start', isSystem => {
        expect(() => browser.assertBrowserExecutionInspection(inspection({ isSystem }))).toThrow();
    });
    test.each([['dom', 'network'], ['dom', 'network', 'data']])('retains declared required startup approvals %j', (...requiredCapabilities) => {
        const value = inspection({});
        value.requiredCapabilities = requiredCapabilities;
        expect(browser.assertBrowserExecutionInspection(value).requiredCapabilities).toEqual(requiredCapabilities);
    });
    test.each([
        { capabilities: undefined }, { capabilities: [] }, { capabilities: ['data'] },
        { capabilities: ['dom', 'network', 'generation'] }, { capabilities: ['dom', 'network', 'data', 'data'] },
        { capabilities: ['dom', 'network', 'clipboard'] }, { capabilities: ['dom', 'network', 'data', 'generation', 'live-chat'] },
        { capabilities: ['dom', 'network', 'data', 'files'] },
    ])('refuses invalid required browser startup approvals $capabilities', ({ capabilities }) => {
        const value = inspection({});
        value.availableCapabilities.push('files');
        value.requiredCapabilities = capabilities;
        expect(() => browser.assertBrowserExecutionInspection(value)).toThrow();
    });
    test.each([
        { capabilities: [] },
        { capabilities: ['dom', 'network', 'data'] },
        { capabilities: ['dom', 'network', 'data', 'generation'] },
        { capabilities: ['dom', 'network', 'downloads'] },
        { capabilities: ['dom', 'network', 'data', 'persona-auto'] },
    ])('accepts files and live chat as optional capabilities without adding them to an existing grant $capabilities', ({ capabilities }) => {
        const value = inspection({});
        value.availableCapabilities.push('files', 'downloads', 'generation', 'live-chat', 'persona-auto');
        value.availableCapabilities.push('send');
        value.grant.capabilities = capabilities;
        expect(browser.assertBrowserExecutionInspection(value).grant.capabilities).toEqual(capabilities);
    });
    test.each([
        ['dom', 'network', 'data', 'generation'],
        ['dom', 'network', 'data', 'generation', 'send'],
        ['dom', 'network', 'data', 'live-chat'],
        ['dom', 'network', 'data', 'generation', 'live-chat'],
        ['dom', 'network', 'data', 'files'],
        ['dom', 'network', 'data', 'files', 'live-chat'],
        ['dom', 'network', 'data', 'persona-auto'],
        ['dom', 'network', 'data', 'persona-auto', 'live-chat'],
        ['dom', 'network', 'downloads'],
        ['dom', 'network', 'data', 'files', 'generation', 'live-chat'],
    ])('accepts explicitly selected browser grant and admission capabilities %j', (...capabilities) => {
        const value = inspection({});
        const grant = { ...value.grant, plan: value.plan, planDigest: value.planDigest, capabilities };
        const owner = { admissionId: 'admission', ownerId: '12345678-1234-1234-1234-123456789abc', executionId: '12345678-1234-1234-1234-123456789abd', planDigest: value.planDigest, grantRevision: grant.revision, selection: value.plan.selection, status: 'admitted', leaseExpiresAt: 1 };
        expect(browser.assertBrowserExecutionGrant(grant).capabilities).toEqual(capabilities);
        expect(browser.assertBrowserExecutionAdmission({ executionAuthorized: true, owner, grant, document: '<!doctype html>' }).grant.capabilities).toEqual(capabilities);
    });
    test.each([
        ['dom', 'network', 'live-chat'],
        ['dom', 'network', 'generation', 'live-chat'],
        ['dom', 'network', 'files', 'live-chat'],
        ['dom', 'network', 'persona-auto'],
        ['dom', 'network', 'persona-auto', 'live-chat'],
        ['dom', 'network', 'data', 'persona-auto', 'persona-auto'],
        ['dom', 'network', 'generation'],
        ['dom', 'network', 'send'],
        ['dom', 'network', 'data', 'send'],
        ['dom', 'network', 'generation', 'send'],
        ['dom', 'network', 'files'],
        ['dom', 'network', 'files', 'generation'],
        ['dom', 'network', 'data', 'files', 'files'],
        ['dom', 'network', 'data', 'generation', 'live-chat', 'live-chat'],
        ['dom', 'network', 'data', 'generation', 'clipboard'],
    ])('refuses invalid browser grant and admission capabilities %j', (...capabilities) => {
        const value = inspection({});
        const grant = { ...value.grant, plan: value.plan, planDigest: value.planDigest, capabilities };
        const owner = { admissionId: 'admission', ownerId: '12345678-1234-1234-1234-123456789abc', executionId: '12345678-1234-1234-1234-123456789abd', planDigest: value.planDigest, grantRevision: grant.revision, selection: value.plan.selection, status: 'admitted', leaseExpiresAt: 1 };
        expect(() => browser.assertBrowserExecutionGrant(grant)).toThrow();
        expect(() => browser.assertBrowserExecutionAdmission({ executionAuthorized: true, owner, grant, document: '<!doctype html>' })).toThrow();
    });
    test('accepts group-bound browser selections and rejects ambiguous or incomplete targets', () => {
        const grouped = inspection({});
        grouped.plan.selection = { groupId: 'Group A', chatId: 'Shared chat' };
        expect(browser.assertBrowserExecutionInspection(grouped).plan.selection).toEqual({ groupId: 'Group A', chatId: 'Shared chat' });
        for (const selection of [
            { characterId: 'Ada', groupId: 'Group A', chatId: 'Shared chat' },
            { chatId: 'Shared chat' },
            { groupId: 'Group A' },
        ]) {
            const invalid = inspection({});
            invalid.plan.selection = selection;
            if (!selection.chatId) { delete invalid.plan.chat; invalid.chatMessages = []; }
            expect(() => browser.assertBrowserExecutionInspection(invalid)).toThrow();
        }
    });
    test('runtime status accepts a group selection but rejects ambiguity and orphaned chats', () => {
        const status = selection => ({ available: true, mode: 'native', revision: 'rev', active: false, selection, scripts: [], diagnostics: [] });
        expect(tavernHelper.assertTavernHelperRuntimeStatus(status({ groupId: 'Group A', chatId: 'Shared chat' })).selection).toEqual({ groupId: 'Group A', chatId: 'Shared chat' });
        for (const selection of [
            { characterId: 'Ada', groupId: 'Group A', chatId: 'Shared chat' },
            { chatId: 'Shared chat' },
            { groupId: 'Group A' },
            { groupId: 'Group A', chatId: 'Shared chat', guestCharacterId: 'Ada' },
        ]) expect(() => tavernHelper.assertTavernHelperRuntimeStatus(status(selection))).toThrow();
    });
    test.each([undefined, '', 1])('rejects script status without an inspected instance identity: %j', instanceId => {
        const script = { key: 'global:global:script', id: 'script', name: 'Script', scope: 'global', source: 'global', state: 'running', buttons: [], schemas: {} };
        const status = { available: true, mode: 'native', revision: 'rev', active: true, executionId: 'owner', selection: {}, scripts: [{ ...script, instanceId }], diagnostics: [] };
        expect(() => tavernHelper.assertTavernHelperRuntimeStatus(status)).toThrow();
        expect(tavernHelper.assertTavernHelperRuntimeStatus({ ...status, scripts: [{ ...script, instanceId: 'inspected-instance' }] }).scripts[0].instanceId).toBe('inspected-instance');
    });
});


describe('native Helper script imports', () => {
    test('repeated imports receive fresh identities without enabling roots or changing existing and imported drafts', () => {
        const script = { type: 'script', id: 'shared', name: 'Imported', enabled: true, content: 'throw Error("Do not run");', data: { keep: true }, vendor: { keep: true } };
        const folder = { type: 'folder', id: 'shared', enabled: true, scripts: [script, { ...script, enabled: false }] };
        const input = [script, folder];
        const before = structuredClone(input);
        const existing = [{ ...script, name: 'Existing' }];
        const first = tavernHelper.appendTavernHelperScriptTrees(existing, input);
        const next = tavernHelper.appendTavernHelperScriptTrees(first, input);
        expect(input).toEqual(before);
        expect(next[0]).toBe(existing[0]);
        expect(first[1]).toMatchObject({ ...script, id: expect.any(String), enabled: false });
        expect(first[2]).toMatchObject({ type: 'folder', enabled: false, scripts: [{ ...script, id: expect.any(String) }, { ...script, id: expect.any(String), enabled: false }] });
        const importedIds = next.slice(1).flatMap(entry => [entry.id, ...(entry.scripts ?? []).map(child => child.id)]);
        expect(new Set(importedIds).size).toBe(8);
        expect(importedIds).not.toContain('shared');
        for (const id of importedIds) expect(id).toMatch(/^[a-f0-9-]{36}$/);
        expect(tavernHelper.appendTavernHelperScriptTrees([], [{ type: 'script' }])[0]).toMatchObject({ id: expect.any(String), enabled: false });
    });
    test('folder script exports apply each child data and button policy independently', () => {
        const folder = {
            type: 'folder', id: 'folder', name: 'Folder', vendor: { keep: true },
            scripts: [
                { type: 'script', id: 'first', data: { private: 1 }, button: { enabled: true, buttons: [{ name: 'First' }] }, export_with: { data: false, button: true } },
                { type: 'script', id: 'second', data: { private: 2 }, button: { enabled: false, buttons: [{ name: 'Second' }] }, export_with: { data: true, button: false } },
            ],
        };
        const original = structuredClone(folder);
        expect(tavernHelper.exportTavernHelperScriptTree(folder)).toEqual({
            ...folder,
            scripts: [
                { ...folder.scripts[0], data: {} },
                { ...folder.scripts[1], button: { enabled: false, buttons: [] } },
            ],
        });
        expect(folder).toEqual(original);
    });
    test('folder export keeps stored exclusion flags for empty child fields', () => {
        const folder = {
            type: 'folder', id: 'folder', name: 'Folder',
            scripts: [{ type: 'script', id: 'empty', data: {}, button: { enabled: false, buttons: [] }, export_with: { data: false, button: false } }],
        };
        expect(tavernHelper.exportTavernHelperScriptTrees([folder])).toEqual([{
            ...folder,
            scripts: [{ ...folder.scripts[0], data: {}, button: { enabled: false, buttons: [] } }],
        }]);
    });
    test('legacy buttons normalize without retaining the obsolete field or dropping opaque data', () => {
        const imported = tavernHelper.parseTavernHelperScriptImport('\uFEFF' + JSON.stringify({
            name: 'Legacy', enabled: true, content: 'legacy code', info: 'notes',
            buttons: [{ name: 'Visible' }, { name: 'Hidden', visible: false }, { name: 7, visible: 'invalid' }],
            data: { retained: true }, vendor: { retained: true },
        }));
        expect(imported[0]).toEqual({ type: 'script', enabled: true, name: 'Legacy', content: 'legacy code', info: 'notes',
            button: { enabled: true, buttons: [{ name: 'Visible', visible: true }, { name: 'Hidden', visible: false }, { name: '', visible: true }] },
            export_with: { data: true, button: true }, data: { retained: true }, vendor: { retained: true } });
        expect(tavernHelper.appendTavernHelperScriptTrees([], imported)[0].enabled).toBe(false);
        for (const buttons of [null, 'invalid', [null]]) expect(tavernHelper.parseTavernHelperScriptImport(JSON.stringify({ buttons }))[0].button.buttons).toEqual([]);
        expect(() => tavernHelper.parseTavernHelperScriptImport('{broken')).toThrow();
        expect(() => tavernHelper.parseTavernHelperScriptImport(JSON.stringify({ type: 'folder', scripts: [{ type: 'folder' }] }))).toThrow('Nested folders');
    });
});

class MemoryStorage {
    values = new Map();
    get length() { return this.values.size; }
    key(index) { return [...this.values.keys()][index] ?? null; }
    getItem(key) { return this.values.get(key) ?? null; }
    setItem(key, value) { this.values.set(key, value); }
    removeItem(key) { this.values.delete(key); }
}

describe('V1-only client transport', () => {
    let transport;
    beforeEach(() => {
        transport = clientModule('api.ts');
        globalThis.window = {};
        globalThis.localStorage = new MemoryStorage();
        globalThis.fetch = jest.fn(async () => new Response('{"ok":true}', { headers: { 'Content-Type': 'application/json' } }));
    });

    test.each(['https://example.test/api', 'https://user:password@example.test', 'https://example.test?token=x', 'ftp://example.test', 'https://example.test/#secret'])('rejects unsafe server origins: %s', value => {
        expect(() => transport.connectionBase(value)).toThrow();
    });
    test.each(['//example.test/steal', '/../../api/secrets', '/%2e%2e/secrets', 'https://example.test', '/\\example.test'])('rejects routes escaping the V1 boundary: %s', value => {
        expect(() => transport.apiUrl('http://127.0.0.1:8000', value)).toThrow();
    });
    test('keeps bearer credentials on the authenticated origin even when another tab changes storage', async () => {
        localStorage.setItem('st-v1-base-url', 'http://127.0.0.1:8000');
        transport.setSessionToken('private-capability');
        localStorage.setItem('st-v1-base-url', 'https://elsewhere.test');
        await transport.api('/characters');
        expect(fetch.mock.calls[0][0]).toBe('http://127.0.0.1:8000/api/v1/characters');
        expect(fetch.mock.calls[0][1].headers.get('Authorization')).toBe('Bearer private-capability');
        expect(fetch.mock.calls[0][1].redirect).toBe('error');
        expect([...localStorage.values.values()].join('')).not.toContain('private-capability');
    });
    test('invalidates old editor clients on reconnect before another request is sent', async () => {
        localStorage.setItem('st-v1-base-url', 'http://127.0.0.1:8000'); transport.setSessionToken('first');
        const oldEditor = transport.createApiClient(); transport.setSessionToken('second');
        await expect(oldEditor('/world-info/book', { method: 'PUT', body: '{}' })).rejects.toThrow('connection changed');
        expect(fetch).not.toHaveBeenCalled();
    });
    test('does not send a companion capability to a remote host', () => {
        localStorage.setItem('st-v1-base-url', 'https://remote.test');
        expect(() => transport.setSessionToken('capability')).toThrow('loopback');
        expect(fetch).not.toHaveBeenCalled();
    });
    test('retains standard error details and never retries failed mutations', async () => {
        localStorage.setItem('st-v1-base-url', 'http://127.0.0.1:8000'); transport.setSessionToken('capability');
        fetch.mockResolvedValue(new Response(JSON.stringify({ error: { code: 'conflict', message: 'Reload first.', requestId: 'request-1', details: { field: 'revision' } } }), { status: 409, headers: { 'Content-Type': 'application/json' } }));
        await expect(transport.api('/prompt-manager', { method: 'PUT', body: '{}' })).rejects.toMatchObject({ status: 409, code: 'conflict', requestId: 'request-1', details: { field: 'revision' } });
        expect(fetch).toHaveBeenCalledTimes(1);
    });
    test('supports a bounded management timeout without forwarding private options to fetch', async () => {
        localStorage.setItem('st-v1-base-url', 'http://127.0.0.1:8000'); transport.setSessionToken('capability');
        const timeout = jest.spyOn(AbortSignal, 'timeout');
        try {
            await transport.createApiClient()('/package-management/bulk', { method: 'POST', body: '{}', timeoutMs: 120_000 });
            expect(timeout).toHaveBeenLastCalledWith(120_000);
            expect(fetch.mock.calls[0][1]).not.toHaveProperty('timeoutMs');
            await transport.api('/characters');
            expect(timeout).toHaveBeenLastCalledWith(30_000);
            await expect(transport.api('/characters', { timeoutMs: 120_001 })).rejects.toThrow('timeout');
            await expect(transport.api('/characters', { timeoutMs: NaN })).rejects.toThrow('timeout');
            expect(fetch).toHaveBeenCalledTimes(2);
        } finally { timeout.mockRestore(); }
    });
    test('rejects a truncated success response instead of clearing an editor with an empty object', async () => {
        localStorage.setItem('st-v1-base-url', 'http://127.0.0.1:8000'); transport.setSessionToken('capability');
        fetch.mockResolvedValue(new Response('{"revision":', { status: 200, headers: { 'Content-Type': 'application/json' } }));
        await expect(transport.api('/prompt-manager', { method: 'PUT', body: '{}' })).rejects.toMatchObject({ code: 'invalid_response' });
        expect(fetch).toHaveBeenCalledTimes(1);
    });
});

describe('opaque fields, revisions and recovery identity', () => {
    test.each([undefined, 'chara_card_v2', 'chara_card_v3'])('edits card data without changing schema or opaque fields: %s', spec => {
        const card = spec ? { spec, spec_version: '3.0', data: { name: 'Ada', future: { retain: true } }, outer: ['opaque'] } : { name: 'Ada', future: { retain: true } };
        const edited = workspace.cardField(card, 'description', 'New description');
        expect(edited).toEqual(spec ? { ...card, data: { ...card.data, description: 'New description' } } : { ...card, description: 'New description' });
        expect(card.description ?? card.data?.description).toBeUndefined();
    });
    test('scoped saves use exactly the inspected revision and reject envelope edits', () => {
        const document = { revision: 'inspected', variables: { value: 1 }, experimental: true };
        expect(workspace.revisionBody(document, { variables: { value: 2 }, experimental: false }, ['variables', 'experimental'])).toEqual({ expectedRevision: 'inspected', variables: { value: 2 }, experimental: false });
        expect(() => workspace.revisionBody(document, { revision: 'forged', variables: {} }, ['variables'])).toThrow();
        expect(() => workspace.revisionBody({}, { variables: {} }, ['variables'])).toThrow();
    });
    test('caller identities are scoped to origin, account and target; group chats retain the original group ID', () => {
        const storage = new MemoryStorage(), base = 'http://127.0.0.1:8000';
        const own = { clientRequestId: 'own', characterId: 'ada', chatId: 'chat', targetKind: 'character' };
        storage.setItem(workspace.pendingKey(base, 'alice', own), JSON.stringify(own));
        storage.setItem(workspace.pendingKey(base, 'bob', { clientRequestId: 'foreign-user' }), JSON.stringify({ ...own, clientRequestId: 'foreign-user' }));
        storage.setItem(workspace.pendingKey('http://127.0.0.1:9000', 'alice', { clientRequestId: 'foreign-server' }), JSON.stringify(own));
        const group = { clientRequestId: 'shared', characterId: 'original-group', chatId: 'chat', targetKind: 'group' };
        storage.setItem(workspace.pendingKey(base, 'alice', group), JSON.stringify(group));
        expect(workspace.listPending(storage, base, 'alice', { id: 'ada', kind: 'character' }, 'chat')).toEqual([own]);
        expect(workspace.listPending(storage, base, 'alice', { id: 'other-group', kind: 'group' }, 'chat')).toEqual([group]);
    });
    test('corrupt pending identities block dispatch instead of being discarded', () => {
        const storage = new MemoryStorage(), base = 'http://127.0.0.1:8000';
        storage.setItem(workspace.pendingKey(base, 'alice', { clientRequestId: 'broken' }), '{broken');
        expect(() => workspace.listPending(storage, base, 'alice', { id: 'ada', kind: 'character' }, 'chat')).toThrow('corrupt');
    });
    test('legacy unscoped identities require explicit original-server inspection before migration', () => {
        const storage = new MemoryStorage(); storage.setItem('st-v1-pending:st-client-old', '{"requestId":"old-request"}');
        expect(() => workspace.listPending(storage, 'http://127.0.0.1:8000', 'alice', { id: 'ada', kind: 'character' }, 'chat')).toThrow('original server');
    });
    test('recognizes the actual backend error terminal state', () => {
        for (const status of ['done', 'error', 'cancelled', 'unknown']) expect(workspace.terminal(status)).toBe(true);
        for (const status of ['accepted', 'running', 'cancelling', 'waiting_tools']) expect(workspace.terminal(status)).toBe(false);
    });
    test('requires explicit capabilities instead of interpreting partial compatibility flags', () => {
        expect(workspace.enabled({ resources: { groupChatRender: true }, features: { groupChats: false } }, 'resources', 'groupChatRender')).toBe(true);
        expect(workspace.enabled({ resources: {} }, 'resources', 'characters')).toBe(false);
    });
});

test('validates native iframe identities against the shared log budget', () => {
    const longName = 'x'.repeat(600_000);
    const valid = { scriptKey: 'global:global:large-log-name', logId: 'log-id', logs: [{ iframeName: `TH-script--${longName}--large-log-name`, level: 'info', message: 'entry', timestamp: 0 }] };
    expect(tavernHelper.assertTavernHelperScriptLogs(valid)).toBe(valid);
    expect(() => tavernHelper.assertTavernHelperScriptLogs({ ...valid, logs: [valid.logs[0], { ...valid.logs[0], timestamp: 1 }] })).toThrow('invalid script logs');
});

 test('client source contains no legacy API routes', () => {
    const root = path.resolve('client');
    function scan(directory) {
        return fs.readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
            const file = path.join(directory, entry.name);
            if (entry.isDirectory()) return ['node_modules', '.next', '.next-dev', '.next-build', '.next-browser-dev'].includes(entry.name) ? [] : scan(file);
            return /\.(?:ts|tsx)$/.test(file) ? [file] : [];
        });
    }
    for (const file of scan(root)) {
        const source = fs.readFileSync(file, 'utf8');
        expect(source.match(/['"`]\/api\/(?!v1(?:\/|['"`]))[^'"`]*['"`]/g) ?? []).toEqual([]);
    }
});
