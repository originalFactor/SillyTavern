import fs from 'node:fs';
import {
    ARGUMENT_TYPE, SlashCommand, SlashCommandArgument, SlashCommandNamedArgument, SlashCommandRegistry,
} from './slash-runtime/index.js';
import type { NativeSlashArguments, SlashArgumentProps, SlashCommandClosure, SlashNamedArgumentProps } from './slash-runtime/index.js';
import type { NativeHelperHost } from './tavern-helper-host-types.js';
import type { HelperSelection } from './tavern-helper-runtime-types.js';
import type { HeadlessSession } from './session.js';
import { ApiError } from './contract.js';
import { readCharacterSync, readSettings, writeSettings } from './session.js';
import { activePreset, getPreset, prepareSourcePresetRegexEdit } from './presets.js';
import { detachRegexJson, getRegexSettings } from './regex-management.js';
import { editableSettings } from './macro-management.js';
import { prepareCharacterSave } from './character-management.js';
import { captureHelperMacroConversation } from './tavern-helper-context.js';
import { runNativeText } from './prompt.js';
import { assertChatIdle } from './generation-store.js';

type Args = NativeSlashArguments;
type Value = string | SlashCommandClosure | Array<string | SlashCommandClosure>;
type JsonObject = Record<string, unknown>;
type RegexScript = JsonObject & { findRegex: string; replaceString: string; placement: number[] };
type RegexSettingsSnapshot = {
    revision: string;
    settings: { enabled: boolean; scripts: RegexScript[]; characterAllowed: string[]; presetAllowed: Record<string, string[]> };
};
type RegexSource = { type: 'global' | 'preset' | 'character'; scripts: RegexScript[]; revision?: string; avatar?: string; name?: string; apiId?: string; activeRevision?: string; namedRevision?: string | null };
type RegexCatalog = { session: HeadlessSession; settings: JsonObject; regex: RegexSettingsSnapshot; selection: HelperSelection; sources: RegexSource[]; fingerprint: string };
type ActiveRegexPreset = { name: string; revision: string; preset: JsonObject };
type RegexConversationOptions = HelperSelection & { groupContext?: JsonObject };
type RegexMacroEffects = { localDirty?: boolean; globalDirty?: boolean; metadata: JsonObject; globals: JsonObject; originalGlobalDigest: string };
type RegexWorkerResult = { text: string; macroEffects?: RegexMacroEffects };
type PreparedRegexWrite = { assertCurrent(): void; publish(): void };

const MAX_TEXT_BYTES = 1_048_576;
const own = (value: object, key: string) => Object.hasOwn(value, key);
const object = (value: unknown): JsonObject => value && typeof value === 'object' && !Array.isArray(value) ? value as JsonObject : {};
const scalar = (value: Value): string => {
    if (typeof value !== 'string') throw new Error('This command requires text, not a closure.');
    return value;
};
const named = (name: string, props: SlashNamedArgumentProps = {}) => SlashCommandNamedArgument.fromProps({ name, typeList: [ARGUMENT_TYPE.STRING], ...props });
const argument = (description: string, props: SlashArgumentProps = {}) => SlashCommandArgument.fromProps({ description, typeList: [ARGUMENT_TYPE.STRING], ...props });
const sameSelection = (left: HelperSelection, right: HelperSelection) => left.characterId === right.characterId && left.groupId === right.groupId && left.chatId === right.chatId && left.presetName === right.presetName;
const folded = (value: string) => value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
const trueBoolean = (value: unknown) => value === true || typeof value === 'string' && ['on', 'true', '1'].includes(value.trim().toLowerCase());
const falseBoolean = (value: unknown) => value === false || typeof value === 'string' && ['off', 'false', '0'].includes(value.trim().toLowerCase());
const isMissing = (error: unknown) => error instanceof ApiError && error.status === 404;

