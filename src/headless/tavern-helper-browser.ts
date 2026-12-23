import { isDeepStrictEqual } from 'node:util';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { serverDirectory } from '../server-directory.js';
import type { Request } from 'express';
import { ApiError, requireObject, requirePresetName, requireSafeId } from './contract.js';
import { readExtensionSettings, readExtensionUi, saveExtensionSettings } from './extension-ui.js';
import { createExtensionResourceReader } from './extension-runtime/resources.js';
import { browserExtensionDocument, MAX_BROWSER_CHAT_MESSAGES, MAX_BROWSER_AVATAR_BYTES } from './tavern-helper-browser-bootstrap.js';
import {
    admitBrowserExecution, admitBrowserExecutionOperation, assertBrowserExecutionOwner, browserExecutionPlanDigest,
    finishBrowserExecutionOperation, observeBrowserExecutionOperation, observeCompletedBrowserExecutionOperation, readBrowserExecutionGrant, readBrowserExecutionOwner,
    readyBrowserExecution, renewBrowserExecution, saveBrowserExecutionGrant, stopBrowserExecution,
    readBrowserRealmCapabilities, type BrowserExecutionPlanIdentity,
} from './tavern-helper-browser-owner.js';
import { getTavernHelperRuntime, readTavernHelperRuntimeMode } from './tavern-helper-runtime.js';
import { readTavernHelperScope, transferTavernHelperScript } from './tavern-helper.js';
import type { HelperSelection } from './tavern-helper-runtime-types.js';
import { readSettings, listCharacters, listCharactersSync, readCharacter, readCharacterSync, resolveChatPath, type HeadlessSession } from './session.js';
import { readBrowserGroupHistoryBrief, readBrowserHistoryBrief, readBrowserHistoryRows } from './tavern-helper-browser-history.js';
import { readCharacterChatSnapshot, readTranscriptSnapshot } from './chat-snapshot.js';
import { getGroup, listGroups, readGroupChatSnapshot, readGroupConversation, loadGroupCharactersSync, renderGroupChat, type GroupConversation } from './group-management.js';
import { renderedChatPage } from './message-text.js';
import { listPersonas, readPersonaSourceSnapshot } from './persona-management.js';
import { avatarImage, readCharacterAvatar, readPersonaAvatar, readPersonaAvatarNames } from './tavern-helper-avatars.js';
import { readSourceDisplayFileText, readSourceDisplayMedia } from './tavern-helper-display-media.js';
import { activePreset, getDefaultPreset, getPreset, listPresets } from './presets.js';
import { readProxyPresetNames } from './proxy-presets.js';
import { countSourceTokens, trimSourceTokens, listExtensions, withNativeDisplayEvaluation } from './prompt.js';
import { getRegexSettings } from './regex-management.js';
import { getWorldBook, getWorldSettings, listWorldBooks } from './world-info-management.js';
import { readProviderStatus } from './provider-status.js';
import { publicConfiguration } from './redaction.js';
import { getConfigValue } from '../util.js';
import { BROWSER_GENERATION_OPERATIONS, createBrowserGenerationService, type BrowserGenerationService } from './tavern-helper-browser-generation.js';
import type { SourceQuietTranscriptPublication } from './source-quiet-generation.js';
import type { SourceOrdinaryTranscriptPublication } from './source-stream-types.js';
import { readGlobalMacros, readLocalMacros, saveGlobalMacros, saveLocalMacros } from './macro-management.js';
import { publishGenerationMacroVariables, withCommittedGenerationMacroEffects, type GenerationRecord } from './generation-store.js';
import { readBrowserDisplaySnapshot, saveBrowserChatDisplayMode, validateBrowserChatDisplayMode } from './tavern-helper-browser-display.js';
import { readBrowserMacroContext } from './tavern-helper-browser-macro-context.js';
import { extensionHostStartupModules } from './extension-host-contract.js';
import { BROWSER_CHARACTER_OPERATIONS, createBrowserCharacterService, type BrowserCharacterService } from './tavern-helper-browser-character.js';
import { createBrowserSlashService } from './tavern-helper-browser-slash.js';
import { BROWSER_SLASH_OPERATIONS, type BrowserSenderChange } from './tavern-helper-browser-slash-contract.js';
import { BROWSER_PRESET_OPERATIONS, createBrowserPresetService, type BrowserPresetService } from './tavern-helper-browser-presets.js';
import { BROWSER_PERSONA_OPERATIONS, createBrowserPersonaService, type BrowserPersonaService } from './tavern-helper-browser-personas.js';
import { BROWSER_CHAT_OPERATIONS, createBrowserChatService, type BrowserChatService } from './tavern-helper-browser-chat.js';
import { BROWSER_WORLDBOOK_OPERATIONS, createBrowserWorldbookService, type BrowserWorldbookService } from './tavern-helper-browser-worldbook.js';
import { TemporaryChat, projectNativeBrowserMessageMediaUnlink, type NativeBrowserMessageFilePublication, type NativeBrowserMessageMediaPublication } from './tavern-helper-chat-api.js';
import { readSourceFile, writeSourceFile, writeSourceMedia, removeSourceFile, removeSourceMedia, validateSourceFileRemoval } from './tavern-helper-files.js';
import { readSelectedGallery } from './source-gallery.js';
import { changeBrowserAttachment, inspectBrowserAttachments, linkBrowserAttachment, readBrowserAttachmentCatalog, type BrowserAttachmentLink } from './tavern-helper-browser-attachments.js';
import { BROWSER_REGEX_OPERATIONS, createBrowserRegexService, type BrowserRegexService } from './tavern-helper-browser-regex.js';
import { readBrowserAvatarUiSnapshot, saveBrowserAvatarUiGeometry, validateBrowserAvatarUiGeometry } from './tavern-helper-browser-avatar-ui.js';
import { BROWSER_PERSONA_LIFECYCLE_OPERATIONS, createBrowserPersonaLifecycle } from './tavern-helper-browser-persona-lifecycle.js';
import { BROWSER_OFFICE_OPERATIONS, parseOfficeServerPlugin, probeOfficeServerPlugin } from './server-office-bridge.js';
import { applySourcePersonaLifecycle, inspectSourcePersonaLifecycle, readSourcePersonaLifecycleAvatar, type SourcePersonaLifecycleInspection } from './source-persona-lifecycle.js';
import { reloadSourceGroupConversation, type Options as SourceGroupReloadOptions } from './source-group-reload.js';
import { readNativeAudioSettings, readNativeAudioPlaylist, saveNativeAudioSettings, saveNativeAudioPlaylist } from './tavern-helper-audio.js';
import { configureNativeAudioPlayer, dispatchNativeAudioCommand, readNativeSourceAudio, type AudioChannelCommandInput, type AudioSelection } from './tavern-helper-audio-transport.js';
import { SourceImageJimp } from './source-image-codecs.js';
import { removeGroupGenerationBatch } from './group-activation.js';

const EXTENSION_ID = 'local/JS-Slash-Runner';
const BRIDGE_VERSION = 'browser-v213';
const AVAILABLE_CAPABILITIES: Record<string, true> = { dom: true, network: true, data: true, audio: true, generation: true, send: true, 'live-chat': true, 'persona-auto': true, files: true, downloads: true };
const READ_OPERATIONS = new Set([
    'provider.status', 'chat.snapshot', 'characters.snapshot', 'characters.refresh', 'characters.refreshOne', 'groups.snapshot', 'enums.snapshot', 'script.cleanupSettings',
    'worldInfo.snapshot', 'worldInfo.names', 'worldInfo.load', 'extensions.catalog', 'regex.snapshot',
    'presets.snapshot', 'presets.default', 'personas.read', 'personas.avatars', 'personas.image', 'reasoning.settings', 'user.identity', 'openai.settings', 'macro.snapshot', 'display.snapshot',
    'gallery.list', 'media.read', 'files.readText', 'files.read', 'attachments.snapshot', 'attachments.inspect', 'history.brief', 'history.read', 'avatar-ui.snapshot', 'audio.snapshot',
    'tokens.count', 'tokens.trim',
]);
const digest = (value: unknown) => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const account = (session: HeadlessSession) => `${session.handle}\0${session.directories.root}`;
const contexts = new Map<string, BrowserContext>();
let executableIdentity: { bundle: Awaited<ReturnType<typeof readExtensionUi>>; document: string } | undefined;
type OwnerIdentity = { ownerId: string; executionId: string; grantRevision: string };
type PersonaHookReceipt = { before: { metadata: Record<string, unknown>; globals: Record<string, unknown> }; after: { metadata: Record<string, unknown>; globals: Record<string, unknown> }; metadataSaved?: boolean; avatarIds?: string[]; staged?: { metadata: Record<string, unknown>; globals: Record<string, unknown> } };
type BrowserContext = {
    identity: OwnerIdentity;
    abort: AbortController;
    settingsRevision: string;
    globalScriptsDigest: string;
    resource: ReturnType<typeof createExtensionResourceReader>;
    generation: BrowserGenerationService;
    character: BrowserCharacterService;
    preset: BrowserPresetService;
    persona: BrowserPersonaService;
    personaLifecycle: ReturnType<typeof createBrowserPersonaLifecycle>;
    personaHook?: PersonaHookReceipt;
    chat: BrowserChatService;
    worldbook: BrowserWorldbookService;
    regex: BrowserRegexService;
    slash: ReturnType<typeof createBrowserSlashService>;
    manualUploads: Map<string, { digest: string; bytes: number }>;
    reviewRequired: boolean;
    planDigest: string;
    selection: HelperSelection;
    temporary?: TemporaryChat;
    state: Promise<void>;
    ordinaryPublications: Map<GenerationRecord, { settings: string; catalog: string }>;
};
type BrowserScriptReview = { scope: string; source: string; id: string; name: string; content: string; contentDigest: string };

function browserScripts(snapshots: Pick<Awaited<ReturnType<typeof readTavernHelperScope>>, 'scope' | 'data'>[], selection: HelperSelection, review?: BrowserScriptReview[]): BrowserExecutionPlanIdentity['scripts'] {
    const scripts: BrowserExecutionPlanIdentity['scripts'] = [];
    for (const snapshot of snapshots) {
        const data = requireObject(snapshot.data, 'Browser helper scope');
        const trees = snapshot.scope === 'global' ? requireObject(data.script ?? {}, 'Global scripts').scripts : data.scripts;
        const source = snapshot.scope === 'global' ? 'global' : snapshot.scope === 'preset' ? selection.presetName! : selection.characterId!;
        const append = (item: unknown) => {
            const script = requireObject(item, 'Browser script');
            if (typeof script.id !== 'string' || !script.id || typeof script.name !== 'string' || typeof script.content !== 'string') throw new ApiError(422, 'validation', 'Browser scripts require stored IDs, names and source text. Repair the script in the data editor before approval.');
            const contentDigest = digest({ name: script.name, content: script.content, info: script.info });
            scripts.push({ scope: snapshot.scope, source, id: script.id, contentDigest });
            review?.push({ scope: snapshot.scope, source, id: script.id, name: script.name, content: script.content, contentDigest });
        };
        if (trees !== undefined && !Array.isArray(trees)) throw new ApiError(422, 'validation', 'Browser script trees must be arrays.');
        for (const value of trees ?? []) {
            const tree = requireObject(value, 'Browser script tree');
            if (tree.type === 'script') append(tree);
            else if (tree.type === 'folder') {
                if (!Array.isArray(tree.scripts)) throw new ApiError(422, 'validation', 'Browser script folders require a scripts array.');
                for (const child of tree.scripts) append(child);
            } else throw new ApiError(422, 'validation', 'Unknown browser script tree type.');
        }
    }
    return scripts;
}

function browserSettingsDigest(settings: Record<string, any>): string {
    // Helper state is mutable; executable script identities are checked separately.
    const extensions = { ...requireObject(settings.extension_settings ?? {}, 'Extension settings') };
    delete extensions.tavern_helper;
    return digest({ ...settings, extension_settings: extensions });
}
function browserSettingsIdentity(session: HeadlessSession): string {
    return browserSettingsDigest(readSettings(session.directories));
}
function browserCatalogIdentity(session: HeadlessSession): string {
    return digest(listCharactersSync(session).map(character => ({ avatar: character.avatar, revision: character.revision })));
}
function ordinaryPublicationConflict(current: BrowserContext): never {
    current.reviewRequired = true;
    for (const record of current.ordinaryPublications.keys()) if (record.snapshot) record.snapshot.requiresReview = true;
    current.abort.abort();
    throw new ApiError(409, 'conflict', 'Ordinary postcommit inputs changed outside their authorized effects. Inspect saved state; do not retry.', { retryable: false, details: { requiresReview: true } });
}
function checkOrdinaryPublications(session: HeadlessSession, current: BrowserContext, settings?: string): void {
    if (!current.ordinaryPublications.size) return;
    const identity = settings ?? browserSettingsIdentity(session), catalog = browserCatalogIdentity(session);
    for (const lease of current.ordinaryPublications.values()) {
        if (lease.settings !== identity || lease.catalog !== catalog) ordinaryPublicationConflict(current);
    }
}
/** Called only after a native publisher verifies its exact authorized settings delta. */
function retainOrdinarySettings(session: HeadlessSession, current: BrowserContext, expectedSettings: string): void {
    if (!current.ordinaryPublications.size) return;
    if (current.abort.signal.aborted || current.reviewRequired || browserSettingsIdentity(session) !== expectedSettings) ordinaryPublicationConflict(current);
    const catalog = browserCatalogIdentity(session);
    for (const lease of current.ordinaryPublications.values()) {
        if (lease.catalog !== catalog) ordinaryPublicationConflict(current);
        lease.settings = expectedSettings;
    }
}
function ordinaryMacroSettings(session: HeadlessSession, current: BrowserContext): Record<string, any> | undefined {
    if (!current.ordinaryPublications.size) return undefined;
    const settings = readSettings(session.directories);
    checkOrdinaryPublications(session, current, browserSettingsDigest(settings));
    return settings;
}
/** Native variable publishers are synchronous CAS saves, never arbitrary settings replacements. */
function retainOrdinaryMacroSettings(session: HeadlessSession, current: BrowserContext, before: Record<string, any> | undefined, expectedGlobals?: unknown, engine = false): void {
    if (!before) return;
    let expected = before;
    if (expectedGlobals !== undefined) {
        expected = { ...expected, extension_settings: { ...before.extension_settings, variables: { ...before.extension_settings?.variables, global: expectedGlobals } } };
        if (engine) expected = { ...expected, power_user: { ...before.power_user, experimental_macro_engine: before.power_user?.experimental_macro_engine !== false } };
    }
    retainOrdinarySettings(session, current, browserSettingsDigest(expected));
}

