import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ApiError, requireSafeId } from './contract.js';
import { read as readCard } from '../character-card-parser.js';
import { readSettings, normalizeCharacterData, resolveChatPath, writeChat } from './session.js';
import { readTranscriptSnapshot } from './chat-snapshot.js';
import { assertCharacterIdle, assertChatIdle } from './generation-store.js';
import { persistMacroEffects } from './macros.js';
import { listExtensions, runNativeText } from './prompt.js';
import { event_types } from './extension-runtime/events.js';
import type { HeadlessSession as Session } from './session.js';
import type { HelperSelection } from './tavern-helper-runtime-types.js';
import { publicConfiguration } from './redaction.js';
import { z } from 'zod';

type Selection = Readonly<{ characterId?: unknown; chatId?: unknown; groupId?: unknown }>;
type Options = { assertActive: () => void; editedCharacter?: Record<string, any>;
    emit?: (event: string, args: unknown[]) => Promise<void | z.infer<typeof hookEffects>> };
type Warnings = { macroWarnings: string[]; regexWarnings: string[]; macroStateChanges: { local: boolean; global: boolean } };
type GreetingMessage = { name: string; is_user: false; is_system: false; send_date: string; mes: string; extra: Record<string, unknown>;
    swipe_id?: number; swipes?: string[]; swipe_info?: Array<{ send_date: string; extra: Record<string, unknown> }> };
export type PersonaGreetingReceipt = { refreshed: boolean; chatRevision: string; warnings: Warnings };
const nativeResult = z.object({ text: z.string(), macroEffects: z.object({ localDirty: z.boolean(), globalDirty: z.boolean(),
    metadata: z.record(z.string(), z.unknown()), globals: z.record(z.string(), z.unknown()) }),
    warnings: z.object({ macroWarnings: z.array(z.string()), regexWarnings: z.array(z.string()) }) });
const hookState = z.object({ metadata: z.record(z.string(), z.unknown()), globals: z.record(z.string(), z.unknown()) }).strict();
const hookEffects = z.object({ before: hookState, after: hookState, metadataSaved: z.boolean().optional() }).strict();
const hash = (value: unknown) => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const statKeys = ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'] as const;
const personaKeys = ['personas', 'persona_descriptions', 'persona_description', 'persona_description_position', 'persona_description_depth',
    'persona_description_role', 'persona_description_lorebook', 'default_persona', 'persona_auto_lock', 'persona_allow_multi_connections'];
function personaIdentity(settings: Record<string, unknown>) {
    const power = object(settings.power_user) ? settings.power_user : {};
    return hash([settings.user_avatar, settings.username, personaKeys.map(key => power[key])]);
}
function greetingSettingsIdentity(settings: Record<string, any>) {
    const extensions = settings.extension_settings ?? {}, oai = settings.oai_settings ?? {};
    return hash([personaIdentity(settings), settings.power_user, settings.main_api, settings.max_context, settings.amount_gen,
        settings.world_info_settings, settings.tag_map,
        ['chat_completion_source', 'openai_model', 'custom_model', 'claude_model', 'google_model', 'openrouter_model', 'deepseek_model',
            'xai_model', 'azure_openai_model', 'vertexai_model', 'perplexity_model', 'openai_max_context', 'openai_max_tokens', 'preset_settings_openai']
            .map(key => oai[key]), oai.extensions?.regex_scripts,
        ['regex', 'disabledExtensions', 'character_allowed_regex', 'preset_allowed_regex'].map(key => extensions[key])]);
}
function conflict(): never { throw new ApiError(409, 'conflict', 'The Persona, settings, owner, selected conversation, character or transcript changed during greeting preparation. Inspect it again; the prepared greeting was not published.'); }
function storage(): never { throw new ApiError(422, 'storage', 'Character greeting storage is invalid or unsafe.'); }

