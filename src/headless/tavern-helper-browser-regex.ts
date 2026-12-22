import { z } from 'zod';
import { ApiError } from './contract.js';
import { detachRegexJson, prepareRawRegexAppend, prepareRegexScopeRevocation, regexScopeRevocationTargetSchema, tavernHelperRegexOptionSchema } from './regex-management.js';
import { readTavernHelperRegexSnapshot, prepareTavernHelperRegexReplacement, readTavernHelperSourceRegexSnapshot, prepareTavernHelperSourceRegexSave } from './tavern-helper-resource-api.js';
import {
    admitBrowserExecutionOperation, assertBrowserExecutionOwner, finishBrowserExecutionOperation,
    type BrowserExecutionOperationReceipt, type BrowserExecutionOwnerIdentity,
} from './tavern-helper-browser-owner.js';
import type { HeadlessSession } from './session.js';
import type { HelperSelection } from './tavern-helper-runtime-types.js';

export const BROWSER_REGEX_OPERATIONS: Record<string, true> = { 'regex.inspect': true, 'regex.replace': true, 'regex.import-raw': true, 'regex.source.inspect': true, 'regex.source.save': true, 'regex.source.revoke': true };
type Data = Record<string, unknown>;
type Host = {
    session: HeadlessSession;
    identity: BrowserExecutionOwnerIdentity;
    selection: HelperSelection;
    signal: AbortSignal;
    assertActive(): void;
    selectionNow(): HelperSelection;
    beforeCommit(): Promise<void>;
};
export interface BrowserRegexService {
    dispatch(operation: string, args: Data, requestId: string): Promise<BrowserExecutionOperationReceipt>;
}
const importArgs = z.object({
    expectedRevision: z.string(),
    scripts: z.array(z.custom<Data>(value => value !== null && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype)).min(1).max(512),
}).strict();
const inspectArgs = z.object({ option: tavernHelperRegexOptionSchema.optional() }).strict();
const replaceArgs = z.object({
    option: tavernHelperRegexOptionSchema.optional(), expectedRevision: z.string().min(1).max(512),
    regexes: z.array(z.custom<Data>(value => value !== null && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype)).max(1024),
}).strict();
const sourceInspectArgs = z.object({ type: z.enum(['global', 'character']) }).strict();
const sourceSaveArgs = sourceInspectArgs.extend({ expectedRevision: z.string().min(1).max(512), scripts: z.unknown() }).strict();
const sourceRevokeArgs = z.object({ expectedRevision: z.string().min(1).max(512), target: regexScopeRevocationTargetSchema }).strict();
const scopeKey = (value: HelperSelection) => JSON.stringify([value.presetName ?? null, value.characterId ?? null, value.groupId ?? null, value.chatId ?? null]);

