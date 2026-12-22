import { z } from 'zod';
import { ApiError, requireSafeId } from './contract.js';
import {
    admitBrowserExecutionOperation, assertBrowserExecutionOwner, finishBrowserExecutionOperation,
    type BrowserExecutionOperationReceipt, type BrowserExecutionOwnerIdentity,
} from './tavern-helper-browser-owner.js';
import {
    readTavernHelperWorldbookSnapshot, prepareTavernHelperWorldbookMutation,
    readTavernHelperLorebookSettings, prepareTavernHelperLorebookSettingsMutation,
    type PreparedTavernHelperWorldbookMutation,
    type TavernHelperWorldbookSnapshot,
} from './tavern-helper-resource-api.js';
import type { HeadlessSession } from './session.js';
import type { HelperSelection } from './tavern-helper-runtime-types.js';
import { bindingInspectArgs, bindingMutateArgs, inspectBrowserWorldbookBindings, prepareBrowserWorldbookBindingMutation } from './tavern-helper-browser-worldbook-bindings.js';

export const BROWSER_WORLDBOOK_OPERATIONS: Record<string, true> = { 'worldbooks.inspect': true, 'worldbooks.mutate': true, 'worldbooks.bindings.inspect': true, 'worldbooks.bindings.mutate': true, 'worldbooks.settings.inspect': true, 'worldbooks.settings.mutate': true };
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
export interface BrowserWorldbookService {
    dispatch(operation: string, args: Data, requestId: string): Promise<BrowserExecutionOperationReceipt>;
}

const finite = z.number().finite();
const strings = z.array(z.string());
const optionalObject = <T extends z.ZodRawShape>(shape: T) => z.object(shape).partial().strict();
const sourceEntry = optionalObject({
    uid: finite.int().min(Number.MIN_SAFE_INTEGER).max(Number.MAX_SAFE_INTEGER), name: z.string(), enabled: z.boolean(), content: z.string(), probability: finite,
    strategy: optionalObject({
        type: z.enum(['constant', 'selective', 'vectorized']), keys: strings,
        keys_secondary: optionalObject({ logic: z.enum(['and_any', 'and_all', 'not_all', 'not_any']), keys: strings }),
        scan_depth: z.union([z.literal('same_as_global'), finite]),
    }),
    position: optionalObject({
        type: z.enum(['before_character_definition', 'after_character_definition', 'before_author_note', 'after_author_note', 'at_depth', 'before_example_messages', 'after_example_messages', 'outlet']),
        role: z.enum(['system', 'user', 'assistant']), depth: finite, order: finite,
    }),
    recursion: optionalObject({ prevent_incoming: z.boolean(), prevent_outgoing: z.boolean(), delay_until: finite.nullable() }),
    effect: optionalObject({ sticky: finite.nullable(), cooldown: finite.nullable(), delay: finite.nullable() }),
    addMemo: z.boolean(), matchPersonaDescription: z.boolean(), matchCharacterDescription: z.boolean(), matchCharacterPersonality: z.boolean(),
    matchCharacterDepthPrompt: z.boolean(), matchScenario: z.boolean(), matchCreatorNotes: z.boolean(), group: z.string(), groupOverride: z.boolean(),
    groupWeight: finite, caseSensitive: z.boolean().nullable(), matchWholeWords: z.boolean().nullable(), useGroupScoring: z.boolean().nullable(),
    automationId: z.string(), ignoreBudget: z.boolean(), outletName: z.string(), triggers: strings,
    characterFilter: optionalObject({ isExclude: z.boolean(), names: strings, tags: strings }),
    extra: z.custom<Data>(value => value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype),
});
// Unknown legacy fields survive admission's bounded JSON validation, then the native
// source converter drops them. Deprecated aliases remain typed but are not writable.
const legacyEntry = z.object({
    uid: finite.int().min(Number.MIN_SAFE_INTEGER).max(Number.MAX_SAFE_INTEGER), display_index: finite,
    comment: z.string(), enabled: z.boolean(), type: z.enum(['constant', 'selective', 'vectorized']),
    position: z.enum(['before_character_definition', 'after_character_definition', 'before_author_note', 'after_author_note', 'before_example_messages', 'after_example_messages', 'at_depth_as_system', 'at_depth_as_user', 'at_depth_as_assistant']),
    depth: finite.nullable(), order: finite, probability: finite,
    key: strings, keys: strings, filter: strings, filters: strings, logic: z.enum(['and_any', 'and_all', 'not_all', 'not_any']),
    scan_depth: z.union([z.literal('same_as_global'), finite]),
    case_sensitive: z.union([z.literal('same_as_global'), z.boolean()]),
    match_whole_words: z.union([z.literal('same_as_global'), z.boolean()]),
    use_group_scoring: z.union([z.literal('same_as_global'), z.boolean()]), automation_id: z.string().nullable(),
    exclude_recursion: z.boolean(), prevent_recursion: z.boolean(), delay_until_recursion: z.union([z.boolean(), finite]),
    content: z.string(), group: z.string(), group_prioritized: z.boolean(), group_weight: finite,
    sticky: finite.nullable(), cooldown: finite.nullable(), delay: finite.nullable(),
}).partial().passthrough();
const name = z.string().min(1).max(512);
const inspectArgs = z.object({ name, format: z.enum(['legacy', 'revision']).optional() }).strict();
const mutateArgs = z.discriminatedUnion('method', [
    z.object({ method: z.enum(['create', 'upsert', 'replace']), name, expectedRevision: z.string().min(1).max(512).nullable(), entries: z.array(sourceEntry).max(20000) }).strict(),
    z.object({ method: z.literal('replace-legacy'), name, expectedRevision: z.string().min(1).max(512).nullable(), entries: z.array(legacyEntry).max(20000) }).strict(),
    z.object({ method: z.literal('import-raw'), name, expectedRevision: z.string().min(1).max(512).nullable(), content: z.string().max(4_194_304).refine(value => Buffer.byteLength(value, 'utf8') <= 4_194_304) }).strict(),
    z.object({ method: z.literal('delete'), name, expectedRevision: z.string().min(1).max(512).nullable() }).strict(),
]);
const settingsInspectArgs = z.object({}).strict().transform(() => ({ scope: 'global' as const }));
const settingsMutateArgs = z.object({
    expectedRevision: z.string().min(1).max(512),
    patch: z.object({
        selected_global_lorebooks: z.array(name).max(512).refine(value => new Set(value).size === value.length).optional(),
        scan_depth: finite.int().min(0).max(1000).optional(), context_percentage: finite.min(0).max(Number.MAX_SAFE_INTEGER).optional(),
        budget_cap: finite.min(0).max(Number.MAX_SAFE_INTEGER).optional(), min_activations: finite.int().min(0).max(20000).optional(),
        max_depth: finite.int().min(0).max(1000).optional(), max_recursion_steps: finite.int().min(0).max(2000).optional(),
        insertion_strategy: z.enum(['evenly', 'character_first', 'global_first']).optional(), include_names: z.boolean().optional(),
        recursive: z.boolean().optional(), case_sensitive: z.boolean().optional(), match_whole_words: z.boolean().optional(),
        use_group_scoring: z.boolean().optional(), overflow_alert: z.boolean().optional(),
    }).passthrough(),
}).strict();
const scopeKey = (value: HelperSelection) => JSON.stringify([value.presetName ?? null, value.characterId ?? null, value.groupId ?? null, value.chatId ?? null]);
const failure = (error: unknown) => error instanceof ApiError ? { code: error.code, message: error.message } : { code: 'unknown', message: 'Worldbook operation failed or its outcome is uncertain. Inspect saved state; do not replay it.' };
const encodeKey = (value: unknown) => value instanceof RegExp ? { source: value.source, flags: value.flags } : value;
function wireSnapshot(snapshot: TavernHelperWorldbookSnapshot) {
    for (const entry of snapshot.entries) {
        // Native conversion owns every field; only these two RegExp-bearing slots need JSON encoding.
        const strategy = entry.strategy as { keys: unknown[]; keys_secondary: { keys: unknown[] } };
        strategy.keys = strategy.keys.map(encodeKey);
        strategy.keys_secondary.keys = strategy.keys_secondary.keys.map(encodeKey);
    }
    return snapshot;
}

