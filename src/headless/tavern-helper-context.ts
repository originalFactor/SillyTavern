import { readTranscriptSnapshot } from './chat-snapshot.js';
import { readGroupConversation, loadGroupCharactersSync } from './group-management.js';
import { readCharacterSync, resolveChatPath, writeSettings, type HeadlessSession } from './session.js';
import type { HelperSelection } from './tavern-helper-runtime-types.js';
import { ApiError } from './contract.js';
import { editableSettings } from './macro-management.js';
import { sourceRegexSettings } from './regex-management.js';
import { isCredentialField, publicConfiguration } from './redaction.js';
import { persistMacroEffects } from './macros.js';
import type { NativeHelperHost } from './tavern-helper-host-types.js';
import { openRouterNameTokenizer, tokenizerModel } from './provider-logit-bias.js';
import { readScriptProviderObservation } from './provider-status.js';

const chatSources = new Set('openai claude openrouter ai21 makersuite vertexai mistralai custom cohere perplexity groq chutes siliconflow minimax electronhub nanogpt deepseek aimlapi xai pollinations moonshot fireworks cometapi azure_openai zai workers_ai'.split(' '));

export function chatModelField(source: unknown): string | undefined {
    if (typeof source !== 'string' || !chatSources.has(source)) return undefined;
    return source === 'makersuite' ? 'google_model' : `${source}_model`;
}

/** Source openai.js differs from the Slash control: Azure has a model and OR_Website means null. */
export function sourceChatModel(settings: Record<string, unknown>) {
    const source = settings.chat_completion_source;
    const field = chatModelField(source);
    if (!field) return '';
    const model = settings[field];
    if (model === undefined || model === null) return model;
    if (typeof model !== 'string' || model.length > 8192) throw new ApiError(422, 'validation', 'Invalid or oversized Chat Completion model identifier.');
    return source === 'openrouter' && model === 'OR_Website' ? null : model;
}

/** Source tokenizer selection is observation only, shared by native and browser snapshots. */
export function sourceTokenizerModel(session: HeadlessSession, settings: HeadlessSession['settings']) {
    const oai = settings.oai_settings;
    const source = oai.chat_completion_source;
    // These source branches precede even the Text Completion OpenRouter catalog.
    if (source === 'openai') return sourceChatModel(oai);
    if (source === 'azure_openai' || source === 'deepseek') return tokenizerModel(oai);
    const text = settings.textgenerationwebui_settings;
    const openRouter = settings.main_api === 'openai' && source === 'openrouter' && oai.openrouter_model
        || settings.main_api === 'textgenerationwebui' && text?.type === 'openrouter' && text.openrouter_model;
    if (openRouter) {
        const selected = readScriptProviderObservation(session, settings)?.tokenizer ?? openRouterNameTokenizer(String(oai.openrouter_model ?? ''));
        if (selected) return selected;
    }
    if (source === 'custom') return sourceChatModel(oai);
    return source === 'openrouter' ? 'gpt-3.5-turbo' : tokenizerModel(oai);
}

/** Script-supplied data only. Managed replies use the provider's validated decoder. */
export function extractSourceMessage(data: any, api: unknown) {
    if (typeof data === 'string') return data;
    let result;
    switch (api) {
        case 'kobold': result = data.results[0].text; break;
        case 'koboldhorde': result = data.text; break;
        case 'novel': result = data.output; break;
        case 'textgenerationwebui':
            result = data.choices?.[0]?.text ?? data.choices?.[0]?.message?.content ?? data.content ?? data.response ?? data[0]?.content ?? '';
            break;
        case 'openai':
            result = data?.content?.filter((part: any) => part.type === 'text').map((part: any) => part.text).join('\n\n')
                ?? data?.choices?.[0]?.message?.content ?? data?.choices?.[0]?.text ?? data?.text
                ?? data?.message?.content?.[0]?.text ?? data?.message?.tool_plan ?? '';
            break;
        default: return '';
    }
    return Array.isArray(result) ? result.map(part => part.text).filter(Boolean).join('') : result;
}

