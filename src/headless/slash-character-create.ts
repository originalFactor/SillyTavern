import sanitize from 'sanitize-filename';
import { humanizedDateTime } from '../util.js';
import { ApiError, requireSafeId } from './contract.js';
import { findAvailableCharacterId, saveCharacter } from './character-management.js';
import { NATIVE_SLASH_CHARACTER_FIELDS } from './slash-character-update.js';
import { readNativeSlashCharacterImage } from './slash-character-avatar.js';
import { getWorldBook } from './world-info-management.js';
import type { NativeHelperHost } from './tavern-helper-host-types.js';
import type { NativeSlashArguments } from './slash-runtime/index.js';

/** Source characters.js conversion: retain original imported books, otherwise embed native WI entries. */
function characterBook(name: string, book: { originalData?: unknown; entries: Record<string, Record<string, unknown>> }) {
    if (book.originalData) return book.originalData;
    return { name, entries: Object.values(book.entries).map(entry => ({
        id: entry.uid, keys: entry.key, secondary_keys: entry.keysecondary, comment: entry.comment, content: entry.content,
        constant: entry.constant, selective: entry.selective, insertion_order: entry.order, enabled: !entry.disable,
        position: entry.position == 0 ? 'before_char' : 'after_char', use_regex: true,
        extensions: {
            ...(entry.extensions && typeof entry.extensions === 'object' ? entry.extensions : {}), position: entry.position, exclude_recursion: entry.excludeRecursion, display_index: entry.displayIndex,
            probability: entry.probability ?? null, useProbability: entry.useProbability ?? false, depth: entry.depth ?? 4,
            selectiveLogic: entry.selectiveLogic ?? 0, outlet_name: entry.outletName ?? '', group: entry.group ?? '',
            group_override: entry.groupOverride ?? false, group_weight: entry.groupWeight ?? null,
            prevent_recursion: entry.preventRecursion ?? false, delay_until_recursion: entry.delayUntilRecursion ?? false,
            scan_depth: entry.scanDepth ?? null, match_whole_words: entry.matchWholeWords ?? null,
            use_group_scoring: entry.useGroupScoring ?? false, case_sensitive: entry.caseSensitive ?? null,
            automation_id: entry.automationId ?? '', role: entry.role ?? 0, vectorized: entry.vectorized ?? false,
            sticky: entry.sticky ?? null, cooldown: entry.cooldown ?? null, delay: entry.delay ?? null,
            match_persona_description: entry.matchPersonaDescription ?? false, match_character_description: entry.matchCharacterDescription ?? false,
            match_character_personality: entry.matchCharacterPersonality ?? false, match_character_depth_prompt: entry.matchCharacterDepthPrompt ?? false,
            match_scenario: entry.matchScenario ?? false, match_creator_notes: entry.matchCreatorNotes ?? false,
            triggers: entry.triggers ?? [], ignore_budget: entry.ignoreBudget ?? false,
        },
    })) };
}

export function buildSlashCharacterCard(session: ReturnType<NativeHelperHost['session']>, name: string, args: Record<string, unknown>, host: Pick<NativeHelperHost, 'diagnostic'>) {
    const fields = Object.fromEntries(Object.entries(NATIVE_SLASH_CHARACTER_FIELDS).map(([argument, field]) => [field, String(args[argument] ?? '')]));
    const talkativeness = args.talkativeness === '' ? 0.5 : String(args.talkativeness ?? '0.5');
    const fav = ['on', 'true', '1'].includes(String(args.favorite).trim().toLowerCase());
    const depth = Number(args.depthPromptDepth ?? '4');
    const extensions = { talkativeness, fav, world: args.world ?? '', depth_prompt: {
        prompt: args.depthPrompt ?? '', depth: Number.isNaN(depth) ? 4 : depth, role: args.depthPromptRole ?? 'system',
    } };
    let embeddedBook: unknown;
    if (args.world) {
        try {
            embeddedBook = characterBook(String(args.world), getWorldBook(session, args.world).book);
        } catch (error) {
            if (!(error instanceof ApiError) || error.code !== 'not_found') throw error;
            host.diagnostic(`World Info "${args.world}" was not found; the character retains its link without an embedded book.`);
        }
    }
    const data = { ...fields, name, tags: String(args.tags ?? '').split(',').map(tag => tag.trim()).filter(Boolean),
        alternate_greetings: [], extensions, ...(embeddedBook === undefined ? {} : { character_book: embeddedBook }) };
    const card = { name, description: fields.description, personality: fields.personality, scenario: fields.scenario,
        first_mes: fields.first_mes, mes_example: fields.mes_example, creatorcomment: fields.creator_notes, avatar: 'none',
        chat: `${name} - ${humanizedDateTime()}`, talkativeness, fav, tags: data.tags, spec: 'chara_card_v2', spec_version: '2.0', data };
    const characterId = findAvailableCharacterId(session, name);
    return { characterId, card };
}

/** Create one source V2 card; unsupported selection/image UI rejects before any filesystem publication. */
export async function createNativeSlashCharacter(host: NativeHelperHost, args: NativeSlashArguments, signal: AbortSignal): Promise<string> {
    host.assertActive();
    for (const key of [...Object.keys(NATIVE_SLASH_CHARACTER_FIELDS), 'select', 'world', 'talkativeness', 'favorite', 'depthPrompt', 'depthPromptDepth', 'depthPromptRole', 'avatar', 'avatarPromptResize']) {
        if (args[key] !== undefined && typeof args[key] !== 'string') throw Error(`${key} must be text, not a closure or array.`);
    }
    if (!String(args.name ?? '').trim()) {
        host.diagnostic('Character name is required.');
        return '';
    }
    const select = !['off', 'false', '0'].includes(String(args.select).trim().toLowerCase());
    const navigation = select ? host.prepareCharacterSelection?.(signal) : undefined;
    if (select && !navigation) {
        throw Error('/char-create select=true requires a managed character-selection lifecycle. Use select=false for creation without selection.');
    }
    const name = sanitize(String(args.name).trim());
    requireSafeId(name, 'Character name');
    const session = host.session();
    const image = await readNativeSlashCharacterImage(host, args, 'char-create');
    host.assertActive();
    const { characterId, card } = buildSlashCharacterCard(session, name, args, host);
    host.assertActive();
    const saved = await saveCharacter(session, { characterId, card, image, assertActive: () => { host.assertActive(); navigation?.check(); } });
    host.assertActive();
    if (navigation) await navigation.open(saved.avatar, saved.revision);
    host.diagnostic(`Character "${saved.name}" created successfully.`);
    return saved.avatar;
}
