import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import mime from 'mime-types';
import { ApiError, requireSafeId } from './contract.js';
import { readSettings, resolveChatPath, writeChat, writeSettings } from './session.js';
import { serverDirectory } from '../server-directory.js';
import { getWorldBook } from './world-info-management.js';
import { readTranscriptSnapshot } from './chat-snapshot.js';
import { assertCharacterIdle, assertChatIdle } from './generation-store.js';
import { SETTINGS_FILE } from '../constants.js';
import { read as readCard } from '../character-card-parser.js';
import { z } from 'zod';
import { readGroupConversation } from './group-management.js';
import { refreshPersonaGreeting } from './persona-greeting.js';
import { event_types } from './extension-runtime/events.js';
import { publicConfiguration } from './redaction.js';
import { reloadSourceGroupConversation, type Options as SourceGroupReloadOptions, type Reload as SourceGroupReload } from './source-group-reload.js';

type SourcePersonaEmit = NonNullable<SourceGroupReloadOptions['emit']>;

type Session = import('./session.js').HeadlessSession;
type PersonaSelection = { characterId?: unknown; groupId?: unknown; chatId?: unknown };
type PersonaChatContext = { characterId: unknown; chatId: unknown; expectedRevision: unknown } | { groupId: unknown; chatId: unknown; expectedRevision: unknown };

function chatLockTarget(session: Session, characterId: unknown, chatId: unknown, groupId?: unknown) {
    const group = groupId === undefined ? undefined : requireSafeId(groupId, 'groupId');
    const character = group ? '' : requireSafeId(characterId, 'characterId'), chat = requireSafeId(chatId, 'chatId');
    const selection: ContextSelection = { kind: group ? 'group' : 'character', id: group ?? character, chatId: chat };
    const normalizedGroup = contextGroup(session, selection);
    const groupTarget = group ? contextTarget(session, selection, normalizedGroup) : undefined;
    const file = groupTarget?.file ?? resolveChatPath(session, character, chat);
    const snapshot = groupTarget?.snapshot ?? readTranscriptSnapshot(session.directories.chats, file, true, true);
    const storedId = snapshot.chatMetadata.persona;
    let personaId = '';
    if (storedId !== undefined && storedId !== null && storedId !== '') {
        try { personaId = requireSafeId(storedId, 'personaId'); }
        catch { throw new ApiError(422, 'storage', 'The stored chat Persona lock is invalid.'); }
    }
    const stamp = (chatRevision = snapshot.revision) => crypto.createHash('sha256').update(JSON.stringify([
        session.handle, session.directories.root, character, chat, chatRevision,
        ...(group ? [group, normalizedGroup!.revision] : []),
    ])).digest('hex');
    return { file, snapshot, selection, stamp, document: { characterId: character, ...(group ? { groupId: group } : {}), chatId: chat, revision: stamp(), personaId } };
}

export function readPersonaChatLock(session: Session, characterId: unknown, chatId: unknown, groupId?: unknown) {
    return chatLockTarget(session, characterId, chatId, groupId).document;
}

function assertPersonaChatIdle(session: Session, selection: ContextSelection) {
    assertCharacterIdle(session.handle, selection.id, session.directories, selection.kind);
    assertChatIdle(session.handle, selection.id, selection.chatId, session.directories, selection.kind);
}

function expectChatLockRevision(target: ReturnType<typeof chatLockTarget>, expectedRevision: unknown) {
    if (typeof expectedRevision !== 'string' || target.document.revision !== expectedRevision) {
        throw new ApiError(409, 'conflict', 'The chat changed since inspection. Reload before clearing its Persona lock.');
    }
}

/** Clear only the legacy lock field; never select a Persona or rewrite message data. */
export function clearPersonaChatLock(session: Session, characterId: unknown, chatId: unknown, expectedRevision: unknown) {
    const target = chatLockTarget(session, characterId, chatId);
    expectChatLockRevision(target, expectedRevision);
    if (!Object.hasOwn(target.snapshot.chatMetadata, 'persona')) return target.document;
    const { characterId: character, chatId: chat } = target.document;
    assertChatIdle(session.handle, character, chat, session.directories);
    const current = chatLockTarget(session, character, chat);
    expectChatLockRevision(current, target.document.revision);
    const header = 'header' in current.snapshot ? current.snapshot.header : null;
    if (!header || typeof header !== 'object' || Array.isArray(header)) throw new ApiError(422, 'storage', 'The chat metadata header is invalid.');
    const metadata = { ...current.snapshot.chatMetadata };
    delete metadata.persona;
    writeChat(current.file, [{ ...header, chat_metadata: metadata }, ...current.snapshot.messages]);
    return readPersonaChatLock(session, character, chat);
}

function deleteChatContext(session: Session, context: PersonaChatContext) {
    if (!context || typeof context !== 'object' || Array.isArray(context)) throw new ApiError(400, 'validation', 'Persona deletion requires an inspected chat context.');
    const kind = Object.hasOwn(context, 'groupId') ? 'groupId' : 'characterId';
    const keys = [kind, 'chatId', 'expectedRevision'];
    if (Object.keys(context).length !== keys.length || Object.keys(context).some(key => !keys.includes(key))) {
        throw new ApiError(400, 'validation', 'Persona deletion chat context requires characterId or groupId, chatId and expectedRevision.');
    }
    const target = chatLockTarget(session, 'characterId' in context ? context.characterId : undefined, context.chatId, 'groupId' in context ? context.groupId : undefined);
    expectChatLockRevision(target, context.expectedRevision);
    return target;
}

/**
 * Derives a revision only from persona-owned state, not provider settings.
 * @param {Record<string, any>} settings Settings
 * @returns {string} Revision
 */
function revision(settings: Record<string, any>) {
    const p = settings.power_user ?? {};
    return crypto.createHash('sha256').update(JSON.stringify({
        names: p.personas ?? {}, descriptions: p.persona_descriptions ?? {},
        avatar: settings.user_avatar ?? '', username: settings.username,
        description: p.persona_description, position: p.persona_description_position,
        depth: p.persona_description_depth, role: p.persona_description_role,
        lorebook: p.persona_description_lorebook, defaultPersona: p.default_persona,
        autoLock: p.persona_auto_lock, allowMultiConnections: p.persona_allow_multi_connections,
    })).digest('hex');
}

/**
 * Lists standard SillyTavern persona settings without returning unrelated settings.
 * @param {import('./session.js').HeadlessSession} session Session
 * @returns {Record<string, any>} Persona catalog
 */
export function listPersonas(session: import('./session.js').HeadlessSession) {
    return catalog(readSettings(session.directories));
}

/** Source browser reads keep standard descriptor fields without native UI coercion. */
export function readPersonaSourceSnapshot(session: Session) {
    const settings = readSettings(session.directories), p = settings.power_user ?? {};
    const names = p.personas ?? {}, descriptions = p.persona_descriptions ?? {};
    if (typeof names !== 'object' || Array.isArray(names) || typeof descriptions !== 'object' || Array.isArray(descriptions) || Object.keys(names).length > 128 || Object.keys(descriptions).length > 128) throw new ApiError(422, 'storage', 'Invalid source Persona settings.');
    const personas = Object.entries(names).map(([id, name]) => ({ id, name: String(name) }));
    const fields = ['description', 'title', 'position', 'depth', 'role', 'lorebook', 'connections'];
    const descriptors = Object.fromEntries(Object.keys(descriptions).map(id => {
        const descriptor = descriptions[id];
        if (!descriptor || typeof descriptor !== 'object' || Array.isArray(descriptor)) throw new ApiError(422, 'storage', 'Invalid source Persona descriptor.');
        return [id, Object.fromEntries(fields.filter(key => Object.hasOwn(descriptor, key)).map(key => [key, descriptor[key]]))];
    }));
    return {
        revision: revision(settings), selectedId: String(settings.user_avatar ?? ''), username: String(settings.username || 'User'), personas,
        powerUser: publicConfiguration({
            personas: names, persona_descriptions: descriptors,
            default_persona: p.default_persona ?? null,
            persona_show_notifications: p.persona_show_notifications ?? true, persona_auto_lock: p.persona_auto_lock ?? false,
            persona_allow_multi_connections: p.persona_allow_multi_connections ?? false,
            persona_description: p.persona_description ?? '', persona_description_position: p.persona_description_position ?? 0,
            persona_description_depth: p.persona_description_depth ?? 2, persona_description_role: p.persona_description_role ?? 0,
            persona_description_lorebook: p.persona_description_lorebook ?? '',
        }),
    };
}

