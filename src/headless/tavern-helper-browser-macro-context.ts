import { frameTheme } from './ui-theme.js';
import { ApiError, requireSafeId } from './contract.js';
import { createMacroContext } from './macros.js';
import { listExtensions } from './prompt-settings.js';
import { readSettings, type HeadlessSession } from './session.js';
import type { TemporaryChat } from './tavern-helper-chat-api.js';
import { captureHelperMacroConversation, publicTextCompletionSettings, sourceTokenizerModel } from './tavern-helper-context.js';
import type { HelperSelection } from './tavern-helper-runtime-types.js';
import { readGroupConversation } from './group-management.js';
import { readObservedNovelTier } from './provider-status.js';

const MAX_CONTEXT_BYTES = 1_048_576;
const MAX_FIELD_BYTES = 65_536;
const FIELD_TYPES: Record<string, 'boolean' | 'number' | undefined> = {
    collapse_newlines: 'boolean', prefer_character_prompt: 'boolean', prefer_character_jailbreak: 'boolean',
    never_resize_avatars: 'boolean', message_token_count_enabled: 'boolean', auto_save_msg_edits: 'boolean', trim_spaces: 'boolean', confirm_message_delete: 'boolean', click_to_edit: 'boolean',
    auto_scroll_chat_to_bottom: 'boolean', waifuMode: 'boolean',
    timestamp_model_icon: 'boolean',
    continue_on_send: 'boolean',
    enabled: 'boolean', allow_chat_completions: 'boolean', skip_examples: 'boolean', macro: 'boolean', wrap: 'boolean',
    maxContext: 'number', rawMaxContext: 'number', maxResponse: 'number', openai_max_context: 'number', openai_max_tokens: 'number',
    send_on_enter: 'number', streaming_fps: 'number', stream_fade_in: 'boolean',
    target_length: 'number',
    experimental_macro_engine: 'boolean', tokenizer: 'number', token_padding: 'number',
    defaultDepth: 'number', defaultInterval: 'number', defaultPosition: 'number', defaultRole: 'number',
    position: 'number', useChara: 'boolean', allowWIScan: 'boolean',
};

function publicFields(value: unknown, fields: readonly string[], skipNull = false): Record<string, string | number | boolean> {
    if (value === undefined || value === null) return {};
    if (typeof value !== 'object' || Array.isArray(value)) throw new ApiError(422, 'storage', 'Stored macro configuration must be an object.');
    const result: Record<string, string | number | boolean> = {};
    for (const key of fields) {
        const entry: unknown = Object.getOwnPropertyDescriptor(value, key)?.value;
        if (entry === undefined || skipNull && entry === null) continue;
        const expected = FIELD_TYPES[key] ?? 'string';
        if (typeof entry === 'boolean' && expected === 'boolean' || typeof entry === 'number' && expected === 'number' && Number.isFinite(entry) || typeof entry === 'string' && expected === 'string' && Buffer.byteLength(entry) <= MAX_FIELD_BYTES) result[key] = entry;
        else throw new ApiError(422, 'storage', `Stored macro configuration field ${key} is invalid or exceeds 64 KiB.`);
    }
    return result;
}

export function publicPowerUserSettings(power: Record<string, any>) {
    const preferences = {
        ...powerUserFields(power),
        ...publicFields(power, ['experimental_macro_engine', 'tokenizer', 'token_padding']),
    };
    if (Buffer.byteLength(JSON.stringify(preferences)) > MAX_CONTEXT_BYTES) throw new ApiError(413, 'validation', 'Power user settings exceed 1 MiB.');
    return preferences;
}

