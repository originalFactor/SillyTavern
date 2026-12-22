import crypto from 'node:crypto';
import { ApiError, requireObject, requireSafeId } from './contract.js';
import { personaAvatarRevision, readPersonaAvatar, readPersonaAvatarNames } from './tavern-helper-avatars.js';
import {
    admitBrowserExecutionOperation, assertBrowserExecutionOwner, finishBrowserExecutionOperation,
    type BrowserExecutionOwnerIdentity, type BrowserExecutionOperationReceipt,
} from './tavern-helper-browser-owner.js';
import { initializePersonaList, listPersonas, personaViewChange, readPersonaSourceSnapshot, unlinkPersonaConnections, updatePersonaView } from './persona-management.js';
import { readSettings, type HeadlessSession } from './session.js';
import { hasCredentialValues, isCredentialField, publicConfiguration } from './redaction.js';
import { deleteNativeHelperPersona, prepareTavernHelperPersonaSave, type PreparedPersonaSave } from './tavern-helper-resource-api.js';
import type { HelperSelection } from './tavern-helper-runtime-types.js';

export const BROWSER_PERSONA_OPERATIONS: Record<string, true> = { 'personas.render': true, 'personas.view': true, 'personas.unlink': true, 'personas.inspect': true, 'personas.release': true, 'personas.commit': true, 'personas.delete': true };
const MAX_READ_BINDINGS = 128;
const MAX_RETAINED_READ_BYTES = 32 * 1024 * 1024;
const MAX_AVATAR_BYTES = 4 * 1024 * 1024;
type Data = Record<string, unknown>;
type SourceCatalog = { revision: string; selectedId: string; personas: Array<{ id: string; name: string }>; powerUser: Data };
type NativePersonaCatalog = {
    revision: string;
    selectedId: string;
    defaultId: string;
    username: string;
    personas: Array<{ id: string; name: string; description: string; title: string; position: number; depth: number; role: number; lorebook: string; connections: unknown[] }>;
};
type ReadBinding = {
    name: string;
    revision: string;
    selectedId: string;
    targetId: string | null;
    creationOnly: boolean;
    scope: string;
    source: Data | null;
    rawConnections: unknown;
    avatarRevision: string | null;
    bytes: number;
};
type PersonaInspectArgs = { name: string; intent?: 'create' };
type PersonaCommitArgs = {
    readId: string;
    name: string;
    expectedRevision: string;
    persona: Data;
    mode: 'create' | 'replace' | 'upsert';
    render?: 'debounced' | 'immediate' | 'none';
    avatarBytes?: Buffer<ArrayBuffer>;
};

export type BrowserPersonaHost = {
    session: HeadlessSession;
    identity: BrowserExecutionOwnerIdentity;
    selection: HelperSelection;
    signal: AbortSignal;
    assertActive(): void;
    selectionNow(): HelperSelection;
    beforeCommit(): Promise<void>;
};

export interface BrowserPersonaService {
    dispatch(operation: string, args: Data, requestId: string): Promise<BrowserExecutionOperationReceipt>;
}

const record = (value: unknown): Data => value && typeof value === 'object' && !Array.isArray(value) ? value as Data : {};
const scopeKey = (value: HelperSelection) => JSON.stringify([value.presetName ?? null, value.characterId ?? null, value.groupId ?? null, value.chatId ?? null]);
const canonical = (value: unknown): string => JSON.stringify(value, (_key, item: unknown) => {
    if (item && typeof item === 'object' && !Array.isArray(item)) return Object.fromEntries(Object.keys(item as Data).sort().map(key => [key, (item as Data)[key]]));
    return item;
}) ?? '';

function withoutRedactedCredentials(value: unknown): unknown {
    if (Array.isArray(value)) {
        let copy: unknown[] | undefined;
        for (let index = 0; index < value.length; index++) {
            const item = withoutRedactedCredentials(value[index]);
            if (item !== value[index]) { copy ??= value.slice(); copy[index] = item; }
        }
        return copy ?? value;
    }
    if (!value || typeof value !== 'object') return value;
    const input = value as Data;
    let copy: Data | undefined;
    for (const key of Object.keys(input)) {
        if (isCredentialField(key) && input[key] === '[redacted]') {
            copy ??= { ...input };
            delete copy[key];
        } else {
            const item = withoutRedactedCredentials(input[key]);
            if (item !== input[key]) { copy ??= { ...input }; copy[key] = item; }
        }
    }
    return copy ?? value;
}