const modelFields = Array.from(chatSources, source => chatModelField(source)!);
const completionFields = {
    string: ['preset_settings_openai', 'chat_completion_source', 'reasoning_effort', 'inline_image_quality', 'request_image_resolution', 'request_image_aspect_ratio', ...modelFields],
    boolean: ['stream_openai', 'function_calling', 'show_thoughts', 'request_images', 'enable_web_search', 'image_inlining', 'video_inlining', 'wrap_in_quotes', 'squash_system_messages', 'use_sysprompt'],
    number: ['openai_max_context', 'openai_max_tokens', 'n', 'temp_openai', 'freq_pen_openai', 'pres_pen_openai', 'top_p_openai', 'repetition_penalty_openai', 'min_p_openai', 'top_k_openai', 'top_a_openai', 'seed', 'names_behavior'],
};

/** Only known scalar settings. Provider transport, extension state and arbitrary objects never enter the VM. */
export function publicChatCompletionSettings(settings: Record<string, unknown>) {
    const result: Record<string, unknown> = {};
    for (const [type, fields] of Object.entries(completionFields)) {
        for (const field of fields) {
            if (!Object.hasOwn(settings, field)) continue;
            const value = settings[field];
            if (value === null && modelFields.includes(field)) { result[field] = null; continue; }
            if (typeof value !== type || (type === 'number' && !Number.isFinite(value)) || (typeof value === 'string' && value.length > 8192)) {
                throw new ApiError(422, 'storage', 'Invalid or oversized Chat Completion setting: ' + field);
            }
            result[field] = value;
        }
    }
    return result;
}

const textCompletionFields = {
    string: ['type', 'preset', 'negative_prompt', 'grammar_string', 'banned_tokens', 'global_banned_tokens', 'dry_sequence_breakers',
        'mancer_model', 'togetherai_model', 'infermaticai_model', 'ollama_model', 'openrouter_model', 'vllm_model', 'aphrodite_model',
        'dreamgen_model', 'tabby_model', 'llamacpp_model', 'custom_model', 'featherless_model', 'generic_model'],
    boolean: ['temperature_last', 'do_sample', 'early_stopping', 'dynatemp', 'add_bos_token', 'ban_eos_token', 'skip_special_tokens',
        'include_reasoning', 'streaming', 'json_schema_allow_empty', 'send_banned_tokens', 'ignore_eos_token',
        'spaces_between_special_tokens', 'speculative_ngram', 'openrouter_allow_fallbacks'],
    number: ['temp', 'top_p', 'top_k', 'top_a', 'tfs', 'epsilon_cutoff', 'eta_cutoff', 'typical_p', 'min_p', 'rep_pen', 'rep_pen_range',
        'rep_pen_decay', 'rep_pen_slope', 'no_repeat_ngram_size', 'penalty_alpha', 'num_beams', 'length_penalty', 'min_length',
        'encoder_rep_pen', 'freq_pen', 'presence_pen', 'skew', 'min_temp', 'max_temp', 'dynatemp_exponent', 'smoothing_factor',
        'smoothing_curve', 'dry_allowed_length', 'dry_multiplier', 'dry_base', 'dry_penalty_last_n', 'max_tokens_second', 'seed',
        'mirostat_mode', 'mirostat_tau', 'mirostat_eta', 'guidance_scale', 'n', 'xtc_threshold', 'xtc_probability', 'nsigma', 'min_keep',
        'adaptive_target', 'adaptive_decay'],
};

