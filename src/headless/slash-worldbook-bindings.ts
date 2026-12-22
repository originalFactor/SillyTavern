import fs from 'node:fs';
import path from 'node:path';
import { ApiError, requireSafeId } from './contract.js';
import { assertCharacterIdle, assertChatIdle } from './generation-store.js';
import { listPersonas, preparePersonaWorldbookBinding } from './persona-management.js';
import { readCharacter } from './session.js';
import type { HeadlessSession } from './session.js';
import type { NativeHelperHost } from './tavern-helper-host-types.js';
import {
    getWorldBook, getWorldSettings, preflightWorldSettings,
    saveWorldBook, saveWorldSettings,
} from './world-info-management.js';
import { prepareCharacterSave } from './character-management.js';
import { readNativeChatWorldbook, prepareNativeChatWorldbookBinding } from './tavern-helper-chat-api.js';

export type NativeSlashWorldbookScope = 'persona' | 'character' | 'chat';
export type NativeSlashWorldbookOptions = {
    scope: NativeSlashWorldbookScope;
    name: string;
    characterId?: string;
    type?: 'primary' | 'additional';
};

type Data = Record<string, unknown>;
type SessionSelection = { characterId?: string; groupId?: string; chatId?: string };

const record = (value: unknown): Data => value && typeof value === 'object' && !Array.isArray(value) ? value as Data : {};
const array = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
const clone = <T>(value: T): T => structuredClone(value);

function assertRegularFile(file: string, message: string): void {
    let stat: fs.Stats;
    try { stat = fs.lstatSync(file); } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new ApiError(409, 'conflict', message);
        throw error;
    }
    if (!stat.isFile() || stat.isSymbolicLink()) throw new ApiError(422, 'storage', message);
}
function assertAvatar(session: HeadlessSession, id: string): void {
    let directory: fs.Stats;
    try { directory = fs.lstatSync(session.directories.avatars); } catch { throw new ApiError(409, 'conflict', 'Persona avatar storage is unavailable.'); }
    if (!directory.isDirectory() || directory.isSymbolicLink()) throw new ApiError(422, 'storage', 'Persona avatar storage is unsafe.');
    assertRegularFile(path.join(session.directories.avatars, id), 'The current Persona avatar is unavailable.');
}

function assertSelectionStable(host: NativeHelperHost, selection: SessionSelection): void {
    host.assertActive();
    const now = host.selection();
    if (now.characterId !== selection.characterId || now.groupId !== selection.groupId || now.chatId !== selection.chatId) throw new ApiError(409, 'conflict', 'The selected target changed while creating its World Info binding.');
}

function selectedSession(host: NativeHelperHost): { session: HeadlessSession; selection: SessionSelection } {
    host.assertActive();
    return { session: host.session(), selection: host.selection() };
}

function emptyWorldbook(session: HeadlessSession, name: string): string {
    saveWorldBook(session, name, { expectedRevision: null, book: { entries: {} } });
    return name;
}

function currentCharacter(selection: SessionSelection, requested?: string): { id: string; current: boolean } {
    const id = !requested || requested === 'current' ? selection.characterId : requested;
    if (!id) throw new ApiError(409, 'conflict', 'A selected character is required.');
    const normalized = requireSafeId(id, 'characterId');
    return { id: normalized, current: !requested || requested === 'current' || normalized === selection.characterId };
}

function prepareAdditionalSettings(session: HeadlessSession, character: { avatar: string }, name: string) {
    const existing = getWorldSettings(session);
    const settings = clone(existing.settings);
    const worldInfo = record(settings.world_info);
    const key = character.avatar.replace(/\.[^/.]+$/, '');
    const rows = array(worldInfo.charLore).map(record);
    const index = rows.findIndex(row => row.name === key);
    const old = index >= 0 ? rows[index] : {};
    const current = array(old.extraBooks).filter((item): item is string => typeof item === 'string');
    const additional = [...new Set([...current, name].map(item => item.trim()).filter(Boolean))];
    const nextRows = rows.filter(row => row.name !== key);
    nextRows.push({ ...old, name: key, extraBooks: additional });
    worldInfo.charLore = nextRows;
    settings.world_info = worldInfo;
    return { existing, body: { expectedRevision: existing.revision, settings } };
}