/** Read the exact bounded resource, including no-follow checks on every directory. */
function fileBytes(root: string, file: string, max: number) {
    const relative = path.relative(path.resolve(root), path.resolve(file));
    if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) storage();
    let descriptor: number | undefined;
    try {
        let directory = root;
        for (const part of ['.', ...relative.split(path.sep).slice(0, -1)]) {
            directory = path.join(directory, part);
            const entry = fs.lstatSync(directory);
            if (entry.isSymbolicLink() || !entry.isDirectory()) storage();
        }
        const entry = fs.lstatSync(file, { bigint: true });
        if (entry.isSymbolicLink() || !entry.isFile() || entry.size > BigInt(max)) storage();
        descriptor = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
        const before = fs.fstatSync(descriptor, { bigint: true });
        if (!before.isFile() || before.size > BigInt(max)) storage();
        const buffer = Buffer.alloc(Number(before.size) + 1);
        let length = 0;
        while (length < buffer.length) {
            const count = fs.readSync(descriptor, buffer, length, buffer.length - length, null);
            if (!count) break;
            length += count;
        }
        const after = fs.fstatSync(descriptor, { bigint: true }), current = fs.lstatSync(file, { bigint: true });
        if (current.isSymbolicLink() || length !== Number(before.size) || statKeys.some(key =>
            entry[key] !== before[key] || before[key] !== after[key] || after[key] !== current[key])) conflict();
        return buffer.subarray(0, length);
    } catch (error) {
        if (error instanceof ApiError) throw error;
        return storage();
    } finally { if (descriptor !== undefined) fs.closeSync(descriptor); }
}
function settingsSnapshot(session: Session) {
    const file = path.join(session.directories.root, 'settings.json');
    const bytes = fileBytes(session.directories.root, file, 16 * 1024 * 1024);
    try {
        const stored: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
        if (!object(stored) || ['power_user', 'oai_settings', 'extension_settings'].some(key => stored[key] !== undefined && !object(stored[key]))) storage();
    } catch { storage(); }
    const settings = readSettings(session.directories);
    if (!bytes.equals(fileBytes(session.directories.root, file, 16 * 1024 * 1024))) conflict();
    return settings;
}

/**
 * Source personas.retriggerFirstMessageOnEmptyChat -> createOrEditCharacter ->
 * getFirstMessage. This replaces one pristine character greeting, never a chat
 * selection, a card-editor form submission, group reload or provider request.
 */
export async function refreshPersonaGreeting(session: Session, selection: Selection, options: Options): Promise<PersonaGreetingReceipt> {
    return refreshGreeting(session, selection, options, 'persona');
}

/**
 * Source character.render_character -> getFirstMessage: refresh only an explicitly
 * selected pristine conversation. This does not select a chat, execute card scripts
 * or render browser DOM; emit forwards source lifecycle notifications only.
 */
export async function refreshCharacterGreeting(session: Session, selection: Readonly<HelperSelection>, options: Options) {
    return refreshGreeting(session, selection, options, 'character');
}

/** A reload can seed an empty character chat, never replace an existing greeting. */
export function seedReloadGreeting(session: Session, selection: Readonly<HelperSelection>, assertActive: () => void) {
    return refreshGreeting(session, selection, { assertActive }, 'reload');
}

