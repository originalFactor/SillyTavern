import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { inflateSync } from 'node:zlib';
import { imageSize } from 'image-size';
import extractPngChunks from 'png-chunks-extract';
import { z } from 'zod';
import { read as readCard } from '../character-card-parser.js';
import { ApiError, requireSafeId } from './contract.js';
import { personaLifecycleStorage as storage } from './persona-management.js';
import { refreshPersonaGreeting, type PersonaGreetingReceipt } from './persona-greeting.js';
import { normalizeCharacterData, writeChat, writeSettings, type HeadlessSession } from './session.js';
import { publicConfiguration } from './redaction.js';
import { event_types } from './extension-runtime/events.js';
import type { HelperSelection } from './tavern-helper-runtime-types.js';

export type SourcePersonaLifecycleInspection = {
    revision: string;
    phase: 'repair' | 'resolve';
    avatarIds: string[];
    selectedId: string;
    proposalId: string | null;
    reason: 'repair' | 'chat' | 'character' | 'default' | 'current';
    choiceIds: string[];
    target: { type: 'character' | 'group'; id: string } | null;
};
export type SourcePersonaLifecycleDecision = { choiceId?: string | null; removeConnections?: boolean };
export type SourcePersonaLifecycleHookEffects = {
    before: { metadata: Record<string, unknown>; globals: Record<string, unknown> };
    after: { metadata: Record<string, unknown>; globals: Record<string, unknown> };
    metadataSaved?: boolean;
};
export type SourcePersonaLifecycleOptions = {
    assertActive(): void;
    explicitId?: string;
    emit?: (event: string, args: unknown[]) => Promise<void | SourcePersonaLifecycleHookEffects>;
};
export type SourcePersonaLifecycleResult = {
    inspection: SourcePersonaLifecycleInspection;
    changed: boolean;
    identityChanged: boolean;
    autoLocked: boolean;
    reason: SourcePersonaLifecycleInspection['reason'];
    greeting?: PersonaGreetingReceipt;
    groupReloadNeeded: boolean;
};
export type SourcePersonaLifecycleAvatar = { id: string; mimeType: string; bytes: Buffer; revision: string };

type Selection = { kind: 'character' | 'group'; id: string; chatId: string };
type Session = HeadlessSession;
const hash = (value: unknown) => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const statKeys = ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'] as const;
const avatarOrder = new Intl.Collator().compare;
const MAX_AVATAR_BYTES = 4 * 1024 * 1024;
const MAX_INVENTORY_BYTES = 64 * 1024 * 1024;
const MIME: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif',
    bmp: 'image/bmp', webp: 'image/webp', tif: 'image/tiff', tiff: 'image/tiff' };