/**
 * @param {Record<string, any>} settings Settings
 * @returns {Record<string, any>} Catalog
 */
function catalog(settings: Record<string, any>) {
    const p = settings.power_user ?? {};
    const selectedId = String(settings.user_avatar ?? '');
    return {
        revision: revision(settings), selectedId, defaultId: typeof p.default_persona === 'string' ? p.default_persona : '', username: String(settings.username || 'User'),
        personas: Object.entries(p.personas ?? {}).map(([id, name]) => {
            const d = p.persona_descriptions?.[id] ?? {};
            return { id, name: String(name), description: String(d.description ?? ''), title: String(d.title ?? ''),
                position: Number(d.position ?? 0) === 1 ? 0 : Number(d.position ?? 0), depth: Number(d.depth ?? 2), role: Number(d.role ?? 0), lorebook: String(d.lorebook ?? ''),
                connections: structuredClone(Array.isArray(d.connections) ? d.connections : []) };
        }),
    };
}

/**
 * Reads current settings and rejects stale persona writes, preserving other settings.
 * @param {import('./session.js').HeadlessSession} session Session
 * @param {string} expectedRevision Revision
 * @returns {Record<string, any>} Settings
 */
function editable(session: import('./session.js').HeadlessSession, expectedRevision: string) {
    const settings = readSettings(session.directories);
    if (!expectedRevision || revision(settings) !== expectedRevision) throw new ApiError(409, 'conflict', 'Personas changed. Reload before saving.');
    settings.power_user ??= {};
    settings.power_user.personas = { ...settings.power_user.personas };
    settings.power_user.persona_descriptions = { ...settings.power_user.persona_descriptions };
    return settings;
}

function assertPersonaCatalogSize(p: Record<string, any>) {
    if (Object.keys(p.personas).length > 128 || Object.keys(p.persona_descriptions).length > 128
        || Buffer.byteLength(JSON.stringify(p.persona_descriptions)) > 4 * 1024 * 1024) throw new ApiError(413, 'validation', 'Persona catalog exceeds its size limit.');
}

const personaPageSizes = [5, 10, 25, 50, 100, 250, 500, 1000];
const viewRevisions = { expectedRevision: z.string().regex(/^[a-f0-9]{64}$/), viewRevision: z.string().regex(/^[a-f0-9]{64}$/) };
export const personaViewChange = z.union([
    z.object({ ...viewRevisions, sort: z.enum(['asc', 'desc']) }).strict(),
    z.object({ ...viewRevisions, perPage: z.number().refine(size => personaPageSizes.includes(size)) }).strict(),
    z.object({ ...viewRevisions, grid: z.boolean() }).strict(),
]);

// Layout changes must not invalidate an inspected identity, avatar, or chat lock.
function personaView(settings: Record<string, any>) {
    const order = settings.power_user?.persona_sort_order, size = settings.accountStorage?.Personas_PerPage, grid = settings.accountStorage?.Personas_GridView;
    const viewRevision = crypto.createHash('sha256').update(JSON.stringify({ order, size, grid })).digest('hex');
    return { viewRevision, sort: order === 'desc' ? 'desc' : 'asc', grid: grid === 'true',
        perPage: personaPageSizes.includes(Number(size)) ? Number(size) : 5 };
}

export function updatePersonaView(session: Session, change: z.infer<typeof personaViewChange>, assertActive: () => void) {
    const settings = readSettings(session.directories);
    if (revision(settings) !== change.expectedRevision || personaView(settings).viewRevision !== change.viewRevision) {
        throw new ApiError(409, 'conflict', 'Persona list or display preferences changed. Reload the list before saving.');
    }
    if ('sort' in change) {
        settings.power_user ??= {};
        settings.power_user.persona_sort_order = change.sort;
    } else {
        settings.accountStorage ??= {};
        if (typeof settings.accountStorage !== 'object' || Array.isArray(settings.accountStorage)) throw new ApiError(422, 'storage', 'Invalid account storage.');
        if ('grid' in change) settings.accountStorage.Personas_GridView = String(change.grid);
        else settings.accountStorage.Personas_PerPage = String(change.perPage);
    }
    const result = personaView(settings);
    if (result.viewRevision !== change.viewRevision) {
        assertActive();
        writeSettings(session.directories, settings);
    }
    return result;
}

/** Source addMissingPersonas uses silent initPersona, not a selection or a lock. */
export function initializePersonaList(session: Session, expectedRevision: string, avatars: string[], assertActive: () => void) {
    const settings = editable(session, expectedRevision), p = settings.power_user;
    let changed = false;
    for (const id of avatars) {
        if (requireSafeId(id, 'avatar id') !== id.trim()) throw new ApiError(400, 'validation', 'Invalid Persona avatar id.');
        if (p.personas[id]) continue;
        p.personas[id] = '[Unnamed Persona]';
        p.persona_descriptions[id] = { ...p.persona_descriptions[id], description: '', position: 0, depth: 2, role: 0, lorebook: '', title: '' };
        changed = true;
    }
    if (changed) {
        assertPersonaCatalogSize(p);
        assertActive();
        writeSettings(session.directories, settings);
    }
    return { revision: changed ? revision(settings) : expectedRevision, ...personaView(settings) };
}

/**
 * Activates a persona using the same settings fields as the browser client.
 * @param {Record<string, any>} settings Settings
 * @param {string} id ID
 * @returns {void}
 */
function activate(settings: Record<string, any>, id: string) {
    const p = settings.power_user;
    if (!Object.hasOwn(p.personas, id)) throw new ApiError(404, 'not_found', 'Persona not found.');
    const d = p.persona_descriptions[id] ??= {
        description: '', position: 0, depth: 2, role: 0, lorebook: '', connections: [], title: '',
    };
    assertPersonaCatalogSize(p);
    const position = Number(d.position ?? 0) === 1 ? 0 : Number(d.position ?? 0);
    if (![0, 2, 3, 4, 9].includes(position)) throw new ApiError(422, 'unsupported', 'This persona uses an unknown placement.');
    settings.user_avatar = id;
    settings.username = p.personas[id];
    p.persona_description = String(d.description ?? '');
    p.persona_description_position = position;
    p.persona_description_depth = Number(d.depth ?? 2);
    p.persona_description_role = Number(d.role ?? 0);
    p.persona_description_lorebook = String(d.lorebook ?? '');
}

/** Prepare a current-Persona lorebook-only edit before the caller creates its book. */
export function preparePersonaWorldbookBinding(session: Session, personaId: string, expectedRevision: string, lorebook: string) {
    const id = requireSafeId(personaId, 'personaId');
    requireSafeId(lorebook, 'World Info name');
    const prepare = () => {
        const settings = editable(session, expectedRevision);
        const p = settings.power_user;
        if (settings.user_avatar !== id || !Object.hasOwn(p.personas, id)) throw new ApiError(409, 'conflict', 'The current Persona changed before its World Info binding.');
        const descriptor = p.persona_descriptions[id] ?? {};
        if (typeof descriptor !== 'object' || Array.isArray(descriptor)) throw new ApiError(422, 'storage', 'The current Persona descriptor is invalid.');
        p.persona_descriptions[id] = { ...descriptor, lorebook };
        assertPersonaCatalogSize(p);
        p.persona_description_lorebook = lorebook;
        return settings;
    };
    prepare();
    return () => {
        getWorldBook(session, lorebook);
        const settings = prepare();
        writeSettings(session.directories, settings);
        return catalog(settings);
    };
}

/**
 * Saves name/description/placement without dropping unknown descriptor properties.
 * @param {import('./session.js').HeadlessSession} session Session
 * @param {string} personaId Persona avatar filename
 * @param {Record<string, any>} input Input including expectedRevision
 * @param {boolean | 'replace-current'} sourceCompatibility Source names and placement; only replace-current inherits an unregistered descriptor.
 * @param {() => boolean} [publishAvatar] Optional prepared source image write, invoked only after metadata validation; reports whether image bytes changed.
 * @returns {Record<string, any>} Updated catalog
 */
