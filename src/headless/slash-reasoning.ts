import fs from 'node:fs';
import Fuse from 'fuse.js';
import { activatePreset, getPreset, listPresets } from './presets.js';
import { readCharacterChatSnapshot } from './chat-snapshot.js';
import { readGroupConversation } from './group-management.js';
import { readSettings, type HeadlessSession } from './session.js';
import type { NativeHelperHost } from './tavern-helper-host-types.js';
import { captureHelperMacroConversation } from './tavern-helper-context.js';
import { runNativeText } from './prompt.js';
import { assertChatIdle } from './generation-store.js';
import { ApiError } from './contract.js';
import { splitSourceReasoning } from './source-reasoning.js';
import { defaultReasoningSettings } from './prompt-runtime/compat/reasoning-defaults.js';

type ReasoningDelimiters = { prefix?: string; suffix?: string };

/** Context lookups never apply a preset, expand macros or run storage regex. */
export function sourceReasoningContext(session: HeadlessSession, assertActive: () => void) {
    return {
        getReasoningTemplateByName(name: string) {
            assertActive();
            // Match catalog spelling even on a case-insensitive filesystem.
            if (!listPresets(session, 'reasoning').presets.some(item => item.name === name)) {
                throw new Error(`Unknown reasoning template name: "${name}"`);
            }
            const { prefix, suffix, separator } = getPreset(session, 'reasoning', name).preset;
            if (typeof prefix !== 'string' || typeof suffix !== 'string' || typeof separator !== 'string') {
                throw new ApiError(400, 'validation', 'Invalid reasoning template delimiters.');
            }
            return { name, prefix, suffix, separator };
        },
        parseReasoningFromString(input: unknown, { strict = true } = {}, template?: ReasoningDelimiters | null) {
            assertActive();
            const power = readSettings(session.directories).power_user;
            const prefix = template == null ? power?.reasoning?.prefix ?? defaultReasoningSettings.prefix : template.prefix;
            const suffix = template == null ? power?.reasoning?.suffix ?? defaultReasoningSettings.suffix : template.suffix;
            if (typeof prefix !== 'string' || typeof suffix !== 'string' || !prefix || !suffix) return null;
            let text: string;
            try { text = String(input); } catch { return null; }
            return splitSourceReasoning(text, prefix, suffix, strict, power?.trim_spaces !== false);
        },
    };
}

/** Read the complete conversation, not the browser's bounded display window. */
export function getNativeSlashReasoning(host: NativeHelperHost, input: string): string {
    host.assertActive();
    const parsed = Number.parseInt(input), temporary = host.temporaryChat?.();
    if (temporary) return temporary.reasoningAt(parsed);
    const session = host.session(), selection = host.selection();
    if (!selection.chatId) return '';
    const snapshot = selection.groupId
        ? readGroupConversation(session, selection.groupId, selection.chatId).snapshot
        : selection.characterId ? readCharacterChatSnapshot(session, selection.characterId, selection.chatId) : undefined;
    if (!snapshot) return '';
    const index = Number.isNaN(parsed) ? snapshot.messages.length - 1 : parsed;
    return String(snapshot.messages[index]?.extra?.reasoning ?? '');
}

/** Source formatReasoning expands template parts in order, never the reasoning or response. */
export function formatNativeSlashReasoning(host: NativeHelperHost, reasoning: string, content: string, expand: (text: string) => string): string {
    host.assertActive();
    const settings = readSettings(host.session().directories).power_user?.reasoning;
    const prefix = settings?.prefix ?? '<think>', suffix = settings?.suffix ?? '</think>';
    const separator = settings?.separator ?? '\n';
    if (!prefix || !suffix) {
        host.diagnostic('Both prefix and suffix must be set in the Reasoning Formatting settings.');
        return '';
    }
    if (!reasoning) {
        host.diagnostic('Reasoning argument is required.');
        return '';
    }
    return `${expand(prefix)}${reasoning}${expand(suffix)}${expand(separator)}` + content;
}

/** Storage-placement regex runs in the bounded worker; only its staged effects may publish. */
export async function parseNativeSlashReasoning(host: NativeHelperHost, text: string, options: { strict: boolean; regex: boolean; returnType: unknown }): Promise<string> {
    host.assertActive();
    if (!text) return '';
    const session = host.session(), selection = host.selection(), settings = readSettings(session.directories);
    const template = settings.power_user?.reasoning;
    if (!(template?.prefix ?? '<think>') || !(template?.suffix ?? '</think>')) {
        host.diagnostic('Both prefix and suffix must be set in the Reasoning Formatting settings.');
        return text;
    }
    if (!['reasoning', 'content'].includes(String(options.returnType))) host.diagnostic(`Invalid return type '${String(options.returnType)}', defaulting to 'reasoning'.`);
    const conversation = captureHelperMacroConversation(session, selection, host.temporaryChat, host.draftedSpeaker);
    const before = options.regex && options.returnType !== 'content' && conversation.file ? fs.readFileSync(conversation.file) : undefined;
    const result: any = await runNativeText({ ...session, settings, extensionSettings: settings.extension_settings ?? {} }, conversation.character, conversation.chat, {
        ...conversation.options, mode: 'reasoningParse', text, strict: options.strict, regex: options.regex, returnContent: options.returnType === 'content',
    });
    host.assertActive();
    conversation.assertCurrent();
    const effects = result.macroEffects;
    if (effects.localDirty && !conversation.temporary) {
        const id = selection.groupId ?? selection.characterId;
        if (!id || !selection.chatId || !conversation.file || !before) throw new ApiError(409, 'conflict', 'Chat-scoped macro variables require an active chat.');
        assertChatIdle(session.handle, id, selection.chatId, session.directories, selection.groupId ? 'group' : 'character');
        if (!fs.readFileSync(conversation.file).equals(before)) throw new ApiError(409, 'conflict', 'Chat changed during reasoning parsing. Inspect state before another attempt.');
    }
    if (effects.localDirty || effects.globalDirty) conversation.publish(effects);
    host.assertActive();
    return result.text;
}

/** Source selection reapplies even an already selected template, without copying behavioral flags. */
export async function selectNativeSlashReasoningTemplate(host: NativeHelperHost, name: string, quiet: boolean): Promise<string> {
    host.assertActive();
    const session = host.session(), catalog = listPresets(session, 'reasoning');
    if (!name) return catalog.activeName;
    const names = catalog.presets.map((preset: { name: string }) => preset.name);
    const found = names.find((candidate: string) => candidate.toLowerCase() === name.toLowerCase())
        ?? new Fuse<string>(names, { keys: [], includeScore: true, ignoreLocation: true, useExtendedSearch: true, threshold: 0.2 }).search(name)[0]?.item;
    if (found === undefined) {
        if (!quiet) host.diagnostic(`Reasoning template "${name}" not found`);
        return '';
    }
    const inspected = getPreset(session, 'reasoning', found);
    await host.flushSettings?.();
    host.assertActive();
    if (host.session() !== session) throw new ApiError(409, 'conflict', 'Native reasoning template session changed before selection.');
    activatePreset(session, 'reasoning', found, { expectedRevision: inspected.revision, expectedActiveRevision: catalog.activeRevision }, host.publishNativeEffect?.bind(host));
    if (!quiet) host.diagnostic(`Reasoning template "${found}" selected`);
    return found;
}