const hookState = z.object({ metadata: z.record(z.string(), z.unknown()), globals: z.record(z.string(), z.unknown()) }).strict();
const hookEffects = z.object({ before: hookState, after: hookState, metadataSaved: z.boolean().optional() }).strict();
function conflict(): never { throw new ApiError(409, 'conflict', 'The Persona, avatar inventory, owner or attached conversation changed. Inspect the lifecycle again; do not reuse this decision.'); }
function unsafe(): never { throw new ApiError(422, 'storage', 'Persona avatar inventory is invalid or unsafe.'); }
function selectedConversation(selection: HelperSelection): Selection | null {
    if (selection.characterId && selection.groupId) throw new ApiError(400, 'validation', 'Select a character or group, not both.');
    if (!selection.chatId && !selection.groupId) {
        if (selection.characterId) requireSafeId(selection.characterId, 'characterId');
        return null;
    }
    return { kind: selection.groupId ? 'group' : 'character',
        id: requireSafeId(selection.groupId ?? selection.characterId, 'conversation id'), chatId: requireSafeId(selection.chatId, 'chatId') };
}
function owner(session: Session, selection: HelperSelection) {
    return hash([session.handle, session.directories, selection]);
}
const identity = (stat: fs.BigIntStats) => statKeys.map(key => String(stat[key]));
function directoryEntries(session: Session) {
    storage.directory(session.directories.root, session.directories.avatars);
    let current = session.directories.root;
    const directories: string[][] = [];
    for (const part of ['.', ...path.relative(session.directories.root, session.directories.avatars).split(path.sep).filter(Boolean)]) {
        current = path.join(current, part);
        const stat = fs.lstatSync(current, { bigint: true });
        if (stat.isSymbolicLink() || !stat.isDirectory()) unsafe();
        directories.push([String(stat.dev), String(stat.ino)]);
    }
    const directory = fs.opendirSync(session.directories.avatars), entries: Array<{ id: string; identity: string[]; regular: boolean }> = [];
    try {
        for (let entry = directory.readSync(); entry; entry = directory.readSync()) {
            if (entries.length === 512) throw new ApiError(413, 'validation', 'Persona avatar inventory exceeds 512 entries.');
            const id = requireSafeId(entry.name, 'avatar filename');
            const stat = fs.lstatSync(path.join(session.directories.avatars, id), { bigint: true });
            if (stat.isSymbolicLink() || (!stat.isFile() && !stat.isDirectory())) unsafe();
            entries.push({ id, identity: identity(stat), regular: stat.isFile() });
        }
    } finally { directory.closeSync(); }
    // Repair selects the first usable entry in the source getImages filename order.
    entries.sort((a, b) => avatarOrder(a.id, b.id));
    return { entries, directories };
}
function validPngPixels(bytes: Buffer, width: number, height: number) {
    const chunks = extractPngChunks(bytes), header = chunks[0];
    if (header?.name !== 'IHDR' || header.data.length !== 13 || chunks[chunks.length - 1]?.name !== 'IEND') return false;
    const depth = header.data[8]!, color = header.data[9]!, interlace = header.data[12]!;
    const channels = ({ 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 } as Record<number, number>)[color];
    if (!channels || ![1, 2, 4, 8, 16].includes(depth) || ((color === 2 || color === 4 || color === 6) && depth < 8)
        || (color === 3 && (depth === 16 || !chunks.some(chunk => chunk.name === 'PLTE')))
        || header.data[10] !== 0 || header.data[11] !== 0 || interlace > 1) return false;
    const data = chunks.filter(chunk => chunk.name === 'IDAT').map(chunk => chunk.data);
    if (!data.length) return false;
    const passes = interlace ? [[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]] : [[0, 0, 1, 1]];
    const rows = passes.map(([x, y, dx, dy]) => {
        const columns = Math.max(0, Math.ceil((width - x!) / dx!)), count = Math.max(0, Math.ceil((height - y!) / dy!));
        return { count: columns ? count : 0, stride: Math.ceil(columns * channels * depth / 8) + 1 };
    });
    const expected = rows.reduce((total, row) => total + row.count * row.stride, 0);
    const pixels = inflateSync(data.length === 1 ? data[0]! : Buffer.concat(data), { maxOutputLength: expected + 1 });
    if (pixels.length !== expected) return false;
    let offset = 0;
    for (const row of rows) for (let index = 0; index < row.count; index++, offset += row.stride) if (pixels[offset]! > 4) return false;
    return true;
}
/** Synchronous format/dimension validation: never substitute a pixel for an unreadable image. */
export function sourceAvatarMime(bytes: Buffer): string | null {
    try {
        const dimensions = imageSize(bytes), type = String(dimensions.type ?? '').toLowerCase(), mime = MIME[type];
        if (!mime || !Number.isSafeInteger(dimensions.width) || !Number.isSafeInteger(dimensions.height)
            || dimensions.width <= 0 || dimensions.height <= 0 || dimensions.width * dimensions.height > 16 * 1024 * 1024) return null;
        if (type === 'png' && !validPngPixels(bytes, dimensions.width, dimensions.height)) return null;
        if ((type === 'jpg' || type === 'jpeg') && (bytes.length < 4 || bytes.readUInt16BE(bytes.length - 2) !== 0xffd9)) return null;
        if (type === 'gif' && bytes[bytes.length - 1] !== 0x3b) return null;
        if (type === 'webp' && (bytes.length < 12 || bytes.readUInt32LE(4) + 8 !== bytes.length)) return null;
        if (type === 'bmp' && (bytes.length < 26 || bytes.readUInt32LE(2) !== bytes.length)) return null;
        return mime;
    } catch { return null; }
}
function inventory(session: Session) {
    const before = directoryEntries(session), entries: unknown[] = [], avatarIds: string[] = [];
    let total = 0;
    for (const entry of before.entries) {
        let digest: string | null = null;
        const size = Number(entry.identity[2]);
        if (entry.regular && size > 0 && size <= MAX_AVATAR_BYTES) {
            total += size;
            if (total > MAX_INVENTORY_BYTES) throw new ApiError(413, 'validation', 'Persona avatar inventory exceeds the 64 MiB inspection budget.');
            const bytes = storage.file(session.directories.root, path.join(session.directories.avatars, entry.id), MAX_AVATAR_BYTES)!;
            digest = crypto.createHash('sha256').update(bytes).digest('hex');
            const mimeType = sourceAvatarMime(bytes);
            if (mimeType) avatarIds.push(entry.id);
        }
        entries.push([entry.id, entry.identity, entry.regular, digest]);
    }
    if (hash(before) !== hash(directoryEntries(session))) conflict();
    return { avatarIds, revision: hash([before.directories, entries]) };
}
/** Original owned pixels for browser publication, including unregistered and non-PNG avatars. */
export function readSourcePersonaLifecycleAvatar(session: Session, id: string): SourcePersonaLifecycleAvatar {
    const avatarId = requireSafeId(id, 'avatar id');
    const bytes = storage.file(session.directories.root, path.join(session.directories.avatars, avatarId), MAX_AVATAR_BYTES)!;
    const mimeType = sourceAvatarMime(bytes);
    if (!mimeType) throw new ApiError(422, 'validation', 'The owned Persona avatar is not a valid supported image.');
    return { id: avatarId, mimeType, bytes, revision: crypto.createHash('sha256').update(bytes).digest('hex') };
}
function snapshot(session: Session, selection: HelperSelection) {
    const selected = selectedConversation(selection), scope = owner(session, selection);
    const normalizedGroup = selected ? storage.group(session, selected) : undefined;
    const context = selected ? storage.target(session, selected, normalizedGroup) : undefined;
    const settings = context?.settings ?? storage.settings(session), p = settings.power_user;
    const avatars = inventory(session), usable = (id: unknown): id is string => typeof id === 'string' && avatars.avatarIds.includes(id);
    const selectedId = settings.user_avatar ?? '', lockedId = context?.snapshot.chatMetadata.persona;
    const target: SourcePersonaLifecycleInspection['target'] = selected ? { type: selected.kind, id: selected.kind === 'character' ? `${selected.id}.png` : selected.id } : null;
    const missingLock = !!lockedId && !usable(lockedId), missingDefault = !!p.default_persona && !usable(p.default_persona);
    // The source chooses this chat's default before clearing a stale default marker.
    const fallback = (): { id: string | null; reason: 'default' | 'current' } => p.default_persona
        ? { id: p.default_persona, reason: 'default' } : { id: usable(selectedId) ? selectedId : null, reason: 'current' };
    // Source connections resolve descriptor keys in order, independently of the
    // image inventory used for repair, chat locks and default cleanup.
    const connected = target ? Object.entries(p.persona_descriptions).filter(([, descriptor]) => descriptor.connections?.some(connection => connection.id === target.id))
        .map(([id]) => id) : [];
    let phase: SourcePersonaLifecycleInspection['phase'] = 'resolve', proposal = fallback();
    let reason: SourcePersonaLifecycleInspection['reason'] = proposal.reason, choiceIds: string[] = [];
    if (!usable(selectedId) && avatars.avatarIds.length) {
        phase = 'repair'; proposal = { id: avatars.avatarIds[0], reason: 'current' }; reason = 'repair';
    } else if (usable(lockedId)) { proposal = { id: lockedId, reason: 'current' }; reason = 'chat'; } else if (connected.length > 1 && p.persona_allow_multi_connections) {
        proposal = { id: null, reason: 'current' }; reason = 'character'; choiceIds = connected;
    } else if (connected.length) { proposal = { id: connected[0], reason: 'current' }; reason = 'character'; }
    const stamp = (plannedSettings = settings, chatRevision = context?.snapshot.revision) => hash([
        scope, context ? context.sourceStamp(storage.revision(plannedSettings), chatRevision) : null, plannedSettings, avatars.revision,
    ]);
    const inspection: SourcePersonaLifecycleInspection = { revision: stamp(), phase, avatarIds: avatars.avatarIds, selectedId,
        proposalId: proposal.id, reason, choiceIds, target };
    if (scope !== owner(session, selection)) conflict();
    return { inspection, selected, settings, context, avatars, stamp, usable, fallback, missingLock, missingDefault };
}
/** No writes, native chat-entry selection, catalog import or first-candidate popup shortcut. */
export function inspectSourcePersonaLifecycle(session: Session, selection: HelperSelection): SourcePersonaLifecycleInspection {
    return snapshot(session, selection).inspection;
}
function plannedTranscript(rows: Record<string, any>[]) {
    const digest = crypto.createHash('sha256');
    let size = -1, first = true;
    for (const row of rows) {
        const encoded = JSON.stringify(row);
        size += Buffer.byteLength(encoded) + 1;
        if (size > 8 * 1024 * 1024) throw new ApiError(413, 'validation', 'The planned Persona chat lock exceeds 8 MiB. Nothing was applied.');
        if (!first) digest.update('\n');
        digest.update(encoded); first = false;
    }
    return digest.digest('hex');
}
function withoutGlobals(settings: Record<string, any>) {
    return { ...settings, extension_settings: { ...settings.extension_settings, variables: { ...settings.extension_settings?.variables, global: null } } };
}
/** One guarded source lifecycle phase. The caller owns serialization and one-use decision receipts. */
export async function applySourcePersonaLifecycle(
    session: Session, selection: HelperSelection, inspected: SourcePersonaLifecycleInspection,
    decision: SourcePersonaLifecycleDecision, options: SourcePersonaLifecycleOptions,
): Promise<SourcePersonaLifecycleResult> {
    const scope = owner(session, selection);
    const guard = () => { options.assertActive(); if (scope !== owner(session, selection)) conflict(); };
    guard();
    const before = snapshot(session, selection), document = before.inspection;
    if (!inspected || document.revision !== inspected.revision) conflict();
    const idle = () => { if (before.selected) storage.idle(session, before.selected); };
    idle();
    if (!decision || typeof decision !== 'object' || Array.isArray(decision) || Object.keys(decision).some(key => !['choiceId', 'removeConnections'].includes(key))
        || (decision.removeConnections !== undefined && typeof decision.removeConnections !== 'boolean')
        || (decision.choiceId !== undefined && decision.choiceId !== null && typeof decision.choiceId !== 'string')) {
        throw new ApiError(400, 'validation', 'Invalid source Persona lifecycle decision.');
    }
    const hasChoice = Object.hasOwn(decision, 'choiceId'), remove = decision.removeConnections === true;
    const explicit = options.explicitId;
    if (explicit !== undefined) {
        if (!document.avatarIds.includes(explicit) || !Object.hasOwn(before.settings.power_user.personas, explicit)) throw new ApiError(404, 'not_found', 'Persona not found in the inspected catalog.');
        if (hasChoice || remove) throw new ApiError(400, 'validation', 'Explicit selection cannot resolve automatic Persona connections.');
    } else {
        if ((hasChoice || remove) && !document.choiceIds.length) throw new ApiError(400, 'validation', 'This lifecycle phase does not require a Persona choice.');
        if (document.choiceIds.length && !hasChoice && !remove) throw new ApiError(409, 'confirmation_required', 'Choose a connected Persona or explicitly choose None.');
        if (hasChoice && decision.choiceId !== null && !document.choiceIds.includes(decision.choiceId!)) throw new ApiError(400, 'validation', 'The chosen Persona is not an available connection.');
        if (remove && hasChoice && decision.choiceId !== null) throw new ApiError(400, 'validation', 'Removing connections requires None, not a Persona choice.');
    }
    const resolved = explicit !== undefined ? { id: explicit, reason: 'current' as const } : document.choiceIds.length ? (remove || decision.choiceId === null ? before.fallback() : { id: decision.choiceId!, reason: 'character' as const })
        : { id: document.proposalId, reason: document.reason };
    const id = resolved.id, p = before.settings.power_user;
    let settings = before.settings;
    let settingsChanged = false;
    if (explicit === undefined && document.phase === 'resolve' && before.missingDefault) { p.default_persona = null; settingsChanged = true; }
    if (remove && document.target && storage.removeConnections(settings, document.target, null)) settingsChanged = true;
    const identityChanged = !!id && id !== document.selectedId;
    const registered = !!id && Object.hasOwn(p.personas, id);
    if (identityChanged) {
        if (registered) storage.activate(settings, id!);
        else settings.user_avatar = id!;
        settingsChanged = true;
    }
    let metadata = { ...before.context?.snapshot.chatMetadata };
    if (explicit === undefined && document.phase === 'resolve' && before.missingLock) delete metadata.persona;
    // Source lockPersona registers only when a chosen chatPersona already is the current avatar.
    // Mere current fallback and unregistered repair are not a request to create a Persona.
    const createForLock = explicit === undefined && document.phase === 'resolve' && !!before.context && !!id && !registered
        && !identityChanged && (resolved.reason === 'default' || resolved.reason === 'character')
        && p.persona_auto_lock === true && !metadata.persona;
    if (createForLock) {
        storage.registerLockPersona(settings, id!);
        settingsChanged = true;
    }
    const shouldLock = !!before.context && !!id && (registered || createForLock) && p.persona_auto_lock === true
        && (identityChanged || resolved.reason !== 'current');
    if (shouldLock) metadata.persona = id;
    const autoLocked = shouldLock && before.context?.snapshot.chatMetadata.persona !== id;
    let chatChanged = !!before.context && hash(metadata) !== hash(before.context.snapshot.chatMetadata);
    let rows = chatChanged ? [{ ...before.context!.snapshot.header, chat_metadata: metadata }, ...before.context!.snapshot.messages] : undefined;
    let publicationChatRevision = before.context?.snapshot.revision;
    let chatRevision = rows ? plannedTranscript(rows) : publicationChatRevision;
    let expected = before.stamp(settings, chatRevision);
    let publicationAttempted = false;
    const check = (revision: string) => { guard(); idle(); const fresh = snapshot(session, selection); if (fresh.inspection.revision !== revision) conflict(); return fresh; };
    const acceptHook = (baseline: typeof before, effect: void | SourcePersonaLifecycleHookEffects) => {
        guard(); idle();
        if (effect === undefined) return check(baseline.inspection.revision);
        const receipt = hookEffects.safeParse(effect);
        if (!receipt.success) conflict();
        const { before: original, after, metadataSaved } = receipt.data;
        const pristine = baseline.context!.snapshot;
        const extensions = baseline.settings.extension_settings as Record<string, any> | undefined;
        if (hash(original.metadata) !== hash(pristine.chatMetadata) || hash(original.globals) !== hash(extensions?.variables?.global ?? {})
            || hash({ ...original.metadata, variables: null }) !== hash({ ...after.metadata, variables: null })
            || (!metadataSaved && hash(original.metadata) !== hash(after.metadata))) conflict();
        const afterHook = snapshot(session, selection);
        if (hash(withoutGlobals(afterHook.settings)) !== hash(withoutGlobals(baseline.settings))
            || hash((afterHook.settings.extension_settings as Record<string, any> | undefined)?.variables?.global ?? {}) !== hash(after.globals)) conflict();
        // A successful local save may normalize header whitespace even when variables are equal.
        const expectedChat = metadataSaved ? plannedTranscript([{ ...pristine.header, chat_metadata: after.metadata }, ...pristine.messages]) : pristine.revision;
        if (afterHook.inspection.revision !== before.stamp(afterHook.settings, expectedChat)) conflict();
        return afterHook;
    };
    try {
        // assertActive can run arbitrary owner code: inspect after it, immediately before publication.
        check(document.revision);
        if (settingsChanged) { publicationAttempted = true; writeSettings(session.directories, settings); }
        if (createForLock) {
            const baseline = check(before.stamp(settings));
            if (options.emit) {
                publicationAttempted = true;
                const effect = await options.emit(event_types.PERSONA_CREATED, [{ avatarId: id, name: p.personas[id!], description: '', title: '' }]);
                const acknowledged = acceptHook(baseline, effect);
                settings = acknowledged.settings;
                publicationChatRevision = acknowledged.context!.snapshot.revision;
                metadata = { ...acknowledged.context!.snapshot.chatMetadata, persona: id };
                rows = [{ ...acknowledged.context!.snapshot.header, chat_metadata: metadata }, ...acknowledged.context!.snapshot.messages];
                chatChanged = true;
                chatRevision = plannedTranscript(rows);
                expected = before.stamp(settings, chatRevision);
            }
        }
        if (rows) {
            check(before.stamp(settings, publicationChatRevision));
            publicationAttempted = true;
            writeChat(before.context!.file, rows);
        }
        let fresh = check(expected);
        let greeting: PersonaGreetingReceipt | undefined;
        let editedCharacter: Record<string, any> | undefined;
        if (identityChanged && before.selected?.kind === 'character') {
            const pristine = fresh.context!.snapshot;
            if (options.emit && !pristine.chatMetadata.tainted && pristine.messages.length === 1) {
                const card = storage.file(session.directories.root, path.join(session.directories.characters, `${before.selected.id}.png`), MAX_AVATAR_BYTES)!;
                editedCharacter = publicConfiguration({ ...normalizeCharacterData(JSON.parse(readCard(card))), avatar: `${before.selected.id}.png` });
                // Prepare the source hook before the native macro worker snapshots its variable maps.
                // Public configuration prevents credential-shaped card extensions leaking to the realm.
                const baseline = check(expected); publicationAttempted = true;
                const effect = await options.emit(event_types.CHARACTER_EDITED, [{ detail: { id: before.selected.id,
                    character: editedCharacter } }]);
                fresh = acceptHook(baseline, effect);
            }
            const greetingBaseline = fresh;
            const greetingGuard = () => {
                guard(); idle();
                const current = snapshot(session, selection);
                if (current.avatars.revision !== before.avatars.revision || storage.revision(current.settings) !== storage.revision(greetingBaseline.settings)) conflict();
            };
            // No duplicate CHARACTER_EDITED and no receive/render event before the committed canonical row.
            greeting = await refreshPersonaGreeting(session, selection, { assertActive: greetingGuard, ...(editedCharacter ? { editedCharacter } : {}) });
            guard(); idle();
            fresh = snapshot(session, selection);
            const globalChanges = greeting.warnings.macroStateChanges.global;
            if (hash(globalChanges ? withoutGlobals(fresh.settings) : fresh.settings) !== hash(globalChanges ? withoutGlobals(greetingBaseline.settings) : greetingBaseline.settings)
                || fresh.inspection.revision !== before.stamp(fresh.settings, greeting.chatRevision)) conflict();
        }
        return { inspection: fresh.inspection, changed: settingsChanged || chatChanged || greeting?.refreshed === true, identityChanged,
            autoLocked, reason: document.phase === 'repair' ? 'repair' : resolved.reason, ...(greeting ? { greeting } : {}),
            groupReloadNeeded: identityChanged && before.selected?.kind === 'group' && !metadata.tainted };
    } catch (error) {
        if (!publicationAttempted) throw error;
        throw new ApiError(409, 'unknown', 'Source Persona lifecycle may be partially applied, including events. Inspect the Persona, avatar inventory and attached conversation. Do not automatically retry.');
    }
}