function sourceScripts(input: unknown): RegexScript[] {
    const detached = detachRegexJson(input);
    if (!Array.isArray(detached) || detached.length > 512) throw new ApiError(422, 'storage', 'Stored regex scripts are malformed or oversized.');
    const placements = new Set([0, 1, 2, 3, 5, 6]);
    return detached.map(value => {
        const script = object(value);
        if (typeof script.findRegex !== 'string' || typeof script.replaceString !== 'string' || !Array.isArray(script.placement)
            || script.placement.some((placement: unknown) => typeof placement !== 'number' || !placements.has(placement))) {
            throw new ApiError(422, 'storage', 'Stored regex scripts are malformed.');
        }
        if (script.trimStrings !== undefined && (!Array.isArray(script.trimStrings) || script.trimStrings.some(item => typeof item !== 'string'))) throw new ApiError(422, 'storage', 'Stored regex trim strings are malformed.');
        for (const key of ['disabled', 'markdownOnly', 'promptOnly', 'runOnEdit']) if (key in script && typeof script[key] !== 'boolean') throw new ApiError(422, 'storage', 'Stored regex flags are malformed.');
        for (const key of ['minDepth', 'maxDepth']) {
            const depth = script[key];
            if (depth != null && (typeof depth !== 'number' || !Number.isInteger(depth) || depth < -1 || depth > 10000)) throw new ApiError(422, 'storage', 'Stored regex depth limits are malformed.');
        }
        if (script.substituteRegex !== undefined && (typeof script.substituteRegex !== 'number' || ![0, 1, 2].includes(script.substituteRegex))) throw new ApiError(422, 'storage', 'Stored regex substitution mode is malformed.');
        return script as RegexScript;
    });
}

/**
 * Snapshot only the three source-owned scopes. Groups intentionally have no scoped
 * speaker, and an unresolved selected character never falls back to another card.
 */
function readRegexCatalog(host: NativeHelperHost, mode: 'selection' | 'speaker' = 'selection'): RegexCatalog {
    const session = host.session(), selection = host.selection();
    const regex = getRegexSettings(session) as RegexSettingsSnapshot;
    const settings: JsonObject = readSettings(session.directories);
    const extension = object(settings.extension_settings);
    const sources: RegexSource[] = [{ type: 'global', scripts: sourceScripts(extension.regex ?? []), revision: regex.revision }];

    // Upstream priority is SCRIPT_TYPES order: globals, active preset, selected card.
    const active: ActiveRegexPreset | undefined = settings.main_api === 'openai' ? activePreset(session, 'chat-completion') : undefined;
    if (active?.name) {
        const extensions = object(object(active.preset).extensions);
        let namedRevision: string | null = null;
        try { namedRevision = getPreset(session, 'chat-completion', active.name).revision; } catch (error) {
            if (!isMissing(error)) throw error;
        }
        sources.push({
            type: 'preset', scripts: sourceScripts(extensions.regex_scripts ?? []),
            name: active.name, apiId: 'openai', activeRevision: active.revision, namedRevision,
        });
    }

    const speaker = mode === 'speaker' ? host.draftedSpeaker?.() : undefined;
    const characterId = selection.groupId ? speaker?.avatar.slice(0, -4) : selection.characterId;
    if (characterId) {
        try {
            const character = readCharacterSync(session, characterId);
            const raw = object(character.raw), data = object(raw.data ?? raw), extensions = object(data.extensions);
            sources.push({
                type: 'character', scripts: sourceScripts(extensions.regex_scripts ?? []),
                revision: character.revision, avatar: character.avatar,
            });
        } catch (error) { if (!isMissing(error)) throw error; }
    }

    const fingerprint = JSON.stringify({
        handle: session.handle, root: session.directories.root,
        selection: [selection.characterId ?? null, selection.groupId ?? null, selection.chatId ?? null, selection.presetName ?? null],
        characterId,
        regex: regex.revision,
        preset: active ? ['openai', active.name, active.revision, sources.find(source => source.type === 'preset')?.namedRevision ?? null] : null,
        character: sources.find(source => source.type === 'character')?.revision ?? null,
    });
    return { session, settings, regex, selection, sources, fingerprint };
}

