import fs from 'node:fs';
import ts from 'typescript';
import { describe, expect, jest, test } from '@jest/globals';

function clientModule(name) {
    const source = fs.readFileSync(new URL('../client/lib/' + name, import.meta.url), 'utf8');
    const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } });
    const exports = {};
    new Function('exports', 'require', outputText)(exports, name => {
        if (!name.startsWith('./')) throw Error(`Unexpected dependency ${name}`);
        return clientModule(name.slice(2) + '.ts');
    });
    return exports;
}
const { QUICK_REPLY_AUTOMATIC_EVENTS, assertQuickReplyStartupStatus, loadQuickReplyStartup, quickReplyStartupArmInput, armQuickReplyStartup, stopQuickReplyStartup, QUICK_REPLY_STARTUP_PATH } = clientModule('tavern-helper-quick-reply-automation.ts');
const executionId = '12345678-1234-1234-1234-123456789abc';
const activationId = '12345678-1234-1234-1234-123456789abd';
const previousId = '12345678-1234-1234-1234-123456789abe';
const occurrence = () => ({ scope: 'global', linkIndex: 0, replyIndex: 0, setName: 'Startup', label: 'same', message: '<b>literal startup</b> ', disableSend: false, preventAutoExecute: true });
const snapshot = () => ({ available: true, executionId, selection: { characterId: 'Ada', chatId: 'main' }, plan: { enabled: true, revision: 'a'.repeat(64), replies: [occurrence()], events: Object.fromEntries(QUICK_REPLY_AUTOMATIC_EVENTS.map(event => [event, []])) }, controller: null });
const controller = (status = 'running', id = activationId) => ({ activationId: id, status, startedAt: 100, ...(status === 'running' ? {} : { finishedAt: 101 }), completed: 0, total: 1, diagnostics: [] });