function invalid(message: string): never { throw new ApiError(400, 'validation', message); }
function conflict(message: string): never { throw new ApiError(409, 'conflict', message); }
function boundedName(value: unknown, allowEmpty = false): string {
    if (typeof value !== 'string' || (!allowEmpty && !value) || value.length > 512 || value.includes('\0')) invalid('A bounded Persona name or ID is required.');
    return value;
}

function decodeBase64(value: unknown): Buffer<ArrayBuffer> {
    if (typeof value !== 'string' || value.length === 0 || value.length > Math.ceil(MAX_AVATAR_BYTES / 3) * 4
        || value.length % 4 !== 0 || /[^A-Za-z0-9+/=]/.test(value)) invalid('Invalid or oversized base64 Persona avatar.');
    const bytes = Buffer.from(value, 'base64');
    if (bytes.toString('base64') !== value) invalid('Invalid base64 Persona avatar encoding.');
    if (!bytes.length || bytes.length > MAX_AVATAR_BYTES) throw new ApiError(413, 'validation', 'Persona avatar exceeds 4 MiB.');
    return bytes;
}

function validateInspect(argsValue: unknown, allowCreateIntent: boolean): PersonaInspectArgs {
    const args = requireObject(argsValue, 'Persona inspect arguments');
    if (Object.keys(args).some(key => key !== 'name' && (!allowCreateIntent || key !== 'intent'))) invalid('Unexpected Persona inspect field.');
    if (args.intent !== undefined && args.intent !== 'create') invalid('Unsupported Persona inspection intent.');
    return { name: boundedName(args.name, true), ...(args.intent === 'create' ? { intent: 'create' as const } : {}) };
}
function validateRelease(argsValue: unknown): { readId: string } {
    const args = requireObject(argsValue, 'Persona release arguments');
    if (Object.keys(args).some(key => key !== 'readId') || typeof args.readId !== 'string' || !args.readId || args.readId.length > 128) invalid('Persona release requires only a bounded readId.');
    return { readId: args.readId };
}


function validateConnections(value: unknown) {
    if (!Array.isArray(value) || value.length > 512) invalid('Persona connections must be an array of at most 512 entries.');
    for (const item of value) {
        const connection = requireObject(item, 'Persona connection');
        if (!['character', 'group'].includes(String(connection.type)) || typeof connection.id !== 'string'
            || !connection.id.trim() || connection.id.length > 1024 || /[\u0000-\u001f\u007f]/.test(connection.id)) {
            invalid('Persona connections require a character/group type and a bounded non-empty ID.');
        }
    }
}