function assertCommandActive(host: NativeHelperHost, session: HeadlessSession, selection: HelperSelection, args: Args): void {
    host.assertActive();
    if (host.session() !== session || !sameSelection(host.selection(), selection)) throw new ApiError(409, 'conflict', 'Slash command owner selection changed.');
    const signal = args._abortController?.signal;
    if (!signal || signal.aborted) throw new ApiError(409, 'conflict', String(signal?.reason || 'Slash execution cancelled.'));
}

function findScript(catalog: RegexCatalog, name: string, accentInsensitive: boolean) {
    const expected = accentInsensitive ? folded(name) : name.toLowerCase();
    for (const source of catalog.sources) {
        const script = source.scripts.find(candidate => typeof candidate.scriptName === 'string'
            && (accentInsensitive ? folded(candidate.scriptName) : candidate.scriptName.toLowerCase()) === expected);
        if (script) return { source, script };
    }
    return undefined;
}

function isSourceAuthorized(catalog: RegexCatalog, source: RegexSource): boolean {
    if (source.type === 'global') return true;
    if (source.type === 'character') return Boolean(source.avatar && catalog.regex.settings.characterAllowed.includes(source.avatar));
    return Boolean(source.apiId && source.name && catalog.regex.settings.presetAllowed[source.apiId]?.includes(source.name));
}

function workerScript(script: RegexScript): JsonObject {
    // Opaque script fields remain in storage but never cross into the evaluator.
    const fields = ['id', 'scriptName', 'findRegex', 'replaceString', 'placement', 'disabled', 'markdownOnly', 'promptOnly', 'runOnEdit', 'substituteRegex', 'minDepth', 'maxDepth', 'trimStrings'];
    return Object.fromEntries(fields.filter(key => own(script, key)).map(key => [key, Array.isArray(script[key]) ? [...script[key] as unknown[]] : script[key]]));
}

function safeCharacter(value: JsonObject): JsonObject {
    const fields = ['name', 'description', 'personality', 'scenario', 'first_mes', 'mes_example', 'creator', 'character_version', 'system_prompt', 'post_history_instructions', 'alternate_greetings', 'tags'];
    return Object.fromEntries(fields.filter(key => own(value, key)).map(key => [key, value[key]]));
}

function safeWorkerChat(chat: JsonObject[]): JsonObject[] {
    return chat.map((message, index) => index === 0
        ? { chat_metadata: { variables: object(object(message.chat_metadata).variables) } }
        : Object.fromEntries(['mes', 'name', 'is_user', 'is_system'].filter(key => own(message, key)).map(key => [key, message[key]])));
}

function safeWorkerOptions(options: RegexConversationOptions): JsonObject {
    const group = object(options.groupContext);
    const groupData = object(group.group);
    const groupContext = options.groupContext ? {
        group: {
            id: groupData.id, name: groupData.name,
            members: Array.isArray(groupData.members) ? groupData.members.filter((member: unknown): member is string => typeof member === 'string') : [],
        },
        characters: Array.isArray(group.characters) ? group.characters.map((value: unknown) => {
            const member = object(value), data = safeCharacter(object(member.data ?? member));
            return { ...(typeof member.name === 'string' ? { name: member.name } : {}), ...(typeof member.avatar === 'string' ? { avatar: member.avatar } : {}), data };
        }) : [],
        characterIndex: group.characterIndex,
    } : undefined;
    return { characterId: options.characterId ?? '', chatId: options.chatId ?? '', groupContext, extensions: [] };
}

function scriptTypeForId(catalog: RegexCatalog, selected: { source: RegexSource; script: RegexScript }): RegexSource {
    // Preserve source ID routing when present; legacy ID-less rows stay in their owning scope.
    const id = selected.script.id;
    if (typeof id !== 'string' || !id) return selected.source;
    return catalog.sources.find(source => source.scripts.some(script => script.id === id)) ?? selected.source;
}