function selectionOf(value: unknown): HelperSelection {
    const body = requireObject(value ?? {}, 'Browser runtime selection');
    if (Object.keys(body).some(key => !['presetName', 'characterId', 'groupId', 'chatId', 'temporary'].includes(key))) throw new ApiError(400, 'validation', 'Unknown browser selection field.');
    const selection: HelperSelection = {};
    if (body.presetName !== undefined && body.presetName !== '') selection.presetName = requirePresetName(body.presetName);
    for (const key of ['characterId', 'groupId', 'chatId'] as const) {
        if (body[key] !== undefined && body[key] !== '') selection[key] = requireSafeId(body[key], key);
    }
    if (body.temporary !== undefined) {
        if (body.temporary !== true || selection.characterId || selection.groupId || selection.chatId) throw new ApiError(400, 'validation', 'Temporary chat requires temporary=true without a saved target.');
        selection.temporary = true;
    }
    if (selection.characterId && selection.groupId) throw new ApiError(400, 'validation', 'A browser conversation cannot select both characterId and groupId.');
    if (selection.groupId && !selection.chatId || selection.chatId && !(selection.characterId || selection.groupId)) throw new ApiError(400, 'validation', 'A browser group requires chatId, and chatId requires characterId or groupId.');
    return selection;
}
function ownerIdentity(value: unknown): OwnerIdentity {
    const body = requireObject(value, 'Browser execution identity');
    if (typeof body.ownerId !== 'string' || typeof body.executionId !== 'string' || typeof body.grantRevision !== 'string') throw new ApiError(400, 'validation', 'Browser execution identity is required.');
    return { ownerId: body.ownerId, executionId: body.executionId, grantRevision: body.grantRevision };
}
type BridgeCapability = 'dom' | 'data' | 'audio' | 'files' | 'generation' | 'send' | 'live-chat';
function checkOwner(session: HeadlessSession, identity: OwnerIdentity, capability: BridgeCapability = 'data', ...additional: BridgeCapability[]) {
    let granted: ReturnType<typeof readBrowserRealmCapabilities>;
    try {
        if (readTavernHelperRuntimeMode(session).mode !== 'browser') throw new ApiError(409, 'conflict', 'Browser execution mode changed. The previous realm must be destroyed.');
        granted = readBrowserRealmCapabilities(session, identity);
    } catch (error) {
        const current = contexts.get(account(session));
        if (current?.identity.ownerId === identity.ownerId && current.identity.executionId === identity.executionId) current.abort.abort();
        throw error;
    }
    // Missing operation permissions deny just this request; a lost DOM lease above retires the realm.
    if (!granted.includes(capability) || additional.some(required => !granted.includes(required))) throw new ApiError(403, 'confirmation_required', 'This browser execution capability has not been granted.');
    return granted;
}
function serializeBrowserState<T>(current: BrowserContext, operation: () => T | Promise<T>): Promise<T> {
    const result = current.state.then(operation);
    current.state = result.then(() => undefined, () => undefined);
    return result;
}
async function checkPlanNow(session: HeadlessSession, current: BrowserContext): Promise<BrowserExecutionPlanIdentity> {
    // A check queued before transcript publication must retire the realm without
    // aborting its completed generation or closing the final receipt channel.
    if (current.reviewRequired) throw new ApiError(409, 'conflict', 'This browser bridge requires fresh approval. Destroy the realm before another action.', { retryable: false, details: { requiresReview: true } });
    if (current.slash.isRetired()) throw new ApiError(409, 'conflict', 'This browser source has published a retiring mutation. Only its exact lifecycle settlement remains available.', { retryable: false, details: { requiresReview: true } });
    try {
        if (current.abort.signal.aborted) throw new ApiError(409, 'conflict', 'This browser bridge has stopped. Destroy the realm before another action.');
        checkOwner(session, current.identity, 'dom');
        checkOrdinaryPublications(session, current);
        const prepared = await prepare(session, current.selection);
        checkOwner(session, current.identity, 'dom');
        checkOrdinaryPublications(session, current);
        if (current.abort.signal.aborted || prepared.planDigest !== current.planDigest) throw new ApiError(409, 'conflict', 'The approved browser source or conversation changed. Destroy this realm before inspecting and approving another.');
        return prepared.plan;
    } catch (error) {
        // Saved Slash events still need their exact ACK channel. The Slash service
        // already fences other work; a lease check must not abort this settlement.
        if (!current.slash.isRetired()) current.abort.abort();
        throw error;
    }
}
function checkPlan(session: HeadlessSession, current: BrowserContext): Promise<BrowserExecutionPlanIdentity> {
    return serializeBrowserState(current, () => checkPlanNow(session, current));
}
function selectedChatSnapshot(session: HeadlessSession, selection: HelperSelection) {
    return selection.groupId
        ? readGroupConversation(session, selection.groupId, selection.chatId!).snapshot
        : readTranscriptSnapshot(session.directories.chats, resolveChatPath(session, selection.characterId!, selection.chatId!), false, true);
}
function groupReviewContext(session: HeadlessSession, conversation: GroupConversation, sender?: { index: number; change: BrowserSenderChange }, deleted?: ReadonlySet<number>): string {
    const avatars = new Set<string>(conversation.group.members);
    // Historical speakers can affect the reviewed display even after leaving the group.
    const rows = deleted ? conversation.snapshot.messages.filter((_, index) => !deleted.has(index)) : conversation.snapshot.messages;
    for (let i = Math.max(0, rows.length - MAX_BROWSER_CHAT_MESSAGES); i < rows.length; i++) {
        const avatar = sender?.index === i && sender.change.field === 'name' ? sender.change.original_avatar : rows[i].original_avatar;
        if (typeof avatar !== 'string' || !avatar.endsWith('.png')) continue;
        try { requireSafeId(avatar.slice(0, -4), 'characterId'); } catch { continue; }
        avatars.add(avatar);
    }
    const members = [...avatars].map(avatar => {
        try { return { avatar, revision: readCharacterSync(session, avatar.slice(0, -4)).revision }; } catch (error) {
            if (error instanceof ApiError && error.status === 404) return { avatar, revision: null };
            throw error;
        }
    });
    const catalog = listCharactersSync(session).map(character => ({ avatar: character.avatar, revision: character.revision }));
    return digest({ group: conversation.group, groupRevision: conversation.groupRevision, members, catalog });
}
function macroChatState(session: HeadlessSession, selection: HelperSelection, expectedVariables?: unknown, metadataPatch?: Record<string, unknown>) {
    const snapshot = selectedChatSnapshot(session, selection);
    const header = (snapshot as typeof snapshot & { header?: Record<string, unknown> | null }).header ?? { chat_metadata: {} };
    const metadata = { ...snapshot.chatMetadata, ...metadataPatch };
    delete metadata.variables;
    if (expectedVariables !== undefined && digest(snapshot.chatMetadata.variables ?? {}) !== digest(expectedVariables)) throw new ApiError(409, 'conflict', 'Chat macro variables changed while publishing their effects.');
    return { revision: snapshot.revision, contentDigest: digest({ header: { ...header, chat_metadata: metadata }, messages: snapshot.messages }) };
}
async function retainBrowserMacroPlan(session: HeadlessSession, current: BrowserContext, plan: BrowserExecutionPlanIdentity, before: ReturnType<typeof macroChatState> | undefined, expectedVariables?: unknown) {
    const settingsIdentity = browserSettingsIdentity(session);
    let expectedPlan = plan;
    if (before) {
        const after = macroChatState(session, current.selection, expectedVariables);
        if (after.contentDigest !== before.contentDigest) throw new ApiError(409, 'conflict', 'Conversation content changed while publishing browser macro effects.');
        expectedPlan = { ...plan, chat: { ...plan.chat!, revision: after.revision } };
    }
    const expectedDigest = browserExecutionPlanDigest(expectedPlan);
    const prepared = await prepare(session, current.selection);
    checkOwner(session, current.identity);
    if (current.abort.signal.aborted || prepared.planDigest !== expectedDigest || browserSettingsIdentity(session) !== settingsIdentity) throw new ApiError(409, 'conflict', 'Saved macro effects require a fresh review of the browser source or rendered HTML.');
    checkOrdinaryPublications(session, current);
    current.planDigest = expectedDigest;
}
async function publishBrowserGenerationMacros(session: HeadlessSession, current: BrowserContext, publish: () => void, metadata?: Record<string, unknown>, expectedGlobals?: unknown) {
    const plan = await checkPlanNow(session, current);
    checkOwner(session, current.identity, 'generation');
    // Native preparation also initializes note/WI metadata. Verify only its exact merge.
    const before = plan.chat ? macroChatState(session, current.selection, undefined, metadata) : undefined;
    if (before && before.revision !== plan.chat!.revision) throw new ApiError(409, 'conflict', 'The approved conversation changed before generation macro effects could be saved.');
    const settingsBefore = ordinaryMacroSettings(session, current);
    try {
        publish();
        retainOrdinaryMacroSettings(session, current, settingsBefore, expectedGlobals);
        await retainBrowserMacroPlan(session, current, plan, before);
    } catch (error) {
        current.abort.abort();
        throw error;
    }
}
async function publishBrowserGenerationTranscript(session: HeadlessSession, current: BrowserContext, publish: () => SourceQuietTranscriptPublication) {
    const plan = await checkPlanNow(session, current);
    if (!checkOwner(session, current.identity, 'generation').includes('live-chat')) {
        try { publish(); }
        finally {
            // Transcript HTML is an executable approval input, never a macro-only
            // plan update. Retire before any later event/render callback can run,
            // while preserving the compact durable generation observation channel.
            current.reviewRequired = true;
        }
        return;
    }
    await publishLiveChat(session, current, plan, { kind: 'generation', publish });
}

type LiveChatChange =
    | { kind: 'generation'; publish: () => SourceQuietTranscriptPublication }
    | { kind: 'manual'; index: number; message: Record<string, unknown>; publish: () => void }
    | { kind: 'system'; publish: () => Record<string, unknown> }
    | { kind: 'narrator-name'; name: string; publish: () => void }
    | { kind: 'swipe'; index: number; message: Record<string, unknown>; deleted: boolean; publish: () => void }
    | { kind: 'reasoning'; index: number; value: string; publish: () => void }
    | { kind: 'visibility'; messageIds: number[]; hidden: boolean; publish: () => void }
    | { kind: 'sender'; index: number; change: BrowserSenderChange; publish: () => void }
    | { kind: 'persona-sync'; ids: number[]; name: string; avatar: string; publish: () => void }
    | { kind: 'deletion'; ids: number[]; tainted: boolean; publish: () => void }
    | { kind: 'reroll-pick'; publish: () => number | string };

async function publishLiveChat(session: HeadlessSession, current: BrowserContext, plan: BrowserExecutionPlanIdentity, change: LiveChatChange) {
    assertBrowserExecutionOwner(session, current.identity, 'live-chat');

    try {
        const { temporary } = current;
        if (temporary ? change.kind === 'generation' : !plan.chat || !(current.selection.groupId || current.selection.characterId) || !current.selection.chatId) throw new ApiError(409, 'conflict', 'Live chat publication requires the approved conversation snapshot.');
        const before = temporary?.snapshot() ?? selectedChatSnapshot(session, current.selection);
        const settingsIdentity = browserSettingsIdentity(session);
        const deleted = change.kind === 'deletion' ? new Set(change.ids) : undefined;
        const beforeGroupContext = current.selection.groupId
            ? groupReviewContext(session, readGroupConversation(session, current.selection.groupId, current.selection.chatId!), change.kind === 'sender' ? change : undefined, deleted)
            : undefined;
        if (!temporary && before.revision !== plan.chat?.revision) throw new ApiError(409, 'conflict', 'The approved conversation changed before live chat publication.');

        const position = change.kind === 'manual' ? change.index : before.messages.length;
        if (position < 0 || position > before.messages.length) throw new ApiError(409, 'conflict', 'The insertion position is outside the approved conversation.');
        let metadata: Record<string, unknown>, message: Record<string, unknown> | undefined;
        let seed: number | string | undefined;
        if (change.kind === 'generation') {
            ({ metadata, message } = change.publish());
        } else if (change.kind === 'persona-sync') {
            if (change.ids.some((id, i) => !before.messages[id]?.is_user || i > 0 && id <= change.ids[i - 1])) throw new ApiError(409, 'conflict', 'Persona sync requires selected user messages.');
            metadata = before.chatMetadata;
            change.publish();
        } else if (change.kind === 'deletion') {
            if (!change.ids.length || change.ids.length !== deleted!.size || change.ids.some(id => !before.messages[id])) throw new ApiError(409, 'conflict', 'Deletion outside the approved transcript.');
            metadata = change.tainted ? { ...before.chatMetadata, tainted: true } : before.chatMetadata;
            change.publish();
        } else if (change.kind === 'visibility') {
            metadata = before.chatMetadata;
            change.publish();
        } else if (change.kind === 'sender') {
            const row = before.messages[change.index], edit = change.change;
            if (!row) throw new ApiError(409, 'conflict', 'The sender target is outside the approved conversation.');
            message = { ...row };
            if (edit.field === 'name') {
                message.name = edit.value;
                if (edit.force_avatar === undefined) { delete message.force_avatar; delete message.original_avatar; }
                else { message.force_avatar = edit.force_avatar; message.original_avatar = edit.original_avatar; }
            } else {
                const extra: Record<string, unknown> = row.extra && typeof row.extra === 'object' && !Array.isArray(row.extra) ? { ...row.extra } : {};
                if (edit.value === 'system') extra.type = 'narrator';
                else delete extra.type;
                message.extra = extra;
                message.is_user = edit.value === 'user';
            }
            metadata = before.chatMetadata;
            change.publish();
        } else if (change.kind === 'reasoning') {
            const row = before.messages[change.index];
            if (!row) throw new ApiError(409, 'conflict', 'The reasoning target is outside the approved conversation.');
            const extra = row.extra && typeof row.extra === 'object' && !Array.isArray(row.extra) ? row.extra : {};
            message = { ...row, extra: { ...extra, reasoning: change.value, reasoning_type: 'manual' } };
            metadata = before.chatMetadata;
            change.publish();
        } else if (change.kind === 'swipe') {
            if (change.index !== before.messages.length - 1 || change.index < 0) throw new ApiError(409, 'conflict', 'Only the last message can receive a Slash swipe.');
            metadata = change.deleted ? { ...before.chatMetadata, tainted: true } : before.chatMetadata;
            change.publish();
        } else if (change.kind === 'system') {
            message = change.publish();
            metadata = before.chatMetadata;
        } else if (change.kind === 'reroll-pick') {
            seed = change.publish();
            metadata = { ...before.chatMetadata, pick_reroll_seed: seed };
        } else {
            change.publish();
            if (change.kind === 'manual') {
                metadata = { ...before.chatMetadata, tainted: true };
                message = change.message;
            } else metadata = { ...before.chatMetadata, narrator_name: change.name };
        }
        const after = temporary?.snapshot() ?? selectedChatSnapshot(session, current.selection);
        const expectedHeader = before.header ?? null;
        const header = after.header ?? null;
        const headerMatches = change.kind === 'deletion' && !change.tainted || change.kind === 'persona-sync' || change.kind === 'system' || change.kind === 'sender' || change.kind === 'reasoning' || change.kind === 'visibility' || change.kind === 'swipe' && !change.deleted ? isDeepStrictEqual(header, expectedHeader) : expectedHeader === null
            ? header !== null && Object.keys(header).every(key => key === 'chat_metadata') && isDeepStrictEqual(header.chat_metadata, metadata)
            : header !== null && isDeepStrictEqual(header, { ...expectedHeader, chat_metadata: metadata });
        const inserted = change.kind === 'generation' || change.kind === 'manual' || change.kind === 'system' ? 1 : 0;
        if (after.messages.length !== before.messages.length + inserted - (deleted?.size ?? 0) || !headerMatches) throw new ApiError(409, 'conflict', 'The transcript changed outside the authorized live chat update.');
        let selectionIndex = 0, skipped = 0;
        for (let index = 0; index < before.messages.length; index++) {
            if (deleted?.has(index)) { skipped++; continue; }
            let expectedRow: Record<string, unknown> = before.messages[index];
            if (change.kind === 'visibility' && change.messageIds[selectionIndex] === index) {
                selectionIndex++;
                expectedRow = { ...expectedRow, is_system: change.hidden };
            } else if (change.kind === 'persona-sync' && change.ids[selectionIndex] === index) {
                selectionIndex++;
                expectedRow = { ...expectedRow, name: change.name, force_avatar: change.avatar };
            } else if ((change.kind === 'reasoning' || change.kind === 'sender') && index === change.index) expectedRow = message!;
            else if (change.kind === 'swipe' && index === change.index) expectedRow = change.message;
            if (!isDeepStrictEqual(after.messages[index < position ? index - skipped : index + inserted], expectedRow)) throw new ApiError(409, 'conflict', 'The transcript changed outside the authorized live chat update.');
        }
        if (inserted && !isDeepStrictEqual(after.messages[position], message)) throw new ApiError(409, 'conflict', 'The published live chat row does not match its receipt.');
        if (browserSettingsIdentity(session) !== settingsIdentity) throw new ApiError(409, 'conflict', 'Browser settings changed during live chat publication.');
        if (current.selection.groupId && groupReviewContext(session, readGroupConversation(session, current.selection.groupId, current.selection.chatId!)) !== beforeGroupContext) throw new ApiError(409, 'conflict', 'The group or character catalog changed during live chat publication.');

        const prepared = await prepare(session, current.selection);
        checkOwner(session, current.identity, change.kind === 'generation' ? 'generation' : 'data', 'live-chat');
        const verified = temporary?.snapshot() ?? selectedChatSnapshot(session, current.selection);
        const verifiedGroupContext = current.selection.groupId
            ? groupReviewContext(session, readGroupConversation(session, current.selection.groupId, current.selection.chatId!))
            : undefined;
        const expectedPlan = { ...plan, chat: prepared.plan.chat };
        if (verified.revision !== after.revision || !temporary && prepared.plan.chat?.revision !== after.revision
            || prepared.planDigest !== browserExecutionPlanDigest(expectedPlan)
            || browserSettingsIdentity(session) !== settingsIdentity || verifiedGroupContext !== beforeGroupContext
            || current.abort.signal.aborted) throw new ApiError(409, 'conflict', 'Live chat publication changed another approved browser input.');
        current.planDigest = prepared.planDigest;
        if (change.kind === 'system') return { revision: after.revision, previousLength: before.messages.length, message };
        if (seed !== undefined) return { revision: after.revision, previousLength: before.messages.length, seed };
        return { revision: after.revision, previousLength: before.messages.length };
    } catch (error) {
        current.abort.abort();
        current.reviewRequired = true;
        if (error instanceof ApiError) throw new ApiError(error.status, error.code, error.message, { retryable: false, details: { ...(error.details ?? {}), requiresReview: true } });
        throw new ApiError(409, 'conflict', 'Live chat publication could not be verified. Inspect saved state; do not retry.', { retryable: false, details: { requiresReview: true } });
    }
}
async function publishBrowserOrdinaryTranscript(session: HeadlessSession, current: BrowserContext, publish: () => SourceOrdinaryTranscriptPublication, record: GenerationRecord): Promise<boolean> {
    const plan = await checkPlanNow(session, current);
    if (!checkOwner(session, current.identity, 'data', 'generation', 'send').includes('live-chat')) {
        try { publish(); } finally { current.reviewRequired = true; }
        return false;
    }
    try {
        if (!plan.chat || !current.selection.chatId || !current.selection.groupId && !current.selection.characterId) throw new ApiError(409, 'conflict', 'Ordinary live publication requires its reviewed conversation.');
        const before = selectedChatSnapshot(session, current.selection);
        const settingsIdentity = browserSettingsIdentity(session);
        const beforeCatalog = browserCatalogIdentity(session);
        const beforeGroupContext = current.selection.groupId ? groupReviewContext(session, readGroupConversation(session, current.selection.groupId, current.selection.chatId)) : undefined;
        if (before.revision !== plan.chat.revision) throw new ApiError(409, 'conflict', 'The approved conversation changed before ordinary live publication.');
        const receipt = publish();
        const after = selectedChatSnapshot(session, current.selection);
        const header = after.header ?? null;
        const headerMatches = before.header
            ? header !== null && isDeepStrictEqual(header, { ...before.header, chat_metadata: receipt.metadata })
            : header !== null && Object.keys(header).every(key => key === 'chat_metadata') && isDeepStrictEqual(header.chat_metadata, receipt.metadata);
        let expectedFrom = Math.max(0, before.messages.length - 1);
        if (receipt.replacesGroupBatch) {
            if (!current.selection.groupId || receipt.type !== 'normal') throw new ApiError(409, 'conflict', 'Batch replacement requires its native group normal-turn receipt.');
            const retained = [{ chat_metadata: before.chatMetadata }, ...before.messages];
            removeGroupGenerationBatch(retained);
            expectedFrom = Math.max(0, retained.length - 2);
        }
        if (receipt.from !== expectedFrom || receipt.messageIndex !== after.messages.length - 1
            || after.messages.length !== receipt.from + receipt.messages.length || !headerMatches) throw new ApiError(409, 'conflict', 'Ordinary publication changed outside its authorized transcript suffix.');
        for (let index = 0; index < receipt.from; index++) {
            if (!isDeepStrictEqual(after.messages[index], before.messages[index])) throw new ApiError(409, 'conflict', 'Ordinary publication changed its unchanged transcript prefix.');
        }
        for (let index = 0; index < receipt.messages.length; index++) {
            if (!isDeepStrictEqual(after.messages[receipt.from + index], receipt.messages[index])) throw new ApiError(409, 'conflict', 'The ordinary transcript suffix does not match its native receipt.');
        }
        if (browserSettingsIdentity(session) !== settingsIdentity || browserCatalogIdentity(session) !== beforeCatalog) throw new ApiError(409, 'conflict', 'Ordinary publication changed another approved browser input.');
        if (current.selection.groupId && groupReviewContext(session, readGroupConversation(session, current.selection.groupId, current.selection.chatId)) !== beforeGroupContext) throw new ApiError(409, 'conflict', 'The group changed during ordinary live publication.');
        const prepared = await prepare(session, current.selection);
        checkOwner(session, current.identity, 'data', 'generation', 'send');
        const verified = selectedChatSnapshot(session, current.selection);
        const expectedPlan = { ...plan, chat: prepared.plan.chat };
        if (verified.revision !== after.revision || prepared.plan.chat?.revision !== after.revision
            || prepared.planDigest !== browserExecutionPlanDigest(expectedPlan) || browserSettingsIdentity(session) !== settingsIdentity
            || browserCatalogIdentity(session) !== beforeCatalog || current.abort.signal.aborted) throw new ApiError(409, 'conflict', 'Ordinary publication could not retain the other approved browser inputs.');
        if (current.selection.groupId && groupReviewContext(session, readGroupConversation(session, current.selection.groupId, current.selection.chatId)) !== beforeGroupContext) throw new ApiError(409, 'conflict', 'The group changed while verifying ordinary live publication.');
        current.planDigest = prepared.planDigest;
        current.ordinaryPublications.set(record, { settings: settingsIdentity, catalog: beforeCatalog });
        return true;
    } catch (error) {
        current.reviewRequired = true;
        current.abort.abort();
        if (error instanceof ApiError) throw new ApiError(error.status, error.code, error.message, { retryable: false, details: { ...(error.details ?? {}), requiresReview: true } });
        throw new ApiError(409, 'conflict', 'Ordinary live publication could not be verified. Inspect saved state; do not retry.', { retryable: false, details: { requiresReview: true } });
    }
}
function expectedMessageFileRemoval(session: HeadlessSession, message: Record<string, unknown>, fileIndex: number) {
    const expected = { ...message }, extra = message.extra;
    if (!extra || typeof extra !== 'object' || Array.isArray(extra)) throw new ApiError(409, 'conflict', 'The approved message has no removable source attachment.');
    const details = { ...extra as Record<string, unknown> };
    if (Array.isArray(details.files)) details.files = details.files.slice();
    expected.extra = details;
    if (Object.hasOwn(details, 'file')) {
        if (!Array.isArray(details.files)) details.files = [];
        const legacy = details.file;
        delete details.file;
        if (legacy) (details.files as unknown[]).push(legacy);
    }
    if (!Array.isArray(details.files) || fileIndex >= details.files.length) throw new ApiError(400, 'validation', 'File removal index is outside the approved message attachments.');
    const selected = details.files[fileIndex];
    if (!selected || typeof selected !== 'object' || Array.isArray(selected) || typeof (selected as Record<string, unknown>).url !== 'string') throw new ApiError(400, 'validation', 'Selected message attachment has no source URL.');
    const url = (selected as Record<string, unknown>).url as string;
    validateSourceFileRemoval(session, url);
    details.files.splice(fileIndex, 1);
    return { expected, url, remaining: details.files.length };
}