function validateCommit(argsValue: unknown): PersonaCommitArgs {
    const args = requireObject(argsValue, 'Persona commit arguments');
    const allowed = ['readId', 'name', 'expectedRevision', 'persona', 'mode', 'render'];
    if (Object.keys(args).some(key => !allowed.includes(key))) invalid('Unexpected browser Persona commit field.');
    if (typeof args.readId !== 'string' || !args.readId || args.readId.length > 128) invalid('A Persona read binding is required.');
    const name = boundedName(args.name, true);
    if (typeof args.expectedRevision !== 'string' || !args.expectedRevision || args.expectedRevision.length > 256) invalid('A Persona catalog revision is required.');
    if (!['create', 'replace', 'upsert'].includes(String(args.mode))) invalid('Persona mode must be create, replace or upsert.');
    if (args.render !== undefined && !['debounced', 'immediate', 'none'].includes(String(args.render))) invalid('Unsupported Persona render option.');
    const persona = requireObject(args.persona, 'Source Persona');
    const personaFields = ['name', 'title', 'description', 'position', 'depth', 'role', 'lorebook', 'connections', 'is_default', 'avatar_id', 'avatar'];
    if (Object.keys(persona).some(key => !personaFields.includes(key))) invalid('Unexpected source Persona field.');
    if (persona.name !== undefined && (typeof persona.name !== 'string' || !persona.name.trim() || persona.name.length > 200)) invalid('Persona name must contain 1–200 characters.');
    if (persona.title !== undefined && (typeof persona.title !== 'string' || persona.title.length > 200)) invalid('Persona title must be a string of at most 200 characters.');
    if (persona.description !== undefined && (typeof persona.description !== 'string' || persona.description.length > 65536)) invalid('Persona description must be a string of at most 65536 characters.');
    if (persona.position !== undefined && ![0, 1, 2, 3, 4, 9].includes(persona.position as number)) invalid('Unsupported Persona position.');
    if (persona.depth !== undefined && (typeof persona.depth !== 'number' || !Number.isInteger(persona.depth) || persona.depth < 0 || persona.depth > 10000)) invalid('Persona depth must be an integer from 0 through 10000.');
    if (persona.role !== undefined && ![0, 1, 2].includes(persona.role as number)) invalid('Unsupported Persona role.');
    if (persona.lorebook !== undefined && typeof persona.lorebook !== 'string') invalid('Persona lorebook must be a string.');
    if (persona.connections !== undefined) validateConnections(persona.connections);
    if (persona.is_default !== undefined && typeof persona.is_default !== 'boolean') invalid('Persona is_default must be a boolean.');
    if (persona.avatar_id !== undefined && (typeof persona.avatar_id !== 'string' || Buffer.byteLength(persona.avatar_id) > 240)) invalid('Persona avatar_id must be a bounded string.');
    let avatarBytes: Buffer<ArrayBuffer> | undefined;
    if (persona.avatar !== undefined && persona.avatar !== null) {
        if (typeof persona.avatar === 'string') {
            if (/^(?:https?:|data:)/i.test(persona.avatar)) invalid('Persona avatars must be owned filenames or an explicit browser Blob.');
        } else {
            const envelope = requireObject(persona.avatar, 'Persona avatar');
            if (Object.keys(envelope).length !== 1 || !Object.hasOwn(envelope, '$browserBlob')) invalid('Persona Blob avatar must use the explicit browser Blob envelope.');
            const avatar = requireObject(envelope.$browserBlob, 'Browser Blob avatar');
            if (Object.keys(avatar).length !== 2 || avatar.encoding !== 'base64' || typeof avatar.data !== 'string') invalid('Persona Blob avatar must use the explicit base64 browser Blob envelope.');
            avatarBytes = decodeBase64(avatar.data);
        }
    }
    return {
        readId: args.readId, name, expectedRevision: args.expectedRevision, persona,
        mode: args.mode as PersonaCommitArgs['mode'],
        ...(args.render === undefined ? {} : { render: args.render as PersonaCommitArgs['render'] }),
        ...(avatarBytes ? { avatarBytes } : {}),
    };
}

function avatarRevision(session: HeadlessSession, id: string): Promise<string | null> {
    return readPersonaAvatar(session, id).then(value => value.revision, error => {
        if (error instanceof ApiError && error.status === 404) return null;
        throw error;
    });
}

