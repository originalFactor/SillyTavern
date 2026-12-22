import crypto from 'node:crypto';
import { ApiError, requireSafeId } from './contract.js';
import { readCharacter, readSettings, writeSettings, type HeadlessSession } from './session.js';
import { editableSettings } from './macro-management.js';
import type { HelperSelection } from './tavern-helper-runtime-types.js';
import { publicConfiguration } from './redaction.js';
import { defaultReasoningSettings } from './prompt-runtime/compat/reasoning-defaults.js';

export type BrowserDisplaySnapshot = {
    character?: { id: string; avatar: string; name: string };
    groupId?: string;
    powerUser: {
        autoFixGeneratedMarkdown?: boolean;
        encodeTags?: boolean;
        allowName2Display?: boolean;
        showUserPromptBias?: boolean;
        userPromptBias?: string;
        reasoningPrefix?: string;
        reasoningSuffix?: string;
        markdownEscapeStrings?: string;
        forbidExternalMedia?: boolean;
        externalMediaAllowedOverrides?: string[];
        externalMediaForbiddenOverrides?: string[];
        creatorNotesGlobalStyleAvatars: string[];
        chatDisplay: 0 | 1 | 2;
        chatDisplayRevision: string;
    };
};
const digest = (value: unknown) => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
function chatDisplayRevision(mode: number): string { return digest({ mode }); }
function storedChatDisplay(value: unknown): 0 | 1 | 2 {
    if (value == null) return 0;
    if (value !== 0 && value !== 1 && value !== 2) throw new ApiError(422, 'storage', 'Stored chat display mode is invalid.');
    return value;
}
export function validateBrowserChatDisplayMode(args: Record<string, unknown>): void {
    if (Object.keys(args).length !== 2 || Object.keys(args).some(key => !['mode', 'expectedRevision'].includes(key))
        || !Number.isInteger(args.mode) || (args.mode as number) < 0 || (args.mode as number) > 2 || typeof args.expectedRevision !== 'string' || !/^[a-f0-9]{64}$/.test(args.expectedRevision)) {
        throw new ApiError(400, 'validation', 'Chat display mode requires only an integer mode from 0 to 2 and a SHA-256 snapshot revision.');
    }
}
export function saveBrowserChatDisplayMode(session: HeadlessSession, args: Record<string, unknown>, assertActive: () => void) {
    validateBrowserChatDisplayMode(args);
    return saveChatDisplayMode(session, args.mode as 0 | 1 | 2, assertActive, args.expectedRevision as string);
}

// Native Slash reads and publishes synchronously. Browser callers must also
// match the revision of the snapshot rendered in their isolated realm.
export function saveChatDisplayMode(session: HeadlessSession, mode: 0 | 1 | 2, assertActive: () => void, expectedRevision?: string) {
    const settings = editableSettings(session), power = settings.power_user;
    const current = storedChatDisplay(power.chat_display);
    if (expectedRevision !== undefined && chatDisplayRevision(current) !== expectedRevision) throw new ApiError(409, 'conflict', 'Chat display mode changed. Read a fresh display snapshot before saving.');
    if (mode === current) {
        assertActive();
        return { mode, revision: expectedRevision ?? chatDisplayRevision(mode) };
    }
    const nextPower = { ...power, chat_display: mode };
    // Upstream infers click editing once at load, not on each layout change.
    // Preserve that value before a refresh can infer it from the new layout.
    if (power.click_to_edit === undefined && (current === 2 || mode === 2)) nextPower.click_to_edit = current === 2;
    const next = { ...settings, power_user: nextPower };
    const expected = digest(next);
    assertActive();
    try {
        writeSettings(session.directories, next);
        assertActive();
        if (digest(readSettings(session.directories)) !== expected) throw new Error('Native settings changed during chat display publication.');
    } catch {
        throw new ApiError(503, 'unknown', 'Chat display mode may already be saved. Inspect native settings before retrying.');
    }
    return { mode, revision: chatDisplayRevision(mode) };
}

const MAX_BYTES = 1_048_576;
const MAX_TEXT_BYTES = 65_536;

function displayString(value: unknown, label: string): string | undefined {
    if (value === undefined) return undefined;
    if (typeof value !== 'string' || Buffer.byteLength(value) > MAX_TEXT_BYTES) throw new ApiError(422, 'storage', `Stored ${label} is invalid or exceeds 64 KiB.`);
    return value;
}

