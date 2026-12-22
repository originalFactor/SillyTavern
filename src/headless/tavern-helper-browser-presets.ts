import crypto from 'node:crypto';
import { ApiError, requireObject } from './contract.js';
import type { HeadlessSession } from './session.js';
import { activeTavernHelperSourcePreset, getPreset, prepareSourcePresetManagerDeletion, prepareSourcePresetManagerRename, prepareSourcePresetManagerListUpdate, saveAndSelectSourcePresetManagerTemplate, saveSourcePresetManagerFile, selectSourcePresetManagerTemplate, writeSourcePresetExtensionField, type SourcePresetManagerDeletion, type SourcePresetManagerRename, type SourcePresetManagerListUpdate } from './presets.js';
import { createTavernHelperPreset, prepareTavernHelperPresetSave, presetToSource } from './tavern-helper-resource-api.js';
import { hasCredentialValues, publicConfiguration } from './redaction.js';
import {
    admitBrowserExecutionOperation, assertBrowserExecutionOwner, finishBrowserExecutionOperation,
    type BrowserExecutionOwnerIdentity, type BrowserExecutionOperationReceipt,
} from './tavern-helper-browser-owner.js';
import type { HelperSelection } from './tavern-helper-runtime-types.js';

export const BROWSER_PRESET_OPERATIONS: Record<string, true> = { 'presets.read': true, 'presets.release': true, 'presets.commit': true, 'presets.create': true, 'presets.source.save': true, 'presets.source.delete': true, 'presets.source.rename': true, 'presets.source.update-list': true, 'presets.extensions.write': true, 'presets.template.select': true };
const MAX_READ_BINDINGS = 128;
type Data = Record<string, unknown>;
type ReadBinding = { name: string; revision: string; scope: string };
type Host = {
    session: HeadlessSession;
    identity: BrowserExecutionOwnerIdentity;
    selection: HelperSelection;
    signal: AbortSignal;
    assertActive(): void;
    selectionNow(): HelperSelection;
};

export interface BrowserPresetService {
    dispatch(operation: string, args: Data, requestId: string): Promise<BrowserExecutionOperationReceipt>;
}