export function savePersona(session: Session, personaId: string, input: Record<string, any>, sourceCompatibility: boolean | 'replace-current' = false, publishAvatar?: () => boolean) {
    const id = requireSafeId(personaId, 'personaId');
    const settings = editable(session, input.expectedRevision);
    const p = settings.power_user;
    if (!Object.hasOwn(p.personas, id) && !id.endsWith('.png')) throw new ApiError(400, 'validation', 'New persona identifiers must end in .png.');
    if (typeof input.name !== 'string' || !input.name.trim() || input.name.length > 200) throw new ApiError(400, 'validation', 'Persona name must contain 1–200 characters.');
    if (typeof input.description !== 'string' || input.description.length > 65536) throw new ApiError(400, 'validation', 'Persona description must contain at most 65536 characters.');
    if (input.title !== undefined && (typeof input.title !== 'string' || input.title.length > 200)) throw new ApiError(400, 'validation', 'Persona title is too long.');
    if (input.isDefault !== undefined && typeof input.isDefault !== 'boolean') throw new ApiError(400, 'validation', 'Persona isDefault must be a boolean.');
    if (input.connections !== undefined) {
        const valid = Array.isArray(input.connections) && input.connections.length <= 512 && input.connections.every(connection =>
            connection && typeof connection === 'object' && !Array.isArray(connection)
            && ['character', 'group'].includes(connection.type)
            && typeof connection.id === 'string' && connection.id.trim().length > 0 && connection.id.length <= 1024
            && !/[\u0000-\u001f\u007f]/.test(connection.id));
        if (!valid) throw new ApiError(400, 'validation', 'Persona connections must contain at most 512 character/group records with non-empty IDs of at most 1024 characters and no control characters.');
    }
    const registered = Object.hasOwn(p.personas, id);
    if (sourceCompatibility === 'replace-current' && settings.user_avatar !== id) throw new ApiError(409, 'conflict', 'The selected Persona changed before replacement.');
    const previous = registered || sourceCompatibility === 'replace-current' ? p.persona_descriptions[id] ?? {} : {};
    if (input.lorebook !== undefined) {
        if (typeof input.lorebook !== 'string') throw new ApiError(400, 'validation', 'Persona lorebook must be a string; empty clears its binding.');
        if (input.lorebook && (!registered || input.lorebook !== previous.lorebook)) getWorldBook(session, input.lorebook);
    }
    const requestedPosition = input.position ?? previous.position ?? 0;
    const position = requestedPosition === 1 ? 0 : requestedPosition;
    const depth = input.depth ?? previous.depth ?? 2;
    const role = input.role ?? previous.role ?? 0;
    if (![0, 2, 3, 4, 9].includes(position) || !Number.isInteger(depth) || depth < 0 || depth > 10000 || ![0, 1, 2].includes(role)) throw new ApiError(422, 'unsupported', 'Persona placement, role or depth is invalid.');
    p.personas[id] = sourceCompatibility ? input.name : input.name.trim();
    p.persona_descriptions[id] = { ...previous, description: input.description, title: input.title ?? previous.title ?? '', position: sourceCompatibility ? requestedPosition : position, depth, role,
        ...(input.lorebook === undefined ? {} : { lorebook: input.lorebook }),
        ...(input.connections === undefined ? {} : { connections: input.connections }) };
    assertPersonaCatalogSize(p);
    if (input.isDefault === true) p.default_persona = id;
    else if (input.isDefault === false && p.default_persona === id) p.default_persona = null;
    if (input.select === true || settings.user_avatar === id) activate(settings, id);
    const avatar = path.join(session.directories.avatars, id);
    const createAvatar = !publishAvatar && !fs.existsSync(avatar);
    if (createAvatar) {
        fs.mkdirSync(session.directories.avatars, { recursive: true });
        const packaged = path.join(serverDirectory, 'default/content/companion-user.png');
        const source = fs.existsSync(packaged) ? packaged : path.join(serverDirectory, 'compat-source/upstream/img/user-default.png');
        fs.copyFileSync(source, avatar, fs.constants.COPYFILE_EXCL);
    }
    const avatarChanged = publishAvatar?.() ?? false;
    try { writeSettings(session.directories, settings); } catch (error) {
        if (avatarChanged) throw new ApiError(409, 'unknown', 'Persona avatar was committed, but its metadata save could not be confirmed. Inspect Personas and the avatar before taking another action. Do not automatically retry.');
        if (createAvatar) fs.unlinkSync(avatar);
        throw error;
    }
    return catalog(settings);
}

/**
 * @param {import('./session.js').HeadlessSession} session Session
 * @param {string} personaId ID
 * @param {string} expectedRevision Revision
 * @returns {Record<string, any>} Catalog
 */
export function selectPersona(session: import('./session.js').HeadlessSession, personaId: string, expectedRevision: string) {
    const id = requireSafeId(personaId, 'personaId');
    const settings = editable(session, expectedRevision);
    activate(settings, id);
    writeSettings(session.directories, settings);
    return catalog(settings);
}

/**
 * Removing a persona never removes messages; its historical name/text stays in JSONL.
 * @param {import('./session.js').HeadlessSession} session Session
 * @param {string} personaId ID
 * @param {string} expectedRevision Revision
 * @param {PersonaChatContext} [chatContext] Explicit inspected character/group-chat context; no other chats are scanned.
 * @param {boolean} [autoLockSuccessor] Apply source auto-lock only in the explicitly selected chat.
 * @param {boolean | 'delete-current'} [sourceCompatibility] Require and remove the source avatar before metadata; delete-current also allows an unregistered selected image.
 * @param {boolean} [deferSelection] Leave successor selection to the source after PERSONA_DELETED.
 * @returns {Record<string, any>} Catalog
 */
export function deletePersona(session: Session, personaId: string, expectedRevision: string, chatContext?: PersonaChatContext, autoLockSuccessor = false, sourceCompatibility: boolean | 'delete-current' = false, deferSelection = false) {
    const id = requireSafeId(personaId, 'personaId');
    const target = chatContext === undefined ? undefined : deleteChatContext(session, chatContext);
    const settings = editable(session, expectedRevision);
    const p = settings.power_user;
    if (!Object.hasOwn(p.personas, id) && !(sourceCompatibility === 'delete-current' && settings.user_avatar === id)) throw new ApiError(404, 'not_found', 'Persona not found.');
    if (sourceCompatibility) {
        const avatar = fs.lstatSync(path.join(session.directories.avatars, id), { throwIfNoEntry: false });
        if (!avatar || avatar.isSymbolicLink() || !avatar.isFile()) throw new ApiError(404, 'not_found', 'Persona avatar was not found.');
    }
    const wasSelected = settings.user_avatar === id;
    delete p.personas[id];
    delete p.persona_descriptions[id];
    if (p.default_persona === id) p.default_persona = null;
    if (wasSelected && !deferSelection) {
        const nextId = Object.keys(p.personas)[0];
        if (nextId !== undefined) {
            activate(settings, requireSafeId(nextId, 'personaId'));
        } else if (!sourceCompatibility) {
            settings.user_avatar = '';
            settings.username = 'User';
            p.persona_description = '';
            p.persona_description_lorebook = '';
            p.persona_description_position = 0;
            p.persona_description_depth = 2;
            p.persona_description_role = 0;
        }
    }
    const nextLockId = autoLockSuccessor && wasSelected && p.persona_auto_lock && settings.user_avatar && settings.user_avatar !== id ? settings.user_avatar : undefined;
    let chatRows: Record<string, any>[] | undefined;
    let plannedChatRevision = target?.snapshot.revision;
    if (target) {
        const current = chatLockTarget(session, target.document.characterId, target.document.chatId, target.document.groupId);
        expectChatLockRevision(current, target.document.revision);
        // Identity/settings changes also affect a running group turn, even when
        // this particular deletion does not change its lock. Shared chats fence by file.
        if (target.selection.kind === 'group') assertPersonaChatIdle(session, target.selection);
        if (nextLockId ? current.document.personaId !== nextLockId : current.document.personaId === id) {
            assertPersonaChatIdle(session, target.selection);
            const header = 'header' in current.snapshot && contextObject(current.snapshot.header) ? current.snapshot.header : {};
            const metadata = { ...current.snapshot.chatMetadata };
            if (nextLockId) metadata.persona = nextLockId;
            else delete metadata.persona;
            chatRows = [{ ...header, chat_metadata: metadata }, ...current.snapshot.messages];
            let bytes = -1, first = true;
            const digest = crypto.createHash('sha256');
            for (const row of chatRows) {
                const encoded = JSON.stringify(row);
                bytes += Buffer.byteLength(encoded) + 1;
                if (bytes > 8 * 1024 * 1024) throw new ApiError(413, 'validation', 'The planned Persona chat lock exceeds the 8 MiB transcript limit. Nothing was applied.');
                if (!first) digest.update('\n');
                digest.update(encoded); first = false;
            }
            plannedChatRevision = digest.digest('hex');
        }
    }
    const avatar = path.join(session.directories.avatars, id);
    // Source deletes the avatar before touching Persona data. A failed unlink
    // must not publish metadata or switch the current identity.
    if (sourceCompatibility) fs.unlinkSync(avatar);
    else writeSettings(session.directories, settings);
    try {
        if (sourceCompatibility) writeSettings(session.directories, settings);
        else if (fs.existsSync(avatar) && !fs.lstatSync(avatar).isSymbolicLink()) fs.unlinkSync(avatar);
        if (target && chatRows) {
            const { characterId, chatId, groupId, revision } = target.document;
            expectChatLockRevision(chatLockTarget(session, characterId, chatId, groupId), revision);
            assertPersonaChatIdle(session, target.selection);
            writeChat(target.file, chatRows);
        }
        if (target?.selection.kind === 'group') {
            expectChatLockRevision(chatLockTarget(session, target.document.characterId, target.document.chatId, target.document.groupId), target.stamp(plannedChatRevision));
            assertPersonaChatIdle(session, target.selection);
        }
    } catch {
        throw new ApiError(409, 'unknown', 'Persona deletion was partially applied. Inspect the catalog, avatar and selected chat before retrying.', {
            details: { personaId: id, ...(target ? { ...(target.document.groupId ? { groupId: target.document.groupId } : { characterId: target.document.characterId }), chatId: target.document.chatId } : {}) },
        });
    }
    return catalog(settings);
}