/** Source TextGen sampling data only; URLs, credentials and extensions stay private. */
export function publicTextCompletionSettings(value: unknown) {
    const invalid = () => new ApiError(422, 'storage', 'Invalid or oversized public Text Completion settings.');
    if (value == null) return {};
    if (typeof value !== 'object' || Array.isArray(value)) throw invalid();
    const settings = value as Record<string, unknown>, result: Record<string, unknown> = {};
    let nodes = 0, bytes = 0;
    const copy = (item: unknown, depth = 0): unknown => {
        if (++nodes > 20000 || depth > 32) throw invalid();
        if (item === null || typeof item === 'boolean') return item;
        if (typeof item === 'number') { if (!Number.isFinite(item)) throw invalid(); return item; }
        if (typeof item === 'string') {
            const size = Buffer.byteLength(item);
            bytes += size;
            if (size > 65536 || bytes > 1_048_576) throw invalid();
            return publicConfiguration(item);
        }
        if (Array.isArray(item)) { if (item.length > 512) throw invalid(); return item.map(entry => copy(entry, depth + 1)); }
        if (item && typeof item === 'object') {
            const object: Record<string, unknown> = {};
            for (const key in item) {
                if (!Object.hasOwn(item, key) || isCredentialField(key) || ['__proto__', 'constructor', 'prototype'].includes(key)) continue;
                const size = Buffer.byteLength(key);
                bytes += size;
                if (size > 65536 || bytes > 1_048_576) throw invalid();
                object[key] = copy((item as Record<string, unknown>)[key], depth + 1);
            }
            return object;
        }
        throw invalid();
    };
    for (const [type, fields] of Object.entries(textCompletionFields)) for (const field of fields) {
        if (!Object.hasOwn(settings, field)) continue;
        if (typeof settings[field] !== type) throw invalid();
        result[field] = copy(settings[field]);
    }
    for (const field of ['stopping_strings', 'sampler_priority', 'samplers', 'samplers_priorities', 'openrouter_providers', 'openrouter_quantizations', 'sampler_order', 'logit_bias']) {
        if (!Object.hasOwn(settings, field)) continue;
        const array = settings[field];
        if (!Array.isArray(array) || array.length > 512 || array.some(entry => field === 'sampler_order' ? typeof entry !== 'number'
            : field === 'logit_bias' ? !entry || typeof entry !== 'object' || Array.isArray(entry)
                : typeof entry !== 'string')) throw invalid();
        result[field] = copy(field === 'logit_bias' ? array.map(entry => {
            const row = entry as Record<string, unknown>;
            if (typeof row.id !== 'string' || typeof row.text !== 'string' || typeof row.value !== 'number') throw invalid();
            return { id: row.id, text: row.text, value: row.value };
        }) : array);
    }
    if (Object.hasOwn(settings, 'json_schema')) result.json_schema = copy(settings.json_schema);
    if (Buffer.byteLength(JSON.stringify(result)) > 1_048_576) throw invalid();
    return result;
}

/** Never return the account's extension registry or a peer's script tree. */
export function publicExtensionSettings(session: HeadlessSession, script?: { id: string; data?: unknown }, stagedGlobals?: unknown) {
    const settings = editableSettings(session), extensions = settings.extension_settings ?? {};
    const invalid = () => new ApiError(422, 'storage', 'Invalid or oversized public extension settings.');
    let nodes = 0;
    const copy = (value: unknown, depth: number): unknown => {
        if (++nodes > 200_000 || depth > 64) throw invalid();
        if (Array.isArray(value)) return value.map(item => copy(item, depth + 1));
        if (!value || typeof value !== 'object') return typeof value === 'string' ? publicConfiguration(value) : value;
        const entries = Object.entries(value).filter(([key]) => !isCredentialField(key) && !['__proto__', 'constructor', 'prototype'].includes(key));
        return Object.fromEntries(entries.map(([key, item]) => [key, copy(item, depth + 1)]));
    };
    const variables = (value: unknown) => {
        if (value == null) return {};
        if (typeof value !== 'object' || Array.isArray(value)) throw invalid();
        return copy(value, 0);
    };
    const allowWIScan = extensions.note?.allowWIScan ?? false, isCombined = extensions.quickReplyV2?.isCombined ?? false;
    const disabledExtensions = extensions.disabledExtensions ?? [];
    if (typeof allowWIScan !== 'boolean' || typeof isCombined !== 'boolean' || !Array.isArray(disabledExtensions)
        || disabledExtensions.length > 512 || disabledExtensions.some(id => typeof id !== 'string' || id.length > 512)) throw invalid();
    const result = {
        ...sourceRegexSettings(settings), disabledExtensions,
        note: { allowWIScan }, quickReplyV2: { isCombined },
        variables: { global: variables(stagedGlobals ?? extensions.variables?.global) },
        tavern_helper: { script: { scripts: script ? [{ id: script.id, data: variables(script.data) }] : [] } },
    };
    if (Buffer.byteLength(JSON.stringify(result)) > 8_388_608) throw invalid();
    return result;
}