async function refreshGreeting(session: Session, selection: Selection, options: Options, trigger: 'persona' | 'character' | 'reload') {
    if (selection.groupId !== undefined) throw new ApiError(422, 'validation', 'Character greeting refresh requires a selected nongroup conversation.');
    const characterId = requireSafeId(selection.characterId, 'characterId'), chatId = requireSafeId(selection.chatId, 'chatId');
    const scope = () => hash([session.handle, session.directories, session.characterAvatar, session.userName, personaIdentity(session.settings), selection]);
    const owner = scope();
    const active = () => { options.assertActive(); if (scope() !== owner) conflict(); };
    const idle = () => {
        assertCharacterIdle(session.handle, characterId, session.directories);
        assertChatIdle(session.handle, characterId, chatId, session.directories);
    };
    active(); idle();
    const file = resolveChatPath(session, characterId, chatId);
    let snapshot = readTranscriptSnapshot(session.directories.chats, file, trigger === 'character', true);
    const warnings: Warnings = { macroWarnings: [], regexWarnings: [], macroStateChanges: { local: false, global: false } };
    const unchanged = () => ({ refreshed: false, chatRevision: snapshot.revision, warnings });
    // Persona retriggers the edit hook for any single untainted row. Replacement
    // eligibility is checked only after that awaited hook; history is never replaced.
    if (trigger === 'reload' ? snapshot.messages.length !== 0
        : snapshot.chatMetadata.tainted || snapshot.messages.length > 1 || (trigger === 'persona' && snapshot.messages.length !== 1)) return unchanged();
    if (snapshot.messages.some(message => typeof message.mes !== 'string')) storage();
    const header = snapshot.headerPresent ? (object(snapshot.header) ? snapshot.header : storage())
        : { user_name: 'unused', character_name: 'unused', chat_metadata: snapshot.chatMetadata };
    const cardFile = path.join(session.directories.characters, `${characterId}.png`);
    const cardBytes = fileBytes(session.directories.root, cardFile, 4 * 1024 * 1024);
    let raw: Record<string, unknown>;
    try {
        const parsed: unknown = JSON.parse(readCard(cardBytes));
        if (!object(parsed) || (parsed.data !== undefined && !object(parsed.data))) storage();
        raw = parsed;
    } catch { return storage(); }
    const character = options.editedCharacter ?? publicConfiguration({ ...normalizeCharacterData(raw), avatar: `${characterId}.png` });
    let settings = settingsSnapshot(session);
    const settingsIdentity = greetingSettingsIdentity(settings);
    let originalGlobals = hash(settings.extension_settings?.variables?.global ?? {});
    let expectedGlobals = originalGlobals;
    const extensions = listExtensions({ ...session, extensionSettings: settings.extension_settings ?? {} });
    const check = (chatRevision: string | null = snapshot.revision) => {
        active(); idle();
        const currentSettings = settingsSnapshot(session);
        if (greetingSettingsIdentity(currentSettings) !== settingsIdentity
            || hash(currentSettings.extension_settings?.variables?.global ?? {}) !== expectedGlobals
            || !cardBytes.equals(fileBytes(session.directories.root, cardFile, 4 * 1024 * 1024))) conflict();
        const revision = readTranscriptSnapshot(session.directories.chats, file, trigger === 'character').revision;
        if (chatRevision !== null && revision !== chatRevision) conflict();
        return revision;
    };
    let publicationAttempted = false;
    try {
        const emit = async (event: string, args: unknown[], chatRevision: string | null = snapshot.revision) => {
            if (!options.emit) return;
            active(); idle();
            publicationAttempted = true;
            await options.emit(event, args);
            return check(chatRevision);
        };
        if (trigger === 'persona' && options.emit) {
            active(); idle();
            publicationAttempted = true;
            const effect = await options.emit(event_types.CHARACTER_EDITED, [{ detail: { id: characterId, character } }]);
            active(); idle();
            if (effect !== undefined) {
                const receipt = hookEffects.parse(effect), { before, after, metadataSaved } = receipt;
                if (hash(before.metadata) !== hash(snapshot.chatMetadata) || hash(before.globals) !== originalGlobals
                    || hash({ ...before.metadata, variables: null }) !== hash({ ...after.metadata, variables: null })
                    || (before.metadata.variables !== undefined && !object(before.metadata.variables))
                    || (after.metadata.variables !== undefined && !object(after.metadata.variables))
                    || (!metadataSaved && hash(before.metadata) !== hash(after.metadata))) conflict();
                const afterSettings = settingsSnapshot(session);
                const withoutGlobals = (value: Record<string, any>) => ({ ...value, extension_settings: { ...value.extension_settings,
                    variables: { ...value.extension_settings?.variables, global: null } } });
                if (hash(withoutGlobals(afterSettings)) !== hash(withoutGlobals(settings))
                    || hash(afterSettings.extension_settings?.variables?.global ?? {}) !== hash(after.globals)) conflict();
                const afterSnapshot = readTranscriptSnapshot(session.directories.chats, file, false, true);
                const expectedChat = metadataSaved ? crypto.createHash('sha256').update([
                    { ...header, chat_metadata: after.metadata }, ...snapshot.messages,
                ].map(row => JSON.stringify(row)).join('\n')).digest('hex') : snapshot.revision;
                if (afterSnapshot.revision !== expectedChat) conflict();
                settings = afterSettings;
                snapshot = afterSnapshot;
                originalGlobals = expectedGlobals = hash(after.globals);
            }
        }
        check();
        if (snapshot.messages[0]?.is_user || snapshot.messages[0]?.is_system) return unchanged();
        let workingSettings = settings;
        let metadata = snapshot.chatMetadata;
        if (trigger === 'reload' && !metadata.integrity) metadata = { ...metadata, integrity: crypto.randomUUID() };
        let globals = settings.extension_settings?.variables?.global ?? {};
        const expand = async (text: unknown) => {
            // A Helper host may retain the previous Persona's session snapshot.
            // Pin the newly persisted identity and carry only staged variable state
            // between worker jobs; no intermediate effect is written to storage.
            const result = nativeResult.parse(await runNativeText({ ...session, directories: {}, settings: workingSettings, extensionSettings: workingSettings.extension_settings ?? {}, userName: String(settings.username || 'User') },
                character, [{ ...header, chat_metadata: metadata }, ...snapshot.messages], { mode: 'greeting', text, type: '', characterId, chatId, extensions }));
            check();
            metadata = result.macroEffects.metadata;
            globals = result.macroEffects.globals;
            warnings.macroStateChanges.local ||= result.macroEffects.localDirty;
            warnings.macroStateChanges.global ||= result.macroEffects.globalDirty;
            warnings.macroWarnings.push(...result.warnings.macroWarnings);
            warnings.regexWarnings.push(...result.warnings.regexWarnings);
            workingSettings = { ...settings, extension_settings: { ...settings.extension_settings, variables: { ...settings.extension_settings?.variables, global: globals } } };
            return result.text;
        };
        const message: GreetingMessage = { name: character.name, is_user: false, is_system: false, send_date: new Date().toISOString(), mes: await expand(character.first_mes), extra: {} };
        const alternateGreetings = character.data?.alternate_greetings ?? character.alternate_greetings;
        if (Array.isArray(alternateGreetings) && alternateGreetings.length) {
            const swipes = [message.mes];
            for (const greeting of alternateGreetings) swipes.push(await expand(greeting));
            if (!message.mes) { swipes.shift(); message.mes = swipes[0]; }
            message.swipe_id = 0;
            message.swipes = swipes;
            message.swipe_info = swipes.map(() => ({ send_date: message.send_date, extra: {} }));
        }
        if (!message.mes) {
            warnings.macroStateChanges = { local: false, global: false };
            return unchanged();
        }
        if (warnings.macroWarnings.length) message.extra.native_macro_warnings = warnings.macroWarnings;
        if (warnings.regexWarnings.length) message.extra.native_regex_warnings = warnings.regexWarnings;
        const chat = [{ ...header, chat_metadata: metadata }, message];
        const digest = crypto.createHash('sha256');
        let bytes = -1, first = true;
        for (const row of chat) {
            const encoded = JSON.stringify(row);
            bytes += Buffer.byteLength(encoded) + 1;
            if (bytes > 8 * 1024 * 1024) throw new ApiError(413, 'validation', 'The refreshed character greeting exceeds the transcript size limit.');
            if (!first) digest.update('\n');
            digest.update(encoded); first = false;
        }
        let chatRevision = digest.digest('hex');
        // Match native preparation: globals first, then greeting + local effects
        // atomically. Once publication starts, failure is uncertain, not rollback.
        if (warnings.macroStateChanges.global) {
            if (hash(settingsSnapshot(session).extension_settings?.variables?.global ?? {}) !== originalGlobals) conflict();
            publicationAttempted = true;
        }
        persistMacroEffects(session, null, chat, { localDirty: false, globalDirty: warnings.macroStateChanges.global, metadata, globals, originalGlobalDigest: originalGlobals });
        if (warnings.macroStateChanges.global) expectedGlobals = hash(globals);
        check();
        publicationAttempted = true;
        writeChat(file, chat);
        check(chatRevision);
        // Native listeners read the authoritative greeting. Their newer metadata
        // and rows are retained; nothing prepared above is written after callbacks.
        if (options.emit) {
            chatRevision = await emit(event_types.MESSAGE_RECEIVED, [0, 'first_message'], null) ?? chatRevision;
            chatRevision = await emit(event_types.CHARACTER_MESSAGE_RENDERED, [0, 'first_message'], null) ?? chatRevision;
            active(); idle();
        }
        return { refreshed: true, chatRevision, warnings };
    } catch (error) {
        if (!publicationAttempted) throw error;
        throw new ApiError(409, 'unknown', 'Character greeting refresh may be partially applied, including events or global variables. Inspect the character, Persona, transcript and variables. Do not automatically retry.', { details: { characterId, chatId } });
    }
}