type ContextSelection = { kind: 'character' | 'group'; id: string; chatId: string };
type ContextReason = 'chat' | 'connection' | 'default' | 'current' | 'choice' | 'none';
const contextObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const contextStatKeys = ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'] as const;
const contextDescriptorSchema = z.object({
    description: z.string().max(65536).optional(), title: z.string().max(200).optional(), lorebook: z.string().optional(),
    position: z.union([z.literal(0), z.literal(1), z.literal(2), z.literal(3), z.literal(4), z.literal(9)]).optional(),
    depth: z.number().int().min(0).max(10000).optional(), role: z.union([z.literal(0), z.literal(1), z.literal(2)]).optional(),
    connections: z.array(z.object({ type: z.enum(['character', 'group']),
        id: z.string().max(1024).refine(value => !!value.trim() && !/[\u0000-\u001f\u007f]/.test(value)),
    }).passthrough()).max(512).optional(),
}).passthrough();
const contextSettingsSchema = z.object({
    user_avatar: z.string().optional(), username: z.string().optional(),
    power_user: z.object({
        personas: z.record(z.string(), z.string().max(200).refine(value => !!value.trim())),
        persona_descriptions: z.record(z.string(), contextDescriptorSchema),
        default_persona: z.string().nullable().optional(), persona_auto_lock: z.boolean().optional(), persona_allow_multi_connections: z.boolean().optional(),
    }).passthrough(),
}).passthrough();
// Validate without replacing the original objects: their key order participates
// in the existing Persona revision and opaque/provider fields must remain exact.
function validContextSettings(value: unknown): value is z.infer<typeof contextSettingsSchema> {
    return contextSettingsSchema.safeParse(value).success;
}
const contextHash = (value: unknown) => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
function contextStorage(message = 'Persona context storage is invalid or unsafe.'): never { throw new ApiError(422, 'storage', message); }
function contextId(value: unknown) {
    try { return requireSafeId(value, 'stored Persona context identifier'); }
    catch { return contextStorage(); }
}
function contextSelection(input: unknown, apply = false): ContextSelection {
    const keys = apply ? ['selection', 'expectedRevision', 'personaId'] : ['selection'];
    if (!contextObject(input) || Object.keys(input).some(key => !keys.includes(key)) || !contextObject(input.selection)
        || Object.keys(input.selection).length !== 3 || Object.keys(input.selection).some(key => !['kind', 'id', 'chatId'].includes(key))
        || (input.selection.kind !== 'character' && input.selection.kind !== 'group')) throw new ApiError(400, 'validation', 'A Persona context selection requires exactly kind, id and chatId.');
    return { kind: input.selection.kind, id: requireSafeId(input.selection.id, 'selection.id'), chatId: requireSafeId(input.selection.chatId, 'selection.chatId') };
}
function contextScope(session: Session, selection: ContextSelection | string | undefined) {
    return contextHash([session.handle, session.directories.root, session.directories.characters, session.directories.chats,
        session.directories.groups, session.directories.groupChats, session.directories.avatars, selection]);
}
function contextMissing(error: unknown) {
    return error !== null && typeof error === 'object' && 'code' in error && error.code === 'ENOENT';
}
/** No-follow directory checks are also needed on platforms without O_NOFOLLOW. */
function contextDirectory(root: string, directory: string, allowMissing = false) {
    const relative = path.relative(path.resolve(root), path.resolve(directory));
    if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) contextStorage();
    let current = root;
    for (const part of ['.', ...relative.split(path.sep).filter(Boolean)]) {
        current = path.join(current, part);
        try {
            const stat = fs.lstatSync(current);
            if (stat.isSymbolicLink() || !stat.isDirectory()) contextStorage();
        } catch (error) {
            if (contextMissing(error)) {
                if (allowMissing) return;
                throw new ApiError(404, 'not_found', 'Persona context directory not found.');
            }
            if (error instanceof ApiError) throw error;
            contextStorage();
        }
    }
}
function contextFile(root: string, file: string, max: number, optional = false): Buffer | null {
    contextDirectory(root, path.dirname(file));
    let fd: number | undefined;
    try {
        const entry = fs.lstatSync(file, { bigint: true });
        if (entry.isSymbolicLink() || !entry.isFile() || entry.size > BigInt(max)) contextStorage();
        fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
        const before = fs.fstatSync(fd, { bigint: true });
        if (!before.isFile() || before.size > BigInt(max)) contextStorage();
        const bytes = Buffer.alloc(Number(before.size) + 1);
        let count = 0;
        while (count < bytes.length) { const n = fs.readSync(fd, bytes, count, bytes.length - count, null); if (!n) break; count += n; }
        const after = fs.fstatSync(fd, { bigint: true }), current = fs.lstatSync(file, { bigint: true });
        if (count !== Number(before.size) || current.isSymbolicLink() || contextStatKeys.some(key =>
            entry[key] !== before[key] || before[key] !== after[key] || after[key] !== current[key])) contextStorage();
        return bytes.subarray(0, count);
    } catch (error) {
        if (contextMissing(error)) { if (optional) return null; throw new ApiError(404, 'not_found', 'Persona context resource not found.'); }
        if (error instanceof ApiError) throw error;
        return contextStorage();
    } finally { if (fd !== undefined) fs.closeSync(fd); }
}
function contextJson(bytes: Buffer): unknown {
    try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
    catch { return contextStorage('Persona context contains invalid JSON or UTF-8.'); }
}
function contextSettings(session: Session) {
    const bytes = contextFile(session.directories.root, path.join(session.directories.root, SETTINGS_FILE), 16 * 1024 * 1024, true);
    if (bytes) {
        const stored = contextJson(bytes);
        if (!contextObject(stored) || ['power_user', 'oai_settings', 'extension_settings', 'world_info_settings'].some(key => stored[key] !== undefined && !contextObject(stored[key]))) contextStorage();
    }
    const settings: unknown = readSettings(session.directories);
    const after = contextFile(session.directories.root, path.join(session.directories.root, SETTINGS_FILE), 16 * 1024 * 1024, true);
    if (bytes === null ? after !== null : after === null || !bytes.equals(after)) throw new ApiError(409, 'conflict', 'Settings changed while resolving the Persona context. Inspect it again; nothing was applied.');
    if (!validContextSettings(settings)) contextStorage('Stored Persona settings or descriptors are invalid.');
    const p = settings.power_user;
    assertPersonaCatalogSize(p);
    Object.keys(p.personas).forEach(contextId); Object.keys(p.persona_descriptions).forEach(contextId);
    if (settings.user_avatar) contextId(settings.user_avatar);
    if (p.default_persona) contextId(p.default_persona);
    return settings;
}
// getUserAvatars(false) receives image filenames in getImages collator order.
const avatarOrder = new Intl.Collator().compare;
function contextAvatars(session: Session, ids: string[]) {
    contextDirectory(session.directories.root, session.directories.avatars, true);
    const available = new Set<string>(), entries: unknown[] = [];
    for (const id of ids.sort(avatarOrder)) {
        try {
            const stat = fs.lstatSync(path.join(session.directories.avatars, contextId(id)), { bigint: true });
            if (stat.isSymbolicLink() || !stat.isFile()) contextStorage('Persona avatars must be regular, non-symlink files.');
            const type = mime.lookup(id);
            if (type && type.startsWith('image/')) available.add(id);
            entries.push([id, ...contextStatKeys.map(key => String(stat[key]))]);
        } catch (error) {
            if (!contextMissing(error)) throw error;
            entries.push([id, null]);
        }
    }
    return { available, revision: contextHash(entries) };
}
type ContextGroupSnapshot = { revision: string; group: { chats: string[] } };
/** Normalize once through the native loader, then fence every use by raw bytes. */
function contextGroup(session: Session, selection: ContextSelection, assertActive: () => void = () => {}): ContextGroupSnapshot | undefined {
    if (selection.kind !== 'group') return undefined;
    const scope = contextScope(session, selection), file = path.join(session.directories.groups, `${selection.id}.json`);
    const bytes = contextFile(session.directories.root, file, 512 * 1024)!;
    const stored = contextJson(bytes);
    // Legacy group normalization resolves member card names through listCharacters.
    if (contextObject(stored) && stored.chat_id === undefined) contextDirectory(session.directories.root, session.directories.characters);
    let normalized: ContextGroupSnapshot;
    try {
        const conversation = readGroupConversation(session, selection.id, selection.chatId);
        normalized = { revision: conversation.groupRevision, group: conversation.group };
    }
    catch (error) {
        assertActive();
        if (error instanceof ApiError && error.status === 404) throw error;
        contextStorage('Persona context group descriptor or legacy membership is invalid.');
    }
    assertActive();
    if (scope !== contextScope(session, selection)) throw new ApiError(409, 'conflict', 'The Persona account changed while loading its group. Inspect the context again.');
    const after = contextFile(session.directories.root, file, 512 * 1024)!;
    if (!bytes.equals(after) || normalized.revision !== crypto.createHash('sha256').update(bytes).digest('hex')) throw new ApiError(409, 'conflict', 'The group changed while loading its Persona context. Inspect it again.');
    return normalized;
}
function contextCharacterRevision(session: Session, avatar: string) {
    const bytes = contextFile(session.directories.root, path.join(session.directories.characters, avatar), 4 * 1024 * 1024)!;
    try {
        const card: unknown = JSON.parse(readCard(bytes));
        if (!contextObject(card) || (card.data !== undefined && !contextObject(card.data))) contextStorage();
    } catch { contextStorage('Persona context character card is invalid.'); }
    return crypto.createHash('sha256').update(bytes).digest('hex');
}
function contextTarget(session: Session, selection: ContextSelection, normalizedGroup?: ContextGroupSnapshot) {
    const settings = contextSettings(session), p = settings.power_user;
    let entityRevision: string, connectionId: string, file: string, root: string;
    if (selection.kind === 'character') {
        connectionId = `${selection.id}.png`;
        entityRevision = contextCharacterRevision(session, connectionId);
        root = session.directories.chats;
        file = resolveChatPath(session, selection.id, selection.chatId);
    } else {
        const bytes = contextFile(session.directories.root, path.join(session.directories.groups, `${selection.id}.json`), 512 * 1024)!;
        entityRevision = crypto.createHash('sha256').update(bytes).digest('hex');
        if (!normalizedGroup || normalizedGroup.revision !== entityRevision) throw new ApiError(409, 'conflict', 'Group revision or membership changed. Inspect the Persona context again.');
        if (!normalizedGroup.group.chats.includes(selection.chatId)) throw new ApiError(404, 'not_found', 'Group chat is not attached to this group.');
        connectionId = selection.id;
        root = session.directories.groupChats;
        file = path.join(root, `${selection.chatId}.jsonl`);
    }
    contextDirectory(session.directories.root, path.dirname(file));
    let transcriptEntry: fs.Stats | undefined;
    try { transcriptEntry = fs.lstatSync(file, { throwIfNoEntry: false }); } catch { contextStorage(); }
    if (transcriptEntry && (transcriptEntry.isSymbolicLink() || !transcriptEntry.isFile())) contextStorage('Persona context transcript must be a regular, non-symlink file.');
    const snapshot = readTranscriptSnapshot(root, file, selection.kind === 'group', true);
    const storedLock = snapshot.chatMetadata.persona;
    if (storedLock !== undefined && storedLock !== null && storedLock !== '') contextId(storedLock);
    const lockedId = storedLock ?? '', selectedId = settings.user_avatar ?? '', defaultId = p.default_persona ?? '';
    // Only registered Personas can become candidates; arbitrary avatar files
    // are neither imported nor allowed to affect the fallback decision.
    const avatars = contextAvatars(session, Object.keys(p.personas));
    const usable = (id: string) => !!id && Object.hasOwn(p.personas, id) && avatars.available.has(id);
    const missingLock = !!lockedId && !usable(lockedId), missingDefault = !!defaultId && !usable(defaultId);
    const warnings: string[] = [];
    if (missingLock) warnings.push('The chat Persona is unavailable; its lock will be cleared only on explicit activation.');
    if (missingDefault) warnings.push('The default Persona is unavailable; its reference will be cleared only on explicit activation.');
    if (selectedId && !usable(selectedId)) warnings.push('The current Persona is unavailable; explicit activation will use an available registered fallback when possible.');
    // loadPersonaForCurrentChat repairs the current avatar *before* reading the
    // chat lock. setUserAvatar can itself replace that lock. Plan the result
    // without publishing an intermediate identity or changing the inspected lock.
    const autoLock = p.persona_auto_lock === true;
    const repairId = usable(selectedId) ? '' : avatars.available.values().next().value ?? '';
    const currentFallback = repairId || (usable(selectedId) ? selectedId : '');
    const fallback = () => usable(defaultId) ? { id: defaultId, reason: 'default' as ContextReason }
        : currentFallback ? { id: currentFallback, reason: 'current' as ContextReason } : { id: '', reason: 'none' as ContextReason };
    let proposal = fallback();
    let choices: Array<{ id: string; name: string }> = [];
    if (repairId && autoLock) proposal = { id: repairId, reason: 'current' };
    else if (usable(lockedId)) proposal = { id: lockedId, reason: 'chat' };
    else {
        // getConnectedPersonas uses descriptor order and id only, unlike typed locks.
        const candidates: string[] = [];
        let unavailable = false;
        for (const [id, descriptor] of Object.entries(p.persona_descriptions)) {
            if (!descriptor.connections?.some(connection => connection.id === connectionId)) continue;
            if (usable(id)) candidates.push(id);
            else unavailable = true;
        }
        if (unavailable) warnings.push('Unavailable connected Personas were ignored. Inspect their registered avatars.');
        if (candidates.length > 1 && p.persona_allow_multi_connections) {
            proposal = { id: '', reason: 'choice' };
            choices = candidates.map(id => ({ id, name: p.personas[id] }));
        } else if (candidates.length) proposal = { id: candidates[0], reason: 'connection' };
    }
    const personaRevision = revision(settings);
    const stamp = (persona = personaRevision, chat = snapshot.revision) => contextHash([contextScope(session, selection), persona, chat, entityRevision, avatars.revision]);
    // Source lifecycle separately pins the complete owned avatar inventory, including
    // unregistered images. Its planned registration may change the native subset.
    const sourceStamp = (persona = personaRevision, chat = snapshot.revision) => contextHash([contextScope(session, selection), persona, chat, entityRevision]);
    const document = { selection, revision: stamp(), personaRevision, chatRevision: snapshot.revision, selectedId, proposedId: proposal.id,
        reason: proposal.reason, choices, autoLock, lockedId, warnings,
        needsApply: proposal.reason === 'choice' || missingLock || missingDefault || (!!proposal.id && proposal.id !== selectedId)
            || (autoLock && !!proposal.id && proposal.reason !== 'current' && proposal.id !== lockedId) };
    return { document, settings, file, snapshot, stamp, sourceStamp, fallback, missingDefault, missingLock };
}