async function bindPersona(host: NativeHelperHost, name: string): Promise<string> {
    const { session, selection } = selectedSession(host);
    const catalog = listPersonas(session);
    if (!catalog.selectedId) throw new ApiError(409, 'conflict', 'A current Persona is required.');
    const persona = catalog.personas.find(item => item.id === catalog.selectedId);
    if (!persona) throw new ApiError(409, 'conflict', 'The current Persona does not exist.');
    if (persona.lorebook) return persona.lorebook;
    const personaId = requireSafeId(persona.id, 'personaId');
    assertAvatar(session, personaId);
    if (selection.characterId && selection.chatId) {
        assertCharacterIdle(session.handle, selection.characterId, session.directories);
        assertChatIdle(session.handle, selection.characterId, selection.chatId, session.directories);
    }
    const saveBinding = preparePersonaWorldbookBinding(session, personaId, catalog.revision, name);
    host.assertActive();
    assertSelectionStable(host, selection);
    const freshCatalog = listPersonas(session);
    if (freshCatalog.revision !== catalog.revision || freshCatalog.selectedId !== catalog.selectedId) throw new ApiError(409, 'conflict', 'Persona settings changed while creating its World Info binding.');
    emptyWorldbook(session, name);
    saveBinding();
    return name;
}

async function bindCharacter(host: NativeHelperHost, name: string, requested: string | undefined, type: 'primary' | 'additional'): Promise<string> {
    const { session, selection } = selectedSession(host);
    const target = currentCharacter(selection, requested);
    const character = await readCharacter(session, target.id);
    host.assertActive();
    if (target.current && host.selection().characterId !== target.id) throw new ApiError(409, 'conflict', 'The selected character changed while creating its World Info binding.');
    if (type === 'primary' && !target.current) throw new ApiError(409, 'conflict', 'Creating a primary World Info binding for a non-current character is unavailable in Headless.');
    assertCharacterIdle(session.handle, target.id, session.directories);
    if (target.current && selection.chatId) assertChatIdle(session.handle, target.id, selection.chatId, session.directories);
    const existingPrimary = record(record(character.data).extensions).world;
    if (type === 'primary') {
        if (typeof existingPrimary === 'string' && existingPrimary) return existingPrimary;
        const card = clone(record(character.raw));
        const cardData = card.data && typeof card.data === 'object' && !Array.isArray(card.data) ? clone(record(card.data)) : card;
        const extensions = clone(record(cardData.extensions));
        extensions.world = name;
        cardData.extensions = extensions;
        if (cardData !== card) card.data = cardData;
        const latest = await readCharacter(session, target.id);
        host.assertActive();
        if (latest.revision !== character.revision) throw new ApiError(409, 'conflict', 'Character changed while creating its World Info binding.');
        const prepared = prepareCharacterSave(session, { characterId: target.id, card, expectedRevision: character.revision, create: false, assertActive: host.assertActive });
        emptyWorldbook(session, name);
        await prepared();
        return name;
    }
    const preparedSettings = prepareAdditionalSettings(session, character, name);
    preflightWorldSettings(session, preparedSettings.body, name);
    const latestSettings = getWorldSettings(session);
    if (latestSettings.revision !== preparedSettings.existing.revision) throw new ApiError(409, 'conflict', 'World Info settings changed while creating its character binding.');
    emptyWorldbook(session, name);
    saveWorldSettings(session, preparedSettings.body);
    return name;
}

async function bindChat(host: NativeHelperHost, name: string): Promise<string> {
    const { session, selection } = selectedSession(host);
    const existing = readNativeChatWorldbook(host);
    if (existing) {
        try {
            getWorldBook(session, existing);
            assertSelectionStable(host, selection);
            return existing;
        } catch (error) {
            if (!(error instanceof ApiError) || error.status !== 404) throw error;
        }
    }
    const binding = prepareNativeChatWorldbookBinding(host);
    if (binding.name !== existing) throw new ApiError(409, 'conflict', 'Chat World Info binding changed while creating its World Info book.');
    assertSelectionStable(host, selection);
    emptyWorldbook(session, name);
    host.assertActive();
    assertSelectionStable(host, selection);
    binding.commit(name);
    return name;
}

/** Create and bind a native World Info book after all predictable target checks pass. */
export async function createAndBindNativeSlashWorldbook(host: NativeHelperHost, options: NativeSlashWorldbookOptions): Promise<string> {
    if (!options || typeof options.name !== 'string' || !options.name) throw new ApiError(400, 'validation', 'A World Info name is required.');
    requireSafeId(options.name, 'World Info name');
    if (options.scope === 'persona') return bindPersona(host, options.name);
    if (options.scope === 'chat') return bindChat(host, options.name);
    if (options.scope === 'character') return bindCharacter(host, options.name, options.characterId, options.type ?? 'primary');
    throw new ApiError(400, 'validation', 'Unknown World Info binding scope.');
}