// Host accountStorage also contains trust decisions. Only expose the Helper namespace.
const storagePrefix = 'TavernHelper:';
const validStorageKey = (key: string) => key.length <= 512 && !['__proto__', 'constructor', 'prototype'].includes(key) && !isCredentialField(key);

export function createSourceAccountStorage(session: HeadlessSession, assertActive: () => void) {
    const invalid = () => new ApiError(422, 'storage', 'Invalid or oversized Helper account storage.');
    const read = () => {
        assertActive();
        const settings = editableSettings(session, false);
        const { accountStorage: storage = {} } = settings;
        if (!storage || typeof storage !== 'object' || Array.isArray(storage)) throw invalid();
        return { settings, storage };
    };
    const keyFor = (key: string) => {
        if (typeof key !== 'string' || !validStorageKey(key)) throw new TypeError('Invalid Helper account storage key.');
        return storagePrefix + key;
    };
    const valueOf = (value: unknown) => {
        if (typeof value !== 'string' || Buffer.byteLength(value) > 65_536) throw invalid();
        return value;
    };
    const snapshot = (storage: Record<string, unknown>) => {
        const result: Record<string, string> = {};
        let count = 0;
        for (const name in storage) {
            if (!Object.hasOwn(storage, name) || !name.startsWith(storagePrefix)) continue;
            const key = name.slice(storagePrefix.length);
            if (!validStorageKey(key) || ++count > 1024) throw invalid();
            result[key] = valueOf(storage[name]);
        }
        if (Buffer.byteLength(JSON.stringify(result)) > 1_048_576) throw invalid();
        return result;
    };
    const change = (name: string, value?: string) => {
        const { settings, storage } = read();
        if (Object.hasOwn(storage, name)) {
            if (valueOf(storage[name]) === value) return;
        } else if (value === undefined) return;
        if (value === undefined) delete storage[name];
        else storage[name] = value;
        snapshot(storage);
        settings.accountStorage = storage;
        assertActive();
        writeSettings(session.directories, settings);
    };
    return Object.freeze({
        getItem(key: string) {
            const name = keyFor(key), { storage } = read();
            return Object.hasOwn(storage, name) ? valueOf(storage[name]) : null;
        },
        setItem(key: string, value: unknown) {
            assertActive();
            // Coercion can itself write settings. Read the latest document only afterwards.
            change(keyFor(key), valueOf(String(value)));
        },
        removeItem(key: string) { change(keyFor(key)); },
        getState() { return snapshot(read().storage); },
    });
}

/** One local dictionary per runtime activation. Scripts can add keys, never overwrite them. */
export class NativeScriptLocale {
    private readonly entries = new Map<string, string>();
    private bytes = 0;

    bind(locale: string, assertActive: () => void) {
        const translate = (text: string, key?: string | null) => {
            assertActive();
            const lookup = key || text;
            return lookup == null ? '' : this.entries.get(lookup) || text;
        };
        return {
            getCurrentLocale: () => { assertActive(); return locale; },
            translate,
            t: (strings: TemplateStringsArray, ...values: unknown[]) => {
                assertActive();
                const key = strings.reduce((result, part, index) => result + part + (values[index] === undefined ? '' : '$' + '{' + index + '}'), '');
                let size = 0;
                return translate(key).replace(/\$\{(\d+)\}/g, (_, index) => {
                    const value = String(values[index]);
                    size += Buffer.byteLength(value);
                    if (size > 1_048_576) throw new ApiError(413, 'validation', 'Locale substitutions exceed 1 MiB.');
                    return value;
                });
            },
            addLocaleData: (id: string, data: Record<string, unknown>) => {
                assertActive();
                if (id !== locale) return;
                if (!data || typeof data !== 'object' || Array.isArray(data)) throw new TypeError('Locale data must be a string dictionary.');
                const additions = new Map<string, string>();
                let bytes = 0;
                for (const key of Object.keys(data)) {
                    if (this.entries.has(key)) continue;
                    const value = Object.getOwnPropertyDescriptor(data, key)?.value;
                    if (typeof value !== 'string') throw new TypeError('Locale values must be strings.');
                    bytes += Buffer.byteLength(key) + Buffer.byteLength(value);
                    if (this.entries.size + additions.size >= 4096 || this.bytes + bytes > 1_048_576) throw new ApiError(413, 'validation', 'Locale dictionary exceeds 4096 entries or 1 MiB.');
                    additions.set(key, value);
                }
                assertActive();
                for (const [key, value] of additions) this.entries.set(key, value);
                this.bytes += bytes;
            },
        };
    }
}