/** Revision-bound source Persona resources; private descriptors remain server-side. */
export function createBrowserPersonaService(host: BrowserPersonaHost): BrowserPersonaService {
    const identity = { ...host.identity }, selection = { ...host.selection };
    const scope = scopeKey(selection);
    const reads = new Map<string, ReadBinding>();
    let retainedReadBytes = 0;
    let requiresReview = false;
    const clearReads = () => { reads.clear(); retainedReadBytes = 0; };

    const assertOwnerScope = () => {
        assertBrowserExecutionOwner(host.session, identity, 'dom');
        const owner = assertBrowserExecutionOwner(host.session, identity, 'data');
        host.assertActive();
        if (host.signal.aborted || scopeKey(host.selectionNow()) !== scope || scopeKey(owner.selection) !== scope) conflict('The browser Persona read scope changed. Inspect and approve a new realm.');
    };
    const assertActive = () => {
        if (host.signal.aborted || requiresReview) conflict('This browser Persona bridge has stopped or requires new approval. Do not replay its requests.');
        assertOwnerScope();
    };
    host.signal.addEventListener('abort', clearReads, { once: true });

    const sourceCatalog = () => readPersonaSourceSnapshot(host.session) as SourceCatalog;
    const currentCatalog = (): { source: SourceCatalog; catalog: NativePersonaCatalog } => {
        const source = sourceCatalog();
        const catalog = listPersonas(host.session);
        if (catalog.revision !== source.revision || catalog.selectedId !== source.selectedId) conflict('Persona catalog changed while it was being inspected. Reload before continuing.');
        return { source, catalog };
    };
    const sourcePersona = (source: SourceCatalog, catalog: NativePersonaCatalog, id: string): Data => {
        const item = catalog.personas.find(value => value.id === id);
        if (!item && id !== source.selectedId) conflict('Persona target disappeared from the inspected catalog.');
        const descriptor = { title: '', description: '', position: 0, depth: 2, role: 0, lorebook: '', connections: [], ...record(record(source.powerUser.persona_descriptions)[id]) };
        return {
            avatar_id: id, avatar: id, name: item?.name ?? '',
            title: descriptor.title, description: descriptor.description,
            position: descriptor.position, depth: descriptor.depth,
            role: descriptor.role, lorebook: descriptor.lorebook,
            connections: structuredClone(descriptor.connections),
            is_default: source.powerUser.default_persona === id,
        };
    };
    const resolve = (source: SourceCatalog, catalog: NativePersonaCatalog, name: string, ambiguousIsMissing = false) => {
        if (!name || name === 'current') return source.selectedId ? catalog.personas.find(item => item.id === source.selectedId) ?? null : null;
        const exact = catalog.personas.find(item => item.id === name);
        if (exact) return exact;
        const matches = source.personas.filter(item => item.name.toLowerCase() === name.toLowerCase());
        if (matches.length !== 1) {
            if (matches.length > 1 && !ambiguousIsMissing) conflict(`Persona '${name}' is ambiguous.`);
            return null;
        }
        return catalog.personas.find(item => item.id === matches[0].id) ?? null;
    };
    const read = async ({ name, intent }: PersonaInspectArgs) => {
        if (reads.size >= MAX_READ_BINDINGS) throw new ApiError(413, 'validation', 'Browser Persona read bindings exceeded their bounded budget. Inspect existing state or recreate the approved realm.');
        const { source, catalog } = currentCatalog();
        const creationOnly = intent === 'create';
        const target = creationOnly ? source.personas.find(item => item.name.toLowerCase() === name.toLowerCase()) ?? null : resolve(source, catalog, name);
        const selected = !creationOnly && (!name || name === 'current') && source.selectedId;
        const targetId = target?.id ?? (selected || null);
        let projected: Data | null = creationOnly ? target ? { avatar_id: target.id, name: target.name } : null
            : targetId ? sourcePersona(source, catalog, targetId) : null;
        let rawConnections: unknown;
        if (targetId && !creationOnly) {
            const settings = readSettings(host.session.directories);
            const descriptor = record(record(record(settings.power_user).persona_descriptions)[targetId]);
            if (Object.hasOwn(descriptor, 'connections')) rawConnections = structuredClone(descriptor.connections);
            const rawCatalog = listPersonas(host.session);
            if (rawCatalog.revision !== source.revision || rawCatalog.selectedId !== source.selectedId) conflict('Persona catalog changed while it was being inspected. Reload before continuing.');
        }
        let pinnedAvatarRevision: string | null = null;
        if (targetId && !creationOnly) {
            assertActive();
            pinnedAvatarRevision = target ? await avatarRevision(host.session, targetId) : personaAvatarRevision(host.session, targetId) ?? null;
            assertActive();
            const latest = currentCatalog();
            if (latest.source.revision !== source.revision || latest.source.selectedId !== source.selectedId
                || Boolean(target) !== latest.catalog.personas.some(item => item.id === targetId)) conflict('Persona catalog changed during inspection. Reload before continuing.');
        }
        projected = projected === null ? null : publicConfiguration(projected) as Data;
        const bytes = Buffer.byteLength(JSON.stringify(projected ?? null) ?? 'null') + Buffer.byteLength(JSON.stringify(rawConnections ?? null) ?? 'null');
        if (retainedReadBytes + bytes > MAX_RETAINED_READ_BYTES) throw new ApiError(413, 'validation', 'Browser Persona read snapshots exceeded their 32 MiB retained budget. Inspect existing state or recreate the approved realm.');
        assertActive();
        const readId = crypto.randomUUID();
        reads.set(readId, { name, revision: source.revision, selectedId: source.selectedId, targetId, creationOnly, scope, source: projected, rawConnections, avatarRevision: pinnedAvatarRevision, bytes });
        retainedReadBytes += bytes;
        return { readId, name, revision: source.revision, persona: projected };
    };
    const release = ({ readId }: { readId: string }) => {
        const binding = reads.get(readId);
        if (!binding) return { released: false };
        reads.delete(readId);
        retainedReadBytes -= binding.bytes;
        return { released: true };
    };


    const commit = async (args: PersonaCommitArgs) => {
        const binding = reads.get(args.readId);
        if (!binding || binding.scope !== scope || binding.name !== args.name || binding.revision !== args.expectedRevision) conflict('Persona commit does not match an unused read owned by this browser scope.');
        if (binding.creationOnly && args.mode !== 'create') conflict('A creation-only Persona read cannot authorize replacement.');
        reads.delete(args.readId);
        retainedReadBytes -= binding.bytes;
        assertActive();
        const { source, catalog } = currentCatalog();
        if (source.revision !== binding.revision || source.selectedId !== binding.selectedId) conflict('Persona catalog or selected Persona changed after inspection. Reload before saving.');
        if (args.mode === 'create' && (binding.targetId || args.name === 'current')) {
            return { value: false, requiresReview: false, render: { requested: args.render ?? 'debounced', performed: false, reason: 'approval-required' } };
        }
        const registered = binding.targetId ? catalog.personas.find(item => item.id === binding.targetId) : undefined;
        const replaceCurrent = !!binding.targetId && !registered;
        if (replaceCurrent && (binding.targetId !== binding.selectedId || (binding.name && binding.name !== 'current'))) conflict('Persona target changed after inspection. Reload before saving.');
        if (replaceCurrent && args.mode === 'upsert') throw new ApiError(404, 'not_found', 'Upsert requires a registered replacement ID. Use replacePersona to bind the current avatar.');
        if (binding.targetId) {
            const revision = replaceCurrent ? personaAvatarRevision(host.session, binding.targetId) ?? null : await avatarRevision(host.session, binding.targetId);
            if (revision !== binding.avatarRevision) conflict('Persona avatar changed after inspection. Reload before saving.');
        }
        assertActive();
        const latest = currentCatalog();
        if (latest.source.revision !== binding.revision || latest.source.selectedId !== binding.selectedId) conflict('Persona catalog or selected Persona changed after inspection. Reload before saving.');

        const current = registered ?? (replaceCurrent ? { name: binding.selectedId } : null);
        const input: Data = { ...args.persona };
        if (Object.hasOwn(input, 'connections') && binding.targetId) {
            const unchangedProjection = canonical(input.connections) === canonical(binding.source?.connections);
            if (unchangedProjection && hasCredentialValues(binding.rawConnections)) delete input.connections;
            else if (hasCredentialValues(binding.rawConnections)) throw new ApiError(422, 'unsupported', 'Credential-bearing Persona connections cannot be edited through the browser bridge. Preserve their public projection unchanged.');
        }
        if (!binding.targetId && Object.hasOwn(input, 'connections')) input.connections = withoutRedactedCredentials(input.connections);
        if (Object.hasOwn(input, 'connections') && hasCredentialValues(input.connections)) throw new ApiError(422, 'unsupported', 'Persona connection credentials must remain outside the browser bridge.');
        if (args.mode === 'replace' && !current) throw new ApiError(404, 'not_found', `Persona '${args.name}' does not exist or is ambiguous.`);
        if (!current && args.name === 'current') {
            return { value: false, requiresReview: false, render: { requested: args.render ?? 'debounced', performed: false, reason: 'approval-required' } };
        }
        if (!current && catalog.personas.some(item => item.name.toLowerCase() === args.name.toLowerCase())) {
            return { value: false, requiresReview: false, render: { requested: args.render ?? 'debounced', performed: false, reason: 'approval-required' } };
        }

        delete input.name;
        delete input.avatar_id;
        if (args.avatarBytes) input.avatar = new Blob([args.avatarBytes], { type: 'image/png' });
        const savedName = current ? (typeof args.persona.name === 'string' ? args.persona.name : current.name) : args.name;
        let id = binding.targetId;
        if (!id) {
            id = args.persona.avatar_id === undefined
                ? `${Date.now()}-${savedName.replace(/[^a-zA-Z0-9]/g, '') || 'persona'}.png`
                : args.persona.avatar_id as string;
            requireSafeId(id, 'Persona avatar_id');
            if (!id.endsWith('.png')) invalid('New Persona identifiers must end in .png.');
            if (catalog.personas.some(item => item.id === id)) return { value: false, requiresReview: false, render: { requested: args.render ?? 'debounced', performed: false, reason: 'approval-required' } };
        }

        assertActive();
        let revision: string;
        try {
            const prepared: PreparedPersonaSave = await prepareTavernHelperPersonaSave(host.session, id, savedName, input, binding.revision, assertActive, replaceCurrent);
            assertActive();
            await host.beforeCommit();
            assertActive();
            const finalCatalog = currentCatalog();
            if (finalCatalog.source.revision !== binding.revision || finalCatalog.source.selectedId !== binding.selectedId) conflict('Persona catalog or selection changed before publication. Reload before saving.');
            revision = prepared();
            requiresReview = true;
            clearReads();
        } catch (error) {
            if (requiresReview) clearReads();
            throw error;
        }
        return {
            value: args.mode === 'replace' ? null : !current,
            requiresReview: true,
            ...(args.render === 'none' ? {} : { review: { revision, avatarId: id } }),
            render: { requested: args.render ?? 'debounced', performed: false, reason: 'approval-required' },
        };
    };

    const remove = async ({ name }: { name: string }) => {
        const { source, catalog } = currentCatalog();
        const target = resolve(source, catalog, name, true)
            ?? ((!name || name === 'current') && source.selectedId ? { id: source.selectedId } : null);
        const render = { requested: 'immediate', performed: false, reason: 'approval-required' };
        if (!target) return { value: false, requiresReview: false, render };
        const avatar = personaAvatarRevision(host.session, target.id);
        await host.beforeCommit();
        assertActive();
        const latest = currentCatalog();
        if (latest.source.revision !== source.revision || latest.source.selectedId !== source.selectedId) conflict('Persona catalog or selection changed before deletion. Reload before continuing.');
        if (avatar !== personaAvatarRevision(host.session, target.id)) conflict('Persona avatar changed before deletion. Reload before continuing.');
        // Browser listeners cannot run against changed executable context; the receipt retires their realm.
        const revision = await deleteNativeHelperPersona({ session: () => host.session, selection: () => host.selectionNow(), assertActive }, target.id, source.revision);
        requiresReview = true;
        clearReads();
        return { value: true, requiresReview: true, render, review: { revision } };
    };

    const unlink = async ({ expectedRevision, personaId }: { expectedRevision: string; personaId: string | null }) => {
        await host.beforeCommit();
        const revision = unlinkPersonaConnections(host.session, host.selectionNow(), expectedRevision, personaId, assertActive);
        if (revision !== expectedRevision) clearReads();
        return { revision };
    };

    const saveView = async (change: Parameters<typeof updatePersonaView>[1]) => {
        await host.beforeCommit();
        assertActive();
        return updatePersonaView(host.session, change, assertActive);
    };

    const render = async (expectedRevision: string) => {
        await host.beforeCommit();
        assertActive();
        if (sourceCatalog().revision !== expectedRevision) conflict('Persona catalog changed before rendering.');
        const avatars = readPersonaAvatarNames(host.session);
        const result = initializePersonaList(host.session, expectedRevision, avatars, assertActive);
        if (result.revision !== expectedRevision) clearReads();
        return { ...result, avatars };
    };

    const observation = (receipt: BrowserExecutionOperationReceipt, fresh: boolean) => ({
        ...receipt,
        result: receipt.result === undefined ? undefined : { ...receipt.result as Data, fresh },
    });
    const rejectedBeforeAdmission = (error: unknown): BrowserExecutionOperationReceipt => {
        const failure = error instanceof ApiError ? { code: error.code, message: error.message } : { code: 'validation', message: 'Invalid browser Persona operation.' };
        return { dispatchAuthorized: false, status: 'done', error: failure };
    };

    return {
        async dispatch(operation: string, args: Data, requestId: string) {
            if (!Object.hasOwn(BROWSER_PERSONA_OPERATIONS, operation)) throw new ApiError(422, 'unsupported', 'Unsupported browser Persona operation.');
            let parsed: Parameters<typeof updatePersonaView>[1] | PersonaInspectArgs | PersonaCommitArgs | { readId: string } | { expectedRevision: string; personaId?: string | null };
            try {
                if (operation === 'personas.view') {
                    const change = personaViewChange.safeParse(args);
                    if (!change.success) invalid('Expected the Persona and view revisions and one display preference.');
                    parsed = change.data;
                } else if (operation === 'personas.render' || operation === 'personas.unlink') {
                    const { expectedRevision, personaId } = args;
                    if (typeof expectedRevision !== 'string' || !/^[a-f0-9]{64}$/.test(expectedRevision)) invalid('Expected the inspected Persona revision.');
                    if (operation === 'personas.unlink') {
                        if (Object.keys(args).length !== 2 || !Object.hasOwn(args, 'personaId')) invalid('Provide a connected personaId or explicit null for all connections to the current target.');
                        parsed = { expectedRevision, personaId: personaId === null ? null : requireSafeId(personaId, 'personaId') };
                    } else {
                        if (Object.keys(args).length !== 1) invalid('Expected only the inspected Persona revision.');
                        parsed = { expectedRevision };
                    }
                } else parsed = operation === 'personas.commit' ? validateCommit(args) : operation === 'personas.release' ? validateRelease(args) : validateInspect(args, operation === 'personas.inspect');
            }
            catch (error) { return rejectedBeforeAdmission(error); }
            assertOwnerScope();
            const admitted = admitBrowserExecutionOperation(host.session, identity, { requestId, operation, args });
            if (!admitted.dispatchAuthorized) return observation(admitted, false);
            let result: unknown;
            try {
                assertActive();
                result = operation === 'personas.render' ? await render((parsed as { expectedRevision: string }).expectedRevision)
                    : operation === 'personas.view' ? await saveView(parsed as Parameters<typeof updatePersonaView>[1])
                    : operation === 'personas.unlink' ? await unlink(parsed as { expectedRevision: string; personaId: string | null })
                    : operation === 'personas.inspect' ? await read(parsed as PersonaInspectArgs)
                    : operation === 'personas.release' ? release(parsed as { readId: string })
                        : operation === 'personas.delete' ? await remove(parsed as { name: string }) : await commit(parsed as PersonaCommitArgs);
                assertBrowserExecutionOwner(host.session, identity, 'data');
            } catch (error) {
                const failure = error instanceof ApiError ? { code: error.code, message: error.message } : { code: 'unknown', message: 'Persona operation failed or its outcome is uncertain. Inspect state; do not replay it.' };
                return observation(finishBrowserExecutionOperation(host.session, identity, { requestId, error: failure }), false);
            }
            return observation(finishBrowserExecutionOperation(host.session, identity, { requestId, result }), true);
        },
    };
}