function registerLockPersona(settings: ReturnType<typeof contextSettings>, id: string) {
    const p = settings.power_user, name = settings.username || 'User';
    if (!name.trim() || name.length > 200) throw new ApiError(400, 'validation', 'Persona name must contain 1–200 characters.');
    p.personas[id] = name;
    p.persona_descriptions[id] = { description: '', position: 0, depth: 2, role: 0, lorebook: '', connections: [], title: '' };
    assertPersonaCatalogSize(p);
}

function removeConnections(settings: ReturnType<typeof contextSettings>, target: { type: string; id: string }, personaId: string | null) {
    let changed = false;
    for (const [id, descriptor] of Object.entries(settings.power_user.persona_descriptions)) {
        if (personaId !== null && personaId !== id || !descriptor.connections) continue;
        const remaining = descriptor.connections.filter(item => item.type !== target.type || item.id !== target.id);
        if (remaining.length === descriptor.connections.length) continue;
        descriptor.connections = remaining;
        changed = true;
    }
    return changed;
}

/** Manual unlink is not a selection: no fallback, chat lock or greeting effects. */
export function unlinkPersonaConnections(session: Session, selection: PersonaSelection, expectedRevision: string, personaId: string | null, assertActive: () => void) {
    assertActive();
    const selected = sourceContextSelection(selection);
    if (selected) {
        assertPersonaChatIdle(session, selected);
        chatLockTarget(session, selection.characterId, selection.chatId, selection.groupId);
    }
    const id = selected?.id ?? requireSafeId(selection.characterId, 'characterId');
    const group = selected?.kind === 'group';
    if (!group) {
        if (!selected) assertCharacterIdle(session.handle, id, session.directories, 'character');
        contextCharacterRevision(session, id + '.png');
    }
    const settings = contextSettings(session);
    if (revision(settings) !== expectedRevision) throw new ApiError(409, 'conflict', 'Persona connections changed. Inspect them again.');
    const changed = removeConnections(settings, group ? { type: 'group', id } : { type: 'character', id: id + '.png' }, personaId);
    if (!changed) {
        if (personaId !== null) throw new ApiError(409, 'conflict', 'This Persona is not connected to the selected character or group.');
        return expectedRevision;
    }
    assertActive();
    try {
        writeSettings(session.directories, settings);
        assertActive();
    } catch {
        throw new ApiError(409, 'unknown', 'Persona connections may have changed. Inspect them before continuing. Do not replay the request.');
    }
    return revision(settings);
}

