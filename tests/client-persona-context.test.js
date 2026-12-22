import fs from 'node:fs';
import ts from 'typescript';
import { describe, expect, jest, test } from '@jest/globals';

function clientModule(file) {
    const source = fs.readFileSync(new URL('../client/lib/' + file, import.meta.url), 'utf8');
    const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } });
    const exports = {};
    new Function('exports', outputText)(exports);
    return exports;
}

const persona = clientModule('persona-context.ts');
const selection = { kind: 'character', id: 'char-1', chatId: 'chat-1' };
const revision = 'a'.repeat(64);
const context = (overrides = {}) => ({
    selection,
    revision,
    personaRevision: revision,
    chatRevision: revision,
    selectedId: 'persona-1',
    proposedId: 'persona-1',
    reason: 'current',
    choices: [],
    autoLock: false,
    lockedId: '',
    warnings: [],
    needsApply: false,
    ...overrides,
});
const catalog = (overrides = {}) => ({
    revision,
    selectedId: 'persona-1',
    defaultId: 'persona-1',
    username: 'user',
    personas: [{ id: 'persona-1', name: 'Persona One', provider: { token: 'opaque-note' }, privateMetadata: { keep: true } }],
    ...overrides,
});
const activation = (overrides = {}) => ({ context: context(), catalog: catalog(), ...overrides });

function deferred() {
    let resolve;
    const promise = new Promise(done => { resolve = done; });
    return { promise, resolve };
}