async function prepareBrowserLorebookSettingsMutation(host: Pick<Host, 'session' | 'selection' | 'assertActive' | 'beforeCommit'>, args: z.infer<typeof settingsMutateArgs>) {
    const snapshot = await inspectBrowserWorldbookBindings(host, 'global');
    if (snapshot.wire.revision !== args.expectedRevision) throw new ApiError(409, 'conflict', 'Lorebook settings changed after inspection. Inspect again before saving.');
    const prepared = prepareTavernHelperLorebookSettingsMutation(host.session, args.patch, host.assertActive);
    for (const name of args.patch.selected_global_lorebooks ?? []) snapshot.admitBook(name);
    const assertCurrent = () => { snapshot.assertCurrent(); prepared.assertCurrent(); };
    return { changed: prepared.changed, value: undefined, assertCurrent, async publish() {
        await host.beforeCommit();
        assertCurrent();
        try { prepared.publish(); }
        catch { throw new ApiError(503, 'unknown', 'Native Lorebook settings publication could not be confirmed. Inspect saved state; do not replay.'); }
    } };
}

/** Account-scoped, revision-bound CRUD. No source callbacks or native events cross this boundary. */
export function createBrowserWorldbookService(host: Host): BrowserWorldbookService {
    const identity = { ...host.identity }, scope = scopeKey(host.selection);
    let retired = false;
    const assertActive = () => {
        const owner = assertBrowserExecutionOwner(host.session, identity, 'data');
        host.assertActive();
        if (retired || host.signal.aborted || scopeKey(host.selectionNow()) !== scope || scopeKey(owner.selection) !== scope) throw new ApiError(409, 'conflict', 'This Worldbook bridge has stopped or its approved scope changed.');
    };
    const uncertain = () => {
        retired = true;
        return new ApiError(503, 'unknown', 'The native Worldbook outcome or receipt could not be confirmed. Inspect saved state; do not retry.');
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
            if (!Object.hasOwn(BROWSER_WORLDBOOK_OPERATIONS, operation)) throw new ApiError(422, 'unsupported', 'Unsupported browser Worldbook operation.');
            if (operation === 'worldbooks.bindings.inspect' || operation === 'worldbooks.bindings.mutate' || operation === 'worldbooks.settings.inspect' || operation === 'worldbooks.settings.mutate') {
                const settings = operation.startsWith('worldbooks.settings.');
                const bindingHost = { session: host.session, selection: host.selection, assertActive, beforeCommit: host.beforeCommit };
                if (operation.endsWith('.inspect')) {
                    const parsed = settings ? settingsInspectArgs.safeParse(input) : bindingInspectArgs.safeParse(input);
                    if (!parsed.success) return { dispatchAuthorized: false, status: 'done', error: { code: 'validation', message: 'Invalid Worldbook binding or Lorebook settings inspection arguments.' } };
                    assertActive();
                    await host.beforeCommit();
                    const snapshot = await inspectBrowserWorldbookBindings(bindingHost, parsed.data.scope);
                    const result = settings ? { revision: snapshot.wire.revision, value: readTavernHelperLorebookSettings(host.session) } : snapshot.wire;
                    await host.beforeCommit();
                    snapshot.assertCurrent();
                    return { dispatchAuthorized: false, status: 'done', result };
                }
                const parsed = settings ? settingsMutateArgs.safeParse(input) : bindingMutateArgs.safeParse(input);
                if (!parsed.success) return { dispatchAuthorized: false, status: 'done', error: { code: 'validation', message: 'Invalid Worldbook binding or Lorebook settings mutation arguments.' } };
                assertActive();
                const admitted = admitBrowserExecutionOperation(host.session, identity, { requestId, operation, args: parsed.data });
                if (!admitted.dispatchAuthorized) {
                    retired = true;
                    return admitted.result === undefined ? admitted : { ...admitted, result: { fresh: false, requiresReview: (admitted.result as Data).requiresReview === true } };
                }
                try {
                    const prepared = 'patch' in parsed.data
                        ? await prepareBrowserLorebookSettingsMutation(bindingHost, parsed.data)
                        : await prepareBrowserWorldbookBindingMutation(bindingHost, parsed.data);
                    await host.beforeCommit();
                    prepared.assertCurrent();
                    if (prepared.changed) {
                        try { await prepared.publish(); }
                        finally { retired = true; }
                    }
                    return finish(requestId, { result: { fresh: true, requiresReview: prepared.changed, ...(prepared.value === undefined ? {} : { value: prepared.value }) } });
                } catch (error) {
                    retired = true;
                    return finish(requestId, { error: failure(error) });
                }
            }
            const parsed = operation === 'worldbooks.inspect' ? inspectArgs.safeParse(input) : mutateArgs.safeParse(input);
            if (!parsed.success) return { dispatchAuthorized: false, status: 'done', error: { code: 'validation', message: 'Invalid Worldbook arguments or source entries.' } };
            const args = parsed.data as z.infer<typeof mutateArgs> | (z.infer<typeof inspectArgs> & { method?: never });
            requireSafeId(args.name, 'Worldbook name');
            if (args.name !== args.name.trim() || args.name.endsWith('.')) throw new ApiError(400, 'validation', 'Worldbook name must be trimmed and must not end with a dot.');
            assertActive();
            if (args.method === undefined) {
                await host.beforeCommit();
                assertActive();
                const snapshot = readTavernHelperWorldbookSnapshot(host.session, args.name, args.format);
                const result = args.format === 'revision' ? { name: snapshot.name, revision: snapshot.revision } : args.format === 'legacy' ? snapshot : wireSnapshot(snapshot);
                assertActive();
                return { dispatchAuthorized: false, status: 'done', result };
            }
            const admitted = admitBrowserExecutionOperation(host.session, identity, { requestId, operation, args });
            if (!admitted.dispatchAuthorized) {
                retired = true;
                return admitted.result === undefined ? admitted : { ...admitted, result: { fresh: false, requiresReview: (admitted.result as Data).requiresReview === true } };
            }
            let prepared: PreparedTavernHelperWorldbookMutation;
            try {
                assertActive();
                prepared = prepareTavernHelperWorldbookMutation(host.session, args.method, args.name, args.expectedRevision, 'content' in args ? args.content : 'entries' in args ? args.entries : undefined);
                await host.beforeCommit();
                assertActive();
                prepared.assertCurrent();
            } catch (error) {
                retired = true;
                return finish(requestId, { error: failure(error) });
            }
            if (prepared.changed) {
                retired = true;
                try { prepared.publish(); }
                catch (error) { return finish(requestId, { error: failure(error) }); }
            }
            return finish(requestId, { result: { fresh: true, requiresReview: prepared.changed, ...(prepared.value === undefined ? {} : { value: prepared.value }) } });
        },
    };
}