function displayBoolean(value: unknown, label: string): boolean | undefined {
    if (value === undefined) return undefined;
    if (typeof value !== 'boolean') throw new ApiError(422, 'storage', `Stored ${label} must be a boolean.`);
    return value;
}

function displayStringArray(value: unknown, label: string): string[] | undefined {
    if (value === undefined) return undefined;
    if (!Array.isArray(value) || value.some(entry => typeof entry !== 'string' || Buffer.byteLength(entry) > MAX_TEXT_BYTES)) throw new ApiError(422, 'storage', `Stored ${label} must be an array of strings, each at most 64 KiB.`);
    return value.slice();
}

/** Read only public renderer inputs for the owner-approved selection; never read transcript data. */
export async function readBrowserDisplaySnapshot(session: HeadlessSession, selection: HelperSelection): Promise<BrowserDisplaySnapshot> {
    const characterId = selection.characterId === undefined ? undefined : requireSafeId(selection.characterId, 'characterId');
    const settings = readSettings(session.directories);
    const character = characterId ? await readCharacter(session, characterId) : undefined;
    if (character && (character.id !== characterId || character.avatar !== `${characterId}.png`)) throw new ApiError(409, 'conflict', 'The approved display character changed. Reload the conversation.');

    const power = settings.power_user;
    if (!power || typeof power !== 'object' || Array.isArray(power)) throw new ApiError(422, 'storage', 'Stored display settings are invalid.');
    const reasoning = power.reasoning;
    if (reasoning !== undefined && (!reasoning || typeof reasoning !== 'object' || Array.isArray(reasoning))) throw new ApiError(422, 'storage', 'Stored reasoning display settings are invalid.');
    const reasoningSettings = { ...defaultReasoningSettings, ...reasoning };
    const accountStorage = settings.accountStorage;
    if (accountStorage !== undefined && (!accountStorage || typeof accountStorage !== 'object' || Array.isArray(accountStorage))) throw new ApiError(422, 'storage', 'Stored account storage is invalid.');
    const creatorNotesGlobalStyleAvatars: string[] = [];
    if (accountStorage) {
        const prefix = 'AllowGlobalStyles-';
        for (const key in accountStorage) {
            if (Object.hasOwn(accountStorage, key) && key.startsWith(prefix) && String(accountStorage[key]) === 'true') creatorNotesGlobalStyleAvatars.push(key.slice(prefix.length));
        }
    }
    const chatDisplay = storedChatDisplay(power.chat_display);

    const projection = publicConfiguration({
        ...(character ? { character: { id: character.id, avatar: character.avatar, name: character.name } } : {}),
        ...(selection.groupId ? { groupId: requireSafeId(selection.groupId, 'groupId') } : {}),
        powerUser: {
            autoFixGeneratedMarkdown: displayBoolean(power.auto_fix_generated_markdown, 'auto_fix_generated_markdown'),
            encodeTags: displayBoolean(power.encode_tags, 'encode_tags'),
            allowName2Display: displayBoolean(power.allow_name2_display, 'allow_name2_display'),
            showUserPromptBias: displayBoolean(power.show_user_prompt_bias, 'show_user_prompt_bias'),
            userPromptBias: displayString(power.user_prompt_bias, 'user_prompt_bias'),
            reasoningPrefix: displayString(reasoningSettings.prefix, 'reasoning.prefix'),
            reasoningSuffix: displayString(reasoningSettings.suffix, 'reasoning.suffix'),
            markdownEscapeStrings: displayString(power.markdown_escape_strings, 'markdown_escape_strings'),
            forbidExternalMedia: displayBoolean(power.forbid_external_media, 'forbid_external_media'),
            externalMediaAllowedOverrides: displayStringArray(power.external_media_allowed_overrides, 'external_media_allowed_overrides'),
            externalMediaForbiddenOverrides: displayStringArray(power.external_media_forbidden_overrides, 'external_media_forbidden_overrides'),
            creatorNotesGlobalStyleAvatars,
            chatDisplay,
            chatDisplayRevision: chatDisplayRevision(chatDisplay),
        },
    }) as BrowserDisplaySnapshot;
    const encoded = JSON.stringify(projection);
    if (Buffer.byteLength(encoded) > MAX_BYTES) throw new ApiError(413, 'validation', 'Browser display snapshot exceeds 1 MiB. Nothing has been truncated.');
    return JSON.parse(encoded) as BrowserDisplaySnapshot;
}