describe('explicit Persona context', () => {
    test('validates bounded context, strict IDs, and known choice structure', () => {
        expect(persona.parsePersonaContext(context())).toMatchObject({ selection, reason: 'current' });
        expect(() => persona.parsePersonaContext(context({ selectedId: ' persona-1' }))).toThrow();
        expect(() => persona.parsePersonaContext(context({ revision: 'not-a-revision' }))).toThrow();
        expect(() => persona.parsePersonaContext(context({ reason: 'choice', choices: [{ id: 'p1', name: 'One' }], proposedId: '', needsApply: true }))).toThrow();
        expect(() => persona.parsePersonaContext(context({ reason: 'choice', choices: [{ id: 'p1', name: 'One' }, { id: 'p1', name: 'Duplicate' }], proposedId: '', needsApply: true }))).toThrow();
        expect(() => persona.parsePersonaContext({ ...context(), token: 'should-not-cross-boundary' })).toThrow();
    });

    test('keeps opaque Persona catalog fields and accepts multiline display names', () => {
        const result = persona.parsePersonaContextActivation(activation({ catalog: catalog({ username: 'line 1\nline 2', provider: { token: 'opaque-note' } }) }), selection);
        expect(result.catalog.provider).toEqual({ token: 'opaque-note' });
        expect(result.catalog.personas[0].privateMetadata).toEqual({ keep: true });
        expect(result.catalog.username).toBe('line 1\nline 2');
    });

    test('requires activation catalog identity to match the inspected context', () => {
        expect(() => persona.parsePersonaContextActivation(activation({ catalog: catalog({ selectedId: 'other' }) }), selection)).toThrow('catalog changed');
        expect(() => persona.parsePersonaContextActivation(activation({ catalog: catalog({ revision: 'b'.repeat(64) }) }), selection)).toThrow('catalog changed');
    });

    test('retains real greeting diagnostics and rejects mismatched revisions or malformed effect receipts', () => {
        const greeting = { refreshed: true, chatRevision: revision, warnings: {
            macroWarnings: ['Greeting macro warning'], regexWarnings: ['Regex warning\nDetails retained'],
            macroStateChanges: { local: true, global: false },
        } };
        expect(persona.parsePersonaContextActivation(activation({ greeting }), selection).greeting).toEqual(greeting);
        expect(persona.parsePersonaContextActivation(activation({ greeting: { ...greeting, refreshed: false } }), selection).greeting.refreshed).toBe(false);
        expect(() => persona.parsePersonaContextActivation(activation({ greeting: { ...greeting, chatRevision: 'b'.repeat(64) } }), selection)).toThrow('greeting changed');
        for (const value of [
            { ...greeting, refreshed: 'true' },
            { ...greeting, warnings: { ...greeting.warnings, macroWarnings: [42] } },
            { ...greeting, warnings: { ...greeting.warnings, macroStateChanges: { local: 'false', global: false } } },
            { ...greeting, warnings: { ...greeting.warnings, api_key: 'must-not-cross' } },
        ]) expect(() => persona.parsePersonaContextActivation(activation({ greeting: value }), selection)).toThrow();
    });

    test('resolve is a POST read and stale or aborted results never reach callbacks', async () => {
        const first = deferred();
        const second = deferred();
        const onResolved = jest.fn();
        const api = jest.fn((path, options) => path.endsWith('/resolve') ? (api.mock.calls.length === 1 ? first.promise : second.promise) : Promise.reject(new Error('unexpected write')));
        const controller = persona.createPersonaContextController(api, { onResolved });
        const firstRequest = controller.resolve(selection);
        const secondRequest = controller.resolve(selection);
        second.resolve(context());
        expect(await secondRequest).toMatchObject({ reason: 'current' });
        first.resolve(context());
        expect(await firstRequest).toBeNull();
        expect(api).toHaveBeenCalledTimes(2);
        expect(api.mock.calls[0][0]).toBe('/personas/context/resolve');
        expect(api.mock.calls[0][1].method).toBe('POST');
        expect(api.mock.calls[0][1].body).toBe(JSON.stringify({ selection }));
        expect(onResolved).toHaveBeenCalledTimes(1);

        const abort = new AbortController();
        const pending = deferred();
        api.mockImplementationOnce(() => pending.promise);
        const request = controller.resolve(selection, abort.signal);
        abort.abort();
        pending.resolve(context());
        expect(await request).toBeNull();
        expect(onResolved).toHaveBeenCalledTimes(1);
    });

    test('activates once with an explicit Persona choice or explicit None and never replays ambiguity', async () => {
        const api = jest.fn(async path => path.endsWith('/activate') ? activation({ context: context({ reason: 'choice', proposedId: '', choices: [{ id: 'persona-1', name: 'One' }, { id: 'persona-2', name: 'Two' }], needsApply: true }) }) : context());
        const onActivated = jest.fn();
        const controller = persona.createPersonaContextController(api, { onActivated });
        const chosen = await controller.activate(selection, revision, 'persona-2');
        expect(chosen.context.reason).toBe('choice');
        expect(api).toHaveBeenCalledTimes(1);
        expect(JSON.parse(api.mock.calls[0][1].body)).toMatchObject({ selection, expectedRevision: revision, personaId: 'persona-2' });
        expect(onActivated).toHaveBeenCalledTimes(1);

        api.mockClear();
        await controller.activate(selection, revision, '');
        expect(api).toHaveBeenCalledTimes(1);
        expect(JSON.parse(api.mock.calls[0][1].body)).toHaveProperty('personaId', '');
    });

    test('aborted activation returns no committed result', async () => {
        const pending = deferred();
        const api = jest.fn(() => pending.promise);
        const controller = persona.createPersonaContextController(api);
        const abort = new AbortController();
        const request = controller.activate(selection, revision, 'persona-1', abort.signal);
        abort.abort();
        pending.resolve(activation());
        expect(await request).toBeNull();
    });

    test('exposes source priority labels for consumer display', () => {
        expect(persona.personaContextPriority).toEqual(['Chat lock', 'Connected Persona', 'Default Persona', 'Current Persona']);
        expect(persona.personaContextReasonLabels.choice).toBe('Choose connected Persona');
        expect(persona.personaContextReasonLabels.none).toBe('No Persona');
    });
});