/** Source macro APIs are synchronous. An idle group has history and members, but no selected speaker. */
export function readHelperMacroConversation(session: HeadlessSession, selection: HelperSelection) {
    let file: string | undefined;
    let character: Record<string, any> = { name: 'Character' };
    let snapshot: ReturnType<typeof readTranscriptSnapshot>;
    const options: HelperSelection & { groupContext?: Record<string, any> } = { ...selection };
    if (selection.groupId && selection.chatId) {
        const selected = readGroupConversation(session, selection.groupId, selection.chatId);
        file = selected.file;
        snapshot = selected.snapshot;
        character = {};
        options.characterId = '';
        options.groupContext = { group: selected.group, characters: loadGroupCharactersSync(session, selected.group), characterIndex: undefined };
    } else {
        if (selection.characterId) {
            const card = readCharacterSync(session, selection.characterId);
            character = { ...card.data, name: card.name };
        }
        if (!selection.chatId) return { character, chat: [{ chat_metadata: {} }] as Record<string, any>[], file, headerPresent: false, options };
        file = resolveChatPath(session, selection.characterId!, selection.chatId);
        snapshot = readTranscriptSnapshot(session.directories.chats, file, true, true);
    }
    const chat: Record<string, any>[] = [snapshot.header ?? { chat_metadata: snapshot.chatMetadata }, ...snapshot.messages];
    return { character, chat, file, headerPresent: snapshot.headerPresent, options };
}

/** Native workers can outlive an ID-less chat, including a switch to another ID-less chat. */
export function captureHelperMacroConversation(session: HeadlessSession, selection: HelperSelection, current: NativeHelperHost['temporaryChat'], drafted?: NativeHelperHost['draftedSpeaker']) {
    const temporary = current?.(), version = temporary?.revision;
    const source: ReturnType<typeof readHelperMacroConversation> = temporary
        ? { character: { name: 'Assistant' }, chat: temporary.rows(), options: selection, file: undefined, headerPresent: true }
        : readHelperMacroConversation(session, selection);
    const speaker = drafted?.(), group = source.options.groupContext;
    if (speaker) {
        // The public ID indexes the catalog, but workers receive only the available group cards.
        const index = group?.characters.findIndex((card: { avatar: string }) => card.avatar === speaker.avatar);
        if (!group || index < 0) throw new ApiError(409, 'conflict', 'The drafted member is no longer in the group.');
        group.characterIndex = index;
        source.character = group.characters[index];
        source.options.characterId = speaker.avatar.slice(0, -4);
    }
    function assertCurrent() {
        if (speaker && drafted?.() !== speaker) throw new ApiError(409, 'conflict', 'The drafted member turn ended during evaluation.');
        if (temporary !== current?.()) throw new ApiError(409, 'conflict', 'Temporary chat changed during evaluation.');
        temporary?.assertCurrent(version!);
    }
    function publish(effects: { localDirty?: boolean; globalDirty?: boolean; metadata: Record<string, unknown>; globals: Record<string, unknown>; originalGlobalDigest: string }) {
        assertCurrent();
        if (!temporary) return persistMacroEffects(session, source.file, source.chat, effects);
        persistMacroEffects(session, null, source.chat, { ...effects, localDirty: false });
        if (effects.localDirty) temporary.replace(source.chat, version!);
    }
    return { ...source, temporary, assertCurrent, publish };
}