type BrowserAttachmentRemoval = { kind: 'file'; index: number } | { kind: 'media'; index: number; all: boolean };
type BrowserAttachmentPublication = NativeBrowserMessageFilePublication | NativeBrowserMessageMediaPublication;
async function publishBrowserMessageEffects<T extends BrowserAttachmentPublication>(session: HeadlessSession, current: BrowserContext, messageId: number, change: BrowserAttachmentRemoval, publish: () => T): Promise<T['result']> {
    const plan = await checkPlanNow(session, current);
    checkOwner(session, current.identity, 'data');
    checkOwner(session, current.identity, 'files');
    const grant = readBrowserExecutionGrant(session);
    if (!grant.capabilities.includes('live-chat') || !grant.capabilities.includes('data') || !grant.capabilities.includes('files')) throw new ApiError(409, 'conflict', 'Live attachment continuation requires explicit data, files, and live-chat approval.');
    if (!plan.chat || !(current.selection.groupId || current.selection.characterId) || !current.selection.chatId
        || !Number.isSafeInteger(messageId) || messageId < 0 || !Number.isSafeInteger(change.index) || change.index < 0) throw new ApiError(409, 'conflict', 'Live attachment removal requires the approved conversation and exact source indexes.');
    const before = selectedChatSnapshot(session, current.selection);
    if (before.revision !== plan.chat.revision || messageId >= before.messages.length) throw new ApiError(409, 'conflict', 'The approved conversation changed before attachment removal.');
    const expectedChange = change.kind === 'file'
        ? expectedMessageFileRemoval(session, before.messages[messageId], change.index)
        : projectNativeBrowserMessageMediaUnlink(before.messages[messageId], change.index, change.all);
    const expected = 'expected' in expectedChange ? expectedChange.expected : expectedChange.message;
    const settingsIdentity = browserSettingsIdentity(session);
    const beforeGroupContext = current.selection.groupId
        ? groupReviewContext(session, readGroupConversation(session, current.selection.groupId, current.selection.chatId))
        : undefined;
    try {
        const publication = publish();
        if (publication.messageId !== messageId || !isDeepStrictEqual(publication.message, expected)
            || publication.result.remaining !== expectedChange.remaining) throw new ApiError(409, 'conflict', 'The native attachment removal did not match its exact reviewed message row.');
        if ('url' in expectedChange) {
            if (!('url' in publication.result) || publication.result.url !== expectedChange.url) throw new ApiError(409, 'conflict', 'The native file removal did not match its exact reviewed source URL.');
            if (!('deleted' in publication.result) || publication.result.deleted !== true) throw new ApiError(503, 'unknown', 'The message row was updated but its account file was not confirmed deleted. Inspect saved state; do not retry.');
        }
        const after = selectedChatSnapshot(session, current.selection);
        if (after.messages.length !== before.messages.length || !isDeepStrictEqual(after.header ?? null, before.header ?? null)) throw new ApiError(409, 'conflict', 'The transcript changed outside the authorized message attachment removal.');
        for (let index = 0; index < before.messages.length; index++) {
            if (index !== messageId && !isDeepStrictEqual(after.messages[index], before.messages[index])) throw new ApiError(409, 'conflict', 'The transcript changed outside the authorized message attachment removal.');
        }
        if (!isDeepStrictEqual(after.messages[messageId], publication.message)) throw new ApiError(409, 'conflict', 'The published message row does not match the native attachment removal receipt.');
        if (browserSettingsIdentity(session) !== settingsIdentity) throw new ApiError(409, 'conflict', 'Browser settings changed during message attachment removal.');
        if (current.selection.groupId && groupReviewContext(session, readGroupConversation(session, current.selection.groupId, current.selection.chatId)) !== beforeGroupContext) throw new ApiError(409, 'conflict', 'The group or character catalog changed during message attachment removal.');

        const prepared = await prepare(session, current.selection);
        checkOwner(session, current.identity, 'data');
        checkOwner(session, current.identity, 'files');
        const verified = selectedChatSnapshot(session, current.selection);
        const verifiedGroupContext = current.selection.groupId
            ? groupReviewContext(session, readGroupConversation(session, current.selection.groupId, current.selection.chatId))
            : undefined;
        const expectedPlan = { ...plan, chat: prepared.plan.chat };
        if (verified.revision !== after.revision || prepared.plan.chat?.revision !== after.revision
            || prepared.planDigest !== browserExecutionPlanDigest(expectedPlan)
            || !isDeepStrictEqual(verified.header ?? null, before.header ?? null)
            || !isDeepStrictEqual(verified.messages[messageId], publication.message)
            || browserSettingsIdentity(session) !== settingsIdentity || verifiedGroupContext !== beforeGroupContext
            || current.abort.signal.aborted) throw new ApiError(409, 'conflict', 'Message attachment removal changed another approved browser input.');
        current.planDigest = prepared.planDigest;
        return publication.result;
    } catch (error) {
        current.abort.abort();
        current.reviewRequired = true;
        if (error instanceof ApiError) throw new ApiError(error.status, error.code, error.message, { retryable: false, details: { ...(error.details ?? {}), requiresReview: true } });
        throw new ApiError(409, 'conflict', 'Message attachment removal could not be verified. Inspect saved state; do not retry.', { retryable: false, details: { requiresReview: true } });
    }
}
function slashReviewRequired(current: BrowserContext): ApiError {
    current.reviewRequired = true;
    return new ApiError(409, 'conflict', 'The approved browser state changed or a native effect cannot retain its approval. Inspect saved state and approve a new realm; do not replay this operation.', { retryable: false, details: { requiresReview: true } });
}
async function checkBrowserSlashPlan(session: HeadlessSession, current: BrowserContext) {
    checkOwner(session, current.identity);
    if (current.abort.signal.aborted) throw new ApiError(409, 'conflict', 'This browser Slash owner stopped. No operation was replayed.');
    if (current.reviewRequired) throw slashReviewRequired(current);
    checkOrdinaryPublications(session, current);
    const prepared = await prepare(session, current.selection);
    checkOwner(session, current.identity);
    if (current.abort.signal.aborted) throw new ApiError(409, 'conflict', 'This browser Slash owner stopped while its plan was checked.');
    checkOrdinaryPublications(session, current);
    if (prepared.planDigest !== current.planDigest) throw slashReviewRequired(current);
    return prepared.plan;
}
async function publishBrowserSlashVariables(session: HeadlessSession, current: BrowserContext, publish: () => void, expectedChatVariables?: unknown, expectedGlobals?: unknown) {
    const plan = await checkBrowserSlashPlan(session, current);
    const before = plan.chat ? macroChatState(session, current.selection) : undefined;
    if (before && before.revision !== plan.chat!.revision) throw slashReviewRequired(current);
    const settingsBefore = ordinaryMacroSettings(session, current);
    try {
        publish();
        retainOrdinaryMacroSettings(session, current, settingsBefore, expectedGlobals, true);
        await retainBrowserMacroPlan(session, current, plan, before, expectedChatVariables);
    } catch { throw slashReviewRequired(current); }
}
async function commitBrowserMacros(session: HeadlessSession, current: BrowserContext, args: Record<string, unknown>) {
    const plan = await checkPlanNow(session, current);
    checkOwner(session, current.identity);
    const before = args.scope === 'chat' && !current.temporary ? macroChatState(session, current.selection) : undefined;
    if (before && (!plan.chat || before.revision !== plan.chat.revision)) throw new ApiError(409, 'conflict', 'The approved conversation changed before its macro effects could be saved.');
    const edit = { expectedRevision: args.expectedRevision, variables: args.variables };
    const generation = args.generation === undefined ? undefined : current.generation.macroCallback(args.generation);
    const settingsBefore = ordinaryMacroSettings(session, current);
    const variablesBefore = args.scope === 'global' ? readGlobalMacros(session).variables
        : current.temporary?.variables() ?? readLocalMacros(session, current.selection.groupId ?? current.selection.characterId!, current.selection.chatId!, current.selection.groupId ? 'group' : 'character').variables;
    const staged = current.personaHook?.staged;
    if (staged) {
        const baseline = args.scope === 'global' ? staged.globals : requireObject(staged.metadata.variables ?? {}, 'Staged chat variables');
        const requested = requireObject(args.variables, 'Macro variables'), merged = { ...variablesBefore };
        for (const key of new Set([...Object.keys(baseline), ...Object.keys(requested)])) {
            if (Object.hasOwn(baseline, key) === Object.hasOwn(requested, key) && isDeepStrictEqual(baseline[key], requested[key])) continue;
            if (Object.hasOwn(requested, key)) Object.defineProperty(merged, key, { value: requested[key], enumerable: true, configurable: true, writable: true });
            else delete merged[key];
        }
        edit.variables = merged;
    }
    const save = () => args.scope === 'global'
        ? saveGlobalMacros(session, { ...edit, experimental: readGlobalMacros(session).experimental })
        : current.temporary ? current.temporary.saveVariables(args.expectedRevision as string, requireObject(edit.variables, 'Temporary chat variables'))
        : saveLocalMacros(session, current.selection.groupId ?? current.selection.characterId!, current.selection.chatId!, edit, generation, current.selection.groupId ? 'group' : 'character');
    const saved = generation?.status === 'done' ? withCommittedGenerationMacroEffects(generation, save) : save();
    retainOrdinaryMacroSettings(session, current, settingsBefore, args.scope === 'global' ? saved.variables : undefined, args.scope === 'global');
    if (generation && generation.status !== 'done') publishGenerationMacroVariables(generation, saved.variables, args.scope === 'global' ? 'global' : 'chat', variablesBefore);
    if (current.personaHook) {
        current.personaHook.after = { metadata: selectedChatSnapshot(session, current.selection).chatMetadata, globals: readGlobalMacros(session).variables };
        if (args.scope === 'chat') current.personaHook.metadataSaved = true;
        if (staged) {
            if (args.scope === 'global') staged.globals = args.variables as Record<string, unknown>;
            else staged.metadata = { ...staged.metadata, variables: args.variables };
        }
    }
    let requiresReview = false;
    try {
        await retainBrowserMacroPlan(session, current, plan, before, saved.variables);
    } catch {
        // Saving succeeded. Do not misreport it or approve new executable HTML implicitly.
        requiresReview = true;
        current.reviewRequired = true;
        current.abort.abort();
    }
    return { ...saved, ...(staged ? { variables: args.variables } : {}), requiresReview };
}

async function commitBrowserChatDisplayMode(session: HeadlessSession, current: BrowserContext, args: Record<string, unknown>, beforeSettings: string) {
    await checkPlanNow(session, current);
    checkOwner(session, current.identity);
    if (browserSettingsIdentity(session) !== beforeSettings) throw new ApiError(409, 'conflict', 'Native browser settings changed before chat display publication.');
    const approvedPlanDigest = current.planDigest;
    let published = false;
    try {
        const saved = saveBrowserChatDisplayMode(session, args, () => {
            checkOwner(session, current.identity);
            if (current.abort.signal.aborted || current.reviewRequired) throw new ApiError(409, 'conflict', 'This browser bridge has stopped.');
        });
        published = true;
        const expectedSettings = browserSettingsIdentity(session);
        retainOrdinarySettings(session, current, expectedSettings);
        const prepared = await prepare(session, current.selection);
        checkOwner(session, current.identity);
        if (current.abort.signal.aborted || current.reviewRequired || prepared.planDigest !== approvedPlanDigest || browserSettingsIdentity(session) !== expectedSettings) throw new ApiError(503, 'unknown', 'Saved chat display mode changed another approved browser input. Inspect it; do not retry.');
        checkOrdinaryPublications(session, current);
        current.planDigest = prepared.planDigest;
        return saved;
    } catch (error) {
        if (!published && error instanceof ApiError && error.code !== 'unknown') throw error;
        current.reviewRequired = true;
        current.abort.abort();
        throw new ApiError(503, 'unknown', 'Chat display mode may already be saved. Inspect native settings; do not replay it.');
    }
}
async function commitBrowserAvatarGeometry(session: HeadlessSession, current: BrowserContext, args: Record<string, unknown>, beforeSettings: string) {
    const plan = await checkPlanNow(session, current);
    checkOwner(session, current.identity);
    if (browserSettingsIdentity(session) !== beforeSettings) throw new ApiError(409, 'conflict', 'Native browser settings changed before avatar geometry publication.');
    let published = false;
    try {
        const saved = saveBrowserAvatarUiGeometry(session, args, () => {
            checkOwner(session, current.identity);
            if (current.abort.signal.aborted || current.reviewRequired) throw new ApiError(409, 'conflict', 'This avatar geometry owner has stopped.');
        });
        published = true;
        retainOrdinarySettings(session, current, browserSettingsIdentity(session));
        const expectedSettings = browserSettingsIdentity(session);
        const prepared = await prepare(session, current.selection);
        checkOwner(session, current.identity);
        if (current.abort.signal.aborted || current.reviewRequired || prepared.planDigest !== browserExecutionPlanDigest(plan)
            || browserSettingsIdentity(session) !== expectedSettings || readBrowserAvatarUiSnapshot(session).revision !== saved.revision) {
            throw new ApiError(503, 'unknown', 'Saved avatar geometry changed another approved browser input. Inspect saved settings; do not replay it.');
        }
        checkOrdinaryPublications(session, current);
        current.planDigest = prepared.planDigest;
        return saved;
    } catch (error) {
        if (!published && error instanceof ApiError && error.code !== 'unknown') throw error;
        current.reviewRequired = true;
        current.abort.abort();
        throw new ApiError(503, 'unknown', 'Avatar geometry may already be saved, but its publication could not be verified. Inspect saved settings; do not replay it.');
    }
}

