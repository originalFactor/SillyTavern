import fs from 'node:fs';
import ts from 'typescript';
import { describe, expect, jest, test } from '@jest/globals';

const source = fs.readFileSync(new URL('../client/lib/tavern-helper-slash.ts', import.meta.url), 'utf8');
const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } });
const client = {};
new Function('exports', outputText)(client);
const identity = { scriptKey: 'global:global:owner', instanceId: 'instance-one', commandId: 'command-one' };
const result = { interrupt: false, pipe: 'visible result', isError: false, isAborted: false, isQuietlyAborted: false, isBreak: false };
const done = { ...identity, status: 'done', startedAt: 1, finishedAt: 2, effectsMayBePartial: false, result };
const catalog = { scriptKey: identity.scriptKey, instanceId: identity.instanceId, commands: [{ name: 'pass', aliases: ['return'] }], limits: { maxInputLength: 262_144, maxOutputLength: 1_048_576, maxActive: 4, maxRecords: 128, retainedCharacters: 8_388_608 } };

describe('native Slash client observation contract', () => {
    test('binds command admission to the inspected instance and checks the returned identity', async () => {
        const api = jest.fn(async () => ({ ...done, admitted: true }));
        expect(await client.executeSlashCommand(api, catalog, identity.commandId, '/pass visible result')).toMatchObject({ ...done, admitted: true });
        expect(JSON.parse(api.mock.calls[0][1].body)).toEqual({ instanceId: identity.instanceId, commandId: identity.commandId, command: '/pass visible result' });
        api.mockResolvedValue({ ...done, instanceId: 'replaced', admitted: true });
        await expect(client.executeSlashCommand(api, catalog, identity.commandId, '/pass value')).rejects.toThrow('invalid native Slash response');
    });
    test('never carries selector consent into the next command or its observation', async () => {
        const api = jest.fn(async () => ({ ...done, admitted: true }));
        const connectionApproval = { selector: 'model', target: 'reviewed', expectedActiveRevision: 'a'.repeat(64), confirm: true };
        await client.executeSlashCommand(api, catalog, identity.commandId, '/model reviewed', undefined, connectionApproval);
        expect(JSON.parse(api.mock.calls[0][1].body).connectionApproval).toEqual(connectionApproval);
        await client.readSlashCommand(api, identity);
        expect(api.mock.calls[1][1].body).toBeUndefined();
        api.mockResolvedValue({ ...done, commandId: 'next', admitted: true });
        await client.executeSlashCommand(api, catalog, 'next', '/model reviewed');
        expect(JSON.parse(api.mock.calls[2][1].body)).not.toHaveProperty('connectionApproval');
    });
    test('a lost or malformed admission is never retried and recovery performs only GET', async () => {
        const api = jest.fn().mockRejectedValueOnce(Error('response lost')).mockResolvedValueOnce(done);
        await expect(client.executeSlashCommand(api, catalog, identity.commandId, '/pass visible result')).rejects.toThrow('response lost');
        expect(api).toHaveBeenCalledTimes(1);
        expect(await client.readSlashCommand(api, identity)).toEqual(done);
        expect(api.mock.calls.map(([, options]) => options.method ?? 'GET')).toEqual(['POST', 'GET']);
        expect(api.mock.calls[1][0]).toContain(`instanceId=${identity.instanceId}`);
        const malformed = jest.fn(async () => ({ ...done, admitted: 'true' }));
        await expect(client.executeSlashCommand(malformed, catalog, identity.commandId, '/pass value')).rejects.toThrow('invalid native Slash response');
        expect(malformed).toHaveBeenCalledTimes(1);
    });
    test('accepts Source omitted text fields without normalizing them and rejects non-string values', () => {
        const errorResult = { interrupt: false, isError: true, errorMessage: 'Earlier effects remain', isAborted: false, isQuietlyAborted: false, isBreak: false };
        const snapshot = { ...done, status: 'error', effectsMayBePartial: true, result: errorResult };
        expect(client.assertSlashSnapshot(snapshot)).toBe(snapshot);
        expect(snapshot.result).not.toHaveProperty('pipe');
        expect(snapshot.result).not.toHaveProperty('abortReason');
        for (const key of ['pipe', 'errorMessage', 'abortReason']) for (const field of [null, 0, false, {}]) {
            expect(() => client.assertSlashSnapshot({ ...snapshot, result: { ...errorResult, [key]: field } })).toThrow('invalid native Slash response');
        }
    });
    test('rejects inconsistent terminal outcomes, shared-budget overflow and foreign observations', async () => {
        for (const value of [
            { ...done, result: undefined }, { ...done, finishedAt: undefined },
            { ...done, result: { ...result, isAborted: true } },
            { ...done, result: { ...result, pipe: 'x'.repeat(1_048_576), errorMessage: 'overflow' } },
            { ...done, status: 'cancelled' }, { ...done, status: 'error', effectsMayBePartial: true },
        ]) expect(() => client.assertSlashSnapshot(value)).toThrow('invalid native Slash response');
        const foreign = jest.fn(async () => ({ ...done, commandId: 'foreign' }));
        await expect(client.readSlashCommand(foreign, identity)).rejects.toThrow('invalid native Slash response');
    });
    test('cancels the exact admitted instance and preserves partial effects as a real terminal outcome', async () => {
        const cancelled = { ...done, status: 'cancelled', effectsMayBePartial: true, result: { ...result, isAborted: true, abortReason: 'Cancelled after an earlier mutation.' } };
        const api = jest.fn(async () => cancelled);
        expect(await client.cancelSlashCommand(api, identity)).toEqual(cancelled);
        expect(api.mock.calls[0][0]).toBe('/tavern-helper/runtime/scripts/global%3Aglobal%3Aowner/slash/command-one/cancel');
        expect(JSON.parse(api.mock.calls[0][1].body)).toEqual({ instanceId: identity.instanceId });
        expect(client.slashTerminal(cancelled)).toBe(true);
        expect(client.slashTerminal({ ...done, status: 'cancelling' })).toBe(false);
    });
    test('rejects a catalog for another script and invalid command input before any write', async () => {
        const api = jest.fn(async () => ({ ...catalog, scriptKey: 'foreign' }));
        await expect(client.loadSlashCatalog(api, identity.scriptKey)).rejects.toThrow('invalid native Slash response');
        api.mockClear();
        for (const command of [' ', 'x'.repeat(262_145), '\u0000']) await expect(client.executeSlashCommand(api, catalog, identity.commandId, command)).rejects.toThrow('input');
        expect(api).not.toHaveBeenCalled();
        expect(() => client.assertSlashCatalog({ ...catalog, commands: [...catalog.commands, { name: 'return', aliases: [] }] })).toThrow('invalid native Slash response');
    });
});