/** Source callbacks stay in the approved browser; only revision-bound JSON edits cross. */
export function createBrowserPresetService(host: Host): BrowserPresetService {
    const identity = { ...host.identity }, selection = { ...host.selection };
    const scopeKey = (value: HelperSelection) => JSON.stringify([value.presetName ?? null, value.characterId ?? null, value.chatId ?? null]);
    const scope = scopeKey(selection);
    const reads = new Map<string, ReadBinding>();
    let requiresReview = false;
    function conflict(message: string): never { throw new ApiError(409, 'conflict', message); }
    const assertActive = () => {
        if (host.signal.aborted || requiresReview) conflict('This browser preset bridge has stopped or requires new approval. Do not replay its requests.');
        host.assertActive();
        assertBrowserExecutionOwner(host.session, identity, 'dom');
        const owner = assertBrowserExecutionOwner(host.session, identity, 'data');
        if (host.signal.aborted || scopeKey(host.selectionNow()) !== scope || scopeKey(owner.selection) !== scope) conflict('The browser preset read scope changed. Inspect and approve a new realm.');
    };
    host.signal.addEventListener('abort', () => reads.clear(), { once: true });
    const read = (args: Data) => {
        if (Object.keys(args).some(key => key !== 'name') || typeof args.name !== 'string' || !args.name || args.name.length > 512 || args.name.includes('\0')) throw new ApiError(400, 'validation', 'A bounded preset name is required.');
        if (reads.size >= MAX_READ_BINDINGS) throw new ApiError(413, 'validation', 'Browser preset read bindings exceeded their bounded budget. Inspect existing state or recreate the approved realm.');
        const snapshot = args.name === 'in_use' ? activeTavernHelperSourcePreset(host.session) : getPreset(host.session, 'chat-completion', args.name);
        const data = publicConfiguration(presetToSource(snapshot.preset, args.name === 'in_use'));
        // The source enum can be undefined for legacy codes; JSON represents it by omission.
        if (data.settings.character_name_prefix === undefined) delete data.settings.character_name_prefix;
        assertActive();
        const readId = crypto.randomUUID();
        reads.set(readId, { name: args.name, revision: snapshot.revision, scope });
        return { readId, name: args.name, revision: snapshot.revision, scope: { ...selection }, data };
    };
    const release = (args: Data) => {
        if (Object.keys(args).some(key => key !== 'readId') || typeof args.readId !== 'string' || !args.readId || args.readId.length > 128) throw new ApiError(400, 'validation', 'Preset release requires only a bounded readId.');
        return { released: reads.delete(args.readId) };
    };
    const promptIds = (input: Data | undefined) => input === undefined ? {} : { promptIds: {
        prompts: (input.prompts as Data[]).map(prompt => prompt.id),
        prompts_unused: (input.prompts_unused as Data[]).map(prompt => prompt.id),
    } };
    const commit = (args: Data) => {
        if (Object.keys(args).some(key => !['readId', 'name', 'expectedRevision', 'preset', 'render'].includes(key))) throw new ApiError(400, 'validation', 'Unexpected browser preset commit field.');
        if (typeof args.readId !== 'string') throw new ApiError(400, 'validation', 'A preset read binding is required.');
        const binding = reads.get(args.readId);
        // Consumed before validation/write: a different request ID cannot revive the updater.
        reads.delete(args.readId);
        if (!binding || binding.scope !== scope || args.name !== binding.name || args.expectedRevision !== binding.revision) conflict('Preset commit does not match an unused read owned by this browser scope.');
        if (args.render !== undefined && (typeof args.render !== 'string' || !['debounced', 'immediate', 'none'].includes(args.render))) throw new ApiError(400, 'validation', 'Unsupported source preset render option.');
        const input = args.preset === undefined ? undefined : requireObject(args.preset, 'Source preset');
        const prepared = prepareTavernHelperPresetSave(host.session, binding.name, input, binding.revision);
        assertActive();
        try {
            const saved = prepared.commit();
            return { name: binding.name, revision: saved.revision, ...promptIds(input), requiresReview: true, render: { requested: args.render ?? 'debounced', performed: false, reason: 'approval-required' } };
        } finally {
            // Publication may precede an error. Neither success nor uncertainty keeps this bridge writable.
            requiresReview = true;
            reads.clear();
        }
    };
    const create = (args: Data) => {
        if (Object.keys(args).some(key => !['name', 'preset', 'render'].includes(key))) throw new ApiError(400, 'validation', 'Unexpected browser preset create field.');
        if (typeof args.name !== 'string' || !args.name || args.name.length > 512 || args.name.includes('\0') || args.name === 'in_use') throw new ApiError(400, 'validation', 'A bounded named preset other than in_use is required.');
        if (args.render !== undefined && (typeof args.render !== 'string' || !['debounced', 'immediate', 'none'].includes(args.render))) throw new ApiError(400, 'validation', 'Unsupported source preset render option.');
        const input = args.preset === undefined ? undefined : requireObject(args.preset, 'Source preset');
        if (hasCredentialValues(input)) throw new ApiError(400, 'validation', 'Remove credential fields and custom headers before creating a preset. Configure credentials separately.');
        assertActive();
        try {
            const saved = createTavernHelperPreset(host.session, args.name, input);
            return { name: args.name, created: true, revision: saved.revision, ...promptIds(input), requiresReview: true, render: { requested: args.render ?? 'debounced', performed: false, reason: 'approval-required' } };
        } finally {
            // Creation can publish before reporting failure; never retry through this bridge.
            requiresReview = true;
            reads.clear();
        }
    };
    const templateRevisions = (value: unknown) => {
        if (!Array.isArray(value) || value.length > 2) throw new ApiError(400, 'validation', 'Invalid template revisions.');
        return value.map(value => {
            const row = requireObject(value, 'Template revision');
            if (Object.keys(row).length !== 3 || Object.keys(row).some(key => !['kind', 'revision', 'activeRevision'].includes(key)) || typeof row.kind !== 'string'
                || !(row.revision === null || typeof row.revision === 'string') || typeof row.activeRevision !== 'string') throw new ApiError(400, 'validation', 'Invalid template revision.');
            return { kind: row.kind, revision: row.revision as string | null, activeRevision: row.activeRevision };
        });
    };
    const saveSource = (args: Data) => {
        try {
            const selecting = Object.hasOwn(args, 'select');
            const fields = ['kind', 'name', 'expectedRevision', 'expectedActiveRevision', 'preset', ...(selecting ? ['select', 'revisions'] : []), ...(Object.hasOwn(args, 'systemPromptMigration') ? ['systemPromptMigration'] : [])];
            if (Object.keys(args).length !== fields.length || Object.keys(args).some(key => !fields.includes(key))
                || typeof args.kind !== 'string' || !['chat-completion', 'context', 'instruct', 'sysprompt', 'reasoning'].includes(args.kind)
                || selecting && (args.select !== true || args.kind === 'chat-completion')
                || typeof args.name !== 'string' || !args.name || args.name === 'in_use'
                || !(args.expectedRevision === null || typeof args.expectedRevision === 'string' && args.expectedRevision.length > 0)
                || typeof args.expectedActiveRevision !== 'string' || !args.expectedActiveRevision) throw new ApiError(400, 'validation', 'Source preset saves require kind, name, explicit file and active revisions, and a public preset; advanced template selection additionally requires select: true and revisions.');
            if (Object.hasOwn(args, 'systemPromptMigration') && args.systemPromptMigration === undefined) throw new ApiError(400, 'validation', 'System prompt migration requires an explicit decision.');
            const revisions = selecting ? templateRevisions(args.revisions) : undefined;
            assertActive();
            const saved = revisions
                ? saveAndSelectSourcePresetManagerTemplate(host.session, args.kind, args.name, args.expectedRevision as string | null, args.expectedActiveRevision, args.preset, revisions, args.systemPromptMigration, assertActive)
                : saveSourcePresetManagerFile(host.session, args.kind, args.name, args.expectedRevision as string | null, args.expectedActiveRevision, args.preset, args.systemPromptMigration, assertActive);
            return { ...saved, requiresReview: true };
        } finally {
            requiresReview = true;
            reads.clear();
        }
    };
    const deleteSource = (args: Data) => {
        try {
            if (args.kind === 'chat-completion') throw new ApiError(400, 'validation', 'OpenAI source deletions require the managed before-change lifecycle.');
            assertActive();
            const prepared = prepareSourcePresetManagerDeletion(host.session, args as SourcePresetManagerDeletion);
            assertActive();
            return { ...prepared.publish(), requiresReview: true };
        } finally { requiresReview = true; reads.clear(); }
    };
    const renameSource = (args: Data) => {
        try {
            if (args.kind === 'chat-completion') throw new ApiError(400, 'validation', 'OpenAI source rename requires the managed before-change lifecycle.');
            assertActive();
            const prepared = prepareSourcePresetManagerRename(host.session, args as SourcePresetManagerRename);
            return { ...prepared.publishTemplate(assertActive), requiresReview: true };
        } finally { requiresReview = true; reads.clear(); }
    };
    const updateSourceList = (args: Data) => {
        try {
            if (args.kind === 'chat-completion') throw new ApiError(400, 'validation', 'OpenAI list updates require the managed before-change lifecycle.');
            assertActive();
            const prepared = prepareSourcePresetManagerListUpdate(host.session, args as SourcePresetManagerListUpdate);
            assertActive();
            return { ...prepared.publish(), requiresReview: true };
        } finally { requiresReview = true; reads.clear(); }
    };
    const writeExtension = (args: Data) => {
        if (Object.keys(args).some(key => !['kind', 'name', 'expectedRevision', 'expectedActiveRevision', 'path', 'value'].includes(key))
            || typeof args.kind !== 'string' || !['chat-completion', 'context', 'instruct', 'sysprompt', 'reasoning'].includes(args.kind)
            || typeof args.name !== 'string' || !(args.expectedRevision === null || typeof args.expectedRevision === 'string') || typeof args.expectedActiveRevision !== 'string'
            || !(typeof args.path === 'string' || Array.isArray(args.path) && args.path.every(key => typeof key === 'string'))
            || JSON.stringify(args.path).length > 4096) throw new ApiError(400, 'validation', 'Invalid revision-bound preset extension write.');
        assertActive();
        try {
            const result = writeSourcePresetExtensionField(host.session, args.kind, args.name, args.expectedRevision, args.expectedActiveRevision, args.path as string | string[], args.value);
            return { ...result, requiresReview: true };
        } finally {
            requiresReview = true;
            reads.clear();
        }
    };
    const selectTemplate = (args: Data) => {
        if (Object.keys(args).some(key => !['kind', 'name', 'revisions'].includes(key)) || typeof args.kind !== 'string' || !['context', 'instruct', 'sysprompt', 'reasoning'].includes(args.kind)
            || typeof args.name !== 'string' || !args.name || args.name.length > 512 || !Array.isArray(args.revisions) || args.revisions.length > 2) throw new ApiError(400, 'validation', 'Invalid revision-bound template selection.');
        const revisions = templateRevisions(args.revisions);
        assertActive();
        try { return { ...selectSourcePresetManagerTemplate(host.session, args.kind, args.name, revisions), requiresReview: true }; }
        finally { requiresReview = true; reads.clear(); }
    };
    const observation = (receipt: BrowserExecutionOperationReceipt, fresh: boolean) => ({ ...receipt, result: receipt.result === undefined ? undefined : { ...receipt.result as Data, fresh } });
    return {
        async dispatch(operation: string, args: Data, requestId: string) {
            if (!Object.hasOwn(BROWSER_PRESET_OPERATIONS, operation)) throw new ApiError(422, 'unsupported', 'Unsupported browser preset operation.');
            const admitted = admitBrowserExecutionOperation(host.session, identity, { requestId, operation, args });
            if (!admitted.dispatchAuthorized) return observation(admitted, false);
            let result: unknown;
            try {
                assertActive();
                result = operation === 'presets.read' ? read(args) : operation === 'presets.release' ? release(args) : operation === 'presets.create' ? create(args) : operation === 'presets.source.save' ? saveSource(args) : operation === 'presets.source.delete' ? deleteSource(args) : operation === 'presets.source.rename' ? renameSource(args) : operation === 'presets.source.update-list' ? updateSourceList(args) : operation === 'presets.extensions.write' ? writeExtension(args) : operation === 'presets.template.select' ? selectTemplate(args) : commit(args);
                assertBrowserExecutionOwner(host.session, identity, 'data');
            } catch (error) {
                const failure = error instanceof ApiError ? { code: error.code, message: error.message } : { code: 'unknown', message: 'Preset operation failed or its outcome is uncertain. Inspect state; do not replay it.' };
                return observation(finishBrowserExecutionOperation(host.session, identity, { requestId, error: failure }), false);
            }
            // Failed receipt persistence escapes; never overwrite it with another attempted receipt.
            return observation(finishBrowserExecutionOperation(host.session, identity, { requestId, result }), true);
        },
    };
}