async function prepare(session: HeadlessSession, input: unknown) {
    const selection = selectionOf(input);
    const active = activePreset(session, 'chat-completion');
    if (selection.presetName && selection.presetName !== active.name) throw new ApiError(409, 'conflict', 'The source browser runtime uses the active Chat Completion preset. Select that preset before inspecting browser code.');
    if (active.name) selection.presetName = active.name;
    const bundle = await readExtensionUi(session, EXTENSION_ID);
    if (!bundle.isTavernHelper) throw new ApiError(422, 'unsupported', 'The installed browser entry is not JS-Slash-Runner.');
    const startupModules = extensionHostStartupModules(bundle.modules);
    const requiredCapabilities: Array<'dom' | 'network' | 'data'> = ['dom', 'network'];
    if (startupModules.length) requiredCapabilities.push('data');
    const targets = [
        { scope: 'global' as const },
        ...(selection.presetName ? [{ scope: 'preset' as const, presetName: selection.presetName }] : []),
        ...(selection.characterId ? [{ scope: 'character' as const, characterId: selection.characterId }] : []),
    ];
    const sourceSettings = readSettings(session.directories);
    const settingsIdentity = browserSettingsDigest(sourceSettings);
    const snapshots = await Promise.all(targets.map(target => readTavernHelperScope(session, target)));
    const review: BrowserScriptReview[] = [];
    const scripts = browserScripts(snapshots, selection, review);
    const settings = readExtensionSettings(session, EXTENSION_ID, sourceSettings);
    const quickReplyCombined = sourceSettings.extension_settings?.quickReplyV2?.isCombined === true;
    // Re-read every source asset; reuse the large deterministic document hash only for identical bytes.
    // The document serializes the two discovered maps in enumeration order.
    if (!executableIdentity || !isDeepStrictEqual(executableIdentity.bundle, bundle)
        || !isDeepStrictEqual(Object.keys(executableIdentity.bundle.modules), Object.keys(bundle.modules))
        || !isDeepStrictEqual(Object.keys(executableIdentity.bundle.templates), Object.keys(bundle.templates))) {
        const document = browserExtensionDocument({
            bundle, startupModules, settings: {}, channel: 'browser-code-identity', readOnly: false, locale: 'en', browserContext: true, dataEnabled: true,
            generationState: { isSendPress: false, isGroupGenerating: false }, promptInjectionEnabled: true,
            capabilities: ['dom', 'network', 'data', 'generation'], nonce: '00000000000000000000000000000000',
        });
        executableIdentity = { bundle, document: digest(document) };
    }
    const bundleDigest = executableIdentity.document;
    const view = await withNativeDisplayEvaluation(() => chatView(session, selection));
    const plan: BrowserExecutionPlanIdentity = { bundleDigest, bridgeVersion: BRIDGE_VERSION, selection, scripts,
        ...(view.chatRevision ? { chat: { revision: view.chatRevision, contentDigest: view.groupContextDigest ? digest({ messages: view.chatMessages, groupContext: view.groupContextDigest }) : digest(view.chatMessages) } } : {}),
    };
    const latest = await Promise.all(targets.map(target => readTavernHelperScope(session, target)));
    const latestScripts = browserScripts(latest, selection);
    const changedScripts = latestScripts.length !== scripts.length || latestScripts.some((script, index) => {
        const previous = scripts[index];
        return script.scope !== previous.scope || script.source !== previous.source || script.id !== previous.id || script.contentDigest !== previous.contentDigest;
    });
    if (changedScripts || latest.some((snapshot, index) => snapshot.scope !== 'global' && snapshot.revision !== snapshots[index].revision) || browserSettingsIdentity(session) !== settingsIdentity) throw new ApiError(409, 'conflict', 'Browser source scopes changed during inspection. Inspect again before approving.');
    if (view.chatRevision && selectedChatSnapshot(session, selection).revision !== view.chatRevision || view.groupContextDigest && groupReviewContext(session, readGroupConversation(session, selection.groupId!, selection.chatId!)) !== view.groupContextDigest) throw new ApiError(409, 'conflict', 'The conversation or group context changed during browser inspection. Inspect again before approving.');
    return { plan, planDigest: browserExecutionPlanDigest(plan), bundle, startupModules, requiredCapabilities, settings, quickReplyCombined, review, view };
}

export async function inspectTavernHelperBrowser(session: HeadlessSession, selection: unknown) {
    const query = requireObject(selection ?? {}, 'Browser runtime selection');
    const prepared = await prepare(session, query.temporary === 'true' ? { ...query, temporary: true } : query);
    return {
        plan: prepared.plan, planDigest: prepared.planDigest,
        package: { extensionId: EXTENSION_ID, version: prepared.bundle.version },
        scripts: prepared.review, chatMessages: prepared.view.chatMessages, grant: readBrowserExecutionGrant(session), owner: readBrowserExecutionOwner(session),
        availableCapabilities: Object.keys(AVAILABLE_CAPABILITIES), requiredCapabilities: prepared.requiredCapabilities, formattingPolicy: 'native-safe-showdown-v1',
    };
}
export async function approveTavernHelperBrowser(session: HeadlessSession, input: unknown) {
    const body = requireObject(input, 'Browser execution approval');
    const prepared = await prepare(session, body.selection);
    if (body.expectedPlanDigest !== prepared.planDigest) throw new ApiError(409, 'conflict', 'Browser code changed. Inspect the exact source again before approval.');
    if (!Array.isArray(body.capabilities) || body.capabilities.some(value => typeof value !== 'string' || !Object.hasOwn(AVAILABLE_CAPABILITIES, value)) || !body.capabilities.includes('dom') || !body.capabilities.includes('network')) throw new ApiError(422, 'unsupported', 'Browser execution requires explicit dom and network approval; only data, audio, files, downloads, generation, send, live-chat and persona-auto are additionally available. Browser DOM is not a network firewall.');
    if (body.capabilities.includes('audio') && !body.capabilities.includes('data')) throw new ApiError(422, 'unsupported', 'Native browser audio also requires explicit data approval.');
    if (body.capabilities.includes('generation') && !body.capabilities.includes('data')) throw new ApiError(422, 'unsupported', 'Managed browser generation also requires explicit data approval.');
    if (body.capabilities.includes('send') && (!body.capabilities.includes('data') || !body.capabilities.includes('generation'))) throw new ApiError(422, 'unsupported', 'Source sending requires independent send, data and generation approval.');
    if (body.capabilities.includes('files') && !body.capabilities.includes('data')) throw new ApiError(422, 'unsupported', 'Account file mutations and media deletion require explicit data approval.');
    if (body.capabilities.includes('persona-auto') && !body.capabilities.includes('data')) throw new ApiError(422, 'unsupported', 'Automatic Persona lifecycle requires independent persona-auto and data approval.');
    if (body.capabilities.includes('live-chat') && !body.capabilities.includes('data')) throw new ApiError(422, 'unsupported', 'Live chat publication requires explicit data approval.');
    const capabilities = body.capabilities;
    if (prepared.requiredCapabilities.some(capability => !capabilities.includes(capability))) throw new ApiError(422, 'unsupported', 'This source package initializes account-backed host modules before its entry can run. Explicit data approval is required; it is not added automatically.');
    const grant = saveBrowserExecutionGrant(session, {
        expectedRevision: body.expectedRevision, confirmExecution: body.confirmExecution,
        plan: prepared.plan, capabilities: body.capabilities,
    });
    contexts.get(account(session))?.abort.abort();
    return grant;
}

function personaChatIdentity(session: HeadlessSession, selection: HelperSelection) {
    const chat = selectedChatSnapshot(session, selection);
    const header = 'header' in chat && chat.header ? chat.header : {};
    const metadata = { ...chat.chatMetadata };
    delete metadata.persona;
    return { revision: chat.revision, digest: digest({ header: { ...header, chat_metadata: metadata }, messages: chat.messages }) };
}

function personaSelectionSettingsIdentity(session: HeadlessSession) {
    const settings = readSettings(session.directories), power = { ...settings.power_user };
    for (const key of ['personas', 'persona_descriptions', 'default_persona', 'persona_auto_lock', 'persona_allow_multi_connections',
        'persona_description', 'persona_description_position', 'persona_description_depth', 'persona_description_role', 'persona_description_lorebook']) delete power[key];
    const { user_avatar: _avatar, username: _username, ...rest } = settings;
    return digest({ ...rest, power_user: power });
}


async function sourcePersonaAvatarImage(session: HeadlessSession, id: string) {
    const avatar = readSourcePersonaLifecycleAvatar(session, id);
    const image = avatar.mimeType === 'image/png' ? avatarImage(avatar.bytes)
        : `data:image/png;base64,${(await (await SourceImageJimp.read(avatar.bytes)).getBuffer('image/png')).toString('base64')}`;
    if (Buffer.byteLength(image) > MAX_BROWSER_AVATAR_BYTES || readSourcePersonaLifecycleAvatar(session, id).revision !== avatar.revision) throw new ApiError(409, 'conflict', 'Persona avatar pixels changed during publication. Inspect the image before another action.');
    return image;
}

async function inspectBrowserPersonaLifecycle(session: HeadlessSession, current: BrowserContext, explicitId?: string) {
    return serializeBrowserState(current, async () => {
        await checkPlanNow(session, current);
        const inspection = inspectSourcePersonaLifecycle(session, current.selection), avatarImages: Record<string, string | null> = {};
        const ids = explicitId !== undefined ? new Set([explicitId]) : new Set([...inspection.choiceIds, ...(inspection.proposalId ? [inspection.proposalId] : [])]);
        let bytes = 0;
        for (const id of ids) {
            const image = explicitId === undefined && !inspection.avatarIds.includes(id) ? null : await sourcePersonaAvatarImage(session, id);
            if (image !== null) bytes += Buffer.byteLength(image);
            if (bytes > MAX_BROWSER_AVATAR_BYTES) throw new ApiError(413, 'validation', 'Automatic Persona candidate pixels exceed 24 MiB. Nothing has been truncated.');
            Object.defineProperty(avatarImages, id, { value: image, enumerable: true });
        }
        assertBrowserExecutionOwner(session, current.identity, explicitId === undefined ? 'persona-auto' : 'data');
        if (current.abort.signal.aborted || inspectSourcePersonaLifecycle(session, current.selection).revision !== inspection.revision) throw new ApiError(409, 'conflict', 'Persona candidates changed during pixel inspection. Inspect again before deciding.');
        return { inspection, catalog: readPersonaSourceSnapshot(session), avatarImages };
    });
}

async function applyBrowserPersonaLifecycle(session: HeadlessSession, current: BrowserContext, inspection: SourcePersonaLifecycleInspection,
    decision: { choiceId?: string | null; removeConnections?: boolean }, emit: (event: string, args: unknown[], context?: Record<string, unknown>) => Promise<void>, signal: AbortSignal, explicitId?: string) {
    const plan = await serializeBrowserState(current, () => checkPlanNow(session, current));
    if ((!plan.chat && explicitId === undefined) || current.ordinaryPublications.size) throw new ApiError(409, 'conflict', 'Persona selection needs its idle approved context.');
    const inspectedGroup = current.selection.groupId ? readGroupConversation(session, current.selection.groupId, current.selection.chatId!) : undefined;
    // Newly published greetings may use another already inspected catalog avatar.
    // Keep historical speaker discovery pinned; descriptor and catalog revisions remain live.
    const readGroupContext = () => inspectedGroup && groupReviewContext(session, {
        ...readGroupConversation(session, current.selection.groupId!, current.selection.chatId!), snapshot: inspectedGroup.snapshot,
    });
    const groupContext = readGroupContext();
    const assertActive = () => {
        checkOwner(session, current.identity);
        assertBrowserExecutionOwner(session, current.identity, explicitId === undefined ? 'persona-auto' : 'data');
        if (signal.aborted || current.abort.signal.aborted) throw new ApiError(409, 'conflict', 'Automatic Persona lifecycle was cancelled. Inspect state; do not replay it.');
        if (groupContext !== undefined && readGroupContext() !== groupContext) throw new ApiError(409, 'conflict', 'The approved group descriptor or character catalog changed during automatic Persona publication.');
    };
    let settingsBefore = personaSelectionSettingsIdentity(session), chatBefore = plan.chat ? personaChatIdentity(session, current.selection) : undefined;
    const emitSource: NonNullable<SourceGroupReloadOptions['emit']> = async (event, args, staged): Promise<PersonaHookReceipt | void> => {
        if ((event === 'message_received' || event === 'character_message_rendered') && !staged?.greeting) return;
        const context = await serializeBrowserState(current, async () => {
            assertActive();
            if (staged?.greeting) assertBrowserExecutionOwner(session, current.identity, 'live-chat');
            if (personaSelectionSettingsIdentity(session) !== settingsBefore || personaChatIdentity(session, current.selection).digest !== chatBefore?.digest) throw new ApiError(409, 'conflict', 'Another native input changed before the Persona hook.');
            const prepared = await prepare(session, current.selection), expected = { ...plan, chat: prepared.plan.chat };
            assertActive();
            if (prepared.planDigest !== browserExecutionPlanDigest(expected)) throw new ApiError(409, 'conflict', 'The reviewed source changed during automatic Persona selection.');
            current.planDigest = prepared.planDigest;
            const maps = { metadata: selectedChatSnapshot(session, current.selection).chatMetadata, globals: readGlobalMacros(session).variables };
            const catalog = readPersonaSourceSnapshot(session);
            const avatarImage = event === 'persona_created' && inspection.avatarIds.includes(catalog.selectedId) ? await sourcePersonaAvatarImage(session, catalog.selectedId) : undefined;
            assertActive();
            if (event === 'persona_created' && readPersonaSourceSnapshot(session).revision !== catalog.revision) throw new ApiError(409, 'conflict', 'Persona catalog changed before its creation hook.');
            current.personaHook = { before: maps, after: maps, avatarIds: listCharactersSync(session).map(character => character.avatar), ...(staged ? { staged } : {}) };
            return { catalog: { ...catalog, ...(avatarImage ? { avatarImage } : {}) }, chatMetadata: publicConfiguration(staged?.metadata ?? maps.metadata),
                ...(event === 'message_received' ? { greeting: staged?.greeting } : {}) };
        });
        try {
            const outgoing = publicConfiguration(args);
            await emit(event, outgoing, context);
            if (event === 'character_first_message_selected') {
                const original = args[0] as { input: string; output: string; character: Record<string, unknown> }, changed = outgoing[0] as typeof original;
                if (changed.character.avatar !== 'none' && !current.personaHook?.avatarIds?.includes(String(changed.character.avatar))) throw new ApiError(422, 'validation', 'First-message avatar must remain in the inspected character catalog.');
                Object.assign(original, { input: changed.input, output: changed.output });
                Object.assign(original.character, changed.character);
            } else if (event === 'character_edited') {
                const original = args[0] as { detail: { character: Record<string, unknown> } }, changed = outgoing[0] as typeof original;
                if (changed.detail.character.avatar !== 'none' && !current.personaHook?.avatarIds?.includes(String(changed.detail.character.avatar))) throw new ApiError(422, 'validation', 'Character-edited avatar must remain in the inspected character catalog.');
                Object.assign(original.detail.character, changed.detail.character);
            }
            assertActive();
            const receipt = current.personaHook!;
            return { before: receipt.before, after: receipt.after, ...(receipt.metadataSaved ? { metadataSaved: true } : {}) };
        } finally {
            current.personaHook = undefined;
            settingsBefore = personaSelectionSettingsIdentity(session);
            chatBefore = personaChatIdentity(session, current.selection);
        }
    };
    try {
        const selected = await applySourcePersonaLifecycle(session, current.selection, inspection, decision, { assertActive, emit: emitSource, ...(explicitId === undefined ? {} : { explicitId }) });
        const groupReload = selected.groupReloadNeeded ? await reloadSourceGroupConversation(session, current.selection, { assertActive, emit: emitSource,
            liveGreetings: readBrowserExecutionGrant(session).capabilities.includes('live-chat') }) : undefined;
        const confirmed = plan.chat ? selectedChatSnapshot(session, current.selection) : undefined;
        const canonicalRevision = groupReload?.chatRevision ?? selected.greeting?.chatRevision;
        if (canonicalRevision !== undefined && canonicalRevision !== confirmed?.revision) throw new ApiError(409, 'conflict', 'Persona conversation publication changed before observation.');
        const catalog = readPersonaSourceSnapshot(session);
        const image = selected.inspection.avatarIds.includes(catalog.selectedId) ? await sourcePersonaAvatarImage(session, catalog.selectedId) : undefined;
        const expectedSettings = browserSettingsIdentity(session), prepared = await prepare(session, current.selection);
        assertActive();
        if (prepared.planDigest !== browserExecutionPlanDigest({ ...plan, ...(prepared.plan.chat ? { chat: prepared.plan.chat } : {}) }) || prepared.plan.chat?.revision !== confirmed?.revision
            || confirmed && selectedChatSnapshot(session, current.selection).revision !== confirmed.revision || browserSettingsIdentity(session) !== expectedSettings) throw new ApiError(409, 'conflict', 'Persona publication could not retain its approved source and conversation.');
        const transcriptChanged = confirmed !== undefined && personaChatIdentity(session, current.selection).digest !== chatBefore?.digest;
        const requiresReview = transcriptChanged && !readBrowserExecutionGrant(session).capabilities.includes('live-chat');
        if (requiresReview) current.reviewRequired = true;
        else {
            current.planDigest = prepared.planDigest;
            retainOrdinarySettings(session, current, expectedSettings);
        }
        return { catalog: { ...catalog, ...(image ? { avatarImage: image } : {}) }, changed: selected.changed, identityChanged: selected.identityChanged, autoLocked: selected.autoLocked, reason: selected.reason, requiresReview,
            ...(confirmed ? { chat: { messages: publicConfiguration(groupReload?.messages ?? confirmed.messages), metadata: publicConfiguration(groupReload?.metadata ?? confirmed.chatMetadata), revision: confirmed.revision } } : {}),
            ...(groupReload ? { groupReload: { created: groupReload.created } } : {}),
            ...(selected.greeting ? { greeting: selected.greeting } : {}), macroRefresh: true };
    } catch (error) {
        current.reviewRequired = true;
        throw error instanceof ApiError ? error : new ApiError(409, 'unknown', 'Automatic Persona publication could not be confirmed. Inspect saved state; do not replay it.');
    }
}