/** Shared storage fences for the browser's automatic lifecycle; native resolution stays registered-only. */
export const personaLifecycleStorage = {
    settings: contextSettings, group: contextGroup, target: contextTarget, scope: contextScope,
    activate, removeConnections, registerLockPersona, revision, idle: assertPersonaChatIdle, file: contextFile, directory: contextDirectory,
};

/** Resolve only: no settings, avatar, group or transcript publication occurs here. */
export async function readPersonaContext(session: Session, input: unknown) {
    const selection = contextSelection(input), normalizedGroup = await contextGroup(session, selection);
    return contextTarget(session, selection, normalizedGroup).document;
}

/** Explicitly apply one inspected, account- and conversation-scoped resolution. */
export async function applyPersonaContext(session: Session, input: unknown, assertActive: () => void = () => {}) {
    return applyPersonaContextSelection(session, input, assertActive);
}

async function applyPersonaContextSelection(session: Session, input: unknown, assertActive: () => void,
    sourcePersonaId?: string, emit?: SourcePersonaEmit) {
    const selection = contextSelection(input, true), scope = contextScope(session, selection);
    if (!contextObject(input)) throw new ApiError(400, 'validation', 'A Persona context activation object is required.');
    if (typeof input.expectedRevision !== 'string' || !input.expectedRevision) throw new ApiError(409, 'conflict', 'Inspect the Persona context before activating it.');
    if (Object.hasOwn(input, 'personaId') && typeof input.personaId !== 'string') throw new ApiError(400, 'validation', 'personaId must be a string.');
    const guard = () => {
        assertActive();
        if (scope !== contextScope(session, selection)) throw new ApiError(409, 'conflict', 'The authenticated Persona account or conversation changed. Inspect it again.');
    };
    const idle = () => assertPersonaChatIdle(session, selection);
    guard();
    const normalizedGroup = await contextGroup(session, selection, guard);
    guard(); idle();
    const target = contextTarget(session, selection, normalizedGroup);
    if (target.document.revision !== input.expectedRevision) throw new ApiError(409, 'conflict', 'Persona settings, avatars or the selected conversation changed. Inspect the context again before activating.');
    const hasChoice = Object.hasOwn(input, 'personaId'), choiceId = typeof input.personaId === 'string' ? input.personaId : '';
    if (sourcePersonaId === undefined) {
        if (target.document.reason !== 'choice' && hasChoice) throw new ApiError(400, 'validation', 'personaId is permitted only when this context requires a Persona choice.');
        if (target.document.reason === 'choice' && !hasChoice) throw new ApiError(409, 'confirmation_required', 'Choose a connected Persona, or None to use the default/current Persona.');
        if (hasChoice && choiceId !== '' && !target.document.choices.some(choice => choice.id === choiceId)) throw new ApiError(400, 'validation', 'The selected Persona is not an available context choice.');
    } else if (!Object.hasOwn(target.settings.power_user.personas, sourcePersonaId) || !contextAvatars(session, [sourcePersonaId]).available.has(sourcePersonaId)) {
        throw new ApiError(404, 'not_found', 'The selected Persona or its registered avatar is unavailable.');
    }
    const resolved = sourcePersonaId !== undefined ? { id: sourcePersonaId, reason: 'current' as ContextReason }
        : hasChoice ? (choiceId ? { id: choiceId, reason: 'connection' as ContextReason } : target.fallback())
            : { id: target.document.proposedId, reason: target.document.reason };
    const id = resolved.id;
    let settingsChanged = false;
    if (sourcePersonaId === undefined && target.missingDefault) { target.settings.power_user.default_persona = null; settingsChanged = true; }
    // Keeping the same Persona must not replace a deliberately selected alias.
    if (id && id !== target.document.selectedId) { activate(target.settings, id); settingsChanged = true; }
    const metadata = { ...target.snapshot.chatMetadata };
    if (sourcePersonaId === undefined && target.missingLock) delete metadata.persona;
    // Source auto-lock runs on a Persona switch, or on an actual chat/connection/default
    // resolution. Merely retaining the current Persona (including None) does not lock it.
    if (target.document.autoLock && id && (id !== target.document.selectedId || resolved.reason !== 'current')) metadata.persona = id;
    const chatChanged = JSON.stringify(metadata) !== JSON.stringify(target.snapshot.chatMetadata);
    const header = 'header' in target.snapshot && contextObject(target.snapshot.header) ? target.snapshot.header : {};
    const chatRows = chatChanged ? [{ ...header, chat_metadata: metadata }, ...target.snapshot.messages] : null;
    let plannedChatRevision = target.snapshot.revision;
    if (chatRows) {
        let bytes = -1, first = true;
        const digest = crypto.createHash('sha256');
        for (const row of chatRows) {
            const encoded = JSON.stringify(row);
            bytes += Buffer.byteLength(encoded) + 1;
            if (bytes > 8 * 1024 * 1024) throw new ApiError(413, 'validation', 'The planned Persona chat lock exceeds the 8 MiB transcript limit. Nothing was applied.');
            if (!first) digest.update('\n');
            digest.update(encoded); first = false;
        }
        plannedChatRevision = digest.digest('hex');
    }
    let publicationAttempted = false;
    try {
        if (settingsChanged) { publicationAttempted = true; writeSettings(session.directories, target.settings); }
        if (chatRows) {
            guard(); idle();
            const current = contextTarget(session, selection, normalizedGroup);
            if (current.document.revision !== target.stamp(revision(target.settings))) throw new ApiError(409, 'conflict', 'Persona context changed before publishing its chat lock.');
            publicationAttempted = true;
            writeChat(target.file, chatRows);
        }
        guard();
        let fresh = contextTarget(session, selection, normalizedGroup);
        if (fresh.document.revision !== target.stamp(revision(target.settings), plannedChatRevision)) throw new ApiError(409, 'conflict', 'Persona context changed during publication. Inspect its settings, avatars and chat lock.');
        const greeting = id && id !== target.document.selectedId && selection.kind === 'character'
            ? await refreshPersonaGreeting(session, { characterId: selection.id, chatId: selection.chatId }, { assertActive: guard, emit }) : undefined;
        if (greeting) {
            guard(); idle();
            fresh = contextTarget(session, selection, normalizedGroup);
            if (fresh.document.revision !== target.stamp(revision(target.settings), greeting.chatRevision)) throw new ApiError(409, 'conflict', 'Persona context changed during greeting publication. Inspect the Persona and selected conversation.');
        }
        const groupReloadNeeded = sourcePersonaId !== undefined && id !== target.document.selectedId
            && selection.kind === 'group' && !target.snapshot.chatMetadata.tainted;
        let groupReload: SourceGroupReload | undefined;
        if (groupReloadNeeded) {
            const reloaded = await reloadSourceGroupConversation(session, { groupId: selection.id, chatId: selection.chatId }, { assertActive: guard, emit, liveGreetings: true });
            groupReload = reloaded;
            guard(); idle();
            fresh = contextTarget(session, selection, normalizedGroup);
            if (fresh.document.revision !== target.stamp(revision(target.settings), groupReload.chatRevision)) throw new ApiError(409, 'conflict', 'Persona context changed during group reload. Inspect the Persona and selected conversation.');
            if (emit) {
                const notify = async (event: string, args: unknown[]) => {
                    guard(); idle();
                    await emit(event, args);
                    guard(); idle();
                    fresh = contextTarget(session, selection, normalizedGroup);
                    // Published listeners may make newer transcript edits. Observe
                    // them, but never write the prepared group rows over them.
                    if (fresh.document.revision !== target.stamp(revision(target.settings), fresh.snapshot.revision)) throw new ApiError(409, 'conflict', 'Persona context changed during group notifications. Inspect the Persona and selected conversation.');
                    if (fresh.snapshot.revision !== groupReload?.chatRevision) groupReload = { ...reloaded, chatRevision: fresh.snapshot.revision,
                        messages: fresh.snapshot.messages, metadata: fresh.snapshot.chatMetadata };
                };
                await notify(event_types.CHAT_CHANGED, [selection.chatId]);
                if (reloaded.created) await notify(event_types.GROUP_CHAT_CREATED, []);
            }
        }
        return { context: fresh.document, catalog: catalog(fresh.settings), ...(greeting ? { greeting } : {}),
            ...(groupReload ? { groupReload } : {}) };
    } catch (error) {
        if (!publicationAttempted) throw error;
        throw new ApiError(409, 'unknown', 'Persona context activation may be partially applied. Inspect the Persona catalog, avatar availability and selected chat lock before taking any further action. Do not automatically retry.', { details: { selection } });
    }
}

