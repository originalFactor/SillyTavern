import { isDeepStrictEqual } from 'node:util';
import Fuse from 'fuse.js';
import { ApiError } from './contract.js';
import { editableSettings } from './macro-management.js';
import { writeSettings } from './session.js';
import type { NativeHelperHost } from './tavern-helper-host-types.js';

// Source scripts also reference backend-specific IDs absent from the settings selector.
export const SOURCE_TOKENIZERS = Object.freeze({
    NONE: 0, GPT2: 1, OPENAI: 2, LLAMA: 3, NERD: 4, NERD2: 5, API_CURRENT: 6,
    MISTRAL: 7, YI: 8, API_TEXTGENERATIONWEBUI: 9, API_KOBOLD: 10, CLAUDE: 11,
    LLAMA3: 12, GEMMA: 13, JAMBA: 14, QWEN2: 15, COMMAND_R: 16, NEMO: 17,
    DEEPSEEK: 18, COMMAND_A: 19, BEST_MATCH: 99,
});

// Source #tokenizer options, in DOM order; non-selectable enum constants are excluded.
export const NATIVE_SLASH_TOKENIZERS = [
    { tokenizerId: 99, tokenizerKey: 'best_match', tokenizerName: 'Best match (recommended)' },
    { tokenizerId: 0, tokenizerKey: 'none', tokenizerName: 'None / Estimated' },
    { tokenizerId: 1, tokenizerKey: 'gpt2', tokenizerName: 'GPT-2' },
    { tokenizerId: 3, tokenizerKey: 'llama', tokenizerName: 'Llama 1/2' },
    { tokenizerId: 12, tokenizerKey: 'llama3', tokenizerName: 'Llama 3' },
    { tokenizerId: 13, tokenizerKey: 'gemma', tokenizerName: 'Gemma / Gemini' },
    { tokenizerId: 14, tokenizerKey: 'jamba', tokenizerName: 'Jamba' },
    { tokenizerId: 15, tokenizerKey: 'qwen2', tokenizerName: 'Qwen2' },
    { tokenizerId: 16, tokenizerKey: 'command_r', tokenizerName: 'Command-R' },
    { tokenizerId: 19, tokenizerKey: 'command_a', tokenizerName: 'Command-A' },
    { tokenizerId: 4, tokenizerKey: 'nerd', tokenizerName: 'NerdStash (NovelAI Clio)' },
    { tokenizerId: 5, tokenizerKey: 'nerd2', tokenizerName: 'NerdStash v2 (NovelAI Kayra)' },
    { tokenizerId: 7, tokenizerKey: 'mistral', tokenizerName: 'Mistral V1' },
    { tokenizerId: 17, tokenizerKey: 'nemo', tokenizerName: 'Mistral Nemo' },
    { tokenizerId: 8, tokenizerKey: 'yi', tokenizerName: 'Yi' },
    { tokenizerId: 11, tokenizerKey: 'claude', tokenizerName: 'Claude 1/2' },
    { tokenizerId: 18, tokenizerKey: 'deepseek', tokenizerName: 'DeepSeek V3' },
    { tokenizerId: 6, tokenizerKey: 'api_current', tokenizerName: 'API (WebUI / koboldcpp)' },
] as const;

/** Select only the source tokenizer setting; this does not enable a token-counting backend. */
export async function nativeSlashTokenizer(host: NativeHelperHost, value: unknown): Promise<string> {
    host.assertActive();
    if (value !== undefined && typeof value !== 'string') throw new ApiError(400, 'validation', '/tokenizer requires text, not closures or arrays.');
    const name = value ?? '';
    const session = host.session(), selection = { ...host.selection() };
    const before = editableSettings(session), expectedTokenizer = before.power_user?.tokenizer === undefined ? 99 : before.power_user.tokenizer;
    if (!name) return NATIVE_SLASH_TOKENIZERS.find(tokenizer => tokenizer.tokenizerId === expectedTokenizer)?.tokenizerKey ?? '';
    const found = new Fuse(NATIVE_SLASH_TOKENIZERS, { keys: ['tokenizerKey', 'tokenizerName'] }).search(name)[0]?.item;
    if (!found) {
        host.diagnostic(`Tokenizer "${name}" not found`);
        return '';
    }
    if (found.tokenizerId === expectedTokenizer) return found.tokenizerKey;
    const expectedPreset = before.oai_settings?.preset_settings_openai;
    if (host.flushSettings) await host.flushSettings();
    host.assertActive();
    const current = host.selection();
    if (host.session() !== session || current.characterId !== selection.characterId || current.groupId !== selection.groupId || current.chatId !== selection.chatId || current.presetName !== selection.presetName) {
        throw new ApiError(409, 'conflict', 'Slash tokenizer owner selection changed.');
    }
    const settings = editableSettings(session);
    if (settings.oai_settings?.preset_settings_openai !== expectedPreset) throw new ApiError(409, 'conflict', 'Active preset changed while tokenizer selection was pending.');
    const currentTokenizer = settings.power_user?.tokenizer === undefined ? 99 : settings.power_user.tokenizer;
    if (!isDeepStrictEqual(currentTokenizer, expectedTokenizer)) throw new ApiError(409, 'conflict', 'Tokenizer setting changed while selection was pending.');
    (settings.power_user ??= {}).tokenizer = found.tokenizerId;
    host.assertActive();
    const publish = () => writeSettings(session.directories, settings);
    if (host.publishNativeEffect) host.publishNativeEffect(publish);
    else publish();
    return found.tokenizerKey;
}