/** Native business reads only. Guests cannot select HTTP paths or credentials. */
function resourceApi(session: HeadlessSession, identity: OwnerIdentity, request: Request) {
    return async <T>(path: string, init: RequestInit = {}): Promise<T> => {
        checkOwner(session, identity);
        const url = new URL(path, 'https://browser-resource.invalid');
        if (url.origin !== 'https://browser-resource.invalid' || !path.startsWith('/')) throw new ApiError(400, 'validation', 'Invalid browser resource path.');
        const parts = url.pathname.split('/').slice(1).map(decodeURIComponent);
        const method = init.method ?? 'GET';
        let value: unknown;
        if (method !== 'GET') throw new ApiError(422, 'unsupported', 'Unsupported browser resource mutation.');
        else if (path === '/provider-status') value = await readProviderStatus(session);
        else if (path === '/session') value = { authenticated: true, handle: session.handle, accountsEnabled: getConfigValue('enableUserAccounts', false, 'boolean'), admin: request.user?.profile?.admin === true };
        else if (path === '/settings') {
            const settings = readSettings(session.directories);
            // Entity IDs are data, not credential field names. Keep assignments
            // intact inside this parent-only reader; named operations whitelist
            // their outgoing fields before anything crosses into the realm.
            value = { typed: { ...publicConfiguration(settings), tag_map: settings.tag_map } };
        }
        else if (path === '/characters') value = await listCharacters(session);
        else if (parts.length === 2 && parts[0] === 'characters') value = publicConfiguration(await readCharacter(session, parts[1]));
        else if (path === '/groups') value = await listGroups(session);
        else if (parts.length === 2 && parts[0] === 'groups') value = await getGroup(session, parts[1]);
        else if (path === '/personas') value = readPersonaSourceSnapshot(session);
        else if (path === '/world-info') value = listWorldBooks(session);
        else if (path === '/world-info-settings') value = getWorldSettings(session);
        else if (parts.length === 2 && parts[0] === 'world-info') value = getWorldBook(session, parts[1]);
        else if (path === '/regex-settings') value = getRegexSettings(session);
        else if (path === '/extensions') value = listExtensions(session);
        else if (parts.length === 2 && parts[0] === 'preset-settings') value = activePreset(session, parts[1]);
        else if (parts[0] === 'presets' && parts.length === 2) value = listPresets(session, parts[1]);
        else if (parts[0] === 'presets' && parts.length === 3) value = getPreset(session, parts[1], parts[2]);
        else if (parts[0] === 'presets' && parts.length === 4 && parts[3] === 'default') value = getDefaultPreset(session, parts[1], parts[2]);
        else if (parts.length === 3 && parts[0] === 'chats' && parts[2] === 'snapshot') value = readCharacterChatSnapshot(session, url.searchParams.get('characterId') ?? '', parts[1]);
        else if (parts.length === 5 && parts[0] === 'groups' && parts[2] === 'chats' && parts[4] === 'snapshot') value = await readGroupChatSnapshot(session, parts[1], parts[3]);
        else throw new ApiError(422, 'unsupported', 'Unsupported browser resource read.');
        checkOwner(session, identity);
        return value as T;
    };
}
async function chatView(session: HeadlessSession, selection: HelperSelection) {
    if (!(selection.temporary || selection.characterId || selection.groupId)) return { chatRevision: undefined, groupContextDigest: undefined, chatMessages: [], avatarImages: {} };
    const conversation = selection.groupId ? readGroupConversation(session, selection.groupId, selection.chatId!) : undefined;
    const snapshot = conversation?.snapshot ?? (selection.chatId ? readCharacterChatSnapshot(session, selection.characterId!, selection.chatId) : undefined);
    const groupContextDigest = conversation ? groupReviewContext(session, conversation) : undefined;
    const groupRendered = snapshot && selection.groupId
        ? await renderGroupChat(session, selection.groupId, selection.chatId!, { limit: MAX_BROWSER_CHAT_MESSAGES, before: snapshot.messages.length + (snapshot.headerPresent ? 1 : 0) })
        : undefined;
    const rendered = groupRendered ?? (snapshot
        ? await renderedChatPage(session, selection.characterId, selection.chatId!, { limit: MAX_BROWSER_CHAT_MESSAGES, before: snapshot.messages.length + 1 })
        : undefined);
    if (snapshot && rendered && snapshot.revision !== rendered.revision) throw new ApiError(409, 'conflict', 'The conversation changed while mounting browser DOM. Inspect before starting again.');
    const avatarImages: Record<string, string> = {};
    let avatarBytes = 0;
    let unavailablePersonaAvatar: string | undefined;
    if (snapshot || selection.temporary) {
        const { selectedId: personaId, personas } = listPersonas(session);
        const builtInPersona = !personaId || personaId === 'user-default.png' && !personas.some((persona: { id: string }) => persona.id === personaId);
        try {
            const image = builtInPersona ? avatarImage(fs.readFileSync(path.join(serverDirectory, 'default/content/companion-user.png'))) : await sourcePersonaAvatarImage(session, personaId);
            avatarImages[`User Avatars/${personaId}`] = image;
            avatarBytes = Buffer.byteLength(image);
        } catch (error) {
            // Preserve the source missing-image identity until explicitly approved
            // automatic repair. Never substitute another account avatar at inspection.
            if (!(error instanceof ApiError) || error.status !== 404 && !(error.status === 422 && error.code === 'validation')) throw error;
            unavailablePersonaAvatar = personaId;
        }
    }
    if (selection.temporary) {
        const [, note] = new TemporaryChat().rows();
        return { chatRevision: undefined, groupContextDigest: undefined, avatarImages, unavailablePersonaAvatar,
            chatMessages: [{ index: 0, name: String(note.name), isUser: false, isSystem: true, html: String(note.mes) }] };
    }
    const members = new Set(conversation ? loadGroupCharactersSync(session, conversation.group).map(character => character.avatar.slice(0, -4)) : [selection.characterId!]);
    // Source getCharAvatarPath uses characters.at(undefined) before a group member is selected.
    // The complete catalog is already fenced by groupReviewContext.
    const firstCharacter = conversation ? listCharactersSync(session)[0] : undefined;
    if (firstCharacter) members.add(firstCharacter.avatar.slice(0, -4));
    for (const id of members) {
        const avatar = await readCharacterAvatar(session, id);
        const image = avatarImage(avatar.bytes);
        avatarBytes += Buffer.byteLength(image);
        if (avatarBytes > MAX_BROWSER_AVATAR_BYTES) throw new ApiError(413, 'validation', 'Selected browser avatar images exceed 24 MiB. Nothing has been truncated.');
        avatarImages[`characters/${avatar.fileName}`] = image;
    }
    if (!snapshot || !rendered) return { chatRevision: undefined, groupContextDigest: undefined, chatMessages: [], avatarImages };
    const views = new Map<number, string>((groupRendered?.views ?? []).map(view => [view.index, view.html]));
    return {
        chatRevision: rendered.revision, groupContextDigest, avatarImages, unavailablePersonaAvatar,
        chatMessages: rendered.messages.filter((row: Record<string, unknown>) => !Object.hasOwn(row, 'chat_metadata')).map((row: Record<string, unknown>) => ({
            index: Number(row.index) - (snapshot.headerPresent ? 1 : 0), name: String(row.name ?? ''), isUser: row.is_user === true, isSystem: row.is_system === true,
            html: views.get(Number(row.index)) ?? (typeof row.native_display_html === 'string' ? row.native_display_html : String(row.mes ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')),
        })),
    };
}

export function startTavernHelperBrowser(session: HeadlessSession, input: unknown, request: Request) {
    return getTavernHelperRuntime(session).admitBrowser(session, async () => {
        const body = requireObject(input, 'Browser execution admission');
        const prepared = await prepare(session, body.selection);
        if (body.expectedPlanDigest !== prepared.planDigest) throw new ApiError(409, 'conflict', 'Browser code changed after inspection. No realm was authorized.');
        const grant = readBrowserExecutionGrant(session);
        if (!grant.capabilities.includes('network')) throw new ApiError(409, 'conflict', 'Inspect and explicitly approve browser network access before starting a realm.');
        if (grant.capabilities.includes('generation') && !grant.capabilities.includes('data')) throw new ApiError(422, 'unsupported', 'Managed browser generation also requires explicit data approval.');
        if (grant.capabilities.includes('send') && (!grant.capabilities.includes('data') || !grant.capabilities.includes('generation'))) throw new ApiError(422, 'unsupported', 'Source sending requires independent send, data and generation approval.');
        if (grant.capabilities.includes('files') && !grant.capabilities.includes('data')) throw new ApiError(422, 'unsupported', 'Account file mutations and media deletion require explicit data approval.');
        if (grant.capabilities.includes('persona-auto') && !grant.capabilities.includes('data')) throw new ApiError(422, 'unsupported', 'Automatic Persona lifecycle requires independent persona-auto and data approval.');
        if (grant.capabilities.includes('live-chat') && !grant.capabilities.includes('data')) throw new ApiError(422, 'unsupported', 'Live chat publication requires explicit data approval.');
        if (prepared.requiredCapabilities.some(capability => !grant.capabilities.includes(capability))) throw new ApiError(409, 'conflict', 'This source package requires data approval for startup. Inspect and explicitly approve its required capabilities before starting a realm.');
        const documentFor = (channel: string) => browserExtensionDocument({
            bundle: prepared.bundle, startupModules: prepared.startupModules, settings: prepared.settings.settings, channel, readOnly: !grant.capabilities.includes('data'), browserContext: true, dataEnabled: grant.capabilities.includes('data'),
            locale: typeof body.locale === 'string' && body.locale.length <= 64 ? body.locale : 'en',
            generationState: { isSendPress: false, isGroupGenerating: false }, promptInjectionEnabled: grant.capabilities.includes('data') && grant.capabilities.includes('generation'),
            proxyPresetNames: grant.capabilities.includes('generation') && grant.capabilities.includes('data') ? readProxyPresetNames(session) : [],
            quickReplyCombined: prepared.quickReplyCombined,
            capabilities: grant.capabilities, nonce: crypto.randomBytes(16).toString('hex'), ...prepared.view,
        });
        const admitted = admitBrowserExecution(session, { admissionId: body.admissionId, expectedGrantRevision: body.expectedGrantRevision, plan: prepared.plan });
        if (!admitted.executionAuthorized) return admitted;
        const identity = { ownerId: admitted.owner.ownerId, executionId: admitted.owner.executionId, grantRevision: admitted.owner.grantRevision };
        const previous = contexts.get(account(session));
        previous?.abort.abort();
        const abort = new AbortController();
        const selection = prepared.plan.selection;
        const temporary = selection.temporary ? new TemporaryChat() : undefined;
        const current: BrowserContext = {
            identity, abort, settingsRevision: prepared.settings.revision, planDigest: prepared.planDigest, selection, temporary, state: Promise.resolve(), reviewRequired: false, ordinaryPublications: new Map(),
            manualUploads: new Map(),
            globalScriptsDigest: digest(prepared.plan.scripts.filter(script => script.scope === 'global')),
            generation: createBrowserGenerationService({ session, request, identity, selection, signal: abort.signal,
                persistentPromptsEnabled: grant.capabilities.includes('generation') && grant.capabilities.includes('data'),
                allowLiveTranscript: grant.capabilities.includes('live-chat') && grant.capabilities.includes('data') && grant.capabilities.includes('generation'),
                checkPlan: async () => { await checkPlan(session, current); },
                withMacroEffects: (publish, metadata, expectedGlobals) => serializeBrowserState(current, () => publishBrowserGenerationMacros(session, current, publish, metadata, expectedGlobals)),
                withTranscriptEffects: publish => serializeBrowserState(current, () => publishBrowserGenerationTranscript(session, current, publish)),
                withOrdinaryTranscriptEffects: (publish, record) => serializeBrowserState(current, () => publishBrowserOrdinaryTranscript(session, current, publish, record)),
                withOrdinaryPostCommit: (_record, operation) => serializeBrowserState(current, async () => { await checkPlanNow(session, current); return operation(); }),
                onOrdinarySettled(record) { current.ordinaryPublications.delete(record); },
                retireOrdinaryTranscript() { current.reviewRequired = true; current.abort.abort(); },
                assertSend() { checkOwner(session, identity, 'send'); },
                transcriptRevision: () => selectedChatSnapshot(session, selection).revision,
                assertActive() { checkOwner(session, identity, 'data', 'generation'); },
            }),
            character: createBrowserCharacterService({ session, identity, selection, characterAt: index => current.resource.characterAt(index), groupRevision: id => current.resource.groupRevision(id), signal: abort.signal, selectionNow: () => current.selection, assertActive() { checkOwner(session, identity); }, beforeCommit: async () => { await checkPlanNow(session, current); } }),
            preset: createBrowserPresetService({ session, identity, selection, signal: abort.signal, selectionNow: () => current.selection, assertActive() { checkOwner(session, identity); } }),
            persona: createBrowserPersonaService({ session, identity, selection, signal: abort.signal, selectionNow: () => current.selection, assertActive() { checkOwner(session, identity); }, beforeCommit: async () => { await checkPlanNow(session, current); } }),
            personaLifecycle: createBrowserPersonaLifecycle({ session, identity, signal: abort.signal,
                assertActive() { checkOwner(session, identity); },
                inspect: explicitId => inspectBrowserPersonaLifecycle(session, current, explicitId),
                validateCharacter(character) { if (character.avatar !== 'none' && !current.personaHook?.avatarIds?.includes(String(character.avatar))) throw new ApiError(400, 'validation', 'First-message avatar must remain in the inspected character catalog.'); },
                apply: (inspection, decision, emit, signal, explicitId) => applyBrowserPersonaLifecycle(session, current, inspection, decision, emit, signal, explicitId),
            }),
            chat: createBrowserChatService({ session, identity, selection, temporary, signal: abort.signal, selectionNow: () => current.selection, assertActive() { checkOwner(session, identity); }, beforeCommit: async () => { await checkPlanNow(session, current); } }),
            worldbook: createBrowserWorldbookService({ session, identity, selection, signal: abort.signal, selectionNow: () => current.selection, assertActive() { checkOwner(session, identity); }, beforeCommit: async () => { await checkPlanNow(session, current); } }),
            regex: createBrowserRegexService({ session, identity, selection, signal: abort.signal, selectionNow: () => current.selection, assertActive() { checkOwner(session, identity); }, beforeCommit: async () => { await checkPlanNow(session, current); } }),
            slash: createBrowserSlashService({ session, request, identity, selection, temporary, signal: abort.signal,
                allowSend: grant.capabilities.includes('send'),
                allowGeneration: grant.capabilities.includes('generation'),
                allowAvatarPicker: grant.capabilities.includes('files'),
                takeManualUploads: grant.capabilities.includes('files') ? urls => {
                    checkOwner(session, identity, 'files');
                    const receipts = urls.map(url => {
                        const receipt = current.manualUploads.get(url);
                        if (!receipt) throw new ApiError(409, 'conflict', 'Only unused uploads from this execution can be attached.');
                        return receipt;
                    });
                    for (const url of urls) current.manualUploads.delete(url);
                    return receipts;
                } : undefined,
                assertActive() { checkOwner(session, identity); if (current.reviewRequired) throw slashReviewRequired(current); },
                checkPlan: () => serializeBrowserState(current, async () => { await checkBrowserSlashPlan(session, current); }),
                withPromptOrderWrite: publish => serializeBrowserState(current, async () => {
                    await checkBrowserSlashPlan(session, current);
                    if (current.ordinaryPublications.size || current.personaLifecycle.isMutating()) throw new ApiError(409, 'conflict', 'Prompt changes require an idle browser.');
                    if (!publish()) return;
                    // Use the same bounded public projection as startup, not raw settings
                    // or the preset catalog. Do not replace locally staged extensions.
                    const expected = browserSettingsIdentity(session);
                    const snapshot = requireObject(await current.resource('openai.settings', {}), 'Chat Completion settings');
                    if (browserSettingsIdentity(session) !== expected || !Array.isArray(snapshot.prompt_order)) throw slashReviewRequired(current);
                    return snapshot.prompt_order;
                }),
                readSavedPresetState: async () => {
                    // The realm's initialization reader intentionally caches catalogs.
                    // Saved lifecycle events need a new bounded, revision-checked view.
                    const savedResource = createExtensionResourceReader(resourceApi(session, identity, request), abort.signal, {
                        isCurrent: () => { checkOwner(session, identity); return true; },
                    });
                    return { openai: await savedResource('openai.settings', {}), presets: await savedResource('presets.snapshot', {}) };
                },
                withVariableEffects: (publish, variables, expectedGlobals) => serializeBrowserState(current, () => publishBrowserSlashVariables(session, current, publish, variables, expectedGlobals)),
                withPersonaWrite: (type, revision, publish) => serializeBrowserState(current, async () => {
                    const plan = await checkBrowserSlashPlan(session, current);
                    if (current.personaLifecycle.isMutating() || current.ordinaryPublications.size || readPersonaSourceSnapshot(session).revision !== revision) {
                        throw new ApiError(409, 'conflict', 'Persona updates require the same idle, inspected Persona.');
                    }
                    const before = type === 'chat' || type === 'delete' && plan.chat ? personaChatIdentity(session, current.selection) : undefined;
                    if (before && before.revision !== plan.chat?.revision) throw slashReviewRequired(current);
                    publish();
                    const after = before && personaChatIdentity(session, current.selection);
                    if (after && after.digest !== before!.digest) throw slashReviewRequired(current);
                    const expected = after ? browserExecutionPlanDigest({ ...plan, chat: { ...plan.chat!, revision: after.revision } }) : current.planDigest;
                    const saved = readPersonaSourceSnapshot(session), settings = browserSettingsIdentity(session);
                    const prepared = await prepare(session, current.selection);
                    checkOwner(session, identity);
                    if (abort.signal.aborted || current.reviewRequired || prepared.planDigest !== expected || browserSettingsIdentity(session) !== settings
                        || after && selectedChatSnapshot(session, current.selection).revision !== after.revision) throw slashReviewRequired(current);
                    current.planDigest = expected;
                    return { revision: saved.revision, ...(after ? { chatRevision: after.revision } : {}) };
                }),
                withRetiringWrite: publish => serializeBrowserState(current, async () => {
                    await checkBrowserSlashPlan(session, current);
                    return publish();
                }),
                ...(grant.capabilities.includes('live-chat') && grant.capabilities.includes('data') ? {
                    withManualMessage: (index, message, publish) => serializeBrowserState(current, async () => {
                        const plan = await checkPlanNow(session, current);
                        checkOwner(session, identity);
                        return publishLiveChat(session, current, plan, { kind: 'manual', index, message, publish });
                    }),
                    withSlashSwipe: (index, message, deleted, publish) => serializeBrowserState(current, async () => {
                        const plan = await checkBrowserSlashPlan(session, current);
                        return publishLiveChat(session, current, plan, { kind: 'swipe', index, message, deleted, publish });
                    }),
                    withReasoning: (index, value, publish) => serializeBrowserState(current, async () => {
                        const plan = await checkBrowserSlashPlan(session, current);
                        return publishLiveChat(session, current, plan, { kind: 'reasoning', index, value, publish });
                    }),
                    withVisibility: (messageIds, hidden, publish) => serializeBrowserState(current, async () => {
                        const plan = await checkBrowserSlashPlan(session, current);
                        return publishLiveChat(session, current, plan, { kind: 'visibility', messageIds, hidden, publish });
                    }),
                    withSender: (index, change, publish) => serializeBrowserState(current, async () => {
                        const plan = await checkBrowserSlashPlan(session, current);
                        return publishLiveChat(session, current, plan, { kind: 'sender', index, change, publish });
                    }),
                    withPersonaSync: (ids, name, avatar, publish) => serializeBrowserState(current, async () => {
                        const plan = await checkBrowserSlashPlan(session, current);
                        return publishLiveChat(session, current, plan, { kind: 'persona-sync', ids, name, avatar, publish });
                    }),
                    withSlashDeletion: (ids, tainted, publish) => serializeBrowserState(current, async () => {
                        const plan = await checkBrowserSlashPlan(session, current);
                        return publishLiveChat(session, current, plan, { kind: 'deletion', ids, tainted, publish });
                    }),
                    withSystemMessage: publish => serializeBrowserState(current, async () => {
                        const plan = await checkBrowserSlashPlan(session, current);
                        const receipt = await publishLiveChat(session, current, plan, { kind: 'system', publish });
                        if (!receipt.message) throw new ApiError(409, 'conflict', 'Missing live system row. Inspect the transcript before continuing.');
                        return { ...receipt, message: receipt.message };
                    }),
                    withNarratorName: (name, publish) => serializeBrowserState(current, async () => {
                        const plan = await checkBrowserSlashPlan(session, current);
                        const { revision } = await publishLiveChat(session, current, plan, { kind: 'narrator-name', name, publish });
                        return { name, revision };
                    }),
                    withPickSeed: publish => serializeBrowserState(current, async () => {
                        const plan = await checkBrowserSlashPlan(session, current);
                        const { seed, revision } = await publishLiveChat(session, current, plan, { kind: 'reroll-pick', publish });
                        if (seed === undefined) throw new ApiError(409, 'conflict', 'Missing verified pick seed.');
                        return { seed, revision };
                    }),
                } : {}),
                ...(grant.capabilities.includes('live-chat') && grant.capabilities.includes('data') && grant.capabilities.includes('files') ? {
                    withMessageFileEffects: (messageId, fileIndex, publish) => serializeBrowserState(current, () => publishBrowserMessageEffects(session, current, messageId, { kind: 'file', index: fileIndex }, publish)),
                    withMessageMediaEffects: (messageId, mediaIndex, all, publish) => serializeBrowserState(current, () => publishBrowserMessageEffects(session, current, messageId, { kind: 'media', index: mediaIndex, all }, publish)),
                } : {}),
            }),
            resource: createExtensionResourceReader(resourceApi(session, identity, request), abort.signal, {
                ...(selection.groupId ? { selection: { kind: 'group' as const, id: selection.groupId, chatId: selection.chatId! } } : selection.characterId ? { selection: { kind: 'character' as const, id: selection.characterId, ...(selection.chatId ? { chatId: selection.chatId } : {}) } } : {}),
                sourcePersonas: true,
                extensionStates: true,
                freshChatReads: true,
                isCurrent: () => { checkOwner(session, identity); return true; },
            }),
        };
        contexts.set(account(session), current);
        let checking = false;
        const lease = setInterval(() => {
            if (checking || abort.signal.aborted || current.reviewRequired || current.slash.isRetired() || current.personaLifecycle.isMutating()) return;
            checking = true;
            void checkPlan(session, current).catch(() => { /* Keep the durable owner fenced until realm destruction acknowledgement. */ }).finally(() => { checking = false; });
        }, 1000);
        lease.unref();
        abort.signal.addEventListener('abort', () => clearInterval(lease), { once: true });
        return { ...admitted, document: documentFor(identity.executionId) };
    });
}
export function renewTavernHelperBrowser(session: HeadlessSession, input: unknown) {
    const identity = ownerIdentity(input);
    checkOwner(session, identity, 'dom');
    const current = contexts.get(account(session));
    if (!current || current.abort.signal.aborted || current.reviewRequired) throw new ApiError(409, 'conflict', 'This browser bridge has stopped or requires fresh approval. Destroy the realm before another action.', { retryable: false, ...(current?.reviewRequired ? { details: { requiresReview: true } } : {}) });
    return renewBrowserExecution(session, identity);
}
export function readyTavernHelperBrowser(session: HeadlessSession, input: unknown) {
    const identity = ownerIdentity(input);
    checkOwner(session, identity, 'dom');
    const current = contexts.get(account(session));
    if (!current || current.abort.signal.aborted || current.reviewRequired) throw new ApiError(409, 'conflict', 'This browser bridge has stopped or requires fresh approval. Destroy the realm before another action.');
    return readyBrowserExecution(session, identity);
}
export function stopTavernHelperBrowser(session: HeadlessSession, input: unknown) {
    const body = requireObject(input, 'Browser realm destruction acknowledgement');
    const identity = ownerIdentity(body);
    if (body.realmDestroyed !== true) throw new ApiError(409, 'conflict', 'Destroy the browser realm before acknowledging its stop.');
    const result = stopBrowserExecution(session, { ownerId: identity.ownerId, executionId: identity.executionId, realmDestroyed: true });
    const key = account(session), current = contexts.get(key);
    if (current?.identity.ownerId === identity.ownerId && current.identity.executionId === identity.executionId) { current.abort.abort(); contexts.delete(key); }
    return result;
}

function sourceGenerationContext(session: HeadlessSession, identity: OwnerIdentity): BrowserContext {
    const current = contexts.get(account(session));
    if (!current || current.identity.ownerId !== identity.ownerId || current.identity.executionId !== identity.executionId || current.identity.grantRevision !== identity.grantRevision) throw new ApiError(409, 'conflict', 'Unknown or retired source generation owner. Observe its permanent generation caller key; do not replay it.');
    return current;
}

/** Provider consent is never exposed as a realm resource operation. */
export async function decideTavernHelperBrowserGenerationConsent(session: HeadlessSession, input: unknown, action: 'prepare' | 'decide') {
    const fields = action === 'prepare' ? ['invocationId', 'callbackId'] : ['invocationId', 'callbackId', 'approvalToken', 'approve'];
    const body = requireObject(input, 'Source generation consent'), identity = ownerIdentity(body);
    if (Object.keys(body).some(key => !['ownerId', 'executionId', 'grantRevision', ...fields].includes(key))) throw new ApiError(400, 'validation', 'Unsupported source generation consent field.');
    checkOwner(session, identity, 'data', 'send', 'generation');
    const current = sourceGenerationContext(session, identity);
    if (current.abort.signal.aborted || current.reviewRequired) throw new ApiError(409, 'conflict', 'This source provider owner stopped or requires a fresh review.');
    return current.generation.consent(action, Object.fromEntries(fields.filter(field => Object.hasOwn(body, field)).map(field => [field, body[field]])));
}

function selectedAudioTarget(current: BrowserContext): { id: string; chatId: string; kind: 'character' | 'group'; selection: AudioSelection } {
    const { characterId, groupId, chatId } = current.selection;
    if (!chatId || Boolean(characterId) === Boolean(groupId)) throw new ApiError(409, 'conflict', 'Browser audio requires an approved selected conversation.');
    const kind = groupId ? 'group' : 'character';
    const id = groupId ?? characterId!;
    const selection: AudioSelection = groupId ? { groupId, chatId } : { characterId: id, chatId };
    return { id, chatId, kind, selection };
}
function browserAudioSnapshot(session: HeadlessSession, current: BrowserContext) {
    const settings = readNativeAudioSettings(session);
    const selected = current.selection.chatId && Boolean(current.selection.characterId) !== Boolean(current.selection.groupId) ? selectedAudioTarget(current) : undefined;
    return {
        settings,
        playlist: selected ? readNativeAudioPlaylist(session, selected.id, selected.chatId, selected.kind) : null,
        current: {
            bgm: readNativeSourceAudio(session, selected?.selection, 'bgm'),
            ambient: readNativeSourceAudio(session, selected?.selection, 'ambient'),
        },
    };
}
type BrowserAudioCommandRequest = { command: AudioChannelCommandInput; select?: boolean; importTracks?: NonNullable<AudioChannelCommandInput['track']>[] };
function browserAudioCommand(args: Record<string, unknown>): BrowserAudioCommandRequest {
    const action = args.action, channel = args.channel;
    if (action !== 'play' && action !== 'load' && action !== 'select' && action !== 'pause' && action !== 'resume' && action !== 'seek' || channel !== 'bgm' && channel !== 'ambient') throw new ApiError(400, 'validation', 'Audio command action or channel is invalid.');
    if (action === 'seek' ? typeof args.progress !== 'number' || !Number.isFinite(args.progress) || args.progress < 0 || args.progress > 100 : Object.hasOwn(args, 'progress')) throw new ApiError(400, 'validation', 'Only seek accepts a finite progress percentage from 0 to 100.');
    let command: AudioChannelCommandInput;
    if (action === 'play' || action === 'select' || action === 'load') {
        const track = requireObject(args.track, 'Audio command track');
        if (Object.keys(track).some(key => key !== 'title' && key !== 'url') || typeof track.title !== 'string' || typeof track.url !== 'string') throw new ApiError(400, 'validation', 'Audio play requires a title and URL.');
        command = { action: action === 'load' ? 'load' : 'play', channel, track: { title: track.title, url: track.url } };
    } else {
        if (Object.hasOwn(args, 'track') || Object.hasOwn(args, 'importTracks')) throw new ApiError(400, 'validation', 'Only audio play accepts a track or import list.');
        command = { action, channel, ...(action === 'seek' ? { progress: args.progress as number } : {}) };
    }
    if (!Object.hasOwn(args, 'importTracks')) return { command, select: action === 'select' };
    if (action !== 'play') throw new ApiError(400, 'validation', 'Only audio play accepts an import list.');
    if (!Array.isArray(args.importTracks) || args.importTracks.length < 1 || args.importTracks.length > 256) throw new ApiError(400, 'validation', 'Audio import requires between one and 256 tracks.');
    const importTracks = args.importTracks.map((value, index) => {
        const track = requireObject(value, `Audio import track ${index}`);
        if (Object.keys(track).some(key => key !== 'title' && key !== 'url') || typeof track.title !== 'string' || typeof track.url !== 'string') throw new ApiError(400, 'validation', 'Audio import tracks require a title and URL.');
        return { title: track.title, url: track.url };
    });
    if (importTracks[0].title !== command.track!.title || importTracks[0].url !== command.track!.url) throw new ApiError(400, 'validation', 'The audio import track must be the first track played.');
    return { command, importTracks };
}
function saveBrowserAudioPlaylist(session: HeadlessSession, current: BrowserContext, args: Record<string, unknown>) {
    const selected = selectedAudioTarget(current);
    return saveNativeAudioPlaylist(session, selected.id, selected.chatId, args, selected.kind);
}
async function dispatchBrowserAudioCommand(session: HeadlessSession, current: BrowserContext, identity: OwnerIdentity, request: BrowserAudioCommandRequest) {
    const { command, select, importTracks } = request;
    const selected = selectedAudioTarget(current);
    const playlist = importTracks || select ? readNativeAudioPlaylist(session, selected.id, selected.chatId, selected.kind) : undefined;
    const knownUrls = importTracks ? new Set(playlist![command.channel].map(item => item.url)) : undefined;
    const tracksToImport = importTracks?.filter(track => {
        if (knownUrls!.has(track.url)) return false;
        knownUrls!.add(track.url);
        return true;
    });
    if (tracksToImport && tracksToImport.length === 0) return browserAudioSnapshot(session, current);
    const dispatchCommand = tracksToImport ? { ...command, track: tracksToImport[0] } : select ? { ...command, track: playlist![command.channel].find(item => item.url === command.track!.url) ?? command.track } : command;
    let requiresReview = false;
    try {
        await dispatchNativeAudioCommand(session, selected.selection, dispatchCommand, () => {
            checkOwner(session, identity, 'data');
            checkOwner(session, identity, 'audio');
            if (current.abort.signal.aborted || current.selection.chatId !== selected.chatId || current.selection.characterId !== selected.selection.characterId || current.selection.groupId !== selected.selection.groupId) throw new ApiError(409, 'conflict', 'Browser audio owner or selection changed.');
        }, dispatchCommand.action === 'play' ? () => {
            if (tracksToImport) {
                const target = readNativeAudioPlaylist(session, selected.id, selected.chatId, selected.kind);
                saveNativeAudioPlaylist(session, selected.id, selected.chatId, { expectedRevision: target.revision, channel: command.channel, playlist: tracksToImport, operation: 'append' }, selected.kind);
                requiresReview = true;
                return;
            }
            const track = dispatchCommand.track;
            if (!track) throw new ApiError(400, 'validation', 'Audio play requires a track.');
            const currentPlaylist = readNativeAudioPlaylist(session, selected.id, selected.chatId, selected.kind);
            const index = currentPlaylist[command.channel].findIndex(item => item.url === track.url || !select && item.title === track.title);
            if (index >= 0 && (select || currentPlaylist[command.channel][index].title === track.title && currentPlaylist[command.channel][index].url === track.url)) return;
            const next = index < 0 ? [...currentPlaylist[command.channel], track] : currentPlaylist[command.channel].map((item, position) => position === index ? track : item);
            saveNativeAudioPlaylist(session, selected.id, selected.chatId, { expectedRevision: currentPlaylist.revision, channel: command.channel, playlist: next, operation: 'replace' }, selected.kind);
            requiresReview = true;
        } : undefined);
    } catch (error) {
        if (requiresReview) { current.reviewRequired = true; current.abort.abort(); }
        throw error;
    }
    checkOwner(session, identity, 'audio');
    const result = browserAudioSnapshot(session, current);
    if (requiresReview) { current.reviewRequired = true; current.abort.abort(); }
    return { ...result, ...(requiresReview ? { requiresReview: true } : {}) };
}
export async function dispatchTavernHelperBrowser(session: HeadlessSession, input: unknown) {
    const body = requireObject(input, 'Browser bridge request');
    if (typeof body.requestId !== 'string' || !body.requestId.length || body.requestId.length > 512 || body.requestId.includes('\0')) throw new ApiError(400, 'validation', 'Browser requestId must be nonempty bounded text.');
    const identity = ownerIdentity(body);
    const current = contexts.get(account(session));
    function generationError(error: unknown): unknown {
        if (!(error instanceof ApiError) || body.type !== 'resource' || typeof body.operation !== 'string' || !Object.hasOwn(BROWSER_GENERATION_OPERATIONS, body.operation) || !current || current.identity.ownerId !== identity.ownerId || current.identity.executionId !== identity.executionId || current.identity.grantRevision !== identity.grantRevision || !body.args || typeof body.args !== 'object' || Array.isArray(body.args)) return error;
        const observation = current.generation.observe((body.args as Record<string, unknown>).invocationId);
        return observation ? new ApiError(error.status, error.code, error.message, { retryable: false, details: { ...(error.details && typeof error.details === 'object' && !Array.isArray(error.details) ? error.details : {}), ...observation } }) : error;
    }
    try { checkOwner(session, identity); } catch (error) {
        // A fenced owner may observe only its retained compact unknown receipt, never a callback or source data.
        if (body.type === 'resource' && body.operation === 'slash.poll' && body.args && typeof body.args === 'object' && !Array.isArray(body.args)) {
            const args = body.args as Record<string, unknown>;
            if (Object.keys(args).every(key => key === 'invocationId' || key === 'taskId')
                && args.taskId === undefined && typeof args.invocationId === 'string'
                && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(args.invocationId)) {
                if (current && current.identity.ownerId === identity.ownerId && current.identity.executionId === identity.executionId && current.identity.grantRevision === identity.grantRevision) {
                    const failure = current.slash.observeFailure(args.invocationId);
                    if (failure) { current.abort.abort(); return { status: 'done', result: failure, error: failure.error }; }
                }
                const receipt = observeBrowserExecutionOperation(session, identity, { requestId: `slash:start:${args.invocationId}` });
                if (receipt) {
                    current?.abort.abort();
                    const failure = { code: 'unknown', message: 'This native message mutation has an unknown outcome and cannot be replayed. Inspect the selected message and any separately retained file operations before retrying.', retryable: false, requiresReview: true, ...(receipt.intent ? { nativeIntent: receipt.intent } : {}) };
                    const result = { state: 'error', requiresReview: true, error: failure };
                    return { status: 'done', result, error: failure };
                }
            }
        }
        throw generationError(error);
    }
    const slashObservation = body.type === 'resource' && (body.operation === 'slash.poll' || body.operation === 'slash.cancel');
    const generationObservation = body.type === 'resource' && body.operation === 'generation.poll';
    const personaObservation = body.type === 'resource' && ['personas.auto.poll', 'personas.auto.cancel', 'personas.select.poll', 'personas.select.cancel'].includes(String(body.operation));
    const operation = body.type === 'save' ? 'settings.save' : body.type === 'resource' && typeof body.operation === 'string' ? body.operation : '';
    const args = requireObject(operation === 'settings.save' ? body.patch : body.args, 'Browser bridge arguments');
    const sourceCharacterWrite = ['characters.select', 'chats.select', 'characters.source-settings', 'characters.duplicate', 'characters.source-delete', 'characters.source-create', 'characters.source-update'].includes(operation);
    if (current?.reviewRequired && (sourceCharacterWrite || ['audio.command', 'settings.save', 'scripts.transfer', 'display.mode.set'].includes(operation)) && typeof body.requestId === 'string') {
        const receipt = observeCompletedBrowserExecutionOperation(session, identity, { requestId: body.requestId, operation, args });
        if (receipt) return sourceCharacterWrite && receipt.result && typeof receipt.result === 'object' ? { ...receipt, result: { ...receipt.result, fresh: false } } : receipt;
    }
    if (!current || (current.abort.signal.aborted || current.reviewRequired) && !slashObservation && !(current.reviewRequired && (generationObservation || personaObservation)) || current.identity.ownerId !== identity.ownerId || current.identity.executionId !== identity.executionId) throw generationError(new ApiError(409, 'conflict', 'The browser bridge was not admitted by this server instance or has been fenced. Destroy the old realm; do not replay its requests.', { retryable: false, ...(current?.reviewRequired ? { details: { requiresReview: true } } : {}) }));
    if (body.type !== 'save' && body.type !== 'resource' || body.type === 'resource' && operation === 'settings.save'
        || !READ_OPERATIONS.has(operation) && !Object.hasOwn(BROWSER_GENERATION_OPERATIONS, operation)
        && !Object.hasOwn(BROWSER_CHARACTER_OPERATIONS, operation) && !Object.hasOwn(BROWSER_PRESET_OPERATIONS, operation)
        && !Object.hasOwn(BROWSER_PERSONA_OPERATIONS, operation) && !Object.hasOwn(BROWSER_PERSONA_LIFECYCLE_OPERATIONS, operation)
        && !Object.hasOwn(BROWSER_CHAT_OPERATIONS, operation) && !Object.hasOwn(BROWSER_WORLDBOOK_OPERATIONS, operation)
        && !Object.hasOwn(BROWSER_REGEX_OPERATIONS, operation) && !Object.hasOwn(BROWSER_SLASH_OPERATIONS, operation)
        && !Object.hasOwn(BROWSER_OFFICE_OPERATIONS, operation)
        && !['settings.save', 'macro.commit', 'files.upload', 'files.delete', 'attachments.link', 'attachments.change',
            'media.upload', 'media.delete', 'avatar-ui.geometry', 'display.mode.set', 'audio.settings.save', 'audio.playlist.save',
            'audio.command', 'scripts.transfer'].includes(operation)) {
        throw new ApiError(422, 'unsupported', 'This browser bridge operation has no authorized native consumer.');
    }
    if (operation.startsWith('audio.')) { checkOwner(session, identity, 'data'); checkOwner(session, identity, 'audio'); }
    if (Object.hasOwn(BROWSER_OFFICE_OPERATIONS, operation)) {
        if (body.type !== 'resource') throw new ApiError(400, 'validation', 'Office conversion requires a resource request.');
        return serializeBrowserState(current, async () => {
            await checkPlanNow(session, current);
            checkOwner(session, identity);
            const recheck = async () => { await checkPlanNow(session, current); checkOwner(session, identity); };
            if (operation === 'office.probe') {
                if (Object.keys(args).length) throw new ApiError(400, 'validation', 'office.probe accepts only empty arguments.');
                const result = await probeOfficeServerPlugin();
                await recheck();
                return { status: 'done', result };
            }
            if (Object.keys(args).some(key => key !== 'data') || !Object.hasOwn(args, 'data')) throw new ApiError(400, 'validation', 'office.parse requires only base64 data.');
            const result = await parseOfficeServerPlugin(args.data);
            await recheck();
            return { status: 'done', result };
        });
    }
    if (Object.hasOwn(BROWSER_PERSONA_LIFECYCLE_OPERATIONS, operation)) {
        const receipt = await current.personaLifecycle.dispatch(operation, args, body.requestId as string);
        const result = receipt.result as { state?: string; result?: { requiresReview?: boolean }; error?: unknown } | undefined;
        if (result?.state === 'done' && (result.result?.requiresReview || result.error)) { current.reviewRequired = true; current.abort.abort(); }
        return receipt;
    }
    // The persistent prompt mailbox polls even when no generation is running.
    // Observing it must not retire an otherwise healthy Persona publication;
    // registration changes, callback ACKs and provider admission remain fenced.
    if (current.personaLifecycle.isMutating() && operation !== 'generation.prompts.poll' && !(current.personaHook && (READ_OPERATIONS.has(operation) || operation === 'macro.commit'))) throw new ApiError(409, 'conflict', 'Automatic Persona publication is in progress; unrelated native mutations are fenced.');
    let historyBriefInput: { kind: 'character' | 'group'; id: string; fragments?: string[] } | undefined;
    let historyReadInput: { kind: 'character'; characterId: string; chatId: string } | { kind: 'group'; chatId: string } | undefined;
    if (operation === 'personas.avatars' && Object.keys(args).length) throw new ApiError(400, 'validation', 'personas.avatars accepts only empty arguments.');
    if (operation === 'history.brief') {
        const field = Object.hasOwn(args, 'groupId') ? 'groupId' : 'characterId';
        const { query } = args;
        if (Object.keys(args).some(key => key !== field && key !== 'query') || typeof args[field] !== 'string'
            || query !== undefined && (typeof query !== 'string' || query.length > 256)) {
            throw new ApiError(400, 'validation', 'history.brief requires a characterId or groupId and an optional search query up to 256 characters.');
        }
        const fragments = typeof query === 'string' ? query.toLowerCase().split(/\s+/).filter(Boolean) : undefined;
        if (fragments && fragments.length > 16) throw new ApiError(400, 'validation', 'Use at most 16 search terms.');
        historyBriefInput = { kind: field === 'groupId' ? 'group' : 'character', id: requireSafeId(args[field], field), fragments };
    } else if (operation === 'history.read') {
        if (args.kind === 'character') {
            if (Object.keys(args).length !== 3 || typeof args.characterId !== 'string' || typeof args.chatId !== 'string') throw new ApiError(400, 'validation', 'Character history.read requires only kind, characterId and chatId.');
            historyReadInput = { kind: 'character', characterId: requireSafeId(args.characterId, 'characterId'), chatId: requireSafeId(args.chatId, 'chatId') };
        } else if (args.kind === 'group') {
            if (Object.keys(args).length !== 2 || typeof args.chatId !== 'string') throw new ApiError(400, 'validation', 'Group history.read requires only kind and chatId.');
            historyReadInput = { kind: 'group', chatId: requireSafeId(args.chatId, 'chatId') };
        } else throw new ApiError(400, 'validation', 'history.read kind must be character or group.');
    }
    if (operation === 'audio.settings.save') {
        const allowed = ['expectedRevision', 'enabled', 'bgm', 'ambient'];
        if (Object.keys(args).some(key => !allowed.includes(key)) || typeof args.expectedRevision !== 'string' || !['enabled', 'bgm', 'ambient'].some(key => Object.hasOwn(args, key))) throw new ApiError(400, 'validation', 'Audio settings require an inspected revision and at least one setting.');
    } else if (operation === 'audio.playlist.save') {
        const allowed = ['expectedRevision', 'channel', 'playlist', 'operation'];
        if (Object.keys(args).some(key => !allowed.includes(key)) || typeof args.expectedRevision !== 'string' || args.channel !== 'bgm' && args.channel !== 'ambient' || !Array.isArray(args.playlist) || args.operation !== undefined && args.operation !== 'replace' && args.operation !== 'append') throw new ApiError(400, 'validation', 'Audio playlist requires a revision, channel, and track list.');
        selectedAudioTarget(current);
    } else if (operation === 'audio.command') {
        if (Object.keys(args).some(key => !['action', 'channel', 'track', 'importTracks', 'progress'].includes(key))) throw new ApiError(400, 'validation', 'Audio command arguments are invalid.');
        browserAudioCommand(args);
        selectedAudioTarget(current);
    }
    if (operation === 'attachments.inspect' || operation === 'attachments.link' || operation === 'attachments.change') {
        checkOwner(session, identity, 'files');
        const fields = operation === 'attachments.link' ? ['target', 'avatar', 'expectedRevision', 'attachment']
            : operation === 'attachments.change' ? ['target', 'avatar', 'expectedRevision', 'url', 'action'] : ['target', 'avatar'];
        if (Object.keys(args).some(key => !fields.includes(key)) || typeof args.target !== 'string'
            || args.avatar !== undefined && typeof args.avatar !== 'string'
            || operation !== 'attachments.inspect' && typeof args.expectedRevision !== 'string'
            || operation === 'attachments.link' && !args.attachment) throw new ApiError(400, 'validation', 'Attachment operations require a scoped target, an inspected revision for writes and a descriptor for linking.');
        const requestId = body.requestId;
        return serializeBrowserState(current, async () => {
            const plan = await checkPlanNow(session, current);
            checkOwner(session, identity, 'files');
            if (operation === 'attachments.inspect') return { status: 'done', result: inspectBrowserAttachments(session, current.selection, args) };
            const admitted = admitBrowserExecutionOperation(session, identity, { requestId, operation, args });
            if (!admitted.dispatchAuthorized) return admitted;
            let value: BrowserAttachmentLink;
            let published = false;
            try {
                await checkPlanNow(session, current);
                const mutate = operation === 'attachments.change' ? changeBrowserAttachment : linkBrowserAttachment;
                value = mutate(session, current.selection, args, () => {
                    checkOwner(session, identity, 'files');
                    if (current.abort.signal.aborted || current.reviewRequired) throw new ApiError(409, 'conflict', 'The attachment owner stopped before publication.');
                    published = true;
                });
                const expectedSettings = browserSettingsIdentity(session);
                retainOrdinarySettings(session, current, expectedSettings);
                const prepared = await prepare(session, current.selection);
                checkOwner(session, identity, 'files');
                const expectedPlan = args.target === 'chat' ? { ...plan, chat: prepared.plan.chat } : plan;
                if (current.abort.signal.aborted || prepared.planDigest !== browserExecutionPlanDigest(expectedPlan)
                    || args.target === 'chat' && prepared.plan.chat?.contentDigest !== plan.chat?.contentDigest
                    || browserSettingsIdentity(session) !== expectedSettings
                    || inspectBrowserAttachments(session, current.selection, args).revision !== value.revision) throw new ApiError(503, 'unknown', 'Attachment publication changed another approved input. Inspect saved state; do not replay.');
                current.planDigest = prepared.planDigest;
            } catch (error) {
                const failure = !published && error instanceof ApiError ? { code: error.code, message: error.message }
                    : { code: 'unknown', message: 'Attachment publication could not be confirmed. Inspect Data Bank metadata and uploaded files; do not replay.' };
                if (published || failure.code === 'unknown') { current.reviewRequired = true; current.abort.abort(); }
                return finishBrowserExecutionOperation(session, identity, { requestId, error: failure });
            }
            return finishBrowserExecutionOperation(session, identity, { requestId, result: value });
        });
    }
    if (operation === 'files.upload' || operation === 'files.delete') {
        checkOwner(session, identity, 'files');
        const fields = operation === 'files.upload' ? ['name', 'data'] : ['name'];
        if (Object.keys(args).length !== fields.length || fields.some(field => typeof args[field] !== 'string') || Object.keys(args).some(field => !fields.includes(field))) throw new ApiError(400, 'validation', 'File mutations require only a filename and, for upload, base64 data.');
    }
    if (operation === 'media.upload') {
        checkOwner(session, identity, 'files');
        const fields = ['dataBase64', 'format', 'subFolder', 'fileName'];
        if (Object.keys(args).length !== fields.length || fields.some(field => typeof args[field] !== 'string') || Object.keys(args).some(field => !fields.includes(field))) throw new ApiError(400, 'validation', 'Media upload requires only dataBase64, format, subFolder and fileName.');
    }
    if (operation === 'media.delete') {
        checkOwner(session, identity, 'files');
        if (Object.keys(args).length !== 1 || typeof args.url !== 'string') throw new ApiError(400, 'validation', 'Media deletion requires only a source account image URL.');
    }
    if (current.reviewRequired && generationObservation) {
        checkOwner(session, identity, 'generation');
        return { status: 'done', result: await current.generation.observeRetired(args) };
    }
    if (Object.hasOwn(BROWSER_SLASH_OPERATIONS, operation)) {
        // Settlement operations must finish an admitted retired plan; every new command must still match it.
        if (!['slash.poll', 'slash.ack', 'slash.cancel', 'slash.control'].includes(operation)) await serializeBrowserState(current, () => checkBrowserSlashPlan(session, current));
        const value = await current.slash.dispatch(operation, args);
        if (value && typeof value === 'object') {
            const reply = value as Record<string, unknown>;
            const error = reply.error && typeof reply.error === 'object' ? reply.error as Record<string, unknown> : undefined;
            const details = error?.details && typeof error.details === 'object' ? error.details as Record<string, unknown> : undefined;
            if (error?.code === 'unknown') {
                current.abort.abort();
                return { status: 'done', result: reply, error: { code: 'unknown', message: String(error.message ?? 'Native Slash effects may already be saved. Inspect saved state; do not automatically retry.') } };
            }
            if (reply.requiresReview === true || details?.requiresReview === true || error?.code === 'requires_review') {
                current.abort.abort();
                return { status: 'done', result: { ...reply, requiresReview: true } };
            }
        }
        return { status: 'done', result: value };
    }
    if (Object.hasOwn(BROWSER_CHAT_OPERATIONS, operation) || Object.hasOwn(BROWSER_WORLDBOOK_OPERATIONS, operation) || Object.hasOwn(BROWSER_REGEX_OPERATIONS, operation)) {
        return serializeBrowserState(current, async () => {
            const mutating = operation !== 'regex.inspect' && operation !== 'regex.source.inspect' && operation !== 'worldbooks.inspect' && operation !== 'worldbooks.bindings.inspect' && operation !== 'worldbooks.settings.inspect';
            try {
                const service = Object.hasOwn(BROWSER_REGEX_OPERATIONS, operation) ? current.regex : Object.hasOwn(BROWSER_WORLDBOOK_OPERATIONS, operation) ? current.worldbook : current.chat;
                if (current.temporary && service === current.chat) assertBrowserExecutionOwner(session, identity, 'live-chat');
                const receipt = await service.dispatch(operation, args, body.requestId as string);
                const result = receipt.result as { fresh?: boolean; requiresReview?: boolean } | undefined;
                if (mutating && (receipt.error || receipt.status !== 'done' || result?.fresh !== true || result.requiresReview !== false)) {
                    current.reviewRequired = true;
                    current.abort.abort();
                }
                return receipt;
            } catch (error) {
                if (mutating) {
                    current.reviewRequired = true;
                    current.abort.abort();
                }
                throw error;
            }
        });
    }
    if (Object.hasOwn(BROWSER_CHARACTER_OPERATIONS, operation) || Object.hasOwn(BROWSER_PRESET_OPERATIONS, operation) || Object.hasOwn(BROWSER_PERSONA_OPERATIONS, operation)) {
        return serializeBrowserState(current, async () => {
            await checkPlanNow(session, current);
            const livePersonaWrite = operation === 'personas.render' || operation === 'personas.view' || operation === 'personas.unlink';
            if (livePersonaWrite && (current.personaLifecycle.isMutating() || current.ordinaryPublications.size)) throw new ApiError(409, 'conflict', 'Updating the Persona list requires an idle browser.');
            const service = Object.hasOwn(BROWSER_CHARACTER_OPERATIONS, operation) ? current.character : Object.hasOwn(BROWSER_PERSONA_OPERATIONS, operation) ? current.persona : current.preset;
            const committing = operation === 'characters.commit' || sourceCharacterWrite || operation === 'characters.create' || operation === 'characters.delete' || operation === 'characters.import-raw' || operation === 'presets.commit' || operation === 'presets.create' || operation === 'presets.source.save' || operation === 'presets.source.delete' || operation === 'presets.source.rename' || operation === 'presets.source.update-list' || operation === 'presets.extensions.write' || operation === 'presets.template.select' || operation === 'personas.commit' || operation === 'personas.delete';
            try {
                const receipt = await service.dispatch(operation, args, body.requestId as string);
                if (livePersonaWrite && !receipt.error && receipt.status === 'done') {
                    const settings = browserSettingsIdentity(session);
                    await checkPlanNow(session, current);
                    checkOwner(session, identity);
                    if (settings !== browserSettingsIdentity(session)) throw slashReviewRequired(current);
                }
                const terminal = receipt.error || receipt.status !== 'done' || (receipt.result as { requiresReview?: boolean } | undefined)?.requiresReview;
                if (sourceCharacterWrite && terminal) current.reviewRequired = true;
                if ((committing && terminal) || (livePersonaWrite && receipt.error?.code === 'unknown')) current.abort.abort();
                return receipt;
            } catch (error) {
                if (sourceCharacterWrite) current.reviewRequired = true;
                if (committing || livePersonaWrite) current.abort.abort();
                throw error;
            }
        });
    }
    if (Object.hasOwn(BROWSER_GENERATION_OPERATIONS, operation)) {
        try {
            checkOwner(session, identity, 'generation');
            if (operation === 'generation.start' || operation === 'generation.models' || operation === 'generation.prompts.register') await checkPlan(session, current);
            const value = await current.generation.dispatch(operation, args);
            checkOwner(session, identity, 'generation');
            return { status: 'done', result: value };
        } catch (error) { throw generationError(error); }
    }
    if (operation === 'scripts.transfer') {
        // The source bundle sends only the selected library labels and script ID; selection remains server-owned.
        if (Object.keys(args).some(key => !['mode', 'source', 'target', 'id'].includes(key))) throw new ApiError(400, 'validation', 'Unexpected script transfer field.');
    } else if (operation === 'macro.commit') {
        if (Object.keys(args).some(key => !['scope', 'expectedRevision', 'variables', 'generation'].includes(key)) || args.scope !== 'global' && args.scope !== 'chat') throw new ApiError(400, 'validation', 'Macro effects require scope, expectedRevision, variables and an optional source generation callback binding only.');
        if (typeof args.expectedRevision !== 'string') throw new ApiError(400, 'validation', 'A macro variable revision is required.');
        requireObject(args.variables, 'Macro variables');
        if (args.scope === 'chat' && !current.temporary && (!(current.selection.characterId || current.selection.groupId) || !current.selection.chatId)) throw new ApiError(409, 'conflict', 'This browser owner has no approved conversation.');
    } else if (operation === 'display.mode.set') {
        validateBrowserChatDisplayMode(args);
    } else if (operation === 'avatar-ui.geometry') {
        validateBrowserAvatarUiGeometry(args);
    } else if (operation === 'tokens.count') {
        if (Object.keys(args).some(key => key !== 'text' && key !== 'padding') || typeof args.text !== 'string' || Object.hasOwn(args, 'padding') && (typeof args.padding !== 'number' || !Number.isFinite(args.padding))) throw new ApiError(400, 'validation', 'tokens.count requires text and an optional finite numeric padding only.');
    } else if (operation === 'tokens.trim') {
        if (Object.keys(args).some(key => !['text', 'limit', 'direction'].includes(key)) || typeof args.text !== 'string' || !(typeof args.limit === 'number' && Number.isFinite(args.limit) && args.limit > 0 || args.limit === 'Infinity') || args.direction !== undefined && typeof args.direction !== 'string') throw new ApiError(400, 'validation', 'tokens.trim requires text, a positive numeric limit (or Infinity) and an optional direction only.');
    } else if (operation === 'personas.image') {
        if (Object.keys(args).length !== 2 || typeof args.id !== 'string' || typeof args.revision !== 'string') throw new ApiError(400, 'validation', 'Expected a registered Persona ID and catalog revision.');
        requireSafeId(args.id, 'Persona avatar');
    } else if (operation === 'characters.refreshOne') {
        if (Object.keys(args).length !== 1 || typeof args.avatar !== 'string' || args.avatar.length > 256 || args.avatar !== args.avatar.trim() || !args.avatar.endsWith('.png')) throw new ApiError(400, 'validation', 'characters.refreshOne requires only a bounded safe avatar filename.');
        requireSafeId(args.avatar.slice(0, -4), 'avatar');
    } else if (operation === 'gallery.list') {
        checkOwner(session, identity, 'files');
        if (Object.entries(args).some(([key, value]) => !['char', 'group'].includes(key) || typeof value !== 'string' || Buffer.byteLength(value) > 512)) {
            throw new ApiError(400, 'validation', 'Gallery listing accepts only bounded char and group names.');
        }
    } else if (operation === 'media.read' || operation === 'files.readText' || operation === 'files.read') {
        if (Object.keys(args).length !== 1 || typeof args.url !== 'string') throw new ApiError(400, 'validation', 'Attachment reads require only a source account URL.');
    } else if (operation === 'presets.default') {
        checkOwner(session, identity, 'data');
        if (Object.keys(args).length !== 2 || typeof args.kind !== 'string' || !['chat-completion', 'context', 'instruct', 'sysprompt'].includes(args.kind)
            || typeof args.name !== 'string' || !args.name || args.name !== args.name.trim() || Buffer.byteLength(args.name) > 200
            || /[\\/:*?"<>|\x00-\x1f]/.test(args.name) || args.name.includes('..') || args.name.endsWith('.')) throw new ApiError(400, 'validation', 'Invalid default preset arguments.');
    } else if (operation !== 'settings.save' && operation !== 'files.upload' && operation !== 'files.delete' && operation !== 'media.upload' && operation !== 'media.delete' && operation !== 'history.brief' && operation !== 'history.read' && operation !== 'audio.settings.save' && operation !== 'audio.playlist.save' && operation !== 'audio.command' && operation !== 'scripts.transfer') {
        const field = operation === 'worldInfo.load' ? 'name' : undefined;
        if (Object.keys(args).some(key => key !== field)) throw new ApiError(400, 'validation', 'Unexpected browser resource arguments.');
        if (field) requireSafeId(args[field], field);
    }
    if (operation === 'audio.snapshot') {
        const value = await serializeBrowserState(current, async () => {
            await checkPlanNow(session, current);
            checkOwner(session, identity, 'data');
            checkOwner(session, identity, 'audio');
            const snapshot = browserAudioSnapshot(session, current);
            await checkPlanNow(session, current);
            checkOwner(session, identity, 'audio');
            return snapshot;
        });
        return { status: 'done', result: value };
    }
    if (READ_OPERATIONS.has(operation)) {
        return serializeBrowserState(current, async () => {
            await checkPlanNow(session, current);
            checkOwner(session, identity);
            const recheck = async () => { await checkPlanNow(session, current); checkOwner(session, identity); };
            if (operation === 'personas.image') {
                const verify = () => {
                    const catalog = listPersonas(session);
                    if (catalog.revision !== args.revision || !catalog.personas.some(row => row.id === args.id)) throw new ApiError(409, 'conflict', 'Persona changed before image publication.');
                };
                verify();
                const image = await sourcePersonaAvatarImage(session, args.id as string);
                await recheck();
                verify();
                return { status: 'done', result: image };
            }
            if (operation === 'gallery.list') {
                const active = () => checkOwner(session, identity, 'files');
                const result = await readSelectedGallery(session, current.selection, args.char, args.group, active);
                await recheck(); active();
                return { status: 'done', result };
            }
            if (operation === 'media.read') {
                // A removed attachment is a display error, not loss of the approved owner.
                let result;
                try { result = readSourceDisplayMedia(session, args.url as string); }
                catch (error) {
                    if (!(error instanceof ApiError) || error.status !== 404 || error.code !== 'not_found') throw error;
                    await recheck();
                    return { status: 'done', error: { code: error.code, message: error.message } };
                }
                await recheck();
                return { status: 'done', result };
            }
            const result = operation === 'history.brief' ? await (historyBriefInput!.kind === 'group' ? readBrowserGroupHistoryBrief : readBrowserHistoryBrief)(session, historyBriefInput!.id, recheck, historyBriefInput!.fragments)
                : operation === 'history.read' ? await readBrowserHistoryRows(session, historyReadInput!, recheck)
                : operation === 'display.snapshot' ? await readBrowserDisplaySnapshot(session, current.selection)
                : operation === 'avatar-ui.snapshot' ? readBrowserAvatarUiSnapshot(session)
                : operation === 'personas.avatars' ? readPersonaAvatarNames(session)
                : operation === 'files.readText' ? readSourceDisplayFileText(session, args.url as string)
                : operation === 'files.read' ? readSourceFile(session, args.url as string)
                : operation === 'attachments.snapshot' ? readBrowserAttachmentCatalog(session)
                : operation === 'tokens.count' ? await countSourceTokens(session, args as { text: string; padding?: number }, current.abort.signal)
                : operation === 'tokens.trim' ? await trimSourceTokens(session, { text: args.text as string, limit: args.limit === 'Infinity' ? Infinity : args.limit as number, direction: args.direction as string | undefined }, current.abort.signal)
                : current.temporary && operation === 'chat.snapshot' ? (() => {
                    const { messages, chatMetadata } = current.temporary.snapshot();
                    return { bound: true, temporary: true, chat: messages, chatMetadata };
                })()
                : current.temporary && (operation === 'characters.snapshot' || operation === 'characters.refresh') ? { ...await current.resource(operation, args) as object, temporary: true }
                : operation === 'macro.snapshot' ? { global: { ...readGlobalMacros(session), ...(current.personaHook?.staged ? { variables: current.personaHook.staged.globals } : {}) }, chat: current.temporary ? { revision: current.temporary.revision, variables: current.temporary.variables() } : (current.selection.groupId || current.selection.characterId) && current.selection.chatId ? { ...readLocalMacros(session, current.selection.groupId ?? current.selection.characterId!, current.selection.chatId, current.selection.groupId ? 'group' : 'character'), ...(current.personaHook?.staged ? { variables: current.personaHook.staged.metadata.variables ?? {} } : {}) } : null, context: await readBrowserMacroContext(session, current.selection, current.temporary) }
                    : await current.resource(operation, args);
            await recheck();
            if (historyBriefInput?.fragments && Array.isArray(result)) {
                // Search returns just matching previews. Ordinary history retains exact rows and missing slots.
                const matches = result.filter(row => row.match);
                for (const row of matches) {
                    const text = String(row.mes ?? '');
                    row.mes = text.length > 400 ? '...' + text.slice(-400) : text;
                }
                return { status: 'done', result: matches };
            }
            return { status: 'done', result };
        });
    }
    const requestId = body.requestId;
    const mutate = async () => {
        checkOwner(session, identity);
        if (current.abort.signal.aborted) throw new ApiError(409, 'conflict', 'This browser bridge has stopped.');
        if (operation === 'scripts.transfer') await checkPlanNow(session, current);
        if (operation === 'files.upload' || operation === 'files.delete' || operation === 'media.upload' || operation === 'media.delete') {
            await checkPlanNow(session, current);
            checkOwner(session, identity, 'files');
        }
        const avatarSettingsIdentity = operation === 'avatar-ui.geometry' ? browserSettingsIdentity(session) : undefined;
        const displaySettingsIdentity = operation === 'display.mode.set' ? browserSettingsIdentity(session) : undefined;
        const admitted = admitBrowserExecutionOperation(session, identity, { requestId, operation, args });
        if (!admitted.dispatchAuthorized) return admitted;
        let value: unknown;
        let requiresScriptReview = false;
        try {
            if (operation === 'settings.save' && Object.hasOwn(args, 'script')) {
                requireObject(args.script, 'Global scripts');
                // Validate the complete replacement before saving. Metadata-only
                // edits retain approval; code/name/info and membership bind review.
                requiresScriptReview = digest(browserScripts([{ scope: 'global', data: args }], current.selection)) !== current.globalScriptsDigest;
            }
            // Receipt admission performs durable I/O. Revalidate the reviewed source after it,
            // directly before the synchronous, owner-fenced media mutation.
            if (operation === 'media.upload' || operation === 'media.delete') await checkPlanNow(session, current);
            if (operation.startsWith('audio.')) { await checkPlanNow(session, current); checkOwner(session, identity, 'data'); checkOwner(session, identity, 'audio'); }
            value = operation === 'audio.settings.save'
                ? saveNativeAudioSettings(session, args)
                : operation === 'audio.playlist.save' ? saveBrowserAudioPlaylist(session, current, args)
                : operation === 'audio.command' ? await dispatchBrowserAudioCommand(session, current, identity, browserAudioCommand(args))
                : operation === 'settings.save' ? saveExtensionSettings(session, EXTENSION_ID, args, current.settingsRevision)
                : operation === 'files.upload' ? writeSourceFile(session, args.name as string, args.data as string, () => checkOwner(session, identity, 'files'))
                : operation === 'media.upload' ? writeSourceMedia(session, args as Parameters<typeof writeSourceMedia>[1], () => checkOwner(session, identity, 'files'))
                : operation === 'files.delete' ? removeSourceFile(session, args.name as string, () => checkOwner(session, identity, 'files'))
                : operation === 'media.delete' ? removeSourceMedia(session, args.url as string, () => checkOwner(session, identity, 'files'))
                : operation === 'display.mode.set' ? await commitBrowserChatDisplayMode(session, current, args, displaySettingsIdentity!)
                : operation === 'macro.commit' ? await commitBrowserMacros(session, current, args)
                : operation === 'scripts.transfer' ? await transferTavernHelperScript(session, current.selection, args, () => {
                    if (current.abort.signal.aborted) throw new ApiError(409, 'conflict', 'This browser bridge has stopped.');
                    checkOwner(session, identity);
                }, async () => { await checkPlanNow(session, current); })
                    : operation === 'avatar-ui.geometry' ? await commitBrowserAvatarGeometry(session, current, args, avatarSettingsIdentity!) : await current.resource(operation, args);
            if (operation === 'settings.save' && Object.hasOwn(args, 'audio') && readBrowserExecutionGrant(session).capabilities.includes('audio')) {
                const { enabled, bgm, ambient } = readNativeAudioSettings(session);
                configureNativeAudioPlayer(session, { settings: { enabled, bgm, ambient } });
            }
            if (operation === 'media.upload' || operation === 'media.delete') {
                try { await checkPlanNow(session, current); } catch (error) {
                    if (operation === 'media.upload' || value === true) throw new ApiError(503, 'unknown', 'Media mutation could not be confirmed. Inspect it before retrying.');
                    throw error;
                }
            }
            if (requiresScriptReview) value = { ...value as object, requiresReview: true };
        } catch (error) {
            const failure = error instanceof ApiError ? { code: error.code, message: error.message } : { code: 'unknown', message: 'Browser mutation failed or its result is uncertain. Inspect state before another action.' };
            const receipt = finishBrowserExecutionOperation(session, identity, { requestId, error: failure });
            if (operation === 'scripts.transfer' && failure.code === 'unknown') current.reviewRequired = true;
            if ((operation === 'media.upload' || operation === 'media.delete' || operation === 'audio.command' || operation === 'scripts.transfer') && failure.code === 'unknown') current.abort.abort();
            return receipt;
        }
        if (operation === 'audio.playlist.save') value = { ...requireObject(value, 'Audio playlist result'), requiresReview: true };
        checkOwner(session, identity);
        // An uncertain receipt write escapes to the caller; never attempt it a second time in a catch block.
        const result = finishBrowserExecutionOperation(session, identity, { requestId, result: value });
        // Only a fresh, durably acknowledged upload can back one manual message.
        if (operation === 'files.upload' || operation === 'media.upload') {
            const url = operation === 'files.upload' ? '/users/files/' + value : String(value);
            const data = (operation === 'files.upload' ? args.data : args.dataBase64) as string;
            current.manualUploads.delete(url);
            if (current.manualUploads.size >= 100) current.manualUploads.delete(current.manualUploads.keys().next().value!);
            current.manualUploads.set(url, { digest: crypto.createHash('sha256').update(data, 'base64').digest('hex'), bytes: Buffer.byteLength(data, 'base64') });
        } else if (operation === 'files.delete') current.manualUploads.delete('/users/files/' + args.name);
        else if (operation === 'media.delete') current.manualUploads.delete(String(args.url));
        if (operation === 'audio.playlist.save') { current.reviewRequired = true; current.abort.abort(); }
        if (operation === 'scripts.transfer') { current.reviewRequired = true; current.abort.abort(); }
        if (operation === 'settings.save') {
            current.settingsRevision = (value as { revision: string }).revision;
            if (requiresScriptReview) { current.reviewRequired = true; current.abort.abort(); }
        }
        return result;
    };
    return operation.startsWith('audio.') || operation === 'macro.commit' || operation === 'avatar-ui.geometry' || operation === 'display.mode.set' || operation === 'files.upload' || operation === 'files.delete' || operation === 'media.upload' || operation === 'media.delete' || operation === 'scripts.transfer' ? serializeBrowserState(current, mutate) : mutate();
}