function sourceContextSelection(selection: PersonaSelection): ContextSelection | undefined {
    if (selection.characterId && selection.groupId) throw new ApiError(400, 'validation', 'A Persona conversation cannot select both a character and a group.');
    const id = selection.groupId ?? selection.characterId;
    if (!selection.groupId && !selection.chatId) {
        if (selection.characterId) requireSafeId(selection.characterId, 'characterId');
        return undefined;
    }
    return { kind: selection.groupId ? 'group' : 'character', id: requireSafeId(id, selection.groupId ? 'groupId' : 'characterId'), chatId: requireSafeId(selection.chatId, 'chatId') };
}

/** Explicit source identity selection shares chat auto-lock and source conversation reload. */
export async function selectSourcePersona(session: Session, selection: PersonaSelection, id: string, expectedRevision: string,
    options: { assertActive: () => void; emit?: SourcePersonaEmit }) {
    options.assertActive();
    const before = listPersonas(session);
    if (before.revision !== expectedRevision) throw new ApiError(409, 'conflict', 'Personas changed while selection was pending.');
    if (!before.personas.some(persona => persona.id === id)) throw new ApiError(404, 'not_found', 'Persona not found.');
    const selected = sourceContextSelection(selection);
    if (selected) {
        const contextInput = { selection: selected };
        const context = await readPersonaContext(session, contextInput);
        options.assertActive();
        if (context.personaRevision !== before.revision) throw new ApiError(409, 'conflict', 'Personas changed while selection was pending.');
        if (id === before.selectedId) return { catalog: before, context, greeting: undefined, groupReload: undefined };
        return applyPersonaContextSelection(session, { ...contextInput, expectedRevision: context.revision }, options.assertActive, id, options.emit);
    }
    if (id === before.selectedId) return { catalog: before, context: undefined, greeting: undefined, groupReload: undefined };
    options.assertActive();
    if (!contextAvatars(session, [id]).available.has(id)) throw new ApiError(404, 'not_found', 'Persona avatar was not found.');
    return { catalog: selectPersona(session, id, before.revision), context: undefined, greeting: undefined, groupReload: undefined };
}

export function findSourcePersona<T extends { id: string; name: string }>(before: { selectedId: string; personas: T[] }, query: string, diagnostic: (message: string) => void) {
    const normalize = (text: string) => text.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
    const normalized = normalize(query);
    const matches = (persona: T) => !query || persona.id === query || normalize(persona.name) === normalized;
    const current = before.personas.find(persona => persona.id === before.selectedId);
    if (current && matches(current)) return current;
    const avatar = query ? before.personas.find(persona => persona.id === query) : undefined;
    if (avatar) return avatar;
    const matching = before.personas.filter(matches);
    if (matching.length > 1) diagnostic('Multiple personas found for given conditions.');
    return matching[0];
}

/** Explicit source /persona-set selection; temporary names never rename a descriptor. */
export async function executePersonaSet(session: Session, selection: PersonaSelection, modeValue: unknown, value: string,
    options: { assertActive: () => void; emit: SourcePersonaEmit; diagnostic: (message: string) => void;
        select?: (id: string, revision: string) => Promise<void>;
        rename?: (username: string, revision: string, publish: () => void) => Promise<void> }) {
    const { assertActive, emit, diagnostic } = options;
    assertActive();
    if (!value) { diagnostic('You must specify a name to change to.'); return ''; }
    const mode = modeValue === undefined ? 'all' : modeValue;
    if (typeof mode !== 'string' || !['lookup', 'temp', 'all'].includes(mode)) { diagnostic('Mode must be one of "lookup", "temp" or "all".'); return ''; }
    const name = value.trim(), before = listPersonas(session);
    if (mode !== 'temp') {
        const find = (query: string) => findSourcePersona(before, query, diagnostic);
        const match = find(name);
        if (match) {
            // autoSelectPersona resolves the chosen avatar again, retaining current-Persona precedence.
            const selected = find(match.id)!;
            if (options.select) {
                await options.select(selected.id, before.revision);
                return '';
            }
            await selectSourcePersona(session, selection, selected.id, before.revision, { assertActive, emit });
            if (selected.id === before.selectedId) return '';
            try {
                assertActive();
                await emit(event_types.PERSONA_CHANGED, [selected.id]);
                assertActive();
            } catch {
                throw new ApiError(409, 'unknown', 'Persona selection was committed, but its changed event could not be confirmed. Inspect the Persona and selected conversation. Do not automatically retry.');
            }
            return '';
        }
        if (mode === 'lookup') { diagnostic(name.length > 200 ? 'Persona not found.' : `Persona ${name} not found.`); return ''; }
    }
    // The display-name bound is not an avatar-key or normalized lookup bound.
    if (name.length > 200) throw new ApiError(400, 'validation', 'Persona name must contain at most 200 characters.');
    const username = name || 'User';
    const publish = () => {
        assertActive();
        const settings = readSettings(session.directories);
        if (revision(settings) !== before.revision) throw new ApiError(409, 'conflict', 'Personas changed while selection was pending.');
        if (settings.username !== username) {
            const selected = sourceContextSelection(selection);
            // Group normalization calls back into the owner guard. Publish from
            // the snapshot taken after it, never the pre-callback settings object.
            const latest = selected?.kind === 'group'
                ? contextTarget(session, selected, contextGroup(session, selected, assertActive)).settings : settings;
            if (selected) assertPersonaChatIdle(session, selected);
            if (latest !== settings && revision(latest) !== before.revision) throw new ApiError(409, 'conflict', 'Personas changed while selection was pending.');
            latest.username = username;
            try {
                writeSettings(session.directories, latest);
                assertActive();
            } catch {
                throw new ApiError(409, 'unknown', 'The temporary Persona name may have been applied. Inspect settings before continuing. Do not automatically retry.');
            }
        }
    };
    if (options.rename) await options.rename(username, before.revision, publish);
    else publish();
    return '';
}