describe('native QuickReply startup client consent and observation', () => {
    test('retains distinct exact occurrences, including repeated labels and literal text', () => {
        const value = snapshot();
        value.plan.replies.push({ ...occurrence(), scope: 'chat', linkIndex: 1, message: '/setglobalvar key=real 2' });
        expect(assertQuickReplyStartupStatus(value)).toBe(value);
        expect(value.plan.replies.map(reply => reply.message)).toEqual(['<b>literal startup</b> ', '/setglobalvar key=real 2']);
        expect(assertQuickReplyStartupStatus({ available: false, selection: {}, controller: null }).available).toBe(false);
    });
    test.each([
        value => { value.selection.groupId = 'group'; },
        value => { value.executionId = 'unbound'; },
        value => { value.plan.revision = 'changed'; },
        value => { value.plan.replies[0].replyIndex = -1; },
        value => { value.plan.replies[0].disableSend = 'false'; },
        value => { value.plan.replies[0].preventAutoExecute = null; },
        value => { value.controller = { ...controller(), completed: 2 }; },
        value => { value.controller = { ...controller(), activationId: '' }; },
        value => { value.controller = { ...controller(), status: 'queued' }; },
        value => { value.controller = { ...controller(), diagnostics: [{}] }; },
    ])('rejects malformed execution or occurrence metadata before approval %#', change => {
        const value = snapshot(); change(value);
        expect(() => assertQuickReplyStartupStatus(value)).toThrow('Invalid QuickReply startup response');
    });
    test('inspection and lightweight status observation issue GET only and do not arm', async () => {
        const api = jest.fn(async () => snapshot());
        await loadQuickReplyStartup(api, executionId);
        await loadQuickReplyStartup(api, executionId, false);
        expect(api.mock.calls).toEqual([[QUICK_REPLY_STARTUP_PATH], [QUICK_REPLY_STARTUP_PATH + '?includePlan=false']]);
    });
    test('requires current lifetime and full reviewed plan rather than silently substituting a new owner', async () => {
        await expect(loadQuickReplyStartup(async () => snapshot(), previousId)).rejects.toThrow('runtime changed');
        await expect(loadQuickReplyStartup(async () => ({ ...snapshot(), plan: undefined }), executionId)).rejects.toThrow('runtime changed');
        expect((await loadQuickReplyStartup(async () => ({ ...snapshot(), plan: undefined }), executionId, false)).plan).toBeUndefined();
        await expect(loadQuickReplyStartup(async () => snapshot(), undefined, true, { kind: 'character', id: 'Ada', chatId: 'main' })).resolves.toMatchObject({ executionId });
        await expect(loadQuickReplyStartup(async () => snapshot(), undefined, true, { kind: 'character', id: 'Ada', chatId: 'other' })).rejects.toThrow('different conversation');
        await expect(loadQuickReplyStartup(async () => snapshot(), undefined, true, { kind: 'group', id: 'Ada', chatId: 'main' })).rejects.toThrow('different conversation');
    });
    test('new execution binds consent to exact reviewed revision and current previous activation', () => {
        const value = snapshot(); value.controller = controller('done', previousId);
        expect(quickReplyStartupArmInput(value, activationId, true)).toEqual({ executionId, activationId, previousActivationId: previousId, expectedRevision: value.plan.revision, confirmExecution: true });
        expect(quickReplyStartupArmInput(snapshot(), activationId, true).previousActivationId).toBeNull();
        expect(() => quickReplyStartupArmInput(value, activationId, false)).toThrow('explicitly approve');
        expect(() => quickReplyStartupArmInput({ ...value, plan: { ...value.plan, enabled: false } }, activationId, true)).toThrow('explicitly approve');
        expect(quickReplyStartupArmInput(value, activationId, true, ['user', 'worldInfo']).events).toEqual(['user', 'worldInfo']);
        expect(() => quickReplyStartupArmInput(value, activationId, true, ['user', 'user'])).toThrow('explicitly approve');
        expect(() => quickReplyStartupArmInput(value, activationId, true, ['unknown'])).toThrow('explicitly approve');
    });
    test('a lost admission response is reported once with no automatic replay', async () => {
        const api = jest.fn(async () => { throw Error('Connection lost after server accepted'); });
        const input = quickReplyStartupArmInput(snapshot(), activationId, true);
        await expect(armQuickReplyStartup(api, input)).rejects.toThrow('Connection lost after server accepted');
        expect(api.mock.calls).toEqual([[QUICK_REPLY_STARTUP_PATH + '/arm', { method: 'POST', body: JSON.stringify(input) }]]);
    });
    test('accepts only the exact activation receipt, including a batch already completed before response', async () => {
        const input = quickReplyStartupArmInput(snapshot(), activationId, true);
        expect((await armQuickReplyStartup(async () => ({ ...snapshot(), controller: controller('done') }), input)).controller.status).toBe('done');
        const api = jest.fn(async () => ({ ...snapshot(), controller: controller('running', previousId) }));
        await expect(armQuickReplyStartup(api, input)).rejects.toThrow('do not assume it did not execute');
        expect(api).toHaveBeenCalledTimes(1);
    });
    test('stop cannot report success for a successor owner or a still-running controller', async () => {
        const next = () => ({ ...snapshot(), plan: undefined, controller: controller('cancelled') });
        expect((await stopQuickReplyStartup(async () => next(), executionId, activationId)).controller.status).toBe('cancelled');
        await expect(stopQuickReplyStartup(async () => ({ ...next(), controller: controller('running') }), executionId, activationId)).rejects.toThrow('stop was not confirmed');
        await expect(stopQuickReplyStartup(async () => ({ ...next(), controller: { ...controller('listening'), events: ['user'], finishedAt: undefined } }), executionId, activationId)).rejects.toThrow('stop was not confirmed');
        await expect(stopQuickReplyStartup(async () => ({ ...next(), executionId: previousId }), executionId, activationId)).rejects.toThrow('stop was not confirmed');
    });
    test('requires the exact reviewed automatic-event receipt and validates every event bucket', async () => {
        const value = snapshot(); value.plan.events.worldInfo.push({ ...occurrence(), automationId: 'chapter' });
        const input = quickReplyStartupArmInput(value, activationId, true, ['worldInfo']);
        const listening = { ...value, controller: { ...controller(), status: 'listening', events: ['worldInfo'] } };
        expect((await armQuickReplyStartup(async () => listening, input)).controller.status).toBe('listening');
        await expect(armQuickReplyStartup(async () => ({ ...listening, controller: { ...listening.controller, events: ['user'] } }), input)).rejects.toThrow('not confirmed');
        value.plan.events.worldInfo[0].automationId = {};
        expect(() => assertQuickReplyStartupStatus(value)).toThrow('Invalid QuickReply');
        delete value.plan.events.worldInfo;
        expect(() => assertQuickReplyStartupStatus(value)).toThrow('Invalid QuickReply');
    });
});
