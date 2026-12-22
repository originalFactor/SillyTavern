import type { NativeHelperHost } from './tavern-helper-host-types.js';
import type { NativeSlashArguments } from './slash-runtime/index.js';
import { findNativeSlashCharacter } from './slash-character-lookup.js';
import { readCharacter } from './session.js';
import { saveCharacter } from './character-management.js';
import { readNativeSlashCharacterImage } from './slash-character-avatar.js';

export const NATIVE_SLASH_CHARACTER_FIELDS = {
    name: 'name', description: 'description', firstMessage: 'first_mes', personality: 'personality', scenario: 'scenario',
    messageExamples: 'mes_example', creatorNotes: 'creator_notes', systemPrompt: 'system_prompt',
    postHistoryInstructions: 'post_history_instructions', creator: 'creator', characterVersion: 'character_version', tags: 'tags',
} as const;
const characterFields = Object.entries(NATIVE_SLASH_CHARACTER_FIELDS);
export const SLASH_CHARACTER_FORM_FIELDS = [...Object.keys(NATIVE_SLASH_CHARACTER_FIELDS), 'world', 'talkativeness', 'favorite', 'depthPrompt', 'depthPromptDepth', 'depthPromptRole', 'avatar', 'avatarPromptResize'];

export function updatedSlashCharacterCard(raw: Record<string, any>, args: Record<string, unknown>, image?: Buffer) {
    const extensionFields = args.world !== undefined || args.favorite !== undefined || args.depthPrompt !== undefined || args.depthPromptDepth !== undefined || args.depthPromptRole !== undefined;
    const talkativeness = args.talkativeness === undefined ? NaN : parseFloat(String(args.talkativeness));
    if (!image && !extensionFields && Number.isNaN(talkativeness) && !characterFields.some(([argument]) => args[argument] !== undefined)) return null;
    const card = structuredClone(raw);
    // V1 stays V1. Versioned cards retain both the source top-level fields and their authoritative data fields.
    const data = card.data && typeof card.data === 'object' && !Array.isArray(card.data) ? card.data : card;
    for (const [argument, field] of characterFields) {
        const value = args[argument];
        if (value === undefined) continue;
        card[field] = data[field] = field === 'tags' ? String(value).split(',').map(tag => tag.trim()).filter(Boolean) : value;
    }
    if (extensionFields || !Number.isNaN(talkativeness)) {
        const extensions = data.extensions && typeof data.extensions === 'object' && !Array.isArray(data.extensions) ? data.extensions : {};
        data.extensions = extensions;
        if (args.world !== undefined) extensions.world = args.world;
        if (!Number.isNaN(talkativeness)) card.talkativeness = extensions.talkativeness = Number.isFinite(talkativeness) ? talkativeness : null;
        if (args.favorite !== undefined) card.fav = extensions.fav = ['on', 'true', '1'].includes(String(args.favorite).trim().toLowerCase());
        if (args.depthPrompt !== undefined || args.depthPromptDepth !== undefined || args.depthPromptRole !== undefined) {
            const depth = extensions.depth_prompt && typeof extensions.depth_prompt === 'object' && !Array.isArray(extensions.depth_prompt) ? extensions.depth_prompt : {};
            extensions.depth_prompt = depth;
            if (args.depthPrompt !== undefined) depth.prompt = args.depthPrompt;
            if (args.depthPromptDepth !== undefined) {
                const value = parseInt(String(args.depthPromptDepth));
                depth.depth = Number.isNaN(value) ? null : value;
            }
            if (args.depthPromptRole !== undefined) depth.role = args.depthPromptRole;
        }
    }
    return card;
}

/** Source field mapping over one inspected PNG; UI-dependent inputs fail before any publication. */
export async function updateNativeSlashCharacter(host: NativeHelperHost, args: NativeSlashArguments): Promise<string> {
    host.assertActive();
    for (const key of ['char', ...SLASH_CHARACTER_FORM_FIELDS]) {
        if (args[key] !== undefined && typeof args[key] !== 'string') throw Error(`${key} must be text, not a closure or array.`);
    }
    const selection = host.selection();
    if (!args.char && !selection.characterId) {
        host.diagnostic('No character selected and no char argument provided.');
        return '';
    }
    const target = await findNativeSlashCharacter(host, args.char as string || `${selection.characterId}.png`);
    host.assertActive();
    if (!target) {
        host.diagnostic(`Character "${args.char}" not found.`);
        return '';
    }
    const session = host.session();
    const current = await readCharacter(session, target.id);
    host.assertActive();
    const image = await readNativeSlashCharacterImage(host, args, 'char-update');
    host.assertActive();
    const card = updatedSlashCharacterCard(current.raw, args, image);
    if (!card) {
        host.diagnostic('No fields provided to update.');
        return current.avatar;
    }
    host.assertActive();
    const saved = await saveCharacter(session, { characterId: current.id, card, image, create: false, expectedRevision: current.revision, assertActive: () => host.assertActive() });
    host.assertActive();
    const character = { ...saved.raw, ...saved.data, data: saved.raw.data ?? saved.data, name: saved.name, avatar: saved.avatar, shallow: false,
        ...(saved.id === selection.characterId ? { chat: selection.chatId } : {}) };
    await host.emit('character_edited', [{ detail: { id: String(target.index), character } }]);
    host.assertActive();
    host.diagnostic(`Character "${saved.name}" updated successfully.`);
    return saved.avatar;
}