/** Durable receipts own mutations; detached source inspections never publish or retire the realm. */
export function createBrowserRegexService(host: Host): BrowserRegexService {
    const identity = { ...host.identity }, scope = scopeKey(host.selection);
    let retired = false;
    const assertOwner = () => {
        const owner = assertBrowserExecutionOwner(host.session, identity, 'data');
        host.assertActive();
        if (host.signal.aborted || scopeKey(host.selectionNow()) !== scope || scopeKey(owner.selection) !== scope) throw new ApiError(409, 'conflict', 'This regex bridge has stopped or its approved scope changed.');
    };
    const assertActive = () => {
        assertOwner();
        if (retired) throw new ApiError(409, 'conflict', 'This regex bridge has stopped or its approved scope changed.');
    };
    const nativeHost = { session: () => host.session, selection: () => host.selectionNow(), assertActive: assertOwner };
    const uncertain = () => {
        retired = true;
        return new ApiError(503, 'unknown', 'The native regex outcome or receipt could not be confirmed. Inspect saved resources; do not retry.', { retryable: false });
    };
    const finish = (requestId: string, completion: { result?: unknown; error?: { code: string; message: string } }) => {
        let receipt: BrowserExecutionOperationReceipt;
        try { receipt = finishBrowserExecutionOperation(host.session, identity, { requestId, ...completion }); }
        catch { throw uncertain(); }
        if (receipt.status !== 'done' || JSON.stringify(receipt.result) !== JSON.stringify(completion.result) || JSON.stringify(receipt.error) !== JSON.stringify(completion.error)) throw uncertain();
        return receipt;
    };
    return {
        async dispatch(operation, input, requestId) {
            if (!Object.hasOwn(BROWSER_REGEX_OPERATIONS, operation)) throw new ApiError(422, 'unsupported', 'Unsupported browser regex operation.');
            let detached: unknown;
            try { detached = detachRegexJson(input, 2_101_248); }
            catch {
                if (operation === 'regex.source.revoke') retired = true;
                return { dispatchAuthorized: false, status: 'done', error: { code: 'validation', message: 'Regex arguments must be bounded plain JSON.' } };
            }
            if (operation === 'regex.inspect' || operation === 'regex.source.inspect') {
                const parsed = operation === 'regex.source.inspect' ? sourceInspectArgs.safeParse(detached) : inspectArgs.safeParse(detached);
                if (!parsed.success) return { dispatchAuthorized: false, status: 'done', error: { code: 'validation', message: 'Invalid Tavern Regex inspection option.' } };
                assertActive();
                await host.beforeCommit();
                assertActive();
                const result = 'type' in parsed.data ? readTavernHelperSourceRegexSnapshot(nativeHost, parsed.data.type) : await readTavernHelperRegexSnapshot(nativeHost, parsed.data.option);
                assertActive();
                return { dispatchAuthorized: false, status: 'done', result };
            }
            const parsed = operation === 'regex.source.revoke' ? sourceRevokeArgs.safeParse(detached) : operation === 'regex.source.save' ? sourceSaveArgs.safeParse(detached) : operation === 'regex.import-raw' ? importArgs.safeParse(detached) : replaceArgs.safeParse(detached);
            if (!parsed.success) {
                if (operation === 'regex.source.revoke') retired = true;
                return { dispatchAuthorized: false, status: 'done', error: { code: 'validation', message: 'Invalid raw regex import, source save or revocation arguments.' } };
            }
            // Admission observes prior receipts before testing live dispatch authority. A
            // recreated or retired service must never turn a duplicate into execution.
            let admitted: BrowserExecutionOperationReceipt;
            try { admitted = admitBrowserExecutionOperation(host.session, identity, { requestId, operation, args: parsed.data }); }
            catch (error) {
                if (operation === 'regex.source.revoke') retired = true;
                throw error;
            }
            if (!admitted.dispatchAuthorized) {
                retired = true;
                return admitted.result === undefined ? admitted : { ...admitted, result: { ...admitted.result as Data, fresh: false } };
            }
            let prepared: { assertCurrent(): void; publish(): void | Promise<void> };
            let result: Data = { fresh: true, requiresReview: true };
            try {
                assertActive();
                if ('target' in parsed.data) {
                    const revocation = prepareRegexScopeRevocation(host.session, parsed.data.expectedRevision, parsed.data.target);
                    prepared = revocation;
                    result = { fresh: true, requiresReview: revocation.requiresReview };
                } else if ('type' in parsed.data) {
                    prepared = prepareTavernHelperSourceRegexSave(nativeHost, parsed.data.type, parsed.data.expectedRevision, parsed.data.scripts);
                } else if ('scripts' in parsed.data) {
                    const raw = prepareRawRegexAppend(host.session, parsed.data.expectedRevision, parsed.data.scripts);
                    prepared = raw;
                    result = { ...result, revision: raw.revision, ids: [...raw.ids] };
                } else {
                    prepared = await prepareTavernHelperRegexReplacement(nativeHost, parsed.data.option, parsed.data.expectedRevision, parsed.data.regexes);
                    assertActive();
                }
                await host.beforeCommit();
                assertActive();
                prepared.assertCurrent();
            } catch (error) {
                retired = true;
                return finish(requestId, { error: error instanceof ApiError ? { code: error.code, message: error.message } : { code: 'unknown', message: 'Regex preparation could not be confirmed. Nothing was published by this operation; do not replay it.' } });
            }
            if (result.requiresReview !== false) retired = true;
            try { await prepared.publish(); assertOwner(); }
            catch {
                retired = true;
                return finish(requestId, { error: { code: 'unknown', message: 'Regex publication was attempted, but its outcome could not be confirmed. Inspect every targeted resource; do not retry.' } });
            }
            return finish(requestId, { result });
        },
    };
}