function prepareToggle(catalog: RegexCatalog, selected: { source: RegexSource; script: RegexScript }, enabled: boolean, host: NativeHelperHost): PreparedRegexWrite {
    const target = scriptTypeForId(catalog, selected);
    const selectedTarget = typeof selected.script.id === 'string' && selected.script.id
        ? target.scripts.find(script => script.id === selected.script.id)
        : selected.script;
    const updated: RegexScript = { ...(selectedTarget ?? selected.script), disabled: !enabled };
    const index = selectedTarget ? target.scripts.indexOf(selectedTarget) : -1;
    const next = [...target.scripts];
    if (index < 0) next.push(updated); else next[index] = updated;
    const assertFence = () => {
        host.assertActive();
        if (host.session() !== catalog.session || !sameSelection(host.selection(), catalog.selection)
            || readRegexCatalog(host).fingerprint !== catalog.fingerprint) {
            throw new ApiError(409, 'conflict', 'Regex resources, permissions or owner selection changed before publication.');
        }
    };
    assertFence();
    let publish: () => void;
    if (target.type === 'global') {
        publish = () => {
            const settings = editableSettings(catalog.session, false);
            assertFence();
            (settings.extension_settings ??= {}).regex = next;
            try { writeSettings(catalog.session.directories, settings); } catch {
                throw new ApiError(503, 'unknown', 'Regex toggle publication could not be confirmed. Inspect saved settings; do not retry.', { retryable: false });
            }
        };
    } else if (target.type === 'character') {
        const current = readCharacterSync(catalog.session, catalog.selection.characterId!);
        if (current.revision !== target.revision) throw new ApiError(409, 'conflict', 'Selected character changed before regex publication.');
        const card = structuredClone(current.raw), data = object(card.data ?? card);
        data.extensions = { ...object(data.extensions), regex_scripts: next };
        publish = prepareCharacterSave(catalog.session, {
            characterId: current.id, card, create: false, expectedRevision: current.revision, assertActive: assertFence,
        });
    } else {
        if (!target.name || !target.activeRevision) throw new ApiError(409, 'conflict', 'Active regex preset changed before publication.');
        const prepared = prepareSourcePresetRegexEdit(catalog.session, {
            name: target.name, expectedActiveRevision: target.activeRevision, expectedNamedRevision: target.namedRevision ?? null,
            scriptIndex: index < 0 ? target.scripts.length : index, scriptId: selectedTarget?.id,
            scriptName: String(updated.scriptName ?? ''), enabled,
        });
        publish = () => { prepared.assertCurrent(); prepared.publish(); };
    }
    let consumed = false;
    const assertCurrent = () => {
        if (consumed) throw new ApiError(409, 'conflict', 'This regex toggle has already been published or attempted.');
        assertFence();
    };
    return {
        assertCurrent,
        publish() { assertCurrent(); consumed = true; publish(); },
    };
}


function addRegexCommand(registry: SlashCommandRegistry, name: string, callback: (args: Args, value: Value) => Promise<string> | string, props: Partial<SlashCommand>): void {
    registry.addCommandObject(SlashCommand.fromProps({ name, callback, ...props }));
}

type RegexPreset = JsonObject & { id: string; name: string; isSelected?: boolean };
type NativePresetOptions = { reload?: (args: Args, publish: () => void) => Promise<void> };

function regexPresets(settings: JsonObject): RegexPreset[] {
    const list = object(settings.extension_settings).regex_presets ?? [];
    const ids = new Set<string>();
    if (!Array.isArray(list) || list.length > 512 || Buffer.byteLength(JSON.stringify(list)) > MAX_TEXT_BYTES) throw new ApiError(422, 'storage', 'Stored regex presets are malformed or oversized.');
    for (const item of list) {
        if (!item || typeof item.id !== 'string' || !item.id || ids.has(item.id) || typeof item.name !== 'string'
            || (item.isSelected !== undefined && typeof item.isSelected !== 'boolean')) throw new ApiError(422, 'storage', 'Invalid stored regex preset identity.');
        ids.add(item.id);
    }
    return list;
}