function powerUserFields(power: Record<string, any>) {
    const sort = publicFields(power, ['sort_field', 'sort_order']);
    if (power.sort_rule !== undefined && power.sort_rule !== null && (typeof power.sort_rule !== 'string' || Buffer.byteLength(power.sort_rule) > MAX_FIELD_BYTES)) throw new ApiError(422, 'storage', 'Stored macro configuration field sort_rule is invalid or exceeds 64 KiB.');
    return {
        send_on_enter: 0, never_resize_avatars: false, message_token_count_enabled: false,
        continue_on_send: false,
        timestamp_model_icon: false, auto_scroll_chat_to_bottom: true, waifuMode: false,
        media_display: 'list', streaming_fps: 30, stream_fade_in: false, trim_spaces: true,
        auto_save_msg_edits: false, confirm_message_delete: true,
        // Source migrates the old document style to click editing without changing explicit false.
        click_to_edit: power.chat_display === 2,
        sort_field: 'name', sort_order: 'asc', ...sort, sort_rule: power.sort_rule ?? null,
        ...publicFields(power, ['collapse_newlines', 'persona_description', 'user_prompt_bias', 'prefer_character_prompt', 'prefer_character_jailbreak', 'send_on_enter', 'never_resize_avatars', 'message_token_count_enabled', 'auto_scroll_chat_to_bottom', 'waifuMode', 'media_display', 'streaming_fps', 'stream_fade_in', 'trim_spaces', 'auto_save_msg_edits', 'confirm_message_delete', 'click_to_edit', 'timestamp_model_icon']),
        ...publicFields(power, ['continue_on_send']),
        auto_continue: { enabled: false, allow_chat_completions: false, target_length: 400, ...publicFields(power.auto_continue, ['enabled', 'allow_chat_completions', 'target_length']) },
        instruct: { enabled: false, ...publicFields(power.instruct, [
            'enabled', 'skip_examples', 'names_behavior', 'macro', 'wrap',
            'story_string_prefix', 'story_string_suffix', 'input_sequence', 'input_suffix', 'output_sequence', 'output_suffix',
            'system_sequence', 'system_suffix', 'first_output_sequence', 'last_output_sequence', 'stop_sequence',
            'user_alignment_message', 'last_system_sequence', 'first_input_sequence', 'last_input_sequence',
        ]) },
        context: publicFields(power.context, ['example_separator', 'chat_start']),
        sysprompt: { enabled: true, ...publicFields(power.sysprompt, ['enabled', 'content']) },
    };
}

function authorNoteSettings(value: unknown) {
    const settings = publicFields(value, ['default', 'defaultDepth', 'defaultInterval', 'defaultPosition', 'defaultRole', 'allowWIScan'], true);
    const chara = (value as Record<string, unknown> | null | undefined)?.chara ?? [];
    if (!Array.isArray(chara) || chara.length > 512) throw new ApiError(422, 'storage', 'Stored Author\'s Note character list is invalid or exceeds 512 entries.');
    return { ...settings, chara: chara.map(note => publicFields(note, ['name', 'prompt', 'position', 'useChara'])) };
}

/** Public macro/browser settings, derived with source defaults for the approved realm.
 * Conversation, identity, cards and variables already have canonical browser snapshots.
 * An allowlist (not recursive redaction) excludes endpoints, headers and credentials.
 */
export async function readBrowserMacroContext(session: HeadlessSession, selection: HelperSelection, temporary?: TemporaryChat) {
    if (temporary && (selection.characterId !== undefined || selection.groupId !== undefined || selection.chatId !== undefined)) throw new ApiError(400, 'validation', 'Temporary Assistant chats cannot have a character, group or chat ID.');
    if (selection.characterId !== undefined) requireSafeId(selection.characterId, 'characterId');
    if (selection.groupId !== undefined) requireSafeId(selection.groupId, 'groupId');
    if (selection.chatId !== undefined) requireSafeId(selection.chatId, 'chatId');
    const current = { ...session, settings: readSettings(session.directories) };
    if (current.settings.main_api === 'novel') current.settings._novelTier = readObservedNovelTier(current);
    const group = selection.groupId ? readGroupConversation(current, selection.groupId, selection.chatId!).group : undefined;
    const conversation = temporary ? captureHelperMacroConversation(current, selection, () => temporary) : undefined;
    const { frame } = createMacroContext(current, conversation?.character ?? {}, conversation?.chat ?? [], { ...selection, preview: true });
    const configuration = {
        ...publicFields(frame, ['mainApi', 'maxContext', 'rawMaxContext', 'maxResponse', 'model', 'lastGenerationType', 'locale']),
        novel: frame.novel ? publicFields(frame.novel, ['model_novel']) : undefined,
        oai: publicFields(frame.oai, ['openai_max_context', 'openai_max_tokens']),
        textCompletionSettings: publicTextCompletionSettings(current.settings.textgenerationwebui_settings),
        tokenizerModel: sourceTokenizerModel(current, current.settings),
        powerUser: powerUserFields(frame.powerUser),
        theme: frameTheme(current.settings.power_user),
        authorNote: authorNoteSettings(current.settings.extension_settings?.note),
        // hasExtension consumes only the public catalog identity and enabled bit.
        extensions: listExtensions(current).map(extension => publicFields(extension, ['id', 'enabled'])),
        groups: group ? [{
            ...publicFields(group, ['id', 'name', 'generation_mode_join_prefix', 'generation_mode_join_suffix']),
            generation_mode: group.generation_mode,
            members: [...group.members], disabled_members: [...group.disabled_members],
        }] : [],
    };
    const encoded = JSON.stringify(configuration);
    if (Buffer.byteLength(encoded) > MAX_CONTEXT_BYTES) throw new ApiError(413, 'validation', 'Browser macro context exceeds 1 MiB. Nothing has been truncated.');
    return JSON.parse(encoded) as typeof configuration;
}
