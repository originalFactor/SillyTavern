import { ApiError } from './contract.js';
import { activePreset } from './presets.js';
import { readSettings, writeSettings } from './session.js';
import type { NativeHelperHost } from './tavern-helper-host-types.js';

// Source #custom_prompt_post_processing options; historical provider modes are not command options.
export const NATIVE_PROMPT_POST_PROCESSING_MODES = ['none', 'merge_tools', 'semi_tools', 'strict_tools', 'merge', 'semi', 'strict', 'single'] as const;

/** A fixed setting operation, not authority to edit arbitrary connection fields. */
export async function nativeSlashPromptPostProcessing(host: NativeHelperHost, value: unknown): Promise<string> {
    host.assertActive();
    const session = host.session(), selection = host.selection();
    const mode = String(value ?? '').trim().toLowerCase();
    if (!mode) return String(readSettings(session.directories).oai_settings?.custom_prompt_post_processing || 'none');
    if (!(NATIVE_PROMPT_POST_PROCESSING_MODES as readonly string[]).includes(mode)) throw new ApiError(400, 'validation', `Invalid value "${mode}". Valid values are: ${NATIVE_PROMPT_POST_PROCESSING_MODES.join(', ')}`);
    const expectedRevision = activePreset(session, 'chat-completion').revision;
    if (host.flushSettings) await host.flushSettings();
    host.assertActive();
    const current = host.selection();
    if (host.session() !== session || current.presetName !== selection.presetName || current.characterId !== selection.characterId || current.groupId !== selection.groupId || current.chatId !== selection.chatId) throw new ApiError(409, 'conflict', 'Slash prompt processing owner selection changed.');
    if (activePreset(session, 'chat-completion').revision !== expectedRevision) throw new ApiError(409, 'conflict', 'Active preset settings changed while prompt processing was pending.');
    const settings = readSettings(session.directories);
    const stored = mode === 'none' ? '' : mode;
    (settings.oai_settings ??= {}).custom_prompt_post_processing = stored;
    host.assertActive();
    writeSettings(session.directories, settings);
    return stored;
}