/** Synchronous storage callers cannot publish a creation event. */
export function executePersonaLock(session: Session, selection: PersonaSelection, type: unknown = 'chat', state?: boolean | 'toggle', assertActive: () => void = () => {}): boolean {
    return preparePersonaLock(session, selection, type, state, assertActive).apply();
}

/** Keep the original target fenced across catalog publication and awaited creation listeners. */
export function preparePersonaLock(session: Session, selection: PersonaSelection, type: unknown, state: boolean | 'toggle' | undefined, assertActive: () => void) {
    if (type !== 'chat' && type !== 'character' && type !== 'default') throw new ApiError(400, 'validation', 'Persona lock type must be chat, character or default.');
    if (state !== undefined && typeof state !== 'boolean' && state !== 'toggle') throw new ApiError(400, 'validation', 'Persona lock state must be boolean or toggle.');
    assertActive();
    const selected = type === 'default' ? undefined : sourceContextSelection(selection);
    // getCurrentConnectionObj needs a selected card, not a loaded transcript.
    // A group still requires an attached chat and its membership fence.
    const card = !selected && type === 'character' && selection.characterId ? requireSafeId(selection.characterId, 'characterId') : undefined;
    if (!selected && !card && type !== 'default') throw new ApiError(400, 'validation', 'Select a character or group chat before changing its Persona lock.');
    const scope = contextScope(session, selected ?? card);
    const cardRevision = card && contextCharacterRevision(session, `${card}.png`);
    const target = selected && (type === 'chat' || selected.kind === 'group')
        ? chatLockTarget(session, selection.characterId, selection.chatId, selection.groupId) : undefined;
    const inspected = contextSettings(session), id = inspected.user_avatar ?? '';
    const connection = selected?.kind === 'group' ? { type: 'group' as const, id: selected.id }
        : type === 'character' ? { type: 'character' as const, id: `${selected?.id ?? card}.png` } : undefined;
    const matches = (value: { type: string; id: string }) => !!connection && value.type === connection.type && value.id === connection.id;
    const locked = !!id && (type === 'default' ? inspected.power_user.default_persona === id
        : type === 'chat' ? target?.document.personaId === id
        : inspected.power_user.persona_descriptions[id]?.connections?.some(matches) === true);
    if (state === undefined) return { registration: undefined, apply: () => locked };
    if (!id) throw new ApiError(409, 'conflict', 'Select a registered native Persona before changing its lock.');
    const result = state === 'toggle' ? !locked : state;
    // Both source default-lock setters call toggleDefaultPersona, even for on/off.
    const enabled = type === 'default' ? !locked : result;
    const registered = Object.hasOwn(inspected.power_user.personas, id);
    const before = revision(inspected);
    let expected = before;
    const check = () => {
        assertActive();
        if (scope !== contextScope(session, selected ?? card)) throw new ApiError(409, 'conflict', 'The Persona account changed before changing its lock.');
        if (card) {
            assertCharacterIdle(session.handle, card, session.directories, 'character');
            if (contextCharacterRevision(session, `${card}.png`) !== cardRevision) throw new ApiError(409, 'conflict', 'The character changed before changing its Persona connection.');
        }
        if (selected) assertPersonaChatIdle(session, selected);
        if (target) expectChatLockRevision(chatLockTarget(session, target.document.characterId, target.document.chatId, target.document.groupId), target.document.revision);
        const settings = contextSettings(session);
        if (revision(settings) !== expected) throw new ApiError(409, 'conflict', 'Persona settings changed before changing the lock. Inspect them again.');
        return settings;
    };
    const registration = !registered && result ? {
        id, name: inspected.username || 'User', revision: before,
        save() {
            const settings = check();
            registerLockPersona(settings, id);
            expected = revision(settings);
            try { writeSettings(session.directories, settings); }
            catch { throw new ApiError(409, 'unknown', 'Persona registration could not be confirmed. Inspect Personas before continuing. Do not automatically retry.'); }
            return expected;
        },
    } : undefined;
    const apply = () => {
        const settings = check();
        const p = settings.power_user;
        if (!Object.hasOwn(p.personas, id)) {
            if (result) throw new ApiError(409, 'conflict', 'Select a registered native Persona before changing its lock.');
            if (type === 'default') return false; // toggleDefaultPersona requires a bound name.
        }
        let file: string | undefined, rows: Record<string, any>[] | undefined;
        if (target && type === 'chat') {
            const current = chatLockTarget(session, target.document.characterId, target.document.chatId, target.document.groupId);
            expectChatLockRevision(current, target.document.revision);
            const metadata = { ...current.snapshot.chatMetadata };
            if (enabled) metadata.persona = id;
            else if (metadata.persona) delete metadata.persona;
            if (JSON.stringify(metadata) === JSON.stringify(current.snapshot.chatMetadata)) return result;
            const header = 'header' in current.snapshot && contextObject(current.snapshot.header) ? current.snapshot.header : {};
            rows = [{ ...header, chat_metadata: metadata }, ...current.snapshot.messages];
            let bytes = -1;
            for (const row of rows) {
                bytes += Buffer.byteLength(JSON.stringify(row)) + 1;
                if (bytes > 8 * 1024 * 1024) throw new ApiError(413, 'validation', 'The planned Persona chat lock exceeds the 8 MiB transcript limit. Nothing was applied.');
            }
            file = current.file;
        } else if (type === 'default') {
            if (enabled) p.default_persona = id;
            else delete p.default_persona;
        } else {
            const descriptor = p.persona_descriptions[id] ?? {};
            if (!enabled && !descriptor.connections) return result;
            const connections = descriptor.connections?.filter(connection => !matches(connection)) ?? [];
            p.persona_descriptions[id] = { ...descriptor, connections: enabled ? [...connections, connection!] : connections };
            if (enabled && !p.persona_allow_multi_connections) {
                for (const [otherId, other] of Object.entries(p.persona_descriptions)) {
                    if (otherId === id) continue;
                    const filtered = other.connections?.filter(connection => !matches(connection)) ?? [];
                    if (filtered.length !== other.connections?.length) p.persona_descriptions[otherId] = { ...other, connections: filtered };
                }
            }
            if (!validContextSettings(settings) || Object.keys(p.persona_descriptions).length > 128
                || Buffer.byteLength(JSON.stringify(p.persona_descriptions)) > 4 * 1024 * 1024) throw new ApiError(413, 'validation', 'The planned Persona connections exceed the native catalog limits. Nothing was applied.');
            if (revision(settings) === expected) return result;
        }
        try {
            if (rows && file) writeChat(file, rows);
            else writeSettings(session.directories, settings);
            assertActive();
        } catch {
            throw new ApiError(409, 'unknown', 'The Persona lock may have been applied. Inspect its settings and chat metadata before taking further action. Do not automatically retry.');
        }
        return result;
    };
    return { registration, apply };
}