// Source findIndex sorts omitted (disabled) scripts before the enabled list.
function presetOrder(list: unknown) {
    if (list == null) return;
    if (!Array.isArray(list) || list.length > 512) throw new ApiError(422, 'storage', 'Invalid regex preset list.');
    const order = new Map<string, number>();
    for (const item of list) {
        if (typeof item?.id !== 'string' || !item.id) throw new ApiError(422, 'storage', 'Invalid regex preset script ID.');
        if (!order.has(item.id)) order.set(item.id, order.size);
    }
    return order;
}

function applyOrder(scripts: JsonObject[], order: Map<string, number>) {
    if (scripts.length > 512) throw new ApiError(422, 'storage', 'Oversized regex script list.');
    const rank = (script: JsonObject) => typeof script.id === 'string' ? order.get(script.id) ?? -1 : -1;
    for (const script of scripts) {
        if (!script || typeof script !== 'object' || Array.isArray(script)) throw new ApiError(422, 'storage', 'Invalid stored regex script.');
        script.disabled = rank(script) < 0;
    }
    scripts.sort((a, b) => rank(a) - rank(b));
}

function applyRegexPreset(catalog: RegexCatalog, preset: RegexPreset, check: () => void) {
    const { session, selection, sources } = catalog;
    const global = presetOrder(preset.global), scoped = presetOrder(preset.scoped), embedded = presetOrder(preset.preset);
    const character = sources.find(source => source.type === 'character' && source.scripts.length);
    const active = sources.find(source => source.type === 'preset' && source.scripts.length);
    if ((scoped && character && !isSourceAuthorized(catalog, character)) || (embedded && active && !isSourceAuthorized(catalog, active))) {
        throw new ApiError(403, 'validation', 'Regex preset selection requires existing scope grants.');
    }
    const updateSettings = (settings: Record<string, any>) => {
        const ext = settings.extension_settings;
        for (const item of regexPresets(settings)) item.isSelected = item.id === preset.id;
        if (global && Array.isArray(ext.regex)) {
            applyOrder(ext.regex, global);
            if (Buffer.byteLength(JSON.stringify({ ...catalog.regex.settings, scripts: ext.regex })) > MAX_TEXT_BYTES) throw new ApiError(413, 'validation', 'Selected regex settings exceed 1 MiB.');
        }
        if (Buffer.byteLength(JSON.stringify(ext.regex_presets)) > MAX_TEXT_BYTES) throw new ApiError(413, 'validation', 'Selected regex presets exceed 1 MiB.');
    };
    const prepared = embedded && active ? prepareSourcePresetRegexEdit(session, {
        name: active.name!, expectedActiveRevision: active.activeRevision!, expectedNamedRevision: active.namedRevision ?? null,
        apply: scripts => applyOrder(scripts, embedded), updateSettings,
    }) : undefined;
    let saveCard: (() => void) | undefined;
    if (scoped && character) {
        const card = readCharacterSync(session, selection.characterId!);
        if (card.revision !== character.revision) throw new ApiError(409, 'conflict', 'Selected character changed before regex publication.');
        const raw = object(card.raw), extensions = object(object(raw.data ?? raw).extensions);
        applyOrder(extensions.regex_scripts as JsonObject[], scoped);
        saveCard = prepareCharacterSave(session, { characterId: card.id, card: raw, create: false, expectedRevision: character.revision, assertActive: check });
    }
    check();
    if (prepared) prepared.publish();
    else {
        const settings = editableSettings(session, false);
        updateSettings(settings);
        try { writeSettings(session.directories, settings); } catch {
            throw new ApiError(503, 'unknown', 'Regex preset selection could not be confirmed. Inspect saved settings; do not replay.');
        }
    }
    if (saveCard) {
        try { saveCard(); } catch {
            throw new ApiError(409, 'unknown', 'Regex settings were saved but character publication could not be confirmed. Inspect both before continuing. Do not replay.');
        }
    }
}

/** Browser registration supplies no native preset or reload authority. */
export function registerNativeRegexCommands(registry: SlashCommandRegistry, host: NativeHelperHost, native?: NativePresetOptions): void {
    const session = host.session(), selection = host.runtimeSelection ?? host.selection();
    const active = (args: Args) => assertCommandActive(host, session, selection, args);
    const namedArg = (name: string, props: SlashNamedArgumentProps = {}) => named(name, props);
    if (native) addRegexCommand(registry, 'regex-preset', async (args, value) => {
        active(args);
        const request = folded(scalar(value).trim());
        const presets = regexPresets(editableSettings(session));
        if (!request) return presets.reduce((id, item) => item.isSelected ? item.id : id, presets[0]?.id ?? '');
        const preset = presets.find(item => folded(item.id) === request || folded(item.name) === request);
        if (!preset) {
            if (!trueBoolean(args.quiet)) host.diagnostic('Regex preset not found.');
            return '';
        }
        const before = readRegexCatalog(host);
        const publish = () => {
            active(args);
            const current = readRegexCatalog(host);
            if (current.fingerprint !== before.fingerprint || JSON.stringify(regexPresets(current.settings)) !== JSON.stringify(presets)) {
                throw new ApiError(409, 'conflict', 'Regex presets, permissions or scripts changed before selection.');
            }
            applyRegexPreset(current, preset, () => active(args));
        };
        if (native.reload && (selection.chatId || host.temporaryChat?.())) await native.reload(args, publish);
        else { await host.flushSettings?.(); publish(); }
        active(args);
        return preset.id;
    }, {
        namedArgumentList: [namedArg('quiet', { typeList: [ARGUMENT_TYPE.BOOLEAN], defaultValue: 'false' })],
        unnamedArgumentList: [argument('regex preset name or ID')], returns: 'current regex preset ID',
        helpString: 'Read or apply a saved regex preset without granting new scopes.',
    });

    addRegexCommand(registry, 'regex', async (args, value) => {
        const input = scalar(value), name = args.name;
        active(args);
        if (typeof name !== 'string' || !name) { host.diagnostic('No regex script name provided.'); return input; }
        const catalog = readRegexCatalog(host, 'speaker'), selected = findScript(catalog, name, false);
        if (!selected) { host.diagnostic(`Regex script "${name}" not found.`); return input; }
        if (selected.script.disabled) { host.diagnostic(`Regex script "${name}" is disabled.`); return input; }
        if (!isSourceAuthorized(catalog, selected.source)) throw new ApiError(403, 'validation', 'This scoped regex script is not authorized for native execution.');
        if (Buffer.byteLength(input, 'utf8') > MAX_TEXT_BYTES) throw new ApiError(413, 'validation', 'Named regex input exceeds the 1 MiB UTF-8 bound.');

        const conversation = captureHelperMacroConversation(catalog.session, catalog.selection, host.temporaryChat, host.draftedSpeaker);
        const chatFile = conversation.file;
        const beforeChat = chatFile && fs.existsSync(chatFile) ? fs.readFileSync(chatFile) : undefined;
        const character = safeCharacter(object(conversation.character));
        const macroChat = safeWorkerChat(conversation.chat);
        const variables = object(object(catalog.settings.extension_settings).variables);
        const safeExtensionSettings = { variables: { global: object(variables.global) } };
        const powerUser = object(catalog.settings.power_user);
        const safeSettings = {
            main_api: catalog.settings.main_api,
            power_user: { experimental_macro_engine: powerUser.experimental_macro_engine },
            extension_settings: safeExtensionSettings,
        };
        const result = await runNativeText({ ...catalog.session, settings: safeSettings, extensionSettings: safeExtensionSettings }, character, macroChat, {
            ...safeWorkerOptions(conversation.options), mode: 'regexScript', script: workerScript(selected.script), text: input,
        }) as RegexWorkerResult;
        active(args);
        conversation.assertCurrent();
        const latest = readRegexCatalog(host, 'speaker');
        if (latest.fingerprint !== catalog.fingerprint) throw new ApiError(409, 'conflict', 'Regex settings, source documents or owner selection changed during evaluation.');
        const afterChat = chatFile && fs.existsSync(chatFile) ? fs.readFileSync(chatFile) : undefined;
        if (Boolean(beforeChat) !== Boolean(afterChat) || beforeChat && afterChat && !beforeChat.equals(afterChat)) throw new ApiError(409, 'conflict', 'Chat changed during regex execution. Inspect state before another attempt.');

        const effects = result.macroEffects;
        if (effects?.localDirty && !conversation.temporary) {
            const id = catalog.selection.groupId ?? catalog.selection.characterId;
            if (!id || !catalog.selection.chatId || !chatFile || !beforeChat) throw new ApiError(409, 'conflict', 'Chat-scoped macro variables require an active chat.');
            assertChatIdle(catalog.session.handle, id, catalog.selection.chatId, catalog.session.directories, catalog.selection.groupId ? 'group' : 'character');
        }
        if (effects?.localDirty || effects?.globalDirty) {
            const publish = () => {
                active(args);
                conversation.publish(effects);
                active(args);
            };
            if (host.publishNativeEffect) host.publishNativeEffect(publish); else publish();
        }
        active(args);
        return result.text;
    }, {
        namedArgumentList: [namedArg('name', { isRequired: true })],
        unnamedArgumentList: [argument('input', { isRequired: false })],
        helpString: 'Runs the first matching Regex extension script with this case-insensitive name on the provided text, unless it is disabled.',
    });

    addRegexCommand(registry, 'regex-state', (args, value) => {
        active(args);
        const name = scalar(value);
        if (!name) { host.diagnostic('No regex script name provided.'); return ''; }
        const selected = findScript(readRegexCatalog(host, 'speaker'), name, true);
        if (!selected) { host.diagnostic(`Regex script "${name}" not found.`); return ''; }
        return selected.script.disabled ? 'false' : 'true';
    }, {
        unnamedArgumentList: [argument('script name', { isRequired: true })],
        helpString: 'Returns the current state of a regex script.',
    });

    addRegexCommand(registry, 'regex-toggle', async (args, value) => {
        active(args);
        const name = scalar(value);
        if (!name) { host.diagnostic('Script name must be a string.'); return ''; }
        const catalog = readRegexCatalog(host), selected = findScript(catalog, name, true);
        if (!selected) { host.diagnostic(`Regex script '${name}' not found.`); return ''; }
        if (!isSourceAuthorized(catalog, selected.source)) throw new ApiError(403, 'validation', 'This scoped regex script is not authorized for native updates.');
        const state = args.state;
        const enabled = trueBoolean(state) ? true : falseBoolean(state) ? false : Boolean(selected.script.disabled);
        const quiet = trueBoolean(args.quiet);
        await host.flushSettings?.();
        active(args);
        const latest = readRegexCatalog(host);
        if (latest.fingerprint !== catalog.fingerprint) throw new ApiError(409, 'conflict', 'Regex settings, source documents or owner selection changed before publication.');
        const prepared = prepareToggle(catalog, selected, enabled, host);
        prepared.assertCurrent();
        active(args);
        const publish = () => { active(args); prepared.publish(); active(args); };
        if (host.publishNativeEffect) host.publishNativeEffect(publish); else publish();
        if (!quiet) host.diagnostic(`Regex script '${String(selected.script.scriptName ?? name)}' has been ${enabled ? 'enabled' : 'disabled'}.`);
        return String(selected.script.scriptName ?? '');
    }, {
        namedArgumentList: [
            namedArg('state', { typeList: [ARGUMENT_TYPE.BOOLEAN], defaultValue: 'toggle', enumList: ['on', 'off', 'toggle'] }),
            namedArg('quiet', { typeList: [ARGUMENT_TYPE.BOOLEAN], defaultValue: 'false' }),
        ],
        unnamedArgumentList: [argument('script name', { isRequired: true })],
        helpString: 'Toggles a regex script, or sets its state with state=on/off.',
    });
}
