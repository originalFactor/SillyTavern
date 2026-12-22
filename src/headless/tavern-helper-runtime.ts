import crypto from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { Message, MessageCollection } from './prompt-runtime/compat/engine.js';
import { restorePromptMessages, takePromptMessages } from './prompt-messages.js';
import fs from 'node:fs';
import { join } from 'node:path';
import * as vm from 'node:vm';
import { inspect, isDeepStrictEqual, types } from 'node:util';
import { createRequire } from 'node:module';
import type moment from 'moment';
import { Blob, File } from 'node:buffer';
import type { Request } from 'express';
import { humanizedDateTime } from '../util.js';
import _ from 'lodash';
import * as z from 'zod';
import { countSourceTokens, listExtensions, runNativeWorldInfo } from './prompt.js';
import { SOURCE_TOKENIZERS } from './slash-tokenizer.js';
import { releaseSourceTokenizer, sourceTextTokens, sourceTokenCount, sourceTextTokenCount } from './source-tokens.js';
import { sourceReasoningContext } from './slash-reasoning.js';
import YAML from 'yaml';
// @ts-ignore -- Showdown ships no TypeScript declarations.
import showdown from 'showdown';
import { ApiError, requireObject, requireSafeId } from './contract.js';
import { assertCharacterIdle, assertChatIdle, cancel, hasActiveChatGeneration, isTerminal, publishGenerationMacroVariables, type GenerationRecord } from './generation-store.js';
import { createMacroChat, createMacroContext, sourceRawMaxContext } from './macros.js';
import { MacrosParser } from './macro-runtime/compat/legacy.js';
import { upstreamMacroScript } from './macro-runtime/index.js';
import { NativeScriptMacros } from './tavern-helper-macros.js';
import { listCharactersSync, readCharacterSync, readSettings, resolveChatPath, writeSettings, type HeadlessSession } from './session.js';
import { readCharacterChatSnapshot, readTranscriptSnapshot } from './chat-snapshot.js';
import { publicConfiguration } from './redaction.js';
import { captureHelperMacroConversation, createSourceAccountStorage, extractSourceMessage, NativeScriptLocale, publicChatCompletionSettings, publicTextCompletionSettings, publicExtensionSettings, readHelperMacroConversation, sourceChatModel, sourceTokenizerModel } from './tavern-helper-context.js';
import { randomChatCandidates, readSourceTagCatalog } from './slash-tags.js';
import { prepareCharacterRename, renameHistory } from './slash-character-rename.js';
import { findNativeSlashCharacter } from './slash-character-lookup.js';
import { publicPowerUserSettings } from './tavern-helper-browser-macro-context.js';
import { loadSourceCards, readSourceCatalog, reloadSourceGroupConversation, sourceCharacterAvatars, type StagedHook } from './source-group-reload.js';
import { refreshCharacterGreeting, seedReloadGreeting } from './persona-greeting.js';
import { readTavernHelperScope, saveTavernHelperScope, validateHelperData } from './tavern-helper.js';
import { listPresets } from './presets.js';
import { createNativeVariableApi, createSourceVariables } from './tavern-helper-variables.js';
import { ARGUMENT_TYPE, PARSER_FLAG, SlashCommand, SlashCommandAbortController, SlashCommandArgument, SlashCommandBreakController, SlashCommandClosure, type SlashCommandDebugController, SlashCommandEnumValue, SlashCommandNamedArgument, SlashCommandScope } from './slash-runtime/index.js';
import { createNativeResourceApi, createSourcePresetManager, createSourceWorldInfo, NativeHelperPresetListenerError, readSourceName2 } from './tavern-helper-resource-api.js';
import { createNativeChatApi, prepareSourceChatRename, prepareSourceChatTransition, createSourceChatDraft, createSourceMessageDeletion, createSourceMessageFormatting, saveSourceReply, sendNativeSystemMessage, TemporaryChat } from './tavern-helper-chat-api.js';
import { createNativeAudioApi, readNativeAudioSettings, saveNativeAudioSettings } from './tavern-helper-audio.js';
import { clearNativeAudioPlayers, invalidateNativeAudioPlayer, readNativeAudioPlayerStatus } from './tavern-helper-audio-transport.js';
import { createNativeDisplayApi } from './tavern-helper-display.js';
import { isNativeDisplaySurfaceCurrent, readNativeDisplaySurfaceStatus } from './tavern-helper-display-transport.js';
import { createNativeBuiltinApi } from './tavern-helper-builtin.js';
import { createNativeAvatarApi } from './tavern-helper-avatars.js';
import { createNativeFileApi } from './tavern-helper-files.js';
import { NativeScriptModules } from './tavern-helper-modules.js';
import { NativeScriptUrls } from './tavern-helper-script-urls.js';
import { collectNativeHelperExtensionPrompts, createNativeGenerationApi, type NativeGenerationBridge } from './tavern-helper-generation.js';
import { createNativeSourceGeneration, type NativeSourceGeneration } from './tavern-helper-native-source-generation.js';
import { NativeHelperSlash } from './tavern-helper-slash.js';
import { createNativeExtensionApi, getSourceExtensionManifest } from './tavern-helper-extension.js';
import { getStringHash, parseTimestamp } from './macro-runtime/compat/utils.js';
import { readPromptManager, promptManagerConfiguration } from './prompt-manager.js';
import { NativePromptManager as SourcePromptManager, Prompt } from './prompt-runtime/compat/manager.js';
import { getGroupSync, readGroupConversation, saveGroup } from './group-management.js';
import { prepareCharacterSave } from './character-management.js';
import { event_types } from './extension-runtime/events.js';
import type { NativeHelperHost } from './tavern-helper-host-types.js';
import { TavernHelperPresetControls } from './tavern-helper-preset-controls.js';
import type { HelperButton, HelperScript, HelperSnapshot } from './tavern-helper-types.js';
import { parseNativeScriptTrees } from './tavern-helper-script-trees.js';
import type { HelperRuntimeScript, HelperScriptState, HelperRuntimeStatus, HelperSelection } from './tavern-helper-runtime-types.js';
import { assertNoBrowserExecutionOwner, readBrowserExecutionOwner } from './tavern-helper-browser-owner.js';
import { validateNativeMacroContext, type GenerationInput, type NativeMacroContext } from './generation-input.js';
import { NativeQuickReplyAutomation, type NativeExecutionOwner } from './tavern-helper-quick-reply-automation.js';
import { readNativeQuickReplyStartup, readNativeQuickReplyButtons, resolveNativeQuickReplyButtonByIndex } from './tavern-helper-quick-replies.js';
import { createNativeQuickReplyExecutor } from './tavern-helper-quick-reply-execution.js';
import { admitNativeQuickReplyExecution, finishNativeQuickReplyExecution, markNativeQuickReplyUnknown } from './tavern-helper-quick-reply-operations.js';
import type { WorldInfoLoadedLores, WorldInfoScanData } from './world-info-runtime/loaded-callback.js';
import { NativeWorldInfoForceQueue } from './tavern-helper-world-info-force.js';
import { NativeHelperFunctionTools } from './tavern-helper-native-tools.js';
import type { SourceGenerationHooks } from './runtime.js';
import { providerModel } from './provider-connections.js';
import { readScriptProviderObservation } from './provider-status.js';
import { SourceChatIgnoreState } from './source-chat-ignore.js';

type ScriptCallback = (...args: unknown[]) => unknown;
type MacroReplacement = (...args: unknown[]) => string;
type RuntimeScope = 'global' | 'preset' | 'character';
type RuntimeMode = 'native' | 'legacy' | 'browser';
type VariableSchemaScope = 'global' | 'preset' | 'character' | 'chat' | 'message';
type VariableSchemaRegistration = { owner: NativeScriptInstance; schema: z.ZodType; release?: () => void };
type VariableValidation = { valid: boolean; applied: boolean; issues: Array<{ path: string[]; message: string }>; executionId?: string };
const VARIABLE_SCHEMA_SCOPES: readonly string[] = ['global', 'preset', 'character', 'chat', 'message'];
type NativeIframeLog = { level: 'debug' | 'info' | 'warn' | 'error'; message: string; timestamp: number };
type Listener = { owner: NativeScriptInstance; callback: ScriptCallback; first: boolean; direct?: ScriptCallback };
type RuntimeEventGuard = () => void;
type BoundRuntimeEvent = { executionId: string; selection: { kind: 'character' | 'group'; id: string; chatId: string }; eventId: string };
type RuntimeEventRecord = { fingerprint: string; status: 'running' | 'done' | 'error' | 'cancelled'; cancel?: () => void };
const EVENT_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_BOUND_EVENTS = 4096;
function boundRuntimeEvent(input: unknown): BoundRuntimeEvent {
    const binding = object(input, 'Runtime event binding');
    if (Object.keys(binding).length !== 3 || Object.keys(binding).some(key => !['executionId', 'selection', 'eventId'].includes(key))) throw new ApiError(400, 'validation', 'Runtime events require executionId, selection and eventId together.');
    for (const key of ['executionId', 'eventId']) if (typeof binding[key] !== 'string' || !EVENT_UUID.test(binding[key])) throw new ApiError(400, 'validation', `${key} must be a UUID.`);
    const selection = object(binding.selection, 'Runtime event selection');
    if (Object.keys(selection).length !== 3 || Object.keys(selection).some(key => !['kind', 'id', 'chatId'].includes(key)) || !['character', 'group'].includes(selection.kind as string)) throw new ApiError(400, 'validation', 'Runtime event selection requires exactly kind, id and chatId.');
    return { executionId: (binding.executionId as string).toLowerCase(), eventId: (binding.eventId as string).toLowerCase(), selection: { kind: selection.kind as 'character' | 'group', id: requireSafeId(selection.id, 'selection.id'), chatId: requireSafeId(selection.chatId, 'selection.chatId') } };
}
function runtimeEventFingerprint(event: string, args: unknown[], binding: BoundRuntimeEvent): string {
    const digest = crypto.createHash('sha256');
    digest.update(JSON.stringify([binding.executionId, binding.selection.kind, binding.selection.id, binding.selection.chatId, event]));
    let bytes = 0;
    const ancestors = new Set<object>();
    const token = (text: string) => {
        bytes += Buffer.byteLength(text);
        if (bytes > 1_048_576) throw new ApiError(413, 'validation', 'Bound runtime event arguments exceed 1 MiB.');
        digest.update(text);
    };
    const visit = (value: unknown, depth: number): void => {
        if (depth > 128) throw new ApiError(400, 'validation', 'Bound runtime event arguments are too deeply nested.');
        if (value === null || typeof value === 'string' || typeof value === 'boolean' || typeof value === 'number' && Number.isFinite(value)) { token(JSON.stringify(value)); return; }
        if (typeof value !== 'object' || ancestors.has(value) || !Array.isArray(value) && Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) throw new ApiError(400, 'validation', 'Bound runtime event arguments must be JSON serializable.');
        ancestors.add(value);
        if (Array.isArray(value)) {
            token('[');
            for (let index = 0; index < value.length; index++) { if (index) token(','); visit(value[index], depth + 1); }
            token(']');
        } else {
            token('{');
            const keys = Object.keys(value).sort();
            for (let index = 0; index < keys.length; index++) { if (index) token(','); const key = keys[index]; token(JSON.stringify(key)); token(':'); visit((value as Record<string, unknown>)[key], depth + 1); }
            token('}');
        }
        ancestors.delete(value);
    };
    visit(args, 0);
    return digest.digest('hex');
}
type MacroLike = { owner: NativeScriptInstance; original: RegExp; regex: RegExp; replace: MacroReplacement };
type ScopeRecord = { scopeId: string; target: { scope: RuntimeScope; presetName?: string; characterId?: string }; snapshot: HelperSnapshot; data: Record<string, unknown>; failure?: Error };
type NativeHelperApi = Record<string, unknown> & { _bind: Record<string, unknown>; builtin: ReturnType<typeof createNativeBuiltinApi> };
const MODE_KEY = 'tavern_helper_runtime';
const NATIVE_VERSION = '4.12.2-native';
const IFRAME_EVENTS = {
    MESSAGE_IFRAME_RENDER_STARTED: 'message_iframe_render_started', MESSAGE_IFRAME_RENDER_ENDED: 'message_iframe_render_ended',
    GENERATION_REQUESTED: 'js_generation_requested', GENERATION_STARTED: 'js_generation_started', GENERATION_ENDED: 'js_generation_ended',
    STREAM_TOKEN_RECEIVED_FULLY: 'js_stream_token_received_fully', STREAM_TOKEN_RECEIVED_INCREMENTALLY: 'js_stream_token_received_incrementally',
    REASONING_TOKEN_RECEIVED_FULLY: 'js_reasoning_token_received_fully', REASONING_TOKEN_RECEIVED_INCREMENTALLY: 'js_reasoning_token_received_incrementally',
} as const;
const MESSAGE_INDEX_EVENTS = new Set(['message_swiped', 'message_sent', 'message_received', 'message_edited', 'message_updated', 'user_message_rendered', 'character_message_rendered']);
function listenerArguments(event: string, args: unknown[]): unknown[] | null {
    if (!MESSAGE_INDEX_EVENTS.has(event)) return args;
    const messageId = Number.parseInt(args[0] as string);
    return Number.isNaN(messageId) ? null : [messageId, ...args.slice(1)];
}
const hash = (value: unknown) => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
function object(value: unknown, name: string): Record<string, unknown> { return requireObject(value, name); }
function errorMessage(error: unknown): string { return error instanceof Error ? error.message : String(error); }
function scriptErrorDetails(error: unknown, scriptKey: string) {
    let name = 'Error', message = 'Script error';
    try {
        const value = error as { name?: unknown; message?: unknown; stack?: unknown } | null;
        if (typeof value?.name === 'string') name = value.name.slice(0, 8192);
        message = (typeof value?.message === 'string' ? value.message : String(error)).slice(0, 65536);
        const stack = value?.stack;
        if (typeof stack === 'string' && stack) {
            // Only the script's own frames belong on the display, not host paths or imported module URLs.
            const source = `tavern-helper:${scriptKey}:`;
            const frames = stack.slice(0, 65536).split('\n').filter(line => line.startsWith('    at ') && line.includes(source));
            const heading = message ? `${name}: ${message}` : name;
            message = [error instanceof z.ZodError ? message + '\n' + heading : heading, ...frames].join('\n').slice(0, 65536);
        }
    } catch { /* A thrown value may itself reject property access or string conversion. */ }
    return { name, message };
}
function getMessageId(iframe_name: string): number {
    const match = iframe_name.match(/^TH-message--(\d+)--\d+(_\d+)?$/);
    if (!match) throw Error(`获取 ${iframe_name} 所在楼层 id 时出错: 不要对全局脚本 iframe 调用 getMessageId!`);
    return Number.parseInt(match[1], 10);
}
const UNSET_EXTENSION_FIELD = '__@@UNSET@@__';
function extensionPath(path: string) {
    if (typeof path !== 'string' || !path || path.length > 1024) throw Error('A bounded character extension path is required.');
    const parts = _.toPath(path);
    if (!parts.length || parts.some(part => !part || ['__proto__', 'constructor', 'prototype'].includes(part))) throw Error('Unsafe character extension field path.');
    return parts;
}

function extensionPatch(value: unknown) {
    const patch: unknown = structuredClone(value);
    let nodes = 0;
    const visit = (item: unknown, depth: number): void => {
        if (++nodes > 524288) throw Error('Character extension field exceeds the item limit.');
        if (depth > 96) throw Error('Character extension field exceeds the nesting limit.');
        if (item === null || typeof item === 'string' || typeof item === 'boolean' || typeof item === 'number' && Number.isFinite(item)) return;
        if (Array.isArray(item)) {
            for (const child of item) visit(child, depth + 1);
        } else if (_.isPlainObject(item)) {
            for (const [key, child] of Object.entries(item as Record<string, unknown>)) {
                if (['__proto__', 'constructor', 'prototype'].includes(key)) throw Error('Unsafe character extension key.');
                visit(child, depth + 1);
            }
        } else throw Error('Character extension fields require JSON values.');
    };
    visit(patch, 0);
    if (Buffer.byteLength(JSON.stringify(patch)) > 1_048_576) throw Error('Character extension field exceeds 1 MiB.');
    return patch;
}

// Merge only the submitted subtree. Arrays are replacements, not indexed patches.
function mergeExtensionField(target: Record<string, unknown>, key: string, value: unknown) {
    if (value === UNSET_EXTENSION_FIELD) {
        delete target[key];
    } else if (_.isPlainObject(value)) {
        const current = Object.hasOwn(target, key) ? target[key] : undefined;
        const nested = _.isPlainObject(current) ? current as Record<string, unknown> : {};
        for (const [name, child] of Object.entries(value as Record<string, unknown>)) mergeExtensionField(nested, name, child);
        target[key] = nested;
    } else target[key] = value;
}

function createCharacterExtensionWrites(host: NativeHelperHost) {
    const write = (avatar: string, parts: string[], patch: unknown, filter?: string[], revision?: string) => {
        const session = host.session();
        const current = readCharacterSync(session, avatar.slice(0, -4));
        if (revision && revision !== current.revision) throw new ApiError(409, 'conflict', 'Character changed during lookup.');
        const card = current.raw;
        const filterRoot = filter?.[0] === 'data' && !card.data ? { data: card } : card;
        if (filter && !_.has(filterRoot, filter)) return 'skipped';
        const data = object(card.data ?? card, 'Character data');
        const extensions = object(data.extensions ?? card.extensions ?? {}, 'Character extensions');
        let parent = extensions;
        for (const part of parts.slice(0, -1)) {
            if (!Object.hasOwn(parent, part)) {
                if (patch === UNSET_EXTENSION_FIELD) return 'skipped';
                parent[part] = {};
            }
            parent = object(parent[part], 'Character extension parent');
        }
        mergeExtensionField(parent, parts[parts.length - 1], patch);
        data.extensions = extensions;
        prepareCharacterSave(session, { characterId: current.id, card, create: false, expectedRevision: current.revision, assertActive: host.assertActive })();
        return 'updated';
    };
    return {
        async writeExtensionField(id: unknown, field: string, value: unknown) {
            host.assertActive();
            if (typeof id !== 'number' && typeof id !== 'string' || !/^(0|[1-9][0-9]*)$/.test(String(id))) return;
            const target = listCharactersSync(host.session())[Number(id)];
            if (!target) return;
            const parts = extensionPath(field);
            const patch = value === undefined ? UNSET_EXTENSION_FIELD : extensionPatch(value);
            host.assertActive();
            write(target.avatar, parts, patch, undefined, target.revision);
        },
        async writeExtensionFieldBulk(avatars: string[] | null, field: string, value: unknown, { filterPath }: { filterPath?: string } = {}) {
            host.assertActive();
            if (avatars !== null && (!Array.isArray(avatars) || avatars.length > 512)) throw Error('Expected up to 512 character avatar filenames or null.');
            const parts = extensionPath(field);
            const patch = extensionPatch(value);
            const path = filterPath ?? (patch === UNSET_EXTENSION_FIELD ? 'data.extensions.' + field : '');
            const filter = path === '' ? undefined : extensionPath(path);
            const requested = avatars === null ? [] : structuredClone(avatars);
            if (avatars && requested.length !== avatars.length) throw Error('Character targets changed during validation.');
            for (const avatar of requested) {
                if (typeof avatar !== 'string' || !avatar.endsWith('.png')) throw Error('Expected a character avatar filename.');
                requireSafeId(avatar.slice(0, -4), 'characterId');
            }
            host.assertActive();
            const catalog = new Set(sourceCharacterAvatars(host.session()));
            const result: Record<'updated' | 'skipped' | 'failed', string[]> = { updated: [], skipped: [], failed: [] };
            for (const avatar of requested.length ? new Set(requested) : catalog) {
                await new Promise<void>(resolve => setImmediate(resolve));
                host.assertActive();
                if (!catalog.has(avatar)) { result.failed.push(avatar); continue; }
                try {
                    result[write(avatar, parts, patch, filter)].push(avatar);
                } catch {
                    host.assertActive();
                    result.failed.push(avatar);
                }
            }
            return result;
        },
    };
}

function assertVariableValidationJson(value: unknown): void {
    object(value, 'Variables');
    const ancestors = new Set<object>();
    const visit = (current: unknown, depth: number): void => {
        if (depth > 128) throw new ApiError(400, 'validation', 'Variables exceed the supported nesting depth.');
        if (current === null || typeof current === 'string' || typeof current === 'boolean' || typeof current === 'number' && Number.isFinite(current)) return;
        if (typeof current !== 'object' || ancestors.has(current) || !Array.isArray(current) && Object.getPrototypeOf(current) !== Object.prototype && Object.getPrototypeOf(current) !== null || Object.getOwnPropertySymbols(current).length) throw new ApiError(400, 'validation', 'Variables must contain only JSON values.');
        ancestors.add(current);
        if (Array.isArray(current)) {
            for (let index = 0; index < current.length; index++) visit(current[index], depth + 1);
        } else {
            for (const child of Object.values(current)) visit(child, depth + 1);
        }
        ancestors.delete(current);
    };
    visit(value, 0);
    const encoded = JSON.stringify(value);
    if (Buffer.byteLength(encoded) > 7_340_032) throw new ApiError(413, 'validation', 'Variable document exceeds 7 MiB.');
}


function asMode(value: unknown): RuntimeMode {
    if (value === 'native' || value === 'legacy' || value === 'browser') return value;
    throw new ApiError(422, 'validation', 'Tavern Helper runtime mode must be native, legacy or browser.');
}
function getMode(session: HeadlessSession) {
    const settings = readSettings(session.directories);
    const extensionSettings = object(settings.extension_settings ?? {}, 'Extension settings');
    const stored = extensionSettings[MODE_KEY];
    const record = stored === undefined ? { mode: 'legacy' } : object(stored, 'Tavern Helper runtime settings');
    const mode = asMode(record.mode ?? 'legacy');
    return { settings, extensionSettings, record: { ...record, mode }, revision: hash(record) };
}
function scriptTrees(data: Record<string, unknown>, scope: RuntimeScope): unknown[] {
    const trees = scope === 'global' ? object(data.script ?? {}, 'Global script settings').scripts : data.scripts;
    return Array.isArray(trees) ? trees : [];
}
function setScriptTrees(data: Record<string, unknown>, scope: RuntimeScope, trees: unknown[]) {
    if (scope === 'global') data.script = { ...object(data.script ?? {}, 'Global script settings'), scripts: trees };
    else data.scripts = trees;
}
function parseScopeTrees(session: HeadlessSession, data: Record<string, unknown>, scope: RuntimeScope) {
    const color = readSettings(session.directories).power_user?.quote_text_color;
    return parseNativeScriptTrees(scriptTrees(data, scope), typeof color === 'string' ? color : '');
}
function buttons(value: unknown): HelperButton[] {
    if (!Array.isArray(value)) throw Error('Script buttons must be an array.');
    return value.map(item => {
        const button = object(item, 'Script button');
        if (typeof button.name !== 'string' || typeof button.visible !== 'boolean') throw Error('Buttons require a text name and boolean visible state.');
        return { ...button, name: button.name, visible: button.visible };
    });
}
function* enabledScripts(record: ScopeRecord, enabled: Record<string, unknown>, selection: HelperSelection): Generator<HelperScript> {
    const scope = record.target.scope;
    if (scope === 'global' && enabled.global === false) return;
    if (scope !== 'global') {
        const names = scope === 'preset' ? enabled.presets : enabled.characters;
        const name = scope === 'preset' ? selection.presetName : selection.characterId;
        if (!Array.isArray(names) || !names.includes(name) && !names.includes(`${name}.png`)) return;
    }
    for (const value of scriptTrees(record.data, scope)) {
        const tree = object(value, 'Script tree');
        if (!tree.enabled) continue;
        if (tree.type === 'script') yield tree as HelperScript;
        else for (const script of tree.scripts as HelperScript[]) if (script.enabled) yield script;
    }
}
class ScriptEventBus {
    promptMessages: MessageCollection | null = null;
    constructor(private readonly selection: () => HelperSelection, private readonly automatic: (event: string, args: unknown[], assertActive?: RuntimeEventGuard) => Promise<void>, private readonly force: (entries: unknown, owner?: NativeExecutionOwner) => void, private readonly automaticEnabled: (event: string) => boolean) {}
    private readonly listeners = new Map<string, Listener[]>();
    // Source Generate owns a main controller, independent of removable script listeners.
    private readonly generationStops = new Set<() => void>();
    onGenerationStopped(stop: () => void) {
        this.generationStops.add(stop);
        return () => { this.generationStops.delete(stop); };
    }
    private beforeListeners(event: string, args: unknown[], owner?: NativeExecutionOwner) {
        if (event === 'chat_completion_prompt_ready') {
            const packed = takePromptMessages(args[0]);
            const current = this.selection();
            if (packed && packed.selection.chatId === current.chatId && packed.selection.groupId === current.groupId && packed.selection.characterId === current.characterId) {
                this.promptMessages = packed.layout ? restorePromptMessages(packed.layout, (args[0] as { chat: unknown[] }).chat, Message.fromPacked, MessageCollection) : null;
            }
        }
        if (event === event_types.WORLDINFO_FORCE_ACTIVATE) this.force(args[0], owner);
        if (event === event_types.GENERATION_STOPPED && args[0] === undefined) {
            for (const stop of [...this.generationStops]) stop();
        }
    }
    private readonly callbackWrappers = new WeakMap<NativeScriptInstance, Map<string, Map<ScriptCallback, ScriptCallback>>>();
    private macros: MacroLike[] = [];
    private readonly namedMacros = new Map<string, { owner: NativeScriptInstance; value: string | ((nonce: unknown) => unknown) }>();
    readonly modernMacros = new NativeScriptMacros();
    private readonly autoFireArguments = new Map<string, unknown[]>();
    private autoFireEpoch = 0;
    resetAutoFire() { this.autoFireEpoch++; this.autoFireArguments.clear(); }
    private rememberEmission(event: string, args: unknown[], epoch: number) {
        if (epoch === this.autoFireEpoch && (event === event_types.APP_READY || event === event_types.APP_INITIALIZED)) this.autoFireArguments.set(event, args);
    }
    private observe(result: unknown, owner: NativeScriptInstance) {
        if (result && (typeof result === 'object' || typeof result === 'function') && 'then' in result && typeof result.then === 'function') {
            void Promise.resolve(result).catch(error => owner.report(error));
        }
    }
    private removeRaw(owner: NativeScriptInstance, event: string, callback: ScriptCallback) {
        const list = this.listeners.get(event);
        if (!list) return;
        const index = list.findIndex(item => item.owner === owner && item.callback === callback);
        if (index !== -1) list.splice(index, 1);
        if (!list.length) this.listeners.delete(event);
    }
    private argumentsFor(owner: NativeScriptInstance, event: string, args: unknown[]) {
        if (event !== event_types.OAI_PRESET_CHANGED_BEFORE) return args;
        const change = args[0] as Record<string, unknown> | undefined;
        const save = change?.savePreset;
        if (typeof save !== 'function') return args;
        return [{ ...change, savePreset: (name: unknown, settings: unknown, triggerUi?: unknown) =>
            save(name, settings, triggerUi, () => owner.assertActive()) }, ...args.slice(1)];
    }
    source(owner: NativeScriptInstance, emit: (event: string, ...args: unknown[]) => Promise<void>, emitAndWait: (event: string, ...args: unknown[]) => void) {
        const subscribe = (mode: 'on' | 'first' | 'last' | 'once') => (event: string, callback: ScriptCallback) => {
            owner.assertActive();
            if (event === undefined) return;
            if (typeof event !== 'string' || !event || typeof callback !== 'function') throw Error('Event name and listener are required.');
            const listener = (...args: unknown[]) => callback.apply(source, this.argumentsFor(owner, event, args));
            // Keep the caller's callback as the direct identity so removeListener can
            // remove the private once wrapper, matching EventEmitter.once semantics.
            this.subscribe(owner, event, listener, mode, callback);
        };
        const removeListener = (event: string, callback: ScriptCallback) => {
            owner.assertActive();
            if (typeof callback !== 'function') return;
            const entry = this.listeners.get(event)?.find(item => item.owner === owner && item.direct === callback);
            if (entry) this.removeRaw(owner, event, entry.callback);
        };
        const source = Object.freeze({
            on: subscribe('on'), once: subscribe('once'), makeFirst: subscribe('first'), makeLast: subscribe('last'), emit, emitAndWait,
            removeListener, off: removeListener,
        });
        return source;
    }
    on(owner: NativeScriptInstance, event: string, callback: ScriptCallback, mode: 'on' | 'once' | 'first' | 'last' = 'on') {
        owner.assertActive();
        if (typeof event !== 'string' || !event || typeof callback !== 'function') throw Error('Event name and listener are required.');
        let byEvent = this.callbackWrappers.get(owner);
        if (!byEvent) { byEvent = new Map(); this.callbackWrappers.set(owner, byEvent); }
        let callbacks = byEvent.get(event);
        if (!callbacks) { callbacks = new Map(); byEvent.set(event, callbacks); }
        let wrapped = callbacks.get(callback);
        if (!wrapped) {
            const once = mode === 'once';
            const wrapper: ScriptCallback = (...args) => {
                if (!owner.isActive() || !this.callbackWrappers.get(owner)?.get(event)?.has(callback)) {
                    this.removeRaw(owner, event, wrapper);
                    return;
                }
                const callbackArgs = listenerArguments(event, args);
                if (callbackArgs === null) return;
                const result = callback(...this.argumentsFor(owner, event, callbackArgs));
                if (once) this.remove(owner, event, callback);
                return result;
            };
            callbacks.set(callback, wrapper); wrapped = wrapper;
        }
        this.subscribe(owner, event, wrapped, mode);
        return { stop: () => this.remove(owner, event, callback) };
    }
    private subscribe(owner: NativeScriptInstance, event: string, listener: ScriptCallback, mode: 'on' | 'once' | 'first' | 'last', direct?: ScriptCallback) {
        const invoke: ScriptCallback = mode === 'once' ? (...args) => {
            this.removeRaw(owner, event, invoke);
            // Source EventEmitter.once discards the wrapped callback's Promise.
            this.observe(listener(...args), owner);
        } : listener;
        const list = this.listeners.get(event) ?? [];
        const previous = mode === 'first' || mode === 'last'
            ? list.findIndex(item => item.owner === owner && (direct ? item.direct === direct : item.callback === invoke)) : -1;
        if (previous !== -1) list.splice(previous, 1);
        const entry = { owner, callback: invoke, first: mode === 'first', direct };
        if (mode === 'first') list.unshift(entry); else list.push(entry);
        this.listeners.set(event, list);
        const previousArgs = this.autoFireArguments.get(event);
        if (previousArgs) this.observe(invoke(...previousArgs), owner);
    }
    remove(owner: NativeScriptInstance, event?: string, callback?: ScriptCallback) {
        const byEvent = this.callbackWrappers.get(owner);
        if (!byEvent) return;
        for (const name of event === undefined ? byEvent.keys() : [event]) {
            const callbacks = byEvent.get(name);
            if (!callbacks) continue;
            if (callback !== undefined) {
                const wrapped = callbacks.get(callback);
                if (wrapped) { callbacks.delete(callback); this.removeRaw(owner, name, wrapped); }
            } else {
                for (const wrapped of callbacks.values()) this.removeRaw(owner, name, wrapped);
                callbacks.clear(); byEvent.delete(name);
            }
        }
        if (!byEvent.size) this.callbackWrappers.delete(owner);
    }
    clear(owner: NativeScriptInstance) {
        this.remove(owner);
        // Source wrappers can be inert after clear/remove. Never retain them
        // after their realm owner stops, even if their event is never emitted.
        for (const [event, list] of this.listeners) {
            const next = list.filter(item => item.owner !== owner);
            if (next.length) this.listeners.set(event, next); else this.listeners.delete(event);
        }
        this.macros = this.macros.filter(item => item.owner !== owner);
        for (const [key, entry] of this.namedMacros) if (entry.owner === owner) this.namedMacros.delete(key);
        this.modernMacros.clear(owner);
    }
    macroNames(owner: NativeScriptInstance, modern: boolean) {
        if (!modern) return ['char', 'user', 'getvar', 'setvar', ...this.namedMacros.keys()];
        return this.modernMacros.bind(owner).registry.getAllMacros({ excludeHiddenAliases: true }).map(entry => entry.name);
    }
    sourceMacros(owner: NativeScriptInstance, modern: () => boolean) {
        const macros = this.modernMacros.bind(owner);
        const keyOf = (key: string) => {
            owner.assertActive();
            owner.slash?.assertInvocation();
            if (typeof key !== 'string') throw new TypeError('Macro key must be a string.');
            const name = key.trim();
            if (!name || name.length > 128 || name.startsWith('{{') || name.endsWith('}}')
                || ['__proto__', 'constructor', 'prototype'].includes(name.toLowerCase())) throw new Error('Invalid macro key.');
            return name;
        };
        return {
            macros,
            registerMacro: (key: string, value: unknown, description = '') => {
                const name = keyOf(key);
                const replacement = typeof value === 'function' ? (nonce: unknown) => {
                    owner.assertActive();
                    return value(nonce);
                } : MacrosParser.sanitizeMacroValue(value);
                owner.assertActive();
                if (typeof replacement === 'string' && replacement.length > 65_536) throw new Error('Macro value is too large.');
                if (modern()) {
                    macros.register(name, {
                        category: 'legacy',
                        description: typeof description === 'string' ? description : 'Automatically registered macro from MacrosParser',
                        handler: () => {
                            if (typeof replacement === 'string') return replacement;
                            try { return replacement(crypto.randomUUID()); } catch { return ''; }
                        },
                    });
                    return;
                }
                if (!this.namedMacros.has(name) && this.namedMacros.size >= 256) throw new Error('Too many named macros.');
                this.namedMacros.set(name, { owner, value: replacement });
            },
            unregisterMacro: (key: string) => {
                const name = keyOf(key);
                if (modern()) macros.registry.unregisterMacro(name);
                else if (this.namedMacros.get(name)?.owner === owner) this.namedMacros.delete(name);
            },
        };
    }
    legacyMacroOptions(options: Record<string, unknown>) {
        if (!this.namedMacros.size) return options;
        // Legacy populateEnv runs after additionalMacro.
        const local = options.dynamicMacros;
        const dynamicMacros: Record<string, unknown> = local && typeof local === 'object' ? { ...local } : {};
        for (const [name, entry] of this.namedMacros) if (entry.owner.isActive()) dynamicMacros[name] = entry.value;
        return { ...options, dynamicMacros };
    }
    registerMacro(owner: NativeScriptInstance, regex: RegExp, replace: MacroReplacement) {
        owner.assertActive();
        if (Object.prototype.toString.call(regex) !== '[object RegExp]' || typeof replace !== 'function') throw Error('A regular expression and replacement function are required.');
        const entry = { owner, original: regex, regex: new RegExp(regex.source, regex.flags), replace };
        if (!this.macros.some(item => item.regex.source === regex.source)) this.macros.push(entry);
        return { unregister: () => this.unregisterMacro(owner, regex) };
    }
    unregisterMacro(owner: NativeScriptInstance, regex: RegExp) {
        owner.assertActive();
        const index = this.macros.findIndex(item => item.regex.source === regex.source);
        if (index !== -1) this.macros.splice(index, 1);
    }
    applyMacros(text: string, context: Record<string, unknown>) {
        let result = text;
        for (const macro of [...this.macros]) {
            if (!macro.owner.isActive()) continue;
            result = result.replace(macro.regex, (...args) => { macro.owner.assertActive(); return macro.replace(context, ...args); });
        }
        return result;
    }
    async emit(event: string, args: unknown[], assertActive?: RuntimeEventGuard, owner?: NativeExecutionOwner) {
        const hasAutomatic = this.automaticEnabled(event);
        const epoch = this.autoFireEpoch;
        let automaticPending = true;
        assertActive?.();
        this.beforeListeners(event, args, owner);
        const listeners = [...(this.listeners.get(event) ?? [])];
        if (epoch !== this.autoFireEpoch) return;
        for (const listener of listeners) {
            if (automaticPending && hasAutomatic && !listener.first) {
                automaticPending = false;
                await this.automatic(event, args, assertActive);
                assertActive?.();
                if (epoch !== this.autoFireEpoch) return;
            }
            assertActive?.();
            if (!listener.owner.isActive()) continue;
            try {
                await listener.callback(...args);
                if (event === event_types.OAI_PRESET_CHANGED_BEFORE) listener.owner.assertActive();
            } catch (error) {
                listener.owner.report(error);
                assertActive?.();
                if (event === event_types.OAI_PRESET_CHANGED_BEFORE) {
                    listener.owner.assertActive();
                    owner?.assertActive();
                    // Only script-realm exceptions receive source finally semantics.
                    // Host errors include authorization, storage and lifecycle faults.
                    if (error instanceof Error) throw error;
                    throw new NativeHelperPresetListenerError(error);
                }
                if (assertActive) throw error;
            }
            assertActive?.();
        }
        if (automaticPending && hasAutomatic && epoch === this.autoFireEpoch) { await this.automatic(event, args, assertActive); assertActive?.(); }
        this.rememberEmission(event, args, epoch);
    }
    emitAndWait(event: string, args: unknown[], owner?: NativeExecutionOwner) {
        const hasAutomatic = this.automaticEnabled(event);
        const epoch = this.autoFireEpoch;
        this.beforeListeners(event, args, owner);
        let automaticPending = true;
        for (const listener of [...(this.listeners.get(event) ?? [])]) {
            if (automaticPending && hasAutomatic && !listener.first) {
                automaticPending = false;
                void this.automatic(event, args);
            }
            if (!listener.owner.isActive()) continue;
            try { this.observe(listener.callback(...args), listener.owner); } catch (error) { listener.owner.report(error); }
        }
        if (automaticPending && hasAutomatic && epoch === this.autoFireEpoch) void this.automatic(event, args);
        this.rememberEmission(event, args, epoch);
    }
    hasListeners(event: string) { return Boolean(this.listeners.get(event)?.length); }
    listenerCount() { return [...this.listeners.values()].reduce((count, list) => count + list.length, 0); }
}

// Source script.js orders import provenance independently of the card schema.
function characterSource(extensions: Record<string, any> | undefined): unknown {
    if (extensions?.chub?.full_path) return `https://chub.ai/characters/${extensions.chub.full_path}`;
    if (extensions?.pygmalion_id) return `https://pygmalion.chat/${extensions.pygmalion_id}`;
    if (extensions?.github_repo) return `https://github.com/${extensions.github_repo}`;
    if (extensions?.source_url) return publicConfiguration(extensions.source_url);
    const risu = extensions?.risuai?.source;
    if (Array.isArray(risu) && typeof risu[0] === 'string' && risu[0].startsWith('risurealm:')) {
        return `https://realm.risuai.net/character/${risu[0].split(':')[1]}`;
    }
    return extensions?.perchance_data?.slug ? `https://perchance.org/ai-character-chat?data=${extensions.perchance_data.slug}` : '';
}

let momentScript: vm.Script | undefined;

class NativeScriptInstance {
    private momentFactory?: typeof moment;
    private readonly timestamps = new Map<string | number | Date | null | undefined, moment.Moment>();

    moment() {
        this.assertActive();
        if (!this.momentFactory) {
            // Share compiled code, never a mutable Moment prototype or locale registry.
            if (!momentScript) {
                const file = createRequire(import.meta.url).resolve('moment/min/moment-with-locales.min.js');
                const source = fs.readFileSync(file, 'utf8');
                momentScript = new vm.Script('(function(module, exports) {\n' + source + '\nreturn module.exports; })({}, {})', { filename: 'moment-with-locales.min.js' });
            }
            this.momentFactory = momentScript.runInContext(this.context) as typeof moment;
        }
        return this.momentFactory;
    }

    timestampToMoment(timestamp: string | number | Date | null | undefined, locale: string) {
        this.assertActive();
        const cached = this.timestamps.get(timestamp);
        if (cached) return cached;
        if (typeof timestamp === 'string' && timestamp.length > 1024) throw new RangeError('Timestamp exceeds 1024 characters.');
        const iso = types.isDate(timestamp) ? Date.prototype.toISOString.call(timestamp) : parseTimestamp(timestamp);
        const moment = this.moment();
        const value = iso ? moment(iso).locale(locale) : moment.invalid();
        if (this.timestamps.size >= 4096) this.timestamps.delete(this.timestamps.keys().next().value);
        this.timestamps.set(timestamp, value);
        return value;
    }

    readonly state: HelperScriptState;
    readonly iframeName: string;
    private readonly context: vm.Context;
    private readonly timers = new Set<NodeJS.Timeout>();
    private readonly disposers = new Set<() => void>();
    private readonly reservedGlobals: Set<string>;
    private disposed = false;
    private readonly iframeLogs = new Map<string, NativeIframeLog[]>();
    readonly logId = crypto.randomUUID();
    slash?: NativeHelperSlash;
    reloadCurrentChat!: () => Promise<void>;
    renameChat!: (oldFileName: string, newName: string) => Promise<void>;
    printMessages!: () => Promise<void>;
    setSendControls!: (enabled: boolean) => void;
    scrollChatToBottom!: (options?: { waitForFrame?: boolean }) => Promise<void>;
    openCharacterChat!: (chatId: string) => Promise<void>;
    selectCharacterById!: (id: string | number, options?: { switchMenu?: boolean }) => Promise<void>;
    openGroupChat!: (groupId: string, chatId: string) => Promise<void>;
    messageDeletion!: ReturnType<typeof createSourceMessageDeletion>;
    sendSystemMessage!: (type: string, text?: string, extra?: unknown) => void;
    saveReply!: (input: unknown, ...args: unknown[]) => ReturnType<typeof saveSourceReply>;
    chatDraft!: ReturnType<typeof createSourceChatDraft>;
    swipe!: ReturnType<NativeScriptInstance['chatDraft']['bindSwipe']>;
    cancelCharacterRender!: () => void;
    messageFormatting!: ReturnType<typeof createSourceMessageFormatting>;
    characterExtensions!: ReturnType<typeof createCharacterExtensionWrites>;
    worldInfo!: ReturnType<typeof createSourceWorldInfo>;
    sourceVariables!: ReturnType<typeof createSourceVariables>;
    getPresetManager!: ReturnType<typeof createSourcePresetManager>;
    generation?: NativeGenerationBridge;
    sourceGeneration?: NativeSourceGeneration;
    get key() { return this.item.key; }
    constructor(private readonly runtime: NativeTavernHelperRuntime, readonly item: HelperRuntimeScript) {
        this.iframeName = `TH-script--${item.script.name}--${item.script.id}`;
        this.state = { key: item.key, instanceId: this.logId, id: item.script.id, name: item.script.name, scope: item.scope, source: item.source, state: 'starting', buttons: item.script.button.enabled ? structuredClone(item.script.button.buttons) : [], schemas: {} };
        const timer = (repeat: boolean, callback: ScriptCallback, delay = 0, ...args: unknown[]) => {
            this.assertActive();
            if (typeof callback !== 'function') throw Error('Timer callback must be a function.');
            const invoke = () => {
                if (!repeat) this.timers.delete(handle);
                if (!this.isActive()) return;
                try { void Promise.resolve(callback(...args)).catch(error => this.report(error)); } catch (error) { this.report(error); }
            };
            const handle = repeat ? setInterval(invoke, delay) : setTimeout(invoke, delay);
            handle.unref(); this.timers.add(handle); return handle;
        };
        const clear = (handle: NodeJS.Timeout) => { clearTimeout(handle); clearInterval(handle); this.timers.delete(handle); };
        const helper = runtime.createHelperApi(this);
        const bound = Object.fromEntries(Object.entries(helper._bind).map(([name, value]) => [name.replace(/^_/, ''), value]));
        const urls = runtime.scriptUrls.bind(() => this.assertActive());
        this.own(urls.dispose);
        let sourceContext: object | undefined, scriptContext: object | undefined;
        const getContext = () => {
            this.assertActive();
            return sourceContext ??= runtime.createSourceContext(this, helper);
        };
        this.context = vm.createContext({
            ...helper, ...bound, TavernHelper: helper, _: _, z, YAML, showdown, Blob, File, Response, Headers,
            URL: urls.URL, URLSearchParams,
            get SillyTavern() {
                // Preserve live selection getters without reading chat or card files at startup.
                return scriptContext ??= Object.freeze(Object.defineProperties({ getContext }, Object.getOwnPropertyDescriptors(getContext())));
            },
            TextEncoder, TextDecoder, atob, btoa, structuredClone, DOMException, AbortController, AbortSignal, crypto: crypto.webcrypto,
            setTimeout: (callback: ScriptCallback, delay?: number, ...args: unknown[]) => timer(false, callback, delay, ...args),
            setInterval: (callback: ScriptCallback, delay?: number, ...args: unknown[]) => timer(true, callback, delay, ...args), clearTimeout: clear, clearInterval: clear,
            console: {
                debug: (...args: unknown[]) => this.writeLog(this.iframeName, 'debug', ...args),
                info: (...args: unknown[]) => this.writeLog(this.iframeName, 'info', ...args),
                log: (...args: unknown[]) => { this.writeLog(this.iframeName, 'log', ...args); this.runtime.diagnostic(item.key, inspect(args, { depth: 4, maxArrayLength: 30 })); },
                warn: (...args: unknown[]) => { this.writeLog(this.iframeName, 'warn', ...args); this.runtime.diagnostic(item.key, inspect(args)); },
                error: (...args: unknown[]) => this.report(inspect(args)),
            },
        });
        Object.defineProperty(this.context, 'window', { value: this.context, configurable: true });
        Object.defineProperty(this.context, 'moment', { get: () => this.moment() });
        this.reservedGlobals = new Set(vm.runInContext('Object.getOwnPropertyNames(globalThis)', this.context) as string[]);
    }
    isActive() { return !this.disposed && this.runtime.owns(this); }
    assertActive() { if (!this.isActive()) throw Error('Native script owner was stopped or replaced. This operation was not applied.'); }
    report(error: unknown) {
        const message = errorMessage(error);
        this.runtime.diagnostic(this.item.key, message);
        if (this.isActive()) this.writeLog(this.iframeName, 'error', message);
    }
    initLog(iframeName: unknown) {
        this.assertActive();
        const name = this.logName(iframeName);
        if (!this.iframeLogs.has(name) && this.iframeLogs.size >= 16) {
            const oldest = this.iframeLogs.keys().next().value!;
            this.runtime.forgetLogs(this, oldest);
            this.iframeLogs.delete(oldest);
        }
        this.runtime.forgetLogs(this, name);
        this.iframeLogs.set(name, []);
    }
    writeLog(iframeName: unknown, level: unknown, ...args: unknown[]) {
        this.assertActive();
        const name = this.logName(iframeName);
        if (level !== 'debug' && level !== 'info' && level !== 'warn' && level !== 'error' && level !== 'log') throw Error('Unsupported iframe log level.');
        let message = '';
        for (const value of args) {
            message += String(value).slice(0, 2048 - message.length);
            if (message.length === 2048) break;
        }
        this.assertActive();
        if (!this.iframeLogs.has(name)) this.initLog(name);
        const logs = this.iframeLogs.get(name)!;
        const entry: NativeIframeLog = { level: level === 'log' ? 'info' : level, message, timestamp: Date.now() };
        logs.push(entry);
        this.runtime.recordLog(this, name, entry);
    }
    clearLog(iframeName: unknown) { this.assertActive(); const name = this.logName(iframeName); this.runtime.forgetLogs(this, name); this.iframeLogs.delete(name); }
    readLogs() { this.assertActive(); return [...this.iframeLogs].flatMap(([iframeName, logs]) => logs.map(log => ({ iframeName, ...log }))).sort((left, right) => left.timestamp - right.timestamp); }
    clearLogs() { this.assertActive(); this.runtime.forgetLogs(this); this.iframeLogs.clear(); }
    evictLog(iframeName: string, entry: NativeIframeLog) {
        const logs = this.iframeLogs.get(iframeName);
        if (!logs) return;
        const index = logs.indexOf(entry);
        if (index >= 0) logs.splice(index, 1);
    }
    private logName(value: unknown) {
        if (typeof value !== 'string' || !value || (value !== this.iframeName && value.length > 128)) throw Error('Iframe log name must be the native script iframe name or a nonempty string of at most 128 characters.');
        return value;
    }
    validateGlobal(path: string) {
        this.assertActive();
        if (typeof path !== 'string' || !path) throw Error('A valid global name is required.');
        const parts = _.toPath(path);
        if (!parts.length || parts.some(part => ['__proto__', 'constructor', 'prototype'].includes(part))) throw Error('A valid global name is required.');
        if (this.reservedGlobals.has(parts[0]) || this.reservedGlobals.has(path)) throw Error('Reserved native runtime globals cannot be shared or rebound.');
    }
    bindGlobal(path: string, read: () => unknown, ignoreAssignments = false) {
        this.validateGlobal(path);
        // Source binds the original name, not a nested property in the iframe.
        Object.defineProperty(this.context, path, { get: () => { this.assertActive(); return read(); }, ...(ignoreAssignments ? { set: () => {} } : {}), configurable: true });
    }
    waitForMvu(hasData: () => boolean): Promise<void> {
        this.assertActive();
        // Node 20 / ES2023 does not support Promise.withResolvers.
        return new Promise((resolve, reject) => {
            let attempt: NodeJS.Timeout | undefined;
            let deadline: NodeJS.Timeout | undefined;
            let settled = false;
            let release = () => {};
            const finish = (error?: Error) => {
                if (settled) return;
                settled = true;
                for (const handle of [attempt, deadline]) if (handle) { clearTimeout(handle); this.timers.delete(handle); }
                release();
                if (error) reject(error); else resolve();
            };
            release = this.own(() => finish(Error('Script stopped before Mvu data initialization.')));
            // Installed async-wait-until 2.0.31 defaults: immediate check, 50 ms
            // attempts, 5000 ms deadline. Its timeout is only a loading safeguard.
            deadline = setTimeout(() => finish(), 5000);
            deadline.unref(); this.timers.add(deadline);
            const check = () => {
                if (attempt) this.timers.delete(attempt);
                try {
                    this.assertActive();
                    if (hasData()) { finish(); return; }
                    attempt = setTimeout(check, 50);
                    attempt.unref(); this.timers.add(attempt);
                } catch (error) { finish(error instanceof Error ? error : Error(String(error))); }
            };
            check();
        });
    }
    async start() {
        const failed = (error: unknown) => {
            if (!this.isActive()) return;
            this.report(error); this.stop(); this.state.state = 'failed'; this.state.error = errorMessage(error);
        };
        try {
            const modules = new NativeScriptModules(this.context, `tavern-helper:${this.item.key}`, () => this.assertActive(), url => this.runtime.scriptUrls.read(url));
            this.own(() => modules.dispose());
            const root = await modules.prepare(this.item.script.content);
            this.assertActive();
            this.runtime.initializeIframeGlobals(this);
            const result = root.evaluate({ timeout: 30_000 });
            if (this.isActive()) this.state.state = 'running';
            // Top-level await may outlive startup; stop must not wait for user code.
            void result.catch(failed);
        } catch (error) { failed(error); }
    }
    stop() {
        if (this.disposed) return;
        this.disposed = true;
        for (const handle of this.timers) { clearTimeout(handle); clearInterval(handle); }
        this.timers.clear(); this.runtime.events.clear(this);
        this.timestamps.clear();
        this.momentFactory = undefined;
        for (const dispose of this.disposers) { try { dispose(); } catch (error) { this.report(error); } }
        this.disposers.clear();
        this.runtime.forgetLogs(this);
        this.iframeLogs.clear();
        this.state.state = 'stopped';
    }
    own(dispose: () => void) { if (this.disposed) dispose(); else this.disposers.add(dispose); return () => { this.disposers.delete(dispose); }; }
}
export class NativeTavernHelperRuntime {
    private session?: HeadlessSession;
    private sourceRequest?: Request;
    private selection: HelperSelection = {};
    private temporaryChat?: TemporaryChat;
    private swipeState = { active: false };
    private nativeContext: Readonly<NativeMacroContext> = Object.freeze({});
    private scriptLocale = new NativeScriptLocale();
    private active = false;
    private executionId?: string;
    private boundEvents = new Map<string, RuntimeEventRecord>();
    private reloadingChat?: NativeScriptInstance;
    private readonly instances = new Map<string, NativeScriptInstance>();
    private readonly ignoredMessages = new SourceChatIgnoreState();
    readIgnoredMessages() {
        for (const instance of this.instances.values()) instance.chatDraft?.synchronizeIgnored();
        if (!this.ignoredMessages.hasMarks) return [];
        const rows = this.temporaryChat?.rows() ?? readHelperMacroConversation(this.session!, this.selection).chat;
        return this.ignoredMessages.collect(rows.filter((row: { mes?: unknown }) => typeof row?.mes === 'string'));
    }
    private readonly scriptStarts = new Set<Promise<void>>();
    private readonly scopeRecords = new Map<RuntimeScope, ScopeRecord>();
    private readonly variableSchemas = new Map<VariableSchemaScope, VariableSchemaRegistration>();
    private presetCatalogOrder: string[] = [];
    private unsavedPreset?: { name: string };
    private presetControls = new TavernHelperPresetControls();
    private readonly legacyOwners = new Set<() => void>();
    private globals: Record<string, unknown> = {};
    private readonly diagnostics: { scriptKey?: string; message: string }[] = [];
    private readonly logRecords: { owner: NativeScriptInstance; iframeName: string; entry: NativeIframeLog }[] = [];
    private logCharacters = 0;
    readonly worldInfoForce = new NativeWorldInfoForceQueue();
    readonly scriptUrls = new NativeScriptUrls();
    readonly functionTools = new NativeHelperFunctionTools(() => {
        const current = readSettings(this.session!.directories);
        const settings = current.oai_settings;
        return { mainApi: current.main_api, settings, model: providerModel(settings) };
    });
    private readonly ordinaryToolTurns = new Set<GenerationRecord>();
    readonly events = new ScriptEventBus(() => this.selection, (event, args, assertActive) => this.emitAutomaticQuickReplyEvent(event, args, assertActive), (entries, owner) => this.worldInfoForce.emit(entries, owner), event => this.acceptsAutomaticQuickReplyEvent(event));
    private lifecycle: Promise<void> = Promise.resolve();
    private saves: Promise<void> = Promise.resolve();
    private quickReplyAutomation = new NativeQuickReplyAutomation();
    private readonly boundQuickReplyExecution = new AsyncLocalStorage<{ failed: boolean; error: unknown }>();
    private readonly draftedMember = new AsyncLocalStorage<{ record: GenerationRecord; index: number; avatar: string; name: string }>();
    private readonly memberTurns = new Map<string, NonNullable<ReturnType<NativeTavernHelperRuntime['draftedMember']['getStore']>>>();
    private currentMember(selection: HelperSelection) {
        const view = this.draftedMember.getStore();
        if (view && this.memberTurns.get(view.record.requestId) === view && !view.record.controller.signal.aborted
            && !isTerminal(view.record.status) && selection.groupId === view.record.characterId && selection.chatId === view.record.chatId) return view;
    }
    private readonly stagedGroupMessages = new AsyncLocalStorage<{
        groupId?: string; chatId?: string; hook?: StagedHook;
    }>();
    private groupHook(selection: HelperSelection) {
        const view = this.stagedGroupMessages.getStore();
        if (view && view.groupId === selection.groupId && view.chatId === selection.chatId) return view.hook;
    }
    private acceptsAutomaticQuickReplyEvent(event: string) {
        const trigger = event === event_types.USER_MESSAGE_RENDERED ? 'user'
            : event === event_types.CHARACTER_MESSAGE_RENDERED ? 'ai'
                : event === event_types.CHAT_CHANGED ? 'chatChanged'
                    : event === event_types.GROUP_MEMBER_DRAFTED ? 'groupMemberDraft'
                        : event === event_types.CHAT_CREATED || event === event_types.GROUP_CHAT_CREATED ? 'newChat'
                            : event === event_types.GENERATION_AFTER_COMMANDS ? 'beforeGeneration'
                                : event === event_types.WORLD_INFO_ACTIVATED ? 'worldInfo' : undefined;
        return this.active && trigger !== undefined && this.quickReplyAutomation.accepts(trigger);
    }
    private async emitAutomaticQuickReplyEvent(event: string, args: unknown[], assertActive?: RuntimeEventGuard): Promise<void> {
        const trigger = event === event_types.USER_MESSAGE_RENDERED ? 'user'
            : event === event_types.CHARACTER_MESSAGE_RENDERED ? 'ai'
                : event === event_types.CHAT_CHANGED ? 'chatChanged'
                    : event === event_types.GROUP_MEMBER_DRAFTED ? 'groupMemberDraft'
                        : event === event_types.CHAT_CREATED || event === event_types.GROUP_CHAT_CREATED ? 'newChat'
                            : event === event_types.GENERATION_AFTER_COMMANDS ? 'beforeGeneration'
                                : event === event_types.WORLD_INFO_ACTIVATED ? 'worldInfo' : undefined;
        if (!trigger || !this.active || !this.quickReplyAutomation.accepts(trigger)) return;
        assertActive?.();
        const before = assertActive ? this.quickReplyAutomation.snapshot() : undefined;
        if (trigger === 'beforeGeneration' && (args[2] || this.selection.groupId && !this.selection.characterId)) return;
        try {
            if (trigger === 'ai' && this.session) {
                const index = Number(args[0]);
                if (Number.isInteger(index) && index >= 0) {
                    const staged = this.groupHook(this.selection);
                    const row = staged ? staged.messages[index] : readHelperMacroConversation(this.session, this.selection).chat[index + 1];
                    if (row?.mes === '...') return;
                }
            }
            const frame = { failed: false, error: undefined as unknown };
            if (assertActive) await this.boundQuickReplyExecution.run(frame, () => this.quickReplyAutomation.emit(trigger, args[0]));
            else await this.quickReplyAutomation.emit(trigger, args[0]);
            if (frame.failed) throw frame.error;
            assertActive?.();
            if (before) {
                const after = this.quickReplyAutomation.snapshot();
                if (!after || after.activationId !== before.activationId || after.status === 'cancelled' || after.status === 'error') throw new ApiError(409, 'conflict', 'The automatic Quick Reply owner stopped or failed during the bound event.');
            }
        } catch (error) {
            if (this.active) this.diagnostic(undefined, `QuickReply ${trigger}: ${error instanceof Error ? error.message : String(error)}`);
            if (assertActive) throw error;
        }
    }
    private async emitReady() {
        const executionId = this.executionId;
        if (!this.active || !executionId) return;
        await this.events.emit(event_types.APP_INITIALIZED, []);
        if (!this.active || this.executionId !== executionId) return;
        await this.events.emit(event_types.APP_READY, []);
    }
    private serialize<T>(operation: () => Promise<T>): Promise<T> {
        const result = this.lifecycle.then(operation);
        this.lifecycle = result.then(() => undefined, () => undefined); return result;
    }
    private treeCandidates(records = this.scopeRecords, selection = this.selection): HelperRuntimeScript[] {
        const enabled = object(object(records.get('global')!.data.script ?? {}, 'Global script settings').enabled ?? {}, 'Script enablement');
        const ids = new Set<string>();
        const candidates: HelperRuntimeScript[] = [];
        for (const [scope, record] of records) {
            const source = scope === 'global' ? 'global' : scope === 'preset' ? selection.presetName! : selection.characterId!;
            for (const script of enabledScripts(record, enabled, selection)) {
                if (ids.has(script.id)) throw new ApiError(422, 'validation', `Duplicate enabled script ID: ${script.id}. Assign unique IDs before execution.`);
                ids.add(script.id);
                candidates.push({ key: `${scope}:${source}:${script.id}`, scope, source, ...selection, script });
            }
        }
        return candidates;
    }
    private *enabledDefinitions(): Generator<HelperScript> {
        const enabled = object(object(this.scopeRecords.get('global')!.data.script ?? {}, 'Global script settings').enabled ?? {}, 'Script enablement');
        for (const record of this.scopeRecords.values()) yield* enabledScripts(record, enabled, this.selection);
    }
    private scriptTarget(id: string) {
        const enabled = object(object(this.scopeRecords.get('global')!.data.script ?? {}, 'Global script settings').enabled ?? {}, 'Script enablement');
        for (const record of this.scopeRecords.values()) {
            for (const script of enabledScripts(record, enabled, this.selection)) if (script.id === id) return { record, script };
        }
        return undefined;
    }
    private startScript(instance: NativeScriptInstance) {
        const starting = instance.start();
        this.scriptStarts.add(starting);
        const release = () => this.scriptStarts.delete(starting);
        void starting.then(release, release);
    }
    private async drainScriptStarts() {
        while (this.scriptStarts.size) await Promise.all(this.scriptStarts);
    }
    private async finishStart(session: HeadlessSession, status: HelperRuntimeStatus) {
        // Linking can await network I/O. Keep it outside the lifecycle lock so
        // stop/navigation can dispose the loading owner immediately.
        await this.drainScriptWork();
        if (status.mode === 'native' && status.executionId === this.executionId) await this.emitReady();
        return this.getStatus(session);
    }
    private async refreshScriptTrees(executionId: string) {
        let pending: Promise<void>;
        do { pending = this.saves; await pending; } while (pending !== this.saves);
        if (!this.active || this.executionId !== executionId) return;
        const failure = [...this.scopeRecords.values()].find(record => record.failure)?.failure;
        if (failure) throw failure;
        const candidates = this.treeCandidates();
        const byKey = new Map(candidates.map(item => [item.key, item]));
        for (const [key, owner] of this.instances) {
            const next = byKey.get(key);
            if (!next || next.script.content !== owner.item.script.content || next.script.name !== owner.state.name) {
                owner.stop(); this.instances.delete(key);
            } else {
                owner.item.script = next.script;
                owner.state.buttons = next.script.button.enabled ? structuredClone(next.script.button.buttons) : [];
            }
        }
        for (const item of candidates) {
            if (this.instances.has(item.key)) continue;
            const owner = new NativeScriptInstance(this, item);
            this.instances.set(item.key, owner); this.startScript(owner);
        }
        await this.saves;
    }
    private async drainScriptWork(assertActive?: RuntimeEventGuard) {
        let lifecycle: Promise<void>, saves: Promise<void>;
        do {
            assertActive?.(); lifecycle = this.lifecycle; saves = this.saves;
            await lifecycle; assertActive?.(); await this.drainScriptStarts(); assertActive?.(); await saves; assertActive?.();
        } while (lifecycle !== this.lifecycle || saves !== this.saves || this.scriptStarts.size > 0);
        if (assertActive) { const failure = [...this.scopeRecords.values()].find(record => record.failure)?.failure; if (failure) throw failure; }
    }
    recordLog(owner: NativeScriptInstance, iframeName: string, entry: NativeIframeLog) {
        this.logRecords.push({ owner, iframeName, entry });
        this.logCharacters += iframeName.length + entry.message.length;
        while (this.logRecords.length > 2048 || this.logCharacters > 1_048_576) {
            const oldest = this.logRecords.shift()!;
            this.logCharacters -= oldest.iframeName.length + oldest.entry.message.length;
            oldest.owner.evictLog(oldest.iframeName, oldest.entry);
        }
    }
    forgetLogs(owner: NativeScriptInstance, iframeName?: string) {
        let retainedCharacters = 0;
        const retained = this.logRecords.filter(record => {
            const remove = record.owner === owner && (iframeName === undefined || record.iframeName === iframeName);
            if (!remove) retainedCharacters += record.iframeName.length + record.entry.message.length;
            return !remove;
        });
        this.logRecords.splice(0, this.logRecords.length, ...retained);
        this.logCharacters = retainedCharacters;
    }
    initializeIframeGlobals(instance: NativeScriptInstance) {
        // Source predefine.js exposes an already initialized Mvu before any wait,
        // with a no-op setter for scripts that assign their own window.Mvu.
        if (_.has(this.globals, 'Mvu')) instance.bindGlobal('Mvu', () => _.get(this.globals, 'Mvu'), true);
    }
    owns(instance: NativeScriptInstance) { return this.active && this.instances.get(instance.item.key) === instance; }
    getStatus(session: HeadlessSession): HelperRuntimeStatus {
        const mode = getMode(session);
        const owned = !this.session || this.session.handle === session.handle && this.session.directories.root === session.directories.root;
        const active = this.active && owned;
        return { available: true, mode: mode.record.mode, revision: mode.revision, active,
            ...(mode.record.mode === 'browser' ? { browser: readBrowserExecutionOwner(session) } : {}),
            ...(active && this.executionId ? { executionId: this.executionId } : {}), selection: owned ? { ...this.selection } : {}, scripts: owned ? [...this.instances.values()].map(instance => structuredClone(instance.state)) : [], diagnostics: owned ? [...this.diagnostics] : [] };
    }
    validateVariables(session: HeadlessSession, value: unknown): VariableValidation {
        const input = object(value, 'Variable validation input');
        if (Object.keys(input).some(key => !['type', 'variables', 'selection', 'executionId'].includes(key))) throw new ApiError(400, 'validation', 'Unknown variable validation field.');
        if (typeof input.type !== 'string' || !VARIABLE_SCHEMA_SCOPES.includes(input.type)) throw new ApiError(400, 'validation', 'Choose global, preset, character, chat or message variables.');
        if (input.executionId !== undefined && (typeof input.executionId !== 'string' || !EVENT_UUID.test(input.executionId))) throw new ApiError(400, 'validation', 'executionId must be the inspected UUID.');
        if (input.selection !== undefined && Object.keys(object(input.selection, 'Variable validation selection')).some(key => !['presetName', 'characterId', 'groupId', 'chatId'].includes(key))) throw new ApiError(400, 'validation', 'Unknown variable validation selection field.');
        const selection = normalizeSelection(input.selection) ?? {};
        assertVariableValidationJson(input.variables);
        const conflict = () => new ApiError(409, 'conflict', 'The native variable schema owner changed. Inspect runtime status before validating again.');
        const executionId = this.executionId;
        if (!this.active) {
            if (input.executionId !== undefined) throw conflict();
            return { valid: true, applied: false, issues: [] };
        }
        const assertLifetime = () => {
            if (!this.active || !executionId || input.executionId !== executionId || this.executionId !== executionId || this.session?.handle !== session.handle || this.session.directories.root !== session.directories.root || getMode(session).record.mode !== 'native') throw conflict();
            assertNoBrowserExecutionOwner(session);
        };
        assertLifetime();
        const type = input.type as VariableSchemaScope;
        const matches = () => type === 'global' || (type === 'preset' ? !!selection.presetName && selection.presetName === this.selection.presetName
            : type === 'character' ? !!selection.characterId && selection.characterId === this.selection.characterId
                : !!selection.chatId && selection.chatId === this.selection.chatId && !!(selection.characterId ?? selection.groupId) && selection.characterId === this.selection.characterId && selection.groupId === this.selection.groupId);
        const registration = this.variableSchemas.get(type);
        if (!matches() || !registration) return { valid: true, applied: false, issues: [], executionId };
        const assertRegistration = () => {
            assertLifetime();
            if (!registration.owner.isActive() || this.variableSchemas.get(type) !== registration || !matches()) throw conflict();
        };
        assertRegistration();
        // Zod may coerce, transform or run custom refiners; only issues leave this
        // operation, and even a mutating refiner cannot change the caller's draft.
        const result = registration.schema.safeParse(structuredClone(input.variables));
        assertRegistration();
        return { valid: result.success, applied: true, issues: result.success ? [] : result.error.issues.map(issue => ({ path: issue.path.map(String), message: issue.message })), executionId };
    }
    claimLegacy(session: HeadlessSession, close: () => void): () => void {
        if (getMode(session).record.mode !== 'legacy' || this.active) throw new ApiError(409, 'conflict', 'Native Tavern Helper mode is selected. The legacy adapter cannot execute simultaneously.');
        this.legacyOwners.add(close); return () => this.legacyOwners.delete(close);
    }
    setMode(session: HeadlessSession, requested: unknown, expectedRevision: unknown, selection?: HelperSelection, sourceRequest?: Request, context?: unknown) {
        const nativeContext = Object.freeze(validateNativeMacroContext(context));
        return this.serialize(async () => {
            const inspected = getMode(session);
            if (typeof expectedRevision !== 'string' || expectedRevision !== inspected.revision) throw new ApiError(409, 'conflict', 'Tavern Helper runtime mode changed. Reload before switching.');
            const mode = asMode(requested);
            assertNoBrowserExecutionOwner(session);
            await this.stopNow();
            for (const close of this.legacyOwners) close();
            this.legacyOwners.clear();
            const current = getMode(session);
            if (current.revision !== inspected.revision) throw new ApiError(409, 'conflict', 'Runtime mode changed while the previous owner stopped. Reload before switching.');
            assertNoBrowserExecutionOwner(session);
            current.extensionSettings[MODE_KEY] = { ...current.record, mode };
            current.settings.extension_settings = current.extensionSettings;
            writeSettings(session.directories, current.settings);
            if (mode !== inspected.record.mode || mode !== 'native') invalidateNativeAudioPlayer(session);
            if (mode === 'browser') this.selection = { ...(selection ?? this.selection) };
            if (mode === 'native') await this.startNow(session, selection ?? this.selection, sourceRequest, nativeContext);
            return this.getStatus(session);
        }).then(status => this.finishStart(session, status));
    }
    start(session: HeadlessSession, selection?: HelperSelection, sourceRequest?: Request, context?: unknown) {
        const nativeContext = Object.freeze(validateNativeMacroContext(context));
        return this.serialize(() => this.startNow(session, selection ?? this.selection, sourceRequest, nativeContext))
            .then(status => this.finishStart(session, status));
    }
    admitBrowser<T>(session: HeadlessSession, operation: () => Promise<T>): Promise<T> {
        return this.serialize(async () => {
            if (getMode(session).record.mode !== 'browser' || this.active || this.legacyOwners.size) {
                throw new ApiError(409, 'conflict', 'Browser execution requires browser mode with no native or legacy owner.');
            }
            return operation();
        });
    }
    private async startNow(session: HeadlessSession, selection: HelperSelection, sourceRequest: Request | undefined, nativeContext: Readonly<NativeMacroContext>) {
        if (getMode(session).record.mode !== 'native' || this.legacyOwners.size) throw new ApiError(409, 'conflict', 'Native Tavern Helper execution requires native mode with no legacy owner.');
        assertNoBrowserExecutionOwner(session);
        const player = readNativeAudioPlayerStatus(session);
        if (player.selection && (player.selection.groupId !== selection.groupId || player.selection.characterId !== selection.characterId || player.selection.chatId !== selection.chatId)) invalidateNativeAudioPlayer(session);
        await this.stopNow();
        this.boundEvents = new Map();
        this.session = session; this.sourceRequest = sourceRequest ?? this.sourceRequest; this.selection = { ...selection }; this.executionId = crypto.randomUUID();
        this.nativeContext = nativeContext;
        this.scopeRecords.clear(); this.globals = {}; this.diagnostics.length = 0;
        this.presetControls = new TavernHelperPresetControls();
        this.presetCatalogOrder = listPresets(session, 'chat-completion').presets.map(item => item.name);
        const addScope = async (target: ScopeRecord['target']) => {
            const snapshot = await readTavernHelperScope(session, target);
            const data = structuredClone(snapshot.data);
            setScriptTrees(data, target.scope, parseScopeTrees(session, data, target.scope));
            this.scopeRecords.set(target.scope, { scopeId: crypto.randomUUID(), target, snapshot, data });
        };
        await addScope({ scope: 'global' });
        if (selection.presetName) await addScope({ scope: 'preset', presetName: selection.presetName });
        if (selection.characterId) await addScope({ scope: 'character', characterId: selection.characterId });
        const candidates = this.treeCandidates();
        this.active = true;
        for (const item of candidates) { const instance = new NativeScriptInstance(this, item); this.instances.set(item.key, instance); this.startScript(instance); }
        await Promise.resolve(); await this.saves;
        return this.getStatus(session);
    }
    private async reloadCurrentChat(instance: NativeScriptInstance, host: NativeHelperHost,
        { signal, publish }: Parameters<NonNullable<NativeHelperHost['reloadCurrentChat']>>[0] = {}, createdRevision?: string) {
        host.assertActive();
        const session = host.session(), selection = host.selection();
        const temporary = this.temporaryChat;
        if (temporary) {
            if (this.reloadingChat) throw new ApiError(409, 'conflict', 'A chat reload is already in progress.');
            const check = () => {
                host.assertActive();
                signal?.throwIfAborted();
                if (temporary !== this.temporaryChat) throw new ApiError(409, 'conflict', 'Temporary chat closed during reload.');
            };
            this.reloadingChat = instance;
            try {
                check();
                publish?.();
                this.ignoredMessages.clear();
                for (const owner of this.instances.values()) owner.chatDraft.release();
                await this.events.emit(event_types.CHAT_CHANGED, [undefined], check, instance);
                check();
            } finally {
                if (this.reloadingChat === instance) this.reloadingChat = undefined;
            }
            return;
        }
        const { groupId, characterId, chatId } = selection;
        const id = groupId ?? characterId;
        if (!id || !chatId || Boolean(groupId) === Boolean(characterId)) throw new ApiError(409, 'conflict', 'Select a character or group conversation before reloading.');
        if (this.reloadingChat || this.groupHook(selection)) throw new ApiError(409, 'conflict', 'A chat reload is already in progress.');
        const assertOwner = () => {
            host.assertActive();
            signal?.throwIfAborted();
            if (this.session !== session || this.selection.chatId !== chatId || this.selection.groupId !== groupId || this.selection.characterId !== characterId
                || host.generationOwner?.() || this.ordinaryToolTurns.size) throw new ApiError(409, 'conflict', 'Chat reload requires the same idle conversation.');
        };
        const assertIdle = () => {
            assertOwner();
            assertChatIdle(session.handle, id, chatId, session.directories, groupId ? 'group' : 'character');
        };
        assertOwner();
        const display = createNativeDisplayApi(host);
        const release = () => {
            display.dispose();
            if (this.reloadingChat === instance) this.reloadingChat = undefined;
        };
        this.reloadingChat = instance;
        const unregister = instance.own(release);
        signal?.addEventListener('abort', display.dispose, { once: true });
        try {
            await host.flushSettings!();
            assertIdle();
            // The guard covers the commit and listeners, not the runtime lifecycle
            // queue: a listener can itself await a settings or script operation.
            if (characterId) readCharacterSync(session, characterId);
            publish?.();
            this.ignoredMessages.clear();
            for (const owner of this.instances.values()) {
                owner.cancelCharacterRender();
                owner.chatDraft.release();
            }
            const result = groupId
                ? await reloadSourceGroupConversation(session, selection, { assertActive: assertOwner, liveGreetings: true,
                    emit: (event, args, staged) => host.emit(event, args, staged, assertOwner) })
                : createdRevision ? { refreshed: true, chatRevision: createdRevision } : await seedReloadGreeting(session, selection, assertOwner);
            assertIdle();
            const surface = display.api.nativeDisplay.getSurface();
            const handle = surface.connected ? await display.api.nativeDisplay.refresh(surface.handle) : undefined;
            const assertCurrent = () => {
                assertOwner();
                if (handle && !display.isCurrent(handle)) throw new ApiError(409, 'conflict', 'Chat reload lost its confirmed display.');
            };
            if (handle) {
                assertIdle();
                assertCurrent();
                const current = display.api.nativeDisplay.getSurface();
                if (!current.connected || current.view.revision !== result.chatRevision) throw new ApiError(409, 'conflict', 'Chat changed during display refresh.');
            }
            const snapshot = groupId ? readGroupConversation(session, groupId, chatId, false).snapshot : readCharacterChatSnapshot(session, id, chatId);
            if (snapshot.revision !== result.chatRevision) throw new ApiError(409, 'conflict', 'Chat changed during reload.');
            const notify = async (event: string, ...args: unknown[]) => {
                await this.events.emit(event, args, assertCurrent, instance);
                assertIdle();
            };
            await notify(event_types.CHAT_CHANGED, chatId);
            if ('created' in result) {
                if (result.created) await notify(event_types.GROUP_CHAT_CREATED);
                return;
            }
            if (result.refreshed && snapshot.messages.length > 0) await notify(event_types.CHAT_CREATED);
            // getChatResult tests the live length after change/creation listeners,
            // even for a saved one-row conversation, not just a new greeting.
            if (readCharacterChatSnapshot(session, id, chatId).messages.length === 1) {
                await notify(event_types.MESSAGE_RECEIVED, 0, 'first_message');
                await notify(event_types.CHARACTER_MESSAGE_RENDERED, 0, 'first_message');
            }
            if (!this.events.hasListeners(event_types.CHAT_LOADED)) return;
            const index = listCharactersSync(session).findIndex(item => item.id === id);
            if (index < 0) throw new ApiError(409, 'conflict', 'The selected character disappeared during reload.');
            const card = readCharacterSync(session, id);
            const character = publicConfiguration({ ...card.raw, ...card.data, data: card.raw.data ?? card.data,
                name: card.name, avatar: card.avatar, chat: chatId, shallow: false });
            // chatLoaded is not awaited. Its listeners outlive this display lease.
            void this.events.emit(event_types.CHAT_LOADED, [{ detail: { id: index, character } }], assertOwner, instance)
                .catch(error => { if (instance.isActive()) instance.report(error); });
        } finally {
            signal?.removeEventListener('abort', display.dispose);
            unregister();
            release();
        }
    }
    private assertNavigationIdle(instance: NativeScriptInstance, host: NativeHelperHost, chatId?: string, destination?: { id: string; kind: 'character' | 'group' }) {
        const session = host.session(), source = host.selection();
        const id = source.groupId ?? source.characterId!, kind = source.groupId ? 'group' : 'character';
        if (this.reloadingChat) throw new ApiError(409, 'conflict', 'Finish the current chat reload before navigating.');
        if (source.chatId) assertChatIdle(session.handle, id, source.chatId, session.directories, kind);
        if (destination) {
            assertCharacterIdle(session.handle, destination.id, session.directories, destination.kind);
            assertChatIdle(session.handle, destination.id, chatId!, session.directories, destination.kind);
        }
        else if (chatId && chatId !== source.chatId) assertChatIdle(session.handle, id, chatId, session.directories, kind);
        if (host.generationOwner?.() || this.ordinaryToolTurns.size || [...this.boundEvents.values()].some(event => event.status === 'running')) {
            throw new ApiError(409, 'conflict', 'Cannot navigate during a bound event or generation turn.');
        }
        for (const owner of this.instances.values()) {
            // Preparation callbacks precede journal admission; terminal callbacks can outlive it.
            if (owner.generation?.busy || owner.sourceGeneration?.busy) throw new ApiError(409, 'conflict', 'Finish generation and model queries before changing chats.');
            if (owner.slash && !owner.slash.permitsChatChange(owner === instance)) throw new ApiError(409, 'conflict', 'Finish other Slash executions and background work before changing chats.');
        }
        if (readNativeDisplaySurfaceStatus(session).connected || this.nativeContext.input !== undefined || this.nativeContext.firstDisplayedMessageId !== undefined) {
            throw new ApiError(409, 'conflict', 'Chat navigation requires a detached runtime without a connected display or chat-specific input or view context.');
        }
    }
    private selectChat(session: HeadlessSession, chatId?: string, destination?: { characterId: string } | { groupId: string }) {
        if (chatId && this.selection.chatId === chatId && !destination) return;
        this.ignoredMessages.clear();
        this.temporaryChat = undefined;
        this.events.promptMessages = null;
        // Do not carry chat-specific grants, audio or queued lore to another transcript.
        this.quickReplyAutomation.cancel();
        this.worldInfoForce.clear();
        invalidateNativeAudioPlayer(session);
        for (const owner of this.instances.values()) {
            owner.chatDraft.release();
            owner.cancelCharacterRender();
            owner.generation?.releaseConversation();
        }
        if (destination || !chatId) {
            delete this.selection.characterId;
            delete this.selection.groupId;
            if (destination) Object.assign(this.selection, destination);
            for (const [key, owner] of this.instances) {
                if (owner.item.scope === 'character') { owner.stop(); this.instances.delete(key); }
                else owner.item.characterId = this.selection.characterId;
            }
            this.scopeRecords.delete('character');
        }
        if (chatId) this.selection.chatId = chatId;
        else delete this.selection.chatId;
    }
    private async closeSourceChat(instance: NativeScriptInstance, host: NativeHelperHost, signal: AbortSignal, openTemporary = false) {
        if (instance.item.scope === 'character') throw new ApiError(409, 'conflict', 'Close the chat from a global or preset script, not the retiring character.');
        const session = host.session(), source = host.selection();
        const previous = this.temporaryChat;
        const check = (expected: HelperSelection) => {
            signal.throwIfAborted();
            host.assertActive();
            if (session !== this.session || expected.chatId !== this.selection.chatId || expected.characterId !== this.selection.characterId
                || expected.groupId !== this.selection.groupId) throw new ApiError(409, 'conflict', 'The selection changed while closing the chat.');
        };
        await this.serialize(async () => {
            await host.flushSettings!();
            check(source);
            if (previous !== this.temporaryChat) throw new ApiError(409, 'conflict', 'Temporary chat changed before closing.');
            this.assertNavigationIdle(instance, host);
            this.selectChat(session);
        });
        // Listeners can enter serialized operations. They must observe the cleared selection.
        await this.events.emit(event_types.CHAT_CHANGED, [undefined], () => check({}), instance);
        if (openTemporary) {
            check({});
            this.assertNavigationIdle(instance, host);
            if (this.temporaryChat) throw new ApiError(409, 'conflict', 'A listener already opened a temporary chat.');
            this.temporaryChat = new TemporaryChat();
        }
    }
    private async selectSourceGroup(instance: NativeScriptInstance, host: NativeHelperHost, groupId: string, signal: AbortSignal) {
        const session = host.session(), source = host.selection();
        if (source.groupId === groupId) return;
        if (instance.item.scope === 'character') throw new ApiError(409, 'conflict', 'Switch groups from a global or preset script, not the retiring character.');
        const descriptor = getGroupSync(session, groupId);
        const chatId = requireSafeId(descriptor.group.chat_id, 'chatId');
        if (!descriptor.group.chats.includes(chatId)) throw new ApiError(409, 'conflict', 'The group does not have an attached active chat.');
        const opened = await this.serialize(async () => {
            await host.flushSettings!();
            signal.throwIfAborted();
            host.assertActive();
            if (session !== this.session || source.chatId !== this.selection.chatId || source.characterId !== this.selection.characterId
                || source.groupId !== this.selection.groupId || getGroupSync(session, groupId).revision !== descriptor.revision) {
                throw new ApiError(409, 'conflict', 'The selected conversation or destination group changed before navigation.');
            }
            this.assertNavigationIdle(instance, host, chatId, { kind: 'group', id: groupId });
            try { readGroupConversation(session, groupId, chatId, false); }
            catch (error) { if (!(error instanceof ApiError && error.code === 'not_found')) throw error; }
            this.selectChat(session, chatId, { groupId });
            return { reload: this.reloadCurrentChat(instance, host, { signal }) };
        });
        await opened.reload;
    }
    private async selectSourceCharacter(instance: NativeScriptInstance, host: NativeHelperHost, id: string | number, signal?: AbortSignal, openChat = false) {
        host.assertActive();
        if (typeof id !== 'string' && typeof id !== 'number') return;
        const index = Number(id);
        if (!Number.isSafeInteger(index) || index < 0 || String(index) !== String(id)) return;
        const session = host.session(), source = host.selection();
        const avatar = sourceCharacterAvatars(session)[index];
        if (!avatar) return;
        const characterId = avatar.slice(0, -4), card = readCharacterSync(session, characterId);
        // A repeat card click only unshallows it. Slash can also open a character-only binding.
        const sameCharacter = source.characterId === characterId && !source.groupId;
        if (sameCharacter && (!openChat || source.chatId)) return;
        if (!sameCharacter && instance.item.scope === 'character') throw new ApiError(409, 'conflict', 'Switch characters from a global or preset script, not the retiring character.');
        const missingPointer = card.raw.chat == null || card.raw.chat === '';
        const chatId = requireSafeId(missingPointer ? characterId + ' - ' + humanizedDateTime() : card.raw.chat, 'chatId');
        const check = () => {
            signal?.throwIfAborted();
            host.assertActive();
            if (session !== this.session || source.chatId !== this.selection.chatId || source.groupId !== this.selection.groupId
                || source.characterId !== this.selection.characterId || sourceCharacterAvatars(session)[index] !== avatar
                || readCharacterSync(session, characterId).revision !== card.revision) {
                throw new ApiError(409, 'conflict', 'The selected conversation or destination character changed before navigation.');
            }
            this.assertNavigationIdle(instance, host, chatId, { kind: 'character', id: characterId });
        };
        const opened = await this.serialize(async () => {
            await host.flushSettings!();
            const target = { scope: 'character' as const, characterId };
            const snapshot = await readTavernHelperScope(session, target);
            check();
            if (snapshot.revision !== card.revision) throw new ApiError(409, 'conflict', 'Character script scope changed during navigation.');
            const fresh = { scopeId: crypto.randomUUID(), target, snapshot, data: structuredClone(snapshot.data) };
            setScriptTrees(fresh.data, 'character', parseScopeTrees(session, fresh.data, 'character'));
            const selection = { presetName: this.selection.presetName, characterId, chatId };
            const records = new Map(this.scopeRecords).set('character', fresh);
            const candidates = sameCharacter ? [] : this.treeCandidates(records, selection).filter(item => item.scope === 'character');
            const savePointer = missingPointer ? prepareCharacterSave(session, { characterId, create: false, expectedRevision: card.revision,
                card: { ...card.raw, chat: chatId }, assertActive: check }) : undefined;
            let createdRevision: string | undefined;
            try {
                readCharacterChatSnapshot(session, characterId, chatId);
                if (missingPointer) throw new ApiError(409, 'conflict', 'Generated chat name already exists.');
            } catch (error) {
                if (!(error instanceof ApiError && error.code === 'not_found')) throw error;
                const saves = this.saves;
                await createMacroChat(session, card.data, characterId, chatId, undefined, this.nativeContext, listExtensions(session), () => {
                    check();
                    if (saves !== this.saves) throw new ApiError(409, 'conflict', 'Script settings changed during character selection.');
                });
                check();
                createdRevision = readCharacterChatSnapshot(session, characterId, chatId).revision;
            }
            if (savePointer) snapshot.revision = savePointer().revision;
            this.selectChat(session, chatId, sameCharacter ? undefined : { characterId });
            if (!sameCharacter) this.scopeRecords.set('character', fresh);
            else if (savePointer) {
                const current = this.scopeRecords.get('character');
                if (current?.snapshot.revision === card.revision) current.snapshot.revision = snapshot.revision;
            }
            for (const item of candidates) {
                const owner = new NativeScriptInstance(this, item);
                this.instances.set(item.key, owner);
                this.startScript(owner);
            }
            return { reload: this.reloadCurrentChat(instance, host, { signal }, createdRevision) };
        });
        await opened.reload;
    }
    private async renameSourceCharacter(instance: NativeScriptInstance, host: NativeHelperHost, name: string, chats: boolean, signal: AbortSignal) {
        const session = host.session(), { characterId, chatId } = host.selection();
        if (!characterId || !name) return false;
        const card = readCharacterSync(session, characterId);
        if (card.name === name) return false;
        if (!chatId || instance.item.scope === 'character') throw new ApiError(409, 'conflict', 'Rename a selected character chat from a global or preset script.');
        const check = (id: string) => {
            signal.throwIfAborted();
            host.assertActive();
            if (session !== this.session || this.selection.characterId !== id || this.selection.chatId !== chatId || this.selection.groupId) {
                throw new ApiError(409, 'conflict', 'The selection changed during character rename.');
            }
            this.assertNavigationIdle(instance, host);
        };
        const plan = await this.serialize(async () => {
            await host.flushSettings!();
            check(characterId);
            const global = this.scopeRecords.get('global')!, current = this.scopeRecords.get('character')!;
            const before = readSettings(session.directories).extension_settings?.tavern_helper ?? {};
            if (readCharacterSync(session, characterId).revision !== card.revision || hash(before) !== hash(global.snapshot.data)
                || hash((card.raw.data ?? card.raw).extensions?.tavern_helper ?? {}) !== hash(current.snapshot.data)) {
                throw new ApiError(409, 'conflict', 'Character or script settings changed before rename. Reload first.');
            }
            const plan = prepareCharacterRename(session, card, name, chatId, chats);
            const target = { scope: 'character' as const, characterId: plan.id };
            const snapshot = { ...current.snapshot, name, characterId: plan.id };
            const fresh = { scopeId: crypto.randomUUID(), target, snapshot, data: structuredClone(snapshot.data) };
            setScriptTrees(fresh.data, 'character', parseScopeTrees(session, fresh.data, 'character'));
            const records = new Map(this.scopeRecords).set('global', { ...global, data: plan.helper }).set('character', fresh);
            const candidates = this.treeCandidates(records, { ...this.selection, characterId: plan.id }).filter(item => item.scope === 'character');
            check(characterId);
            snapshot.revision = plan.commit().revision;
            global.snapshot = { ...global.snapshot, data: plan.helper };
            const script = object(plan.helper.script ?? {}, 'Global script settings');
            const live = object(global.data.script ?? {}, 'Global script settings');
            for (const key of ['enabled', 'popuped']) if (Object.hasOwn(script, key)) live[key] = structuredClone(script[key]);
            this.selectChat(session, chatId, { characterId: plan.id });
            this.scopeRecords.set('character', fresh);
            for (const item of candidates) {
                const owner = new NativeScriptInstance(this, item);
                this.instances.set(item.key, owner);
                this.startScript(owner);
            }
            return plan;
        });
        // Never hold the lifecycle queue across script callbacks. A callback fault cannot undo the published move.
        const active = () => check(plan.id), avatar = plan.id + '.png';
        await host.emit(event_types.CHARACTER_RENAMED, [card.avatar, avatar], undefined, active);
        active();
        await this.reloadCurrentChat(instance, host, { signal });
        for (const target of plan.history) {
            await renameHistory(session, target, card.avatar, avatar, name, rows =>
                host.emit(event_types.CHARACTER_RENAMED_IN_PAST_CHAT, [rows, card.avatar, avatar], undefined, active), active);
        }
        active();
        if (chats) await this.reloadCurrentChat(instance, host, { signal });
        return true;
    }
    private async renameSourceChat(instance: NativeScriptInstance, host: NativeHelperHost, name: string, signal: AbortSignal | undefined, oldFileName?: string) {
        host.assertActive();
        const session = host.session(), selection = host.selection(), selectedChat = selection.chatId;
        const rename = prepareSourceChatRename(session, selection, name, oldFileName);
        if (!rename) return;
        const { characterId, groupId } = selection, { previous, next } = rename;
        const selectedNext = selectedChat === previous ? next : selectedChat;
        const check = (chatId: string | undefined) => {
            host.assertActive();
            signal?.throwIfAborted();
            if (session !== this.session || this.selection.characterId !== characterId || this.selection.groupId !== groupId
                || this.selection.chatId !== chatId) throw new ApiError(409, 'conflict', 'The selection changed during rename.');
        };
        const opened = await this.serialize(async () => {
            await host.flushSettings!();
            check(selectedChat);
            this.assertNavigationIdle(instance, host, next);
            rename.commit(() => check(selectedChat));
            if (selectedChat === previous) this.selectChat(session, next);
            return { reload: selectedNext ? this.reloadCurrentChat(instance, host, { signal }) : undefined };
        });
        await opened.reload;
        check(selectedNext);
        await host.emit(event_types.CHAT_RENAMED, [{ avatarId: characterId ? characterId + '.png' : undefined,
            groupId, oldFileName: previous + '.jsonl', newFileName: next + '.jsonl' }], undefined, () => check(selectedNext));
    }
    private async transitionSourceChat(instance: NativeScriptInstance, host: NativeHelperHost, mode: 'new' | 'replace' | 'delete', signal: AbortSignal) {
        host.assertActive();
        const session = host.session(), { characterId, groupId, chatId: previous } = host.selection();
        const transition = await prepareSourceChatTransition(session, host.selection(), mode, () => {
            signal.throwIfAborted();
            host.assertActive();
        });
        if (!transition) return;
        const { chatId, conflict } = transition;
        const check = (selected: string | undefined, target: string) => {
            host.assertActive();
            signal.throwIfAborted();
            if (this.session !== session || this.selection.chatId !== selected || this.selection.characterId !== characterId
                || this.selection.groupId !== groupId) throw conflict();
            this.assertNavigationIdle(instance, host, target);
        };
        const opened = await this.serialize(async () => {
            check(previous, chatId);
            await host.flushSettings!();
            const saves = this.saves;
            const commit = await transition.stage(() => {
                check(previous, chatId);
                if (saves !== this.saves) throw conflict();
            }, this.nativeContext);
            const { ownerRevision, createdRevision } = commit();
            this.selectChat(session, chatId);
            return { ownerRevision, reload: this.reloadCurrentChat(instance, host, { signal }, createdRevision) };
        });
        // Hooks may change the old bytes, start another turn or cancel. Never delete on a failed handoff.
        await opened.reload;
        if (mode === 'new' || !previous) return;
        check(chatId, previous);
        await transition.removePrevious(opened.ownerRevision);
        if (mode === 'delete') {
            const event = groupId ? event_types.GROUP_CHAT_DELETED : event_types.CHAT_DELETED;
            await host.emit(event, [previous], undefined, () => {
                signal.throwIfAborted();
                host.assertActive();
                if (session !== this.session || this.selection.chatId !== chatId || this.selection.characterId !== characterId
                    || this.selection.groupId !== groupId) throw conflict();
            });
        }
    }
    private async openSourceChat(instance: NativeScriptInstance, host: NativeHelperHost, target: string, group?: { id: string }) {
        host.assertActive();
        const session = host.session(), source = host.selection();
        if (group && (!source.groupId || group.id !== source.groupId)) return;
        if (!group && !source.characterId) throw new ApiError(409, 'conflict', 'Select a character before opening a character chat.');
        const chatId = requireSafeId(target, 'chatId');
        const assertOwner = () => {
            host.assertActive();
            if (session !== this.session || source.chatId !== this.selection.chatId || source.characterId !== this.selection.characterId || source.groupId !== this.selection.groupId) {
                throw new ApiError(409, 'conflict', 'The selected conversation changed before opening the chat.');
            }
        };
        const opened = await this.serialize(async () => {
            assertOwner();
            await host.flushSettings!();
            assertOwner();
            this.assertNavigationIdle(instance, host, chatId);
            if (group) {
                const descriptor = getGroupSync(session, group.id);
                if (!descriptor.group.chats.includes(chatId)) return;
                // An attached missing group file is a fresh conversation; a malformed one is not.
                try { readGroupConversation(session, group.id, chatId, false); }
                catch (error) { if (!(error instanceof ApiError && error.code === 'not_found')) throw error; }
                saveGroup(session, { groupId: group.id, create: false, expectedRevision: descriptor.revision,
                    group: { ...descriptor.group, chat_id: chatId, date_last_chat: Date.now() } });
            } else {
                const characterId = source.characterId!;
                readCharacterChatSnapshot(session, characterId, chatId);
                const card = readCharacterSync(session, characterId);
                if (card.raw.chat !== chatId) prepareCharacterSave(session, { characterId, create: false, assertActive: assertOwner,
                    expectedRevision: card.revision, card: { ...card.raw, chat: chatId } })();
            }
            this.selectChat(session, chatId);
            // Claim the reload before releasing navigation, but await listeners outside the lifecycle queue.
            return { reload: instance.reloadCurrentChat() };
        });
        await opened?.reload;
    }
    private async openSlashCheckpoint(instance: NativeScriptInstance, host: NativeHelperHost, target: string, verifySource: () => void, createBranch?: () => void) {
        const session = host.session();
        const source = host.selection();
        const chatId = requireSafeId(target, 'chatId');
        const assertOwner = () => {
            host.assertActive();
            if (this.session !== session || this.selection.chatId !== source.chatId || this.selection.characterId !== source.characterId || this.selection.groupId !== source.groupId) {
                throw new ApiError(409, 'conflict', 'Checkpoint source selection changed.');
            }
        };
        const opened = await this.serialize(async () => {
            assertOwner();
            await host.flushSettings!();
            assertOwner();
            verifySource();
            if (this.reloadingChat) throw new ApiError(409, 'conflict', 'Finish the current chat reload before navigating.');
            const id = source.groupId ?? source.characterId!;
            if (!createBranch) {
                try {
                    if (source.groupId) readGroupConversation(session, id, chatId, false);
                    else readCharacterChatSnapshot(session, id, chatId);
                } catch (error) {
                    if (error instanceof ApiError && error.code === 'not_found') return false;
                    throw error;
                }
                if (chatId === source.chatId) return true;
            }
            this.assertNavigationIdle(instance, host, chatId);
            // Branch publication and selection share this synchronous commit boundary.
            createBranch?.();
            this.selectChat(session, chatId);
            return true;
        });
        if (opened && chatId !== source.chatId) {
            // Listeners may enter serialized lifecycle operations themselves.
            await this.events.emit(event_types.CHAT_CHANGED, [chatId], () => {
                host.assertActive();
                if (this.selection.chatId !== chatId) throw new ApiError(409, 'conflict', 'Checkpoint selection changed during event delivery.');
            }, instance);
        }
        return opened;
    }
    private async selectPresetNow(instance: NativeExecutionOwner, name: string, activate: () => void): Promise<ScopeRecord> {
        instance.assertActive();
        const session = this.session!;
        const target = { scope: 'preset' as const, presetName: name };
        let pending: Promise<void>, snapshot: HelperSnapshot;
        do {
            pending = this.saves;
            await pending;
            instance.assertActive();
            snapshot = await readTavernHelperScope(session, target);
            instance.assertActive();
        } while (pending !== this.saves);
        const failure = [...this.scopeRecords.values()].find(record => record.failure)?.failure;
        if (failure) throw failure;
        const previous = this.scopeRecords.get('preset');
        if (previous?.target.presetName === name && hash(snapshot.data) === hash(previous.data)) { activate(); return previous; }
        const fresh: ScopeRecord = { scopeId: crypto.randomUUID(), target, snapshot, data: structuredClone(snapshot.data) };
        setScriptTrees(fresh.data, 'preset', parseScopeTrees(session, fresh.data, 'preset'));
        const selection = { ...this.selection, presetName: name };
        const global = this.scopeRecords.get('global')!;
        const enabled = object(object(global.data.script ?? {}, 'Global scripts').enabled ?? {}, 'Script enablement');
        const ids = new Set([...this.instances.values()].filter(owner => owner.item.scope !== 'preset').map(owner => owner.item.script.id));
        const candidates: HelperRuntimeScript[] = [];
        for (const script of enabledScripts(fresh, enabled, selection)) {
            if (ids.has(script.id)) throw new ApiError(422, 'validation', `Duplicate enabled script ID: ${script.id}. Assign unique IDs before execution.`);
            ids.add(script.id);
            candidates.push({ key: `preset:${name}:${script.id}`, scope: 'preset', source: name, ...selection, script });
        }
        this.quickReplyAutomation.cancel();
        activate();
        this.unsavedPreset = undefined;
        for (const [key, owner] of this.instances) {
            if (owner.item.scope === 'preset') { owner.stop(); this.instances.delete(key); }
            else owner.item.presetName = name;
        }
        this.selection.presetName = name;
        this.scopeRecords.set('preset', fresh);
        for (const item of candidates) { const owner = new NativeScriptInstance(this, item); this.instances.set(item.key, owner); this.startScript(owner); }
        await Promise.resolve(); await this.saves;
        return fresh;
    }
    private async emitPresetChanged(fresh: ScopeRecord | { name: string }, name: string): Promise<void> {
        const isCurrent = () => this.active && (this.scopeRecords.get('preset') ?? this.unsavedPreset) === fresh;
        if (!isCurrent()) return;
        await this.drainScriptStarts();
        if (!isCurrent()) return;
        await this.events.emit(event_types.OAI_PRESET_CHANGED_AFTER, []);
        if (!isCurrent()) return;
        await this.events.emit(event_types.PRESET_CHANGED, [{ apiId: 'openai', name }]);
        await this.saves;
    }
    private selectPreset(instance: NativeExecutionOwner, name: string, activate: () => void): Promise<void> {
        return this.serialize(() => this.selectPresetNow(instance, name, activate)).then(fresh => this.emitPresetChanged(fresh, name));
    }
    private selectUnsavedPreset(instance: NativeExecutionOwner, name: string, activate: () => void) {
        return this.serialize(async () => {
            instance.assertActive();
            let pending: Promise<void>;
            do { pending = this.saves; await pending; instance.assertActive(); } while (pending !== this.saves);
            const failure = [...this.scopeRecords.values()].find(record => record.failure)?.failure;
            if (failure) throw failure;
            activate();
            this.quickReplyAutomation.cancel();
            // No file revision exists to own script execution or variable writes.
            for (const [key, owner] of this.instances) {
                if (owner.item.scope === 'preset') { owner.stop(); this.instances.delete(key); }
                else delete owner.item.presetName;
            }
            delete this.selection.presetName;
            this.scopeRecords.delete('preset');
            return this.unsavedPreset = { name };
        }).then(fresh => this.emitPresetChanged(fresh, name));
    }
    private mutatePreset(instance: NativeExecutionOwner, operation: Parameters<NonNullable<NativeHelperHost['mutatePreset']>>[0]): Promise<boolean> {
        return this.serialize(async () => {
            instance.assertActive();
            let pending: Promise<void>;
            do { pending = this.saves; await pending; instance.assertActive(); } while (pending !== this.saves);
            const failure = [...this.scopeRecords.values()].find(record => record.failure)?.failure;
            if (failure) throw failure;
            let changed: { record: ScopeRecord; name: string } | undefined;
            let result: PromiseSettledResult<boolean>;
            try {
                const value = await operation(async (name, activate) => { changed = { record: await this.selectPresetNow(instance, name, activate), name }; });
                result = { status: 'fulfilled', value };
            } catch (reason) { result = { status: 'rejected', reason }; }
            return { result, changed };
        }).then(async ({ result, changed }) => {
            if (changed) await this.emitPresetChanged(changed.record, changed.name);
            if (result.status === 'rejected') throw result.reason;
            return result.value;
        });
    }
    restartScript(session: HeadlessSession, scriptKey: unknown) {
        return this.serialize(async () => {
            if (typeof scriptKey !== 'string') throw new ApiError(400, 'validation', 'A script key is required.');
            const previous = this.instances.get(scriptKey);
            if (!previous || !this.active || getMode(session).record.mode !== 'native') throw new ApiError(404, 'not_found', 'Script is not active in native mode.');
            const pendingSaves = this.saves;
            await pendingSaves;
            const record = this.scopeRecords.get(previous.item.scope)!;
            const snapshot = await readTavernHelperScope(session, record.target);
            const fresh: ScopeRecord = { scopeId: crypto.randomUUID(), target: record.target, snapshot, data: structuredClone(snapshot.data) };
            setScriptTrees(fresh.data, previous.item.scope, parseScopeTrees(session, fresh.data, previous.item.scope));
            const globalSnapshot = await readTavernHelperScope(session, { scope: 'global' });
            const enabled = object(object(globalSnapshot.data.script ?? {}, 'Global scripts').enabled ?? {}, 'Script enablement');
            if (this.saves !== pendingSaves) throw new ApiError(409, 'conflict', 'Script state changed while reloading. Inspect the current state before reloading again.');
            const scripts = new Map<string, HelperScript>();
            for (const script of enabledScripts(fresh, enabled, this.selection)) {
                if (scripts.has(script.id)) throw new ApiError(422, 'validation', `Duplicate enabled script ID: ${script.id}. Assign unique IDs before execution.`);
                scripts.set(script.id, script);
            }
            previous.stop(); this.instances.delete(scriptKey); this.scopeRecords.set(previous.item.scope, fresh);
            for (const [key, owner] of this.instances) {
                if (owner.item.scope !== previous.item.scope) continue;
                const script = scripts.get(owner.item.script.id);
                if (!script) { owner.stop(); this.instances.delete(key); continue; }
                owner.item.script = script;
                owner.state.name = script.name;
                owner.state.buttons = script.button.enabled ? structuredClone(script.button.buttons) : [];
            }
            const script = scripts.get(previous.item.script.id);
            if (script) { const instance = new NativeScriptInstance(this, { ...previous.item, script }); this.instances.set(scriptKey, instance); this.startScript(instance); }
            await Promise.resolve(); await this.saves;
            return this.getStatus(session);
        }).then(async () => { await this.drainScriptWork(); return this.getStatus(session); });
    }
    readScriptLogs(session: HeadlessSession, scriptKey: unknown) {
        if (typeof scriptKey !== 'string' || !scriptKey || scriptKey.length > 512) throw new ApiError(400, 'validation', 'A valid script key is required.');
        const instance = this.instances.get(scriptKey);
        if (!this.active || getMode(session).record.mode !== 'native' || !instance?.isActive()) throw new ApiError(404, 'not_found', 'Script logs are unavailable for an inactive script.');
        return { scriptKey, logId: instance.logId, logs: instance.readLogs() };
    }
    clearScriptLogs(session: HeadlessSession, scriptKey: unknown, logId: unknown) {
        if (typeof scriptKey !== 'string' || !scriptKey || scriptKey.length > 512 || typeof logId !== 'string' || !logId) throw new ApiError(400, 'validation', 'A script key and inspected logId are required.');
        const instance = this.instances.get(scriptKey);
        if (!this.active || getMode(session).record.mode !== 'native' || !instance?.isActive()) throw new ApiError(404, 'not_found', 'Script logs are unavailable for an inactive script.');
        if (logId !== instance.logId) throw new ApiError(409, 'conflict', 'The script log owner changed. Reload logs before clearing; no logs were cleared.');
        instance.clearLogs();
        return { scriptKey, cleared: true };
    }
    private scriptSlash(session: HeadlessSession, scriptKey: unknown) {
        if (typeof scriptKey !== 'string' || !scriptKey || scriptKey.length > 512) throw new ApiError(400, 'validation', 'A valid script key is required.');
        const instance = this.instances.get(scriptKey);
        if (!this.active || getMode(session).record.mode !== 'native' || !instance?.isActive() || !instance.slash) throw new ApiError(404, 'not_found', 'Slash execution requires an active native script instance.');
        return instance.slash;
    }
    readSlashCatalog(session: HeadlessSession, scriptKey: unknown) { return { scriptKey, ...this.scriptSlash(session, scriptKey).catalog() }; }
    executeSlash(session: HeadlessSession, scriptKey: unknown, input: unknown) { return { scriptKey, ...this.scriptSlash(session, scriptKey).admit(input) }; }
    readSlash(session: HeadlessSession, scriptKey: unknown, instanceId: unknown, commandId: unknown) { return { scriptKey, ...this.scriptSlash(session, scriptKey).read(instanceId, commandId) }; }
    cancelSlash(session: HeadlessSession, scriptKey: unknown, commandId: unknown, input: unknown) { return { scriptKey, ...this.scriptSlash(session, scriptKey).cancel(input, commandId) }; }
    controlSlashDebug(session: HeadlessSession, scriptKey: unknown, commandId: unknown, input: unknown) { return { scriptKey, ...this.scriptSlash(session, scriptKey).controlDebug(input, commandId) }; }
    private assertAutomationLifetime(session: HeadlessSession, executionId = this.executionId) {
        if (!this.active || !executionId || executionId !== this.executionId || this.session?.handle !== session.handle || this.session.directories.root !== session.directories.root || getMode(session).record.mode !== 'native') throw new ApiError(409, 'conflict', 'Quick Reply automation requires the inspected active native runtime lifetime.');
        assertNoBrowserExecutionOwner(session);
    }
    async readQuickReplyButtons(session: HeadlessSession, selection: HelperSelection) {
        this.assertAutomationLifetime(session);
        if (!this.active || getMode(session).record.mode !== 'native') throw new ApiError(409, 'conflict', 'Quick Reply buttons require an active native runtime.');
        if (!_.isEqual(selection, this.selection)) throw new ApiError(409, 'conflict', 'Quick Reply buttons require the inspected runtime selection.');
        const owner: NativeExecutionOwner = { assertActive: () => this.assertAutomationLifetime(session), own: () => { throw Error('Quick Reply button review cannot own execution effects.'); } };
        return readNativeQuickReplyButtons(this.createExecutionHost(owner).host);
    }

    async executeQuickReplyButton(session: HeadlessSession, input: unknown) {
        const body = object(input, 'Quick Reply button execution input');
        const executionId = body.executionId, requestId = body.requestId, expectedRevision = body.expectedRevision;
        const indexValue = body.index;
        if (Object.keys(body).some(key => !['executionId', 'requestId', 'expectedRevision', 'index'].includes(key))
            || typeof executionId !== 'string' || !EVENT_UUID.test(executionId)
            || typeof requestId !== 'string' || !EVENT_UUID.test(requestId)
            || typeof expectedRevision !== 'string' || !/^[a-f0-9]{64}$/i.test(expectedRevision)
            || typeof indexValue !== 'number' || !Number.isSafeInteger(indexValue) || indexValue < 0 || indexValue >= 4096) throw new ApiError(400, 'validation', 'Quick Reply button execution requires executionId, requestId, expectedRevision and a nonnegative index.');
        const index = indexValue;
        this.assertAutomationLifetime(session, executionId);
        if (body.selection !== undefined) throw new ApiError(400, 'validation', 'Quick Reply button execution does not accept a mutable selection.');
        const owner: NativeExecutionOwner = { assertActive: () => this.assertAutomationLifetime(session, executionId), own: () => { throw Error('Quick Reply button execution cannot own deferred effects.'); } };
        const { host } = this.createExecutionResources(owner);
        const display = createNativeDisplayApi(host);
        owner.own(display.dispose);
        const surface = display.api.nativeDisplay.getSurface();
        if (!surface.connected) throw new ApiError(409, 'conflict', 'Quick Reply execution requires a connected native conversation display.');
        const buttons = await readNativeQuickReplyButtons(host);
        owner.assertActive();
        if (buttons.revision !== expectedRevision) throw new ApiError(409, 'conflict', 'Quick Reply buttons changed. Inspect before clicking again.');
        const button = buttons.buttons[index];
        if (!button) throw new ApiError(404, 'not_found', 'Quick Reply button was not found.');
        const reply = await resolveNativeQuickReplyButtonByIndex(host, index);
        if (!reply || reply.setName !== button.setName || reply.label !== button.label || reply.scope !== button.scope || reply.linkIndex !== button.linkIndex || reply.replyIndex !== button.replyIndex) throw new ApiError(409, 'conflict', 'Quick Reply button mapping changed. Inspect before clicking again.');
        const admitted = admitNativeQuickReplyExecution(session, { requestId, executionId, expectedRevision, index });
        if (admitted.kind === 'receipt') return admitted.receipt;
        const execute = createNativeQuickReplyExecutor();
        try {
            const output = await execute(reply, 'indexed', {
                assertActive: owner.assertActive,
                executeScript: async (input, namedScope, source) => {
                    owner.assertActive();
                    const slash = new NativeHelperSlash(requestId, host, { ...this.createExecutionResources(owner).resources }, text => this.substituteMacros(owner, session, this.selection, text), { functionTools: this.createFunctionToolCommands(owner) });
                    try { const result = await slash.trigger(input); owner.assertActive(); return result ?? ''; } finally { slash.dispose(); }
                },
                substitute: text => text,
                withComposer: async operation => operation({
                    readInput: () => display.api.nativeDisplay.readInput(surface.handle),
                    writeInput: (text, focus) => display.api.nativeDisplay.writeInput(surface.handle, text, focus),
                    sendInput: async text => { await display.api.nativeDisplay.sendInput(surface.handle, text); },
                }),
            });
            owner.assertActive();
            return finishNativeQuickReplyExecution(session, { requestId, executionId, state: 'done', output });
        } catch (error) {
            try {
                return finishNativeQuickReplyExecution(session, { requestId, executionId, state: 'error', error: { code: error instanceof ApiError ? error.code : 'execution', message: error instanceof Error ? error.message : String(error) } });
            } catch {
                return markNativeQuickReplyUnknown(session, { requestId, executionId });
            }
        }
    }

    async readQuickReplyAutomation(session: HeadlessSession, includePlan = true) {
        const available = this.active && getMode(session).record.mode === 'native';
        const executionId = available ? this.executionId : undefined;
        const status = { available, ...(executionId ? { executionId } : {}), selection: { ...this.selection }, controller: this.quickReplyAutomation.snapshot() };
        if (!available || !includePlan) return status;
        const owner: NativeExecutionOwner = { assertActive: () => this.assertAutomationLifetime(session, executionId), own: () => { throw Error('Read-only Quick Reply review cannot own execution effects.'); } };
        owner.assertActive();
        const { host } = this.createExecutionHost(owner);
        const plan = await readNativeQuickReplyStartup(host);
        owner.assertActive();
        return { ...status, controller: this.quickReplyAutomation.snapshot(), plan };
    }
    armQuickReplyAutomation(session: HeadlessSession, value: unknown) {
        return this.serialize(async () => {
            const input = this.quickReplyAutomation.input(value);
            this.assertAutomationLifetime(session, input.executionId);
            if (this.quickReplyAutomation.observe(input)) return this.readQuickReplyAutomation(session, false);
            const selection = hash(this.selection);
            const assertLifetime = () => {
                this.assertAutomationLifetime(session, input.executionId);
                if (hash(this.selection) !== selection) throw new ApiError(409, 'conflict', 'The selected conversation or preset changed after Quick Reply authorization.');
            };
            const reviewOwner: NativeExecutionOwner = { assertActive: assertLifetime, own: () => { throw Error('Quick Reply review cannot own execution effects.'); } };
            const { host } = this.createExecutionHost(reviewOwner);
            const plan = await readNativeQuickReplyStartup(host);
            assertLifetime();
            this.quickReplyAutomation.arm(input, plan, assertLifetime, owner => {
                const { host, publicVariables, resources } = this.createExecutionResources(owner);
                const substitute = (text: string) => this.substituteMacros(owner, session, this.selection, text);
                const slash = new NativeHelperSlash(input.activationId, host, { ...resources, getVariables: publicVariables.get, replaceVariables: publicVariables.replace, substitudeMacros: substitute }, substitute, { functionTools: this.createFunctionToolCommands(owner) });
                owner.own(slash.dispose);
                return async reply => {
                    try { return await slash.executeQuickReply(reply); }
                    catch (error) { const frame = this.boundQuickReplyExecution.getStore(); if (frame) { frame.failed = true; frame.error = error; } throw error; }
                };
            });
            return { available: true, executionId: this.executionId!, selection: { ...this.selection }, plan, controller: this.quickReplyAutomation.snapshot() };
        });
    }
    stopQuickReplyAutomation(session: HeadlessSession, value: unknown) {
        return this.serialize(async () => {
            this.assertAutomationLifetime(session);
            this.quickReplyAutomation.stop(value, this.executionId!);
            return this.readQuickReplyAutomation(session, false);
        });
    }
    stop(expectedExecutionId?: unknown) {
        return this.serialize(async () => {
            if (expectedExecutionId !== undefined && expectedExecutionId !== this.executionId) throw new ApiError(409, 'conflict', 'The native Tavern Helper execution changed. Reload status before stopping.');
            await this.stopNow();
        });
    }
    private async stopNow() {
        this.quickReplyAutomation.cancel();
        for (const record of this.boundEvents.values()) if (record.status === 'running') { record.status = 'cancelled'; record.cancel?.(); }
        this.active = false;
        this.ignoredMessages.clear();
        this.temporaryChat = undefined;
        this.events.promptMessages = null;
        this.swipeState = { active: false };
        this.reloadingChat = undefined;
        for (const record of this.ordinaryToolTurns) if (!isTerminal(record.status)) cancel(record, 'native_runtime_stopped');
        this.ordinaryToolTurns.clear();
        this.worldInfoForce.clear();
        this.functionTools.clear();
        this.events.resetAutoFire();
        for (const instance of this.instances.values()) instance.stop();
        this.instances.clear(); this.globals = {};
        this.scriptLocale = new NativeScriptLocale();
        this.presetCatalogOrder = [];
        this.unsavedPreset = undefined;
        await this.saves;
        this.executionId = undefined;
        this.quickReplyAutomation = new NativeQuickReplyAutomation();
    }
    prepareOrdinaryFunctionTools(session: HeadlessSession, input: GenerationInput, kind: 'character' | 'group' = 'character') {
        const executionId = input.nativeToolRuntimeExecutionId;
        let disposed = false;
        let record: GenerationRecord | undefined;
        let snapshot: Awaited<ReturnType<NativeHelperFunctionTools['snapshot']>>;
        const assertActive = () => {
            if (disposed || !executionId) throw new ApiError(409, 'conflict', 'The native ordinary tool owner is no longer active.');
            this.assertAutomationLifetime(session, executionId);
            const matches = kind === 'group' ? this.selection.groupId === input.characterId
                : !this.selection.groupId && this.selection.characterId === input.characterId;
            if (!matches || this.selection.chatId !== input.chatId) throw new ApiError(409, 'conflict', 'Native ordinary tools require the inspected runtime target and chat selection.');
        };
        assertActive();
        // Another group may attach the same JSONL. Pin the descriptor and the
        // ordered card catalog as well as the complete transcript bytes across approval waits.
        const group = kind === 'group' ? readGroupConversation(session, input.characterId, input.chatId, false) : undefined;
        const catalog = group ? listCharactersSync(session) : undefined;
        let revision = group?.snapshot.revision;
        const acceptPublication = () => {
            revision = readGroupConversation(session, input.characterId, input.chatId, false).snapshot.revision;
        };
        const assertProposalOwner = () => {
            assertActive();
            if (!group) return;
            const latest = readGroupConversation(session, input.characterId, input.chatId, false);
            if (latest.groupRevision !== group.groupRevision || latest.snapshot.revision !== revision
                || !isDeepStrictEqual(listCharactersSync(session), catalog)) throw new ApiError(409, 'conflict', 'The selected group, member catalog or saved transcript changed. Inspect the generation before continuing.');
        };
        const publishOwned = async (publish: () => void) => {
            assertProposalOwner();
            publish();
            acceptPublication();
        };
        return {
            bind: (admitted: GenerationRecord): SourceGenerationHooks & { assertActive: () => void; groupTools?: { catalog: NonNullable<typeof catalog>; assertCurrent(): void; withMember(index: number, run: () => Promise<void>): Promise<void> } } => {
                assertActive();
                record = admitted;
                this.ordinaryToolTurns.add(record);
                return {
                    assertActive,
                    ...(group && catalog ? {
                        groupTools: {
                            catalog, assertCurrent: assertProposalOwner,
                            withMember: async (index, run) => {
                                assertProposalOwner();
                                const { avatar, name } = catalog[index];
                                const view = { record: admitted, index, avatar, name };
                                this.memberTurns.set(admitted.requestId, view);
                                try { await this.draftedMember.run(view, run); }
                                finally { this.memberTurns.delete(admitted.requestId); }
                            },
                        },
                        withTranscriptEffects: publishOwned,
                        withMacroEffects: publishOwned,
                        onLocalVariablesSaved: acceptPublication,
                    } : {}),
                    sourceOrdinary: { input: input.input },
                    sourceToolLiveTranscript: true,
                    sourceFunctionTools: async () => {
                        assertActive();
                        snapshot?.dispose();
                        snapshot = await this.functionTools.snapshot({ assertActive: assertProposalOwner });
                        assertActive();
                        snapshot?.onAdmission(admitted);
                        return snapshot ? { tools: snapshot.tools, metadata: snapshot.metadata } : { tools: [], metadata: {} };
                    },
                    onSourceToolBatch: async () => {
                        assertActive();
                        if (!snapshot) throw new ApiError(409, 'conflict', 'The native ordinary tool catalog is no longer bound.');
                        snapshot.assertCurrent();
                    },
                };
            },
            dispose: () => {
                disposed = true;
                snapshot?.dispose();
                if (record) this.ordinaryToolTurns.delete(record);
            },
        };
    }
    async executeFunctionTool(session: HeadlessSession, requestId: string, batchId: string, value: unknown) {
        const input = object(value, 'Native function tool execution');
        const { runtimeExecutionId, ...action } = input;
        if (typeof runtimeExecutionId !== 'string' || !EVENT_UUID.test(runtimeExecutionId)) throw new ApiError(400, 'validation', 'runtimeExecutionId must be the inspected native runtime UUID.');
        const assertActive = () => this.assertAutomationLifetime(session, runtimeExecutionId);
        assertActive();
        // The approval is a separate HTTP request, outside the worker's async chain.
        const member = this.memberTurns.get(requestId);
        const execute = () => this.functionTools.execute(requestId, batchId, action);
        const result = await (member ? this.draftedMember.run(member, execute) : execute());
        assertActive();
        return result;
    }
    async emitButton(session: HeadlessSession, scriptKey: unknown, buttonName: unknown, input: unknown) {
        if (typeof scriptKey !== 'string' || typeof buttonName !== 'string' || !buttonName) throw new ApiError(400, 'validation', 'A script key and button name are required.');
        const binding = object(input, 'Script button binding');
        for (const key of ['executionId', 'instanceId']) if (typeof binding[key] !== 'string' || !EVENT_UUID.test(binding[key])) throw new ApiError(400, 'validation', `${key} must be the inspected UUID.`);
        const executionId = (binding.executionId as string).toLowerCase(), instanceId = (binding.instanceId as string).toLowerCase();
        const selected = binding.selection === undefined ? undefined : object(binding.selection, 'Script button selection');
        if (selected && (Object.keys(selected).length !== 3 || Object.keys(selected).some(key => !['kind', 'id', 'chatId'].includes(key)) || !['character', 'group'].includes(selected.kind as string))) throw new ApiError(400, 'validation', 'Script button selection requires exactly kind, id and chatId.');
        const selection = selected ? { kind: selected.kind, id: requireSafeId(selected.id, 'selection.id'), chatId: requireSafeId(selected.chatId, 'selection.chatId') } : undefined;
        if (!this.active || getMode(session).record.mode !== 'native' || executionId !== this.executionId) throw new ApiError(409, 'conflict', 'The native Tavern Helper execution changed. Inspect status; the button was not retried.');
        const instance = this.instances.get(scriptKey);
        if (!instance) throw new ApiError(404, 'not_found', 'Native Tavern Helper script button owner was not found.');
        const assertActive = () => {
            if (!this.active || getMode(session).record.mode !== 'native' || executionId !== this.executionId || instanceId !== instance.logId || this.instances.get(scriptKey) !== instance || !instance.isActive()) throw new ApiError(409, 'conflict', 'The native script button owner stopped or changed. Inspect status; do not retry the button automatically.');
            if (selection && (this.selection.chatId !== selection.chatId || (selection.kind === 'group' ? this.selection.groupId !== selection.id || this.selection.characterId !== undefined : this.selection.characterId !== selection.id || this.selection.groupId !== undefined))) throw new ApiError(409, 'conflict', 'The native script button selected conversation changed. Inspect status; the button was not retried.');
        };
        await this.drainScriptStarts();
        assertActive();
        if (!instance.item.script.button.enabled || !instance.item.script.button.buttons.some(candidate => candidate.name === buttonName && candidate.visible)) throw new ApiError(404, 'not_found', 'Native Tavern Helper script button was not found or is hidden.');
        await this.events.emit(`${instance.item.script.id}_${getStringHash(buttonName)}`, [], assertActive);
        assertActive();
        await this.drainScriptWork(assertActive);
        return { emitted: true, scriptKey, buttonName };
    }
    async emit(event: unknown, args: unknown[] = []) {
        if (typeof event !== 'string' || !event || event.length > 256) throw new ApiError(400, 'validation', 'A valid Tavern Helper event name is required.');
        if (!Array.isArray(args) || args.length > 64) throw new ApiError(400, 'validation', 'Runtime event arguments must be an array of at most 64 items.');
        if (!this.active) throw new ApiError(409, 'conflict', 'Native Tavern Helper runtime is stopped.');
        const executionId = this.executionId;
        await this.drainScriptStarts();
        if (!this.active || executionId !== this.executionId) throw new ApiError(409, 'conflict', 'Native Tavern Helper runtime changed while scripts were loading. The event was not delivered.');
        await this.events.emit(event, args); await this.drainScriptWork();
        return { emitted: true, listeners: this.events.listenerCount() };
    }
    async emitBound(session: HeadlessSession, event: unknown, args: unknown[], input: unknown) {
        const binding = boundRuntimeEvent(input);
        if (typeof event !== 'string' || !event || event.length > 256) throw new ApiError(400, 'validation', 'A valid Tavern Helper event name is required.');
        if (!Array.isArray(args) || args.length > 64) throw new ApiError(400, 'validation', 'Runtime event arguments must be an array of at most 64 items.');
        const assertActive = () => {
            this.assertAutomationLifetime(session, binding.executionId);
            const selection = binding.selection;
            if (this.selection.chatId !== selection.chatId || (selection.kind === 'group' ? this.selection.groupId !== selection.id || this.selection.characterId !== undefined : this.selection.characterId !== selection.id || this.selection.groupId !== undefined)) throw new ApiError(409, 'conflict', 'The native runtime selected conversation changed.');
        };
        assertActive();
        const fingerprint = runtimeEventFingerprint(event, args, binding);
        const existing = this.boundEvents.get(binding.eventId);
        if (existing) {
            if (existing.fingerprint !== fingerprint) throw new ApiError(409, 'conflict', 'The runtime event ID was already used for another payload.');
            return { emitted: false, admitted: false, eventId: binding.eventId, status: existing.status };
        }
        if (this.boundEvents.size >= MAX_BOUND_EVENTS) throw new ApiError(409, 'conflict', 'The bound runtime event budget is full. Explicitly restart the native runtime before emitting more bound events.');
        const record: RuntimeEventRecord = { fingerprint, status: 'running' };
        this.boundEvents.set(binding.eventId, record);
        // Node 20 / ES2023 does not provide Promise.withResolvers.
        const cancelled = new Promise<never>((_resolve, reject) => {
            record.cancel = () => reject(new ApiError(409, 'conflict', 'The native runtime stopped during the bound event.'));
        });
        try {
            await Promise.race([(async () => {
                await this.drainScriptStarts();
                assertActive();
                await this.events.emit(event, args, assertActive);
                assertActive();
                await this.drainScriptWork(assertActive);
            })(), cancelled]);
            assertActive();
            record.status = 'done';
            return { emitted: true, listeners: this.events.listenerCount(), admitted: true, eventId: binding.eventId, status: record.status };
        } catch (error) {
            if (record.status === 'running') {
                record.status = 'error';
                try { assertActive(); } catch { record.status = 'cancelled'; }
            }
            throw error;
        }
        finally { delete record.cancel; }
    }
    diagnostic(scriptKey: string | undefined, message: string) {
        this.diagnostics.push({ scriptKey, message: message.slice(0, 4096) });
        if (this.diagnostics.length > 100) this.diagnostics.shift();
    }
    saveAudioSettings(session: HeadlessSession, input: unknown) {
        return this.serialize(async () => {
            let pending: Promise<void>;
            do { pending = this.saves; await pending; } while (pending !== this.saves);
            const record = this.active ? this.scopeRecords.get('global') : undefined;
            if (record?.failure) throw new ApiError(409, 'conflict', 'Reload native scripts before editing audio settings after a persistence failure.');
            readNativeAudioSettings(session);
            const before = readSettings(session.directories).extension_settings?.tavern_helper ?? {};
            if (record && hash({ audio: before.audio }) !== hash({ audio: record.snapshot.data.audio })) throw new ApiError(409, 'conflict', 'Audio settings changed externally. Reload native scripts before editing.');
            const result = saveNativeAudioSettings(session, input);
            if (record) {
                const audio = readSettings(session.directories).extension_settings.tavern_helper.audio;
                record.data = { ...record.data, audio: structuredClone(audio) };
                record.snapshot = { ...record.snapshot, data: { ...record.snapshot.data, audio: structuredClone(audio) } };
            }
            return result;
        });
    }
    private persist(instance: NativeExecutionOwner, record: ScopeRecord, requester?: NativeExecutionOwner): Promise<void> {
        instance.assertActive();
        requester?.assertActive();
        const session = this.session!;
        const data = structuredClone(record.data);
        const task = this.saves.then(async () => {
            instance.assertActive();
            requester?.assertActive();
            if (record.failure) throw record.failure;
            const current = await readTavernHelperScope(session, record.target);
            instance.assertActive();
            requester?.assertActive();
            if (hash(current.data) !== hash(record.snapshot.data)) throw Error('Tavern Helper data changed externally. Reload before writing script state.');
            const next = await saveTavernHelperScope(session, { ...record.target, data, expectedRevision: current.revision });
            record.snapshot = next;
        });
        this.saves = task.catch(error => { record.failure = error instanceof Error ? error : Error(String(error)); this.diagnostic(instance.key, errorMessage(error)); });
        return task;
    }

    private substituteMacros(instance: NativeExecutionOwner, session: HeadlessSession, selection: HelperSelection, text: string,
        macroOptions?: Record<string, unknown>, promptManagerGroup = false) {
        return this.withSourceMacroFrame(instance, session, selection, (context, options) => {
            const members = options.groupContext?.group?.members;
            if (promptManagerGroup && members?.length) (macroOptions ??= {}).groupOverride = members.map((member: string) => member && member.substring(0, member.lastIndexOf('.'))).join(', ');
            return this.events.applyMacros(context.expand(text, macroOptions), {});
        });
    }

    private withSourceMacroFrame<T>(instance: NativeExecutionOwner, session: HeadlessSession, selection: HelperSelection,
        evaluate: (context: ReturnType<typeof createMacroContext>, options: ReturnType<typeof readHelperMacroConversation>['options']) => T): T {
        instance.assertActive();
        const generation = this.functionTools.generationOwner();
        const conversation = captureHelperMacroConversation(session, selection, () => this.temporaryChat, () => this.currentMember(selection));
        const { chat, file: chatPath, options } = conversation;
        const settings = readSettings(session.directories);
        const staged = this.groupHook(selection);
        const metadata = staged?.metadata, globals = staged?.globals;
        const macroContext = createMacroContext({ ...session, settings, userName: typeof settings.username === 'string' ? settings.username : session.userName },
            conversation.character, staged ? [{ chat_metadata: metadata }] : chat, {
                ...options, macroChat: staged?.messages, macroGlobals: globals,
                scriptMacros: this.events,
                type: this.nativeContext.lastGenerationType ?? 'normal', nativeContext: this.nativeContext,
            });
        const result = evaluate(macroContext, options);
        const effects = macroContext.effects();
        instance.assertActive();
        this.functionTools.assertInvocation();
        if (staged) {
            if ((effects.localDirty && staged.metadata !== metadata) || (effects.globalDirty && staged.globals !== globals)) {
                throw new ApiError(409, 'conflict', 'Group greeting variables changed during macro expansion.');
            }
            staged.stageMacroEffects(effects);
            return result;
        }
        if (effects.localDirty && !conversation.temporary) {
            const id = selection.groupId ?? selection.characterId;
            if (!id || !selection.chatId || !chatPath) throw new ApiError(409, 'conflict', 'Chat-scoped macro variables require an active chat.');
            assertChatIdle(session.handle, id, selection.chatId, session.directories, selection.groupId ? 'group' : 'character', generation);
        }
        if (effects.localDirty || effects.globalDirty) conversation.publish(effects);
        if (generation && effects.localDirty && !conversation.temporary) publishGenerationMacroVariables(generation, effects.metadata.variables);
        instance.assertActive();
        return result;
    }
    private createExecutionHost(instance: NativeExecutionOwner) {
        const session = this.session!;
        const selection = this.selection;
        const host: NativeHelperHost = {
            session: () => session, request: this.sourceRequest, nativeContext: this.nativeContext,
            selection: () => ({ ...selection }),
            draftedSpeaker: () => this.currentMember(selection),
            temporaryChat: () => this.temporaryChat,
            swipeState: this.swipeState,
            assertActive: () => { instance.assertActive(); this.functionTools.assertInvocation(); },
            generationOwner: () => this.functionTools.generationOwner(),
            readStagedChatMessages: () => this.groupHook(selection)?.messages,
            readIgnoredMessages: () => { instance.assertActive(); return this.readIgnoredMessages(); },
            emit: async (event, args, staged, assertCurrent) => {
                instance.assertActive();
                if (!staged) return this.events.emit(event, args, assertCurrent, instance);
                const view = { groupId: selection.groupId, chatId: selection.chatId, hook: staged as StagedHook | undefined };
                try {
                    await this.stagedGroupMessages.run(view, () => this.events.emit(event, args, assertCurrent, instance));
                } finally {
                    // Detached tasks inherit the async context, but not access to a completed hook's rows.
                    view.hook = undefined;
                }
            },
            applyMacroLike: (text, context) => { instance.assertActive(); return this.events.applyMacros(text, context); },
            diagnostic: message => this.diagnostic(instance.key, message),
        };
        host.own = dispose => instance.own(dispose);
        host.presetControls = this.presetControls;
        host.selectPreset = (name, activate) => this.selectPreset(instance, name, activate);
        host.selectUnsavedPreset = (name, activate) => this.selectUnsavedPreset(instance, name, activate);
        host.mutatePreset = operation => this.mutatePreset(instance, operation);
        const scope = (type: RuntimeScope) => { const record = this.scopeRecords.get(type); if (!record) throw Error(`No active ${type} scope.`); return record; };
        host.readPresetScope = () => {
            instance.assertActive();
            const record = this.scopeRecords.get('preset');
            if (record?.failure) throw record.failure;
            return record?.target.presetName ? { presetName: record.target.presetName, scopeId: record.scopeId, data: record.data } : undefined;
        };
        host.flushSettings = async () => {
            let pending: Promise<void>;
            do { pending = this.saves; await pending; instance.assertActive(); } while (pending !== this.saves);
            const failure = [...this.scopeRecords.values()].find(record => record.failure)?.failure;
            if (failure) throw failure;
        };
        host.readPresetCatalogOrder = () => { instance.assertActive(); return [...this.presetCatalogOrder]; };
        host.updatePresetCatalogOrder = update => {
            instance.assertActive();
            const next = update([...this.presetCatalogOrder]);
            if (!Array.isArray(next) || next.some(name => typeof name !== 'string') || new Set(next).size !== next.length) throw new Error('Preset catalog order is invalid.');
            this.presetCatalogOrder = [...next];
        };
        host.commitPresetScope = (presetName, expectedScopeId, commit) => this.serialize(async () => {
            instance.assertActive();
            let pending: Promise<void>;
            do { pending = this.saves; await pending; instance.assertActive(); } while (pending !== this.saves);
            const failure = [...this.scopeRecords.values()].find(record => record.failure)?.failure;
            if (failure) throw failure;
            const live = this.scopeRecords.get('preset');
            if ((live?.scopeId ?? null) !== expectedScopeId) throw new ApiError(409, 'conflict', 'Preset scope changed while the update was pending. Reload before saving.');
            const committed = commit();
            instance.assertActive();
            if (live?.target.presetName === presetName) {
                if (this.scopeRecords.get('preset') !== live || live.scopeId !== expectedScopeId) throw new ApiError(409, 'conflict', 'Preset scope changed while the update was committing. Reload before saving.');
                const data = structuredClone(committed.data);
                // Running instances retain references to these unchanged script objects.
                if (Object.hasOwn(live.data, 'scripts')) data.scripts = live.data.scripts;
                live.data = data;
            }
            return committed.result;
        });
        return { host, scope };
    }
    private createExecutionResources(instance: NativeExecutionOwner, scriptId?: string) {
        const { host, scope } = this.createExecutionHost(instance);
        const persistScript = () => {
            if (!scriptId) throw new ApiError(422, 'unsupported', 'Quick Reply automation has no current JavaScript script variable owner.');
            const target = this.scriptTarget(scriptId);
            if (target) void this.persist(instance, target.record).catch(() => undefined);
        };
        const variableHost = {
            ...host, script: () => { instance.assertActive(); return scriptId ? this.scriptTarget(scriptId)?.script : undefined; }, persistScript,
            scope: (type: 'preset' | 'character') => ({ data: scope(type).data, persist: () => { void this.persist(instance, scope(type)).catch(() => undefined); } }),
            resolveScript: (id: string) => {
                instance.assertActive();
                const target = this.scriptTarget(id);
                if (!target) return undefined;
                return {
                    script: target.script, identity: target.script,
                    persist: () => { void this.persist(instance, target.record).catch(() => undefined); },
                };
            },
        };
        const variables = createNativeVariableApi(variableHost);
        const publicVariables = createNativeVariableApi(variableHost, 'explicit');
        const resources = createNativeResourceApi(host, variables.get);
        return { host, scope, variables, publicVariables, resources, persistScript };
    }
    private async getWorldInfoPrompt(owner: NativeScriptInstance, chat: string[], maxContext: number, isDryRun = false, globalScanData?: Record<string, string>) {
        owner.assertActive();
        const session = this.session!;
        const selection = { ...this.selection };
        const temporary = this.temporaryChat, speaker = this.currentMember(selection);
        const direct = {
            messages: z.array(z.string()).parse(chat),
            maxContext: z.number().int().positive().parse(maxContext),
            globalScanData: globalScanData === undefined ? undefined : z.record(z.string(), z.string()).parse(globalScanData),
        };
        const toolSignal = this.functionTools.signal();
        const controller = new AbortController();
        const release = owner.own(() => controller.abort());
        const signal = toolSignal ? AbortSignal.any([controller.signal, toolSignal]) : controller.signal;
        const assertCurrent = () => {
            signal.throwIfAborted();
            owner.assertActive();
            this.functionTools.assertInvocation();
            if (speaker && this.currentMember(selection) !== speaker) throw new ApiError(409, 'conflict', 'The drafted member turn ended during World Info scanning.');
            if (this.session !== session || this.temporaryChat !== temporary || !_.isEqual(this.selection, selection)) throw new ApiError(409, 'conflict', 'World Info selection changed during scanning.');
        };
        try {
            assertCurrent();
            const prompts = await collectNativeHelperExtensionPrompts(session, selection, signal);
            assertCurrent();
            const settings = readSettings(session.directories);
            const live = { ...session, settings, extensionSettings: settings.extension_settings ?? {}, userName: typeof settings.username === 'string' ? settings.username : session.userName };
            const conversation = captureHelperMacroConversation(live, selection, () => this.temporaryChat, () => this.currentMember(selection));
            const { character, chat: transcript, file, options } = conversation;
            const staged = this.groupHook(selection);
            const metadata = staged?.metadata, globals = staged?.globals;
            const { prompt, effects } = await runNativeWorldInfo(live, character, staged ? [{ chat_metadata: metadata }] : transcript, {
                ...options, preview: isDryRun, direct, type: direct.globalScanData?.trigger ?? 'normal', nativeContext: this.nativeContext,
                extensionPrompts: prompts, macroChat: staged?.messages, macroGlobals: globals,
            }, captureTavernHelperWorldInfoListeners(session, assertCurrent), signal);
            assertCurrent();
            if (effects?.localDirty || effects?.globalDirty) {
                if (staged !== this.groupHook(selection)) throw new ApiError(409, 'conflict', 'World Info greeting changed during scanning.');
                if (staged) {
                    if (staged.metadata !== metadata || staged.globals !== globals) throw new ApiError(409, 'conflict', 'World Info greeting variables changed during scanning.');
                    staged.stageMacroEffects(effects);
                } else {
                    if (effects.localDirty && !temporary) {
                        const id = selection.groupId ?? selection.characterId;
                        if (!file || !id || !selection.chatId) throw new ApiError(409, 'conflict', 'World Info metadata requires an active chat.');
                        assertChatIdle(session.handle, id, selection.chatId, session.directories, selection.groupId ? 'group' : 'character');
                        const current = readHelperMacroConversation(session, selection);
                        if (current.file !== file || !_.isEqual(current.chat, transcript)) throw new ApiError(409, 'conflict', 'Chat changed during World Info scanning.');
                    }
                    conversation.publish(effects);
                }
            }
            return prompt;
        } finally { release(); }
    }
    createSourceContext(owner: NativeScriptInstance, helper: NativeHelperApi) {
        const session = this.session!;
        const { directories } = session;
        const selection = this.selection;
        const temporary = () => this.temporaryChat;
        const speaker = () => this.currentMember(selection);
        const getCurrentChatId = () => { owner.assertActive(); return selection.chatId; };
        const extensionSettings = () => {
            owner.assertActive();
            const script = owner.item.scope === 'global' ? this.scriptTarget(owner.item.script.id)?.script : undefined;
            return publicExtensionSettings(session, script, this.groupHook(selection)?.globals);
        };
        const conversation = () => {
            owner.assertActive();
            const staged = this.groupHook(selection);
            if (staged) return { messages: publicConfiguration(staged.messages), metadata: publicConfiguration(staged.metadata) };
            if (!selection.chatId && !temporary()) return { messages: [], metadata: {} };
            return owner.chatDraft.current();
        };
        const sourceSlash = () => {
            owner.assertActive();
            if (!owner.slash) throw new ApiError(409, 'conflict', 'Native source Slash execution is unavailable until this script instance is initialized.');
            return owner.slash;
        };
        const registerSourceCommand = (command: unknown) => sourceSlash().registerSourceCommand(command);
        const registerSourceCommandLegacy = (name: unknown, callback?: unknown, aliases: unknown = [], helpString = '') => {
            if (name !== null && typeof name === 'object' && callback === undefined) registerSourceCommand(name);
            else registerSourceCommand({ name, callback, aliases, helpString });
        };
        class SlashCommandParser {
            static addCommandObject = registerSourceCommand;
            static addCommand = registerSourceCommandLegacy;
            static get commands() { return sourceSlash().sourceCommands(); }
            get commands() { return SlashCommandParser.commands; }
            getHelpString() { return sourceSlash().helpText('slash_commands'); }
            text = '';
            closure?: SlashCommandClosure;
            flags: Record<number, boolean> = {};
            parserContext = '';
            parse(text: string, verifyCommandNames = true, flags: unknown = null, abortController?: SlashCommandAbortController | null, debugController?: SlashCommandDebugController | null) {
                const parsed = sourceSlash().parseSource(text, verifyCommandNames, flags, abortController, debugController);
                this.text = text;
                this.flags = parsed.flags;
                this.closure = parsed.closure;
                this.parserContext = parsed.closure.parserContext;
                return parsed.closure;
            }
        }
        const executeSlashCommands = (command: unknown, handleParserErrors?: boolean, scope?: unknown, handleExecutionErrors?: boolean, parserFlags?: unknown, abortController?: unknown, onProgress?: unknown) => {
            owner.assertActive();
            return sourceSlash().executeSourceLegacy(command, handleParserErrors, scope, handleExecutionErrors, parserFlags, abortController, onProgress);
        };
        const substituteParams = (content: unknown, options: unknown = {}, name2Override?: unknown, original?: unknown,
            groupOverride?: unknown, replaceCharacterCard?: unknown, dynamicMacros?: unknown, postProcessFn?: unknown) => {
            owner.assertActive();
            if (!content) return '';
            const params = options && typeof options === 'object' && !Array.isArray(options)
                ? options as Record<string, unknown>
                : { name1Override: options, name2Override, original, groupOverride, replaceCharacterCard, dynamicMacros, postProcessFn };
            return this.substituteMacros(owner, session, selection, String(content), params);
        };
        const isMobile = () => {
            owner.assertActive();
            const mobile = this.nativeContext.isMobile;
            if (mobile === undefined) throw new ApiError(422, 'unsupported', 'isMobile requires an admitted nativeContext.isMobile device fact.');
            return mobile;
        };
        const prompts = () => {
            owner.assertActive();
            if (!owner.generation) throw new ApiError(422, 'unsupported', 'Extension prompts require an authenticated runtime.');
            return owner.generation.extensionPrompts;
        };
        const getTokenizerModel = (settings = readSettings(directories)) => sourceTokenizerModel(session, settings);
        const { addOneMessage } = helper.builtin;
        return Object.freeze({
            ...this.createFunctionToolContext(owner),
            ...this.events.sourceMacros(owner, () => readSettings(directories).power_user?.experimental_macro_engine !== false),
            ...sourceReasoningContext(session, () => owner.assertActive()),
            messageFormatting: owner.messageFormatting,
            eventSource: helper.eventSource,
            eventTypes: helper.tavern_events,
            event_types: helper.tavern_events,
            variables: owner.sourceVariables,
            accountStorage: createSourceAccountStorage(session, () => {
                owner.assertActive();
                owner.slash?.assertInvocation();
                this.functionTools.assertInvocation();
            }),
            constants: Object.freeze({ unset: UNSET_EXTENSION_FIELD }),
            ...owner.worldInfo,
            reloadWorldInfoEditor: helper.builtin.reloadEditor,
            getPresetManager: owner.getPresetManager,
            getWorldInfoPrompt: this.getWorldInfoPrompt.bind(this, owner),
            get extensionPrompts() { return prompts(); },
            setExtensionPrompt(key: string, value: unknown, position: unknown, depth: unknown, scan = false, role: unknown = 0, filter: (() => unknown) | null = null) {
                prompts()[key] = { value: String(value), position: Number(position) as -1 | 0 | 1 | 2, depth: Number(depth), scan: !!scan, role: Number(role ?? 0) as 0 | 1 | 2, filter };
            },
            isMobile,
            shouldSendOnEnter: () => {
                owner.assertActive();
                const setting = readSettings(directories).power_user.send_on_enter;
                switch (setting) {
                    case -1: return false;
                    case 1: return true;
                    case undefined:
                    case 0: return !isMobile();
                }
            },
            ...this.scriptLocale.bind((this.nativeContext.locale || 'en').toLowerCase(), () => owner.assertActive()),
            getCurrentChatId,
            reloadCurrentChat: owner.reloadCurrentChat,
            renameChat: owner.renameChat,
            activateSendButtons: () => owner.setSendControls(true),
            deactivateSendButtons: () => owner.setSendControls(false),
            printMessages: owner.printMessages,
            addOneMessage,
            updateMessageBlock(messageId: number, message: { name?: string; mes: string; is_system?: boolean; is_user?: boolean; extra?: { display_text?: string } }, { rerenderMessage = true } = {}) {
                owner.assertActive();
                if (!rerenderMessage) return;
                if (!Number.isSafeInteger(messageId) || messageId < 0 || messageId > 10_000) throw new RangeError('Invalid native display message index.');
                // Only the detached projection gets swipe defaults. Updating a block must not edit the draft.
                addOneMessage({
                    name: message.name, mes: message.extra?.display_text ?? message.mes,
                    is_system: message.is_system, is_user: message.is_user,
                }, { type: 'swipe', forceId: messageId, scroll: false });
            },
            scrollChatToBottom: owner.scrollChatToBottom,
            openCharacterChat: owner.openCharacterChat,
            selectCharacterById: owner.selectCharacterById,
            openGroupChat: owner.openGroupChat,
            ...owner.messageDeletion,
            sendSystemMessage: owner.sendSystemMessage,
            saveReply: owner.saveReply,
            swipe: owner.swipe,
            symbols: Object.freeze({ ignore: Symbol.for('ignore') }),
            get chat() { return conversation().messages; },
            get chatMetadata() { return conversation().metadata; },
            ...owner.chatDraft.api,
            get tags() { owner.assertActive(); return readSourceTagCatalog(session, 'tags'); },
            get tagMap() { owner.assertActive(); return readSourceTagCatalog(session, 'tagMap'); },
            get characters() { owner.assertActive(); return readSourceCatalog(session, selection, 'characters'); },
            get groups() { owner.assertActive(); return readSourceCatalog(session, selection, 'groups'); },
            async unshallowCharacter(characterId?: string | number) {
                owner.assertActive();
                if (typeof characterId === 'number' || typeof characterId === 'string') loadSourceCards(session, { characterId });
            },
            async unshallowGroupMembers(groupId?: string | number) {
                owner.assertActive();
                if (typeof groupId === 'number' || typeof groupId === 'string') loadSourceCards(session, { groupId });
            },
            async getOneCharacter(avatar: string) {
                owner.assertActive();
                loadSourceCards(session, { avatar });
            },
            async getCharacters() {
                owner.assertActive();
                const cards = readSourceCatalog(session, selection, 'characters');
                if (selection.characterId && !cards.some(card => card.avatar === selection.characterId + '.png')) {
                    throw new ApiError(409, 'conflict', 'The selected character is no longer available.');
                }
                readSourceCatalog(session, selection, 'groups');
            },
            ...owner.characterExtensions,
            get chatId() { return getCurrentChatId(); },
            get groupId() { owner.assertActive(); return selection.groupId; },
            get characterId() {
                owner.assertActive();
                const member = speaker();
                if (member) return member.index;
                if (!selection.characterId) return undefined;
                // Source this_chid indexes the same ordered catalog as Helper getCharacterIds().
                const index = listCharactersSync(session).findIndex(item => item.id === selection.characterId);
                return index < 0 ? undefined : index;
            },
            getCharacterCardFields: ({ chid }: { chid?: string | number | null } = {}) => this.withSourceMacroFrame(owner, session, selection, context => {
                if (chid == null) return context.fields();
                // Group frames use member-local indexes. Resolve explicit IDs in the account catalog without switching the speaker.
                const position = typeof chid === 'string' || typeof chid === 'number' ? Number(chid) : NaN;
                const card = Number.isSafeInteger(position) && position >= 0 && String(position) === String(chid)
                    ? listCharactersSync(session)[position] : undefined;
                let index = -1;
                if (card) {
                    index = context.frame.characters.findIndex((item: { avatar: string }) => item.avatar === card.avatar);
                    if (index < 0) {
                        const { data, name } = readCharacterSync(session, card.id);
                        index = context.frame.characters.push({ ...data, data, name, avatar: card.avatar }) - 1;
                    }
                }
                return context.run(() => upstreamMacroScript.getCharacterCardFields({ chid: index }));
            }),
            getCharacterSource(index?: number | string) {
                owner.assertActive();
                let id = speaker()?.avatar.slice(0, -4) ?? selection.characterId;
                if (index !== undefined) {
                    // Only canonical array indexes select cards, never filenames or inherited keys.
                    if (typeof index !== 'number' && typeof index !== 'string') return '';
                    const position = Number(index);
                    if (!Number.isSafeInteger(position) || position < 0 || String(position) !== String(index)) return '';
                    id = listCharactersSync(session)[position]?.id;
                }
                return id ? characterSource(readCharacterSync(session, id).data.extensions) : '';
            },
            getThumbnailUrl(type: string, file: string, refresh = false) {
                owner.assertActive();
                return `/thumbnail?type=${type}&file=${encodeURIComponent(file)}${refresh ? `&t=${Date.now()}` : ''}`;
            },
            uuidv4() { owner.assertActive(); return crypto.randomUUID(); },
            humanizedDateTime(timestamp?: number) { owner.assertActive(); return humanizedDateTime(timestamp); },
            timestampToMoment: (timestamp?: string | number | Date | null) => owner.timestampToMoment(timestamp, this.nativeContext.locale || 'en'),
            get name1() {
                owner.assertActive();
                const name = readSettings(directories).username;
                return typeof name === 'string' ? name : session.userName;
            },
            get name2() {
                owner.assertActive();
                return speaker()?.name ?? readSourceName2(session, selection, !!temporary());
            },
            get mainApi() {
                owner.assertActive();
                const api = readSettings(directories).main_api;
                return typeof api === 'string' && api.length <= 128 ? api : '';
            },
            extractMessageFromData(data: unknown, activeApi?: string | null) {
                owner.assertActive();
                if (typeof data === 'string') return data;
                return extractSourceMessage(data, activeApi ?? readSettings(directories).main_api);
            },
            get onlineStatus() {
                owner.assertActive();
                return readScriptProviderObservation(session, readSettings(directories))?.onlineStatus ?? 'no_connection';
            },
            getTokenizerModel: () => { owner.assertActive(); return getTokenizerModel(); },
            get extensionSettings() { return extensionSettings(); },
            getExtensionManifest: (name: unknown) => {
                owner.assertActive();
                return getSourceExtensionManifest(session, name);
            },
            get chatCompletionSettings() {
                owner.assertActive();
                return publicChatCompletionSettings(readSettings(directories).oai_settings);
            },
            get textCompletionSettings() {
                owner.assertActive();
                return publicTextCompletionSettings(readSettings(directories).textgenerationwebui_settings);
            },
            get powerUserSettings() {
                owner.assertActive();
                return publicPowerUserSettings(readSettings(directories).power_user);
            },
            get maxContext() {
                owner.assertActive();
                return sourceRawMaxContext(readSettings(directories));
            },
            getChatCompletionModel: (settings?: Record<string, unknown> | null) => {
                owner.assertActive();
                return sourceChatModel(settings ?? readSettings(directories).oai_settings);
            },
            tokenizers: SOURCE_TOKENIZERS,
            getTextTokens: (type: number, text: unknown) => {
                owner.assertActive();
                return sourceTextTokens(type, typeof text === 'string' ? text : '', () => getTokenizerModel() ?? '');
            },
            getTokenCount: (text: unknown, padding?: number) => {
                owner.assertActive();
                if (typeof text !== 'string' || !text.length) return 0;
                const settings = readSettings(directories);
                if (settings.main_api !== 'openai') return sourceTextTokenCount(text, padding, settings);
                return sourceTokenCount(text, padding, settings.power_user?.token_padding ?? 64, () => getTokenizerModel(settings) ?? '');
            },
            getTokenCountAsync: async (text: unknown, padding?: number) => {
                owner.assertActive();
                if (typeof text !== 'string' || !text.length) return 0;
                const controller = new AbortController();
                const release = owner.own(() => controller.abort('Token count owner stopped.'));
                try {
                    const count = await countSourceTokens({ directories, settings: readSettings(directories) }, { text, padding }, controller.signal);
                    owner.assertActive();
                    return count;
                } finally {
                    release();
                }
            },
            SlashCommandParser: Object.freeze(SlashCommandParser), SlashCommandClosure,
            get SlashCommandDebugController() { return sourceSlash().SourceDebugger; },
            SlashCommand, SlashCommandArgument, SlashCommandNamedArgument, SlashCommandEnumValue, SlashCommandAbortController, SlashCommandBreakController, SlashCommandScope,
            ARGUMENT_TYPE, PARSER_FLAG,
            registerSlashCommand: registerSourceCommandLegacy,
            executeSlashCommandsWithOptions: (command: unknown, options?: unknown) => sourceSlash().executeSource(command, options),
            executeSlashCommands,
            substituteParams,
            substituteParamsExtended: (content: unknown, dynamicMacros?: unknown, postProcessFn?: unknown) =>
                substituteParams(content, { dynamicMacros, postProcessFn }),
            get loader() { return sourceSlash().loaders!.loader; },
            showLoader: () => sourceSlash().loaders!.showLoader(),
            hideLoader: () => sourceSlash().loaders!.hideLoader(),
            stopGeneration: () => {
                owner.assertActive();
                if (!owner.sourceGeneration) throw Error('Start this native runtime from an authenticated API request before using source stopGeneration.');
                // Like the source main controller, stop is synchronous even when idle.
                void this.events.emit(event_types.GENERATION_STOPPED, [], undefined, owner)
                    .catch(error => { if (owner.isActive()) owner.report(error); });
                return true;
            },
            generate: (type?: unknown, options?: unknown, dryRun?: unknown) => {
                owner.assertActive();
                if (!owner.sourceGeneration) throw Error('Start this native runtime from an authenticated API request before using source Generate.');
                return owner.sourceGeneration.generate(type, options, dryRun);
            },
        });
    }
    createFunctionToolContext(owner: NativeExecutionOwner) {
        return this.functionTools.bind(owner, this.createExecutionHost(owner).host, () => {
            if (!(owner instanceof NativeScriptInstance) || !owner.slash) throw new ApiError(422, 'unsupported', 'Tool Slash command initialization requires a live native script Slash owner.');
            owner.slash.initToolSlashCommands();
        });
    }
    private createFunctionToolCommands(owner: NativeExecutionOwner) {
        let context: ReturnType<NativeHelperFunctionTools['bind']> | undefined;
        return {
            registerFunctionTool: (...args: Parameters<ReturnType<NativeHelperFunctionTools['bind']>['registerFunctionTool']>) => (context ??= this.createFunctionToolContext(owner)).registerFunctionTool(...args),
            unregisterFunctionTool: (name: unknown) => (context ??= this.createFunctionToolContext(owner)).unregisterFunctionTool(name),
            list: () => this.functionTools.list(owner),
            invoke: (name: unknown, parameters: unknown, signal?: AbortSignal) => this.functionTools.invoke(owner, name, parameters, signal),
            signal: () => this.functionTools.signal(),
        };
    }
    createHelperApi(instance: NativeScriptInstance): NativeHelperApi {
        const session = this.session!;
        const selection = this.selection;
        const { host, scope, variables, publicVariables, resources, persistScript } = this.createExecutionResources(instance, instance.item.script.id);
        Object.defineProperty(host, 'runtimeSelection', { value: selection });
        instance.chatDraft = createSourceChatDraft(host, () => instance.slash?.assertInvocation(), error => instance.report(error), this.ignoredMessages);
        instance.worldInfo = createSourceWorldInfo(host);
        instance.sourceVariables = createSourceVariables(host, () => this.groupHook(selection), () => instance.slash?.assertInvocation());
        const chatHost = { ...host, runtimeSelection: selection, assertActive: () => { host.assertActive(); instance.slash?.assertInvocation(); } };
        instance.messageFormatting = createSourceMessageFormatting(chatHost);
        host.openSlashCheckpoint = (target, verifySource, createBranch) => this.openSlashCheckpoint(instance, host, target, verifySource, createBranch);
        host.reloadCurrentChat = options => this.reloadCurrentChat(instance, host, options);
        host.newChat = (deleteCurrent, signal) => this.transitionSourceChat(instance, host, deleteCurrent ? 'replace' : 'new', signal);
        host.deleteCurrentChat = signal => this.transitionSourceChat(instance, host, 'delete', signal);
        host.renameChat = (name, signal) => this.renameSourceChat(instance, host, name, signal);
        host.renameCharacter = (name, chats, signal) => this.renameSourceCharacter(instance, host, name, chats, signal);
        host.closeChat = signal => this.closeSourceChat(instance, host, signal);
        host.openTemporaryChat = signal => this.closeSourceChat(instance, host, signal, true);
        instance.reloadCurrentChat = () => instance.slash!.withExecutionSignal(signal => host.reloadCurrentChat!({ signal }));
        instance.renameChat = (oldFileName, newName) => {
            if (typeof oldFileName !== 'string' || !oldFileName || typeof newName !== 'string') throw new ApiError(400, 'validation', 'Chat rename requires an old filename and a new name.');
            return instance.slash!.withExecutionSignal(signal => this.renameSourceChat(instance, host, newName, signal, oldFileName));
        };
        instance.openCharacterChat = target => this.openSourceChat(instance, host, target);
        host.prepareCharacterSelection = signal => {
            if (instance.item.scope === 'character') throw new ApiError(409, 'conflict', 'Select a new card from a global or preset script, not the retiring character.');
            const source = host.selection();
            const check = () => {
                signal.throwIfAborted();
                host.assertActive();
                if (source.characterId !== selection.characterId || source.groupId !== selection.groupId || source.chatId !== selection.chatId) {
                    throw new ApiError(409, 'conflict', 'Selection changed while publishing a new character.');
                }
                this.assertNavigationIdle(instance, host);
            };
            check();
            return { check, open: async (avatar, revision) => {
                check();
                // Duplication listeners can edit or remove the copy. Never fall
                // back to name lookup or activate a replacement script scope.
                const index = sourceCharacterAvatars(session).indexOf(avatar);
                if (index < 0 || readCharacterSync(session, avatar.slice(0, -4)).revision !== revision) {
                    throw new ApiError(409, 'conflict', 'Published character changed before selection. Inspect the saved card before continuing.');
                }
                await this.selectSourceCharacter(instance, host, index, signal, true);
            } };
        };
        const openAvatar = async (avatar: string, index: number, signal: AbortSignal) => {
            if (index < 0) throw new ApiError(409, 'conflict', 'The selected character disappeared before navigation.');
            const characterId = avatar.slice(0, -4);
            // Both /go and /random explicitly reload an already open character.
            if (selection.characterId === characterId && !selection.groupId && selection.chatId) {
                await this.reloadCurrentChat(instance, host, { signal });
            } else {
                await this.selectSourceCharacter(instance, host, index, signal, true);
            }
            host.assertActive();
            signal.throwIfAborted();
            return readCharacterSync(session, characterId).name;
        };
        host.randomChat = async (tag, signal) => {
            host.assertActive();
            const avatars = sourceCharacterAvatars(session);
            const candidates = randomChatCandidates(session, avatars, tag);
            if (!candidates.length) return '';
            const avatar = candidates[crypto.randomInt(candidates.length)];
            return openAvatar(avatar, avatars.indexOf(avatar), signal);
        };
        host.goToChat = async (name, signal) => {
            if (!name) return '';
            const source = host.selection();
            const card = await findNativeSlashCharacter(host, name);
            signal.throwIfAborted();
            host.assertActive();
            if (source.characterId !== selection.characterId || source.groupId !== selection.groupId || source.chatId !== selection.chatId) {
                throw new ApiError(409, 'conflict', 'Selection changed while resolving the chat name.');
            }
            if (card) return openAvatar(card.avatar, sourceCharacterAvatars(session).indexOf(card.avatar), signal);
            const group = readSourceCatalog(session, selection, 'groups').find(entry => entry.name.localeCompare(name, undefined, { sensitivity: 'base' }) === 0);
            if (!group) return '';
            await this.selectSourceGroup(instance, host, group.id, signal);
            return group.name;
        };
        instance.selectCharacterById = id => instance.slash!.withExecutionSignal(signal => this.selectSourceCharacter(instance, host, id, signal));
        instance.openGroupChat = (id, target) => this.openSourceChat(instance, host, target, { id });
        const display = createNativeDisplayApi(host);
        instance.own(display.dispose);
        host.refreshChatView = display.refreshChatView;
        instance.setSendControls = enabled => {
            instance.slash!.assertInvocation();
            const status = display.api.nativeDisplay.getSurface();
            if (!status.connected) throw new ApiError(409, 'conflict', 'Send controls require a connected native display surface.');
            void instance.slash!.withExecutionSignal(signal => display.setSendControls(status.handle, enabled, signal))
                .catch(error => { if (instance.isActive()) instance.report(error); });
        };
        const withDisplay = <T>(operation: (scoped: typeof host, view: typeof display) => Promise<T>) => instance.slash!.withExecutionSignal(async signal => {
            if (!signal) return operation(host, display);
            // Disposing this command must not revoke the script's shared display or a sibling dialog.
            const scoped = { ...host, runtimeSelection: selection, assertActive: () => { host.assertActive(); signal.throwIfAborted(); } };
            const view = createNativeDisplayApi(scoped);
            scoped.refreshChatView = view.refreshChatView;
            scoped.reloadCurrentChat = options => host.reloadCurrentChat!({ ...options, signal });
            const release = instance.own(view.dispose);
            signal.addEventListener('abort', view.dispose, { once: true });
            try { return await operation(scoped, view); }
            finally {
                signal.removeEventListener('abort', view.dispose);
                release();
                view.dispose();
            }
        });
        instance.swipe = instance.chatDraft.bindSwipe(withDisplay, display.swipesHidden, (mode, hideCounters) => {
            instance.slash!.assertInvocation();
            const status = display.api.nativeDisplay.getSurface();
            if (!status.connected) throw new ApiError(409, 'conflict', 'Swipe controls require a connected native display surface.');
            void instance.slash!.withExecutionSignal(signal => display.setSwipeControls(status.handle, mode, hideCounters, signal))
                .catch(error => { if (instance.isActive()) instance.report(error); });
        });
        instance.sendSystemMessage = (type, text, extra) => {
            if (typeof type !== 'string') throw new TypeError('A system message type is required.');
            if (type === 'slash_commands' || type === 'macros' || (!text && (type === 'help' || type === 'formatting' || type === 'hotkeys'))) {
                text = instance.slash!.helpText(type);
            }
            sendNativeSystemMessage({ ...host, assertActive: () => { host.assertActive(); instance.slash?.assertInvocation(); } }, text, type, extra, raw => {
                // The source API is synchronous. Only the receipt belongs to the display task.
                void withDisplay(async (_, view) => {
                    await view.refreshChatView({ raw });
                }).catch(error => { if (instance.isActive()) instance.report(error); });
            });
        };
        instance.saveReply = (input, ...args) => withDisplay((scoped, view) => {
            const status = view.api.nativeDisplay.getSurface();
            const refreshChatView: NativeHelperHost['refreshChatView'] = status.connected ? expected => {
                if (!view.isCurrent(status.handle)) throw new ApiError(409, 'conflict', 'The reply was saved but its display changed. Inspect the chat before saving another reply.');
                return view.refreshChatView(expected, status.handle.surfaceId);
            } : undefined;
            return saveSourceReply({ ...scoped, refreshChatView }, () => readSourceName2(session, selection, !!this.temporaryChat), input, ...args);
        });
        instance.printMessages = () => withDisplay(async (scoped, view) => {
            const status = view.api.nativeDisplay.getSurface();
            if (!status.connected) throw new ApiError(409, 'conflict', 'printMessages requires a connected display.');
            if (scoped.readStagedChatMessages?.()) throw new ApiError(409, 'conflict', 'Cannot print unpublished group messages.');
            const session = scoped.session(), { kind, id, chatId } = status.selection;
            const snapshot = kind === 'group' ? readGroupConversation(session, id, chatId, false).snapshot : readCharacterChatSnapshot(session, id, chatId);
            const power = readSettings(session.directories).power_user ?? {};
            const count = power.chat_truncation ?? 100;
            if (!Number.isSafeInteger(count) || count < 0) throw new ApiError(422, 'validation', 'Invalid chat truncation setting.');
            const limit = Math.max(1, Math.min(count || Infinity, snapshot.messages.length));
            if (limit > 500) throw new ApiError(413, 'validation', 'The requested page exceeds the 500-row display limit.');
            const scroll = power.auto_scroll_chat_to_bottom === false ? 'none' : power.waifuMode ? 'start' : 'end';
            const revision = await view.present(status.handle, 'refresh', { print: { limit, scroll } });
            if (revision !== snapshot.revision) throw new ApiError(409, 'conflict', 'The transcript changed while printing messages.');
        });
        instance.scrollChatToBottom = ({ waitForFrame = false } = {}) => withDisplay(async (scoped, view) => {
            const power = readSettings(scoped.session().directories).power_user ?? {};
            if (power.auto_scroll_chat_to_bottom === false) return;
            const status = view.api.nativeDisplay.getSurface();
            if (!status.connected) throw new ApiError(409, 'conflict', 'scrollChatToBottom requires a connected display.');
            const last = status.view.nodes.at(-1);
            if (last) await view.present(status.handle, 'revealMessage', { messageId: last.messageId,
                scroll: { align: power.waifuMode ? 'start' : 'end', waitForFrame: Boolean(waitForFrame) } });
        });
        let renderTimer: ReturnType<typeof setTimeout> | undefined;
        let renderEpoch = 0;
        instance.cancelCharacterRender = () => {
            ++renderEpoch;
            clearTimeout(renderTimer);
            renderTimer = undefined;
        };
        instance.own(instance.cancelCharacterRender);
        host.prepareCharacterRender = (characterId, mode) => {
            const { chatId, presetName } = selection;
            const captured = renderEpoch;
            return async revision => {
                if (captured !== renderEpoch) return;
                if (selection.characterId !== characterId) {
                    // Source renderCharacterDebounced is shared across cards, unlike immediate renders.
                    if (mode === 'debounced' && renderTimer) instance.cancelCharacterRender();
                    return;
                }
                instance.cancelCharacterRender();
                if (mode === 'none' || !chatId || selection.groupId || selection.chatId !== chatId) return;
                const epoch = renderEpoch;
                const failure = () => new ApiError(409, 'unknown', 'The card was saved but its greeting refresh was not confirmed. Inspect the card and transcript before continuing. Do not replay the edit.');
                try {
                    const snapshot = () => readTranscriptSnapshot(session.directories.chats, resolveChatPath(session, characterId, chatId), true);
                    const initial = snapshot();
                    const first = initial.messages[0];
                    if (initial.chatMetadata.tainted || initial.messages.length > 1 || first?.is_user || first?.is_system) return;
                    const expected = initial.revision;
                    const render = () => withDisplay(async (scoped, view) => {
                        const assertActive = () => {
                            scoped.assertActive();
                            if (epoch !== renderEpoch || selection.characterId !== characterId || selection.chatId !== chatId
                                || selection.presetName !== presetName || this.reloadingChat || scoped.generationOwner?.()) throw failure();
                        };
                        assertActive();
                        await scoped.flushSettings?.();
                        assertActive();
                        if (readCharacterSync(session, characterId).revision !== revision
                            || snapshot().revision !== expected) throw failure();
                        await refreshCharacterGreeting(session, { characterId, chatId }, {
                            assertActive,
                            emit: async (event, args) => {
                                // Received listeners may publish edits. Redraw those bytes, never the pre-listener greeting.
                                if (event === event_types.CHARACTER_MESSAGE_RENDERED) {
                                    const { revision } = snapshot();
                                    const receipt = await view.refreshChatView({ revision });
                                    assertActive();
                                    if (receipt && snapshot().revision !== receipt.revision) throw failure();
                                    receipt?.assertCurrent();
                                }
                                await scoped.emit(event, args, undefined, assertActive);
                            },
                        });
                    });
                    if (mode === 'immediate') await render();
                    else renderTimer = setTimeout(() => {
                        renderTimer = undefined;
                        void render().catch(() => { if (epoch === renderEpoch) instance.report(failure()); });
                    }, 1000);
                } catch { throw failure(); }
            };
        };
        instance.getPresetManager = createSourcePresetManager(host, operation => withDisplay((scoped, view) => operation(scoped, view.api.nativeDisplay)));
        const remove = createSourceMessageDeletion(host, display);
        const deleting = (operation: (api: typeof remove) => Promise<void>) => withDisplay((scoped, view) => operation(view === display ? remove : createSourceMessageDeletion(scoped, view)));
        instance.messageDeletion = {
            deleteMessage: (...args) => deleting(api => api.deleteMessage(...args)),
            deleteLastMessage: () => deleting(api => api.deleteLastMessage()),
        };
        const audio = createNativeAudioApi(host, {
            globalData: () => scope('global').data,
            saveGlobal: async data => {
                const record = scope('global');
                record.data = data;
                await this.persist(instance, record);
            },
        });
        const preparePrompt = (prompt: Partial<Prompt>, original?: unknown) => {
            instance.assertActive();
            const prepared = new Prompt(prompt);
            instance.assertActive();
            const content = prompt.content;
            instance.assertActive();
            prepared.content = content ? this.substituteMacros(instance, session, selection, content, typeof original === 'string' ? { original } : undefined, true) : '';
            instance.assertActive();
            return prepared;
        };
        const promptManagerQueries = (groupOnly = false) => {
            if (groupOnly) {
                const manager = new SourcePromptManager({ prompts: [], prompt_order: [] }, undefined);
                if (selection.groupId) Object.assign(manager.activeCharacter, { group: getGroupSync(session, selection.groupId).group });
                return manager;
            }
            const settings = readSettings(session.directories);
            const { prompts, order } = promptManagerConfiguration(settings);
            return new SourcePromptManager({ prompts, prompt_order: [{ character_id: 100001, order }, ...(settings.oai_settings?.prompt_order ?? []).filter((item: any) => String(item.character_id) !== '100001')] }, undefined);
        };
        // Debouncing replaces only this script's pending call, not work already waiting for generation.
        const trailing = () => {
            let timer: NodeJS.Timeout | undefined;
            const cancel = () => { clearTimeout(timer); timer = undefined; };
            instance.own(cancel);
            return { cancel, get pending() { return !!timer; }, schedule(callback: () => void) {
                cancel();
                timer = setTimeout(() => {
                    timer = undefined;
                    try { callback(); } catch (error) { instance.report(error); }
                }, 1000).unref();
            } };
        };
        const promptDebounce = trailing(), editorDebounce = trailing();
        let builtinMessageQueue = Promise.resolve();
        const promptTimers = new Set<NodeJS.Timeout>();
        instance.own(() => {
            for (const timer of promptTimers) clearTimeout(timer);
            promptTimers.clear();
        });
        const builtin = createNativeBuiltinApi(host, {
            flushSettings: () => host.flushSettings!(),
            promptManagerSnapshot: () => readPromptManager(session),
            promptMessages: () => this.events.promptMessages,
            addOneMessage: (source, message, showSwipes, assertOwner) => {
                instance.slash?.assertInvocation();
                if (host.readStagedChatMessages?.()) throw new ApiError(409, 'conflict', 'Cannot display unpublished group messages.');
                const status = display.api.nativeDisplay.getSurface();
                if (!status.connected) throw new ApiError(409, 'conflict', 'Native builtin addOneMessage requires a connected native display surface.');
                if (message.forceId === undefined && message.insertBefore === undefined && message.insertAfter === undefined) {
                    const index = instance.chatDraft.displayIndex(source, status.view.revision);
                    if (index !== undefined) message.forceId = index;
                }
                assertOwner();
                const pending = builtinMessageQueue.then(() => withDisplay(async (_, view) => {
                    await view.api.nativeDisplay.addOneMessage(status.handle, message);
                    assertOwner();
                    if (showSwipes) await display.setSwipeControls(status.handle, 'refresh', false);
                    assertOwner();
                }));
                builtinMessageQueue = pending.then(() => undefined, () => undefined);
                void pending.catch(error => { if (instance.isActive()) instance.report(error); });
            },
            reloadEditor: (file, loadIfNotSelected, debounced, assertOwner) => {
                instance.slash?.assertInvocation();
                if (debounced) editorDebounce.cancel();
                const status = display.api.nativeDisplay.getSurface();
                if (!status.connected) throw new ApiError(409, 'conflict', 'Native builtin reloadEditor requires a connected native display surface.');
                const { handle, selection: target } = status;
                const reload = () => {
                    assertOwner();
                    instance.slash?.assertInvocation();
                    if (!isNativeDisplaySurfaceCurrent(session, target, handle)) throw new Error('World Info display changed before reloading.');
                    void withDisplay(async (_, view) => {
                        await view.api.nativeDisplay.reloadWorldInfoEditor(handle, { file, loadIfNotSelected });
                        assertOwner();
                    }).catch(error => { if (instance.isActive()) instance.report(error); });
                };
                if (debounced) editorDebounce.schedule(reload);
                else reload();
            },
            renderPromptManager: (preview, debounced, assertOwner) => {
                instance.slash?.assertInvocation();
                if (debounced) promptDebounce.cancel();
                if (readSettings(session.directories).main_api !== 'openai') return;
                const status = display.api.nativeDisplay.getSurface();
                if (!status.connected) throw new ApiError(409, 'conflict', 'Native builtin renderPromptManager requires a connected native display surface.');
                const { handle, selection: target } = status;
                const deadline = Date.now() + 1024 * 1024 + (debounced ? 1000 : 0);
                let waited = false;
                const schedule = (delay: number) => {
                    if (promptTimers.size + Number(promptDebounce.pending) >= 16) throw new Error('Too many pending Prompt Manager renders.');
                    const timer = setTimeout(() => {
                        promptTimers.delete(timer);
                        try { render(); } catch (error) { instance.report(error); }
                    }, delay);
                    promptTimers.add(timer);
                    timer.unref();
                };
                const render = () => {
                    assertOwner();
                    instance.slash?.assertInvocation();
                    if (!isNativeDisplaySurfaceCurrent(session, target, handle)) throw new Error('Prompt Manager display changed before rendering.');
                    if (hasActiveChatGeneration(session.handle, target.id, target.chatId, target.kind)) {
                        if (Date.now() >= deadline) throw new Error('Prompt Manager timed out waiting for generation.');
                        waited = true;
                        schedule(100);
                        return;
                    }
                    if ((debounced || waited) && readSettings(session.directories).main_api !== 'openai') return;
                    void withDisplay(async (_, view) => {
                        const api = view.api.nativeDisplay;
                        if (preview) await api.previewPromptManager(handle);
                        else await api.renderPromptManager(handle);
                        assertOwner();
                    }).catch(error => { if (instance.isActive()) instance.report(error); });
                };
                if (debounced && promptTimers.size >= 16) throw new Error('Too many pending Prompt Manager renders.');
                if (debounced) promptDebounce.schedule(render);
                else render();
            },
            preparePrompt,
            promptManagerQueries,
            promptCollection: generationType => {
                const manager = promptManagerQueries();
                // Reuse source ordering, triggers, disabled-main replacement and
                // collection classes without the worker's ambient macro frame.
                manager.preparePrompt = preparePrompt;
                return manager.getPromptCollection(generationType);
            },
            copyText: async text => {
                const status = display.api.nativeDisplay.getSurface();
                if (!status.connected) throw new ApiError(409, 'conflict', 'Native builtin copyText requires a connected native display surface.');
                await display.api.nativeDisplay.copyText(status.handle, text);
            },
            reloadChat: async (render, assertOwner) => {
                const status = display.api.nativeDisplay.getSurface();
                if (!status.connected) throw new ApiError(409, 'conflict', 'Native builtin reloadChatWithoutEvents requires a connected native display surface.');
                const handle = await display.api.nativeDisplay.refresh(status.handle);
                if (!render) return;
                const assertCurrent = () => {
                    assertOwner();
                    // The transport forbids changing a view within one epoch.
                    if (!display.isCurrent(handle)) throw new ApiError(409, 'conflict', 'The confirmed native rendered-reload view changed. Events will not be replayed.');
                };
                assertCurrent();
                const committed = display.api.nativeDisplay.getSurface();
                if (!committed.connected) throw new ApiError(409, 'conflict', 'The confirmed native rendered-reload view disconnected.');
                for (const node of committed.view.nodes) {
                    // Source invokeMessageRenders tests attr('is_user') truthiness:
                    // both "true" and "false" classify normalized DOM rows as user.
                    // It also passes mesid as a string, not a transcript row index.
                    await this.events.emit(event_types.USER_MESSAGE_RENDERED, [String(node.messageId)], assertCurrent);
                    assertCurrent();
                }
            },
        });
        host.renderPresetManager = debounced => {
            // Preset persistence also runs in headless script realms without a
            // mounted client. A missing display is a no-op for this implicit
            // source refresh; explicit builtin render calls retain their
            // connected-display error contract.
            if (!display.api.nativeDisplay.getSurface().connected) return;
            if (debounced) builtin.renderPromptManagerDebounced(false);
            else builtin.renderPromptManager(false);
        };
        host.reloadWorldInfoEditor = (file, loadIfNotSelected, debounced) => {
            if (!display.api.nativeDisplay.getSurface().connected) return;
            if (debounced) builtin.reloadEditorDebounced(file, loadIfNotSelected);
            else builtin.reloadEditor(file, loadIfNotSelected);
        };
        const avatars = createNativeAvatarApi(host);
        const files = createNativeFileApi(host);
        const on = (event: string, callback: ScriptCallback) => this.events.on(instance, event, callback);
        const once = (event: string, callback: ScriptCallback) => this.events.on(instance, event, callback, 'once');
        const last = (event: string, callback: ScriptCallback) => this.events.on(instance, event, callback, 'last');
        const emit = async (event: string, ...args: unknown[]) => { instance.assertActive(); await this.events.emit(event, args, undefined, instance); };
        const emitAndWait = (event: string, ...args: unknown[]) => { instance.assertActive(); this.events.emitAndWait(event, args, instance); };
        const buttonEvent = (name: string) => `${instance.item.script.id}_${getStringHash(name)}`;
        const currentScript = () => {
            instance.assertActive();
            return this.scriptTarget(instance.item.script.id)?.script;
        };
        const getButtons = () => structuredClone(currentScript()?.button.buttons ?? []);
        const replaceButtons = (first: unknown, second?: unknown) => {
            const script = currentScript();
            if (!script) return;
            const next = buttons(typeof first === 'string' ? second : first);
            if (_.isEqual(script.button.buttons, next)) return;
            script.button.buttons = next;
            instance.state.buttons = script.button.enabled ? structuredClone(script.button.buttons) : [];
            persistScript();
        };
        const updateButtons = (updater: (value: HelperButton[]) => unknown) => {
            const result = updater(getButtons());
            if (result !== null && (typeof result === 'object' || typeof result === 'function') && typeof (result as PromiseLike<unknown>).then === 'function') return Promise.resolve(result).then(value => { replaceButtons(value); return value; });
            replaceButtons(result); return result;
        };
        const initializeGlobal = (path: string, value: unknown) => {
            instance.validateGlobal(path);
            _.set(this.globals, path, value);
            void this.events.emit(`global_${path}_initialized`, []);
        };
        const waitGlobal = (path: string, bound: boolean): Promise<void> => {
            instance.validateGlobal(path);
            const waitingSelection = bound && path === 'Mvu' ? { ...selection } : undefined;
            const assertWaitingSelection = () => {
                instance.assertActive();
                if (waitingSelection && (selection.presetName !== waitingSelection.presetName || selection.characterId !== waitingSelection.characterId || selection.groupId !== waitingSelection.groupId || selection.chatId !== waitingSelection.chatId)) throw Error('Native chat selection changed while waiting for Mvu data.');
            };
            const initialized = async () => {
                assertWaitingSelection();
                if (!bound) return;
                instance.bindGlobal(path, () => _.get(this.globals, path));
                if (!waitingSelection) return;
                const hasData = (message: Record<string, unknown> | undefined) => _.has(_.get(message?.variables, [String(message?.swipe_id ?? 0)]), 'stat_data');
                let previousStat: fs.BigIntStats | undefined;
                await instance.waitForMvu(() => {
                    assertWaitingSelection();
                    if (!(waitingSelection.groupId ?? waitingSelection.characterId) || !waitingSelection.chatId) return false;
                    const chatPath = waitingSelection.groupId ? join(session.directories.groupChats, `${waitingSelection.chatId}.jsonl`) : resolveChatPath(session, waitingSelection.characterId!, waitingSelection.chatId);
                    const stat = fs.lstatSync(chatPath, { bigint: true, throwIfNoEntry: false });
                    if (!stat) return false;
                    if (stat.isSymbolicLink() || !stat.isFile()) throw new ApiError(422, 'storage', 'Chat path is not a regular file.');
                    if (previousStat && stat.dev === previousStat.dev && stat.ino === previousStat.ino && stat.size === previousStat.size && stat.mtimeNs === previousStat.mtimeNs && stat.ctimeNs === previousStat.ctimeNs) return false;
                    const messages = waitingSelection.groupId ? readHelperMacroConversation(session, waitingSelection).chat.slice(1) : readCharacterChatSnapshot(session, waitingSelection.characterId!, waitingSelection.chatId).messages;
                    previousStat = stat;
                    if (hasData(messages[0])) return true;
                    for (let index = Math.max(0, messages.length - 10); index < messages.length; index++) if (hasData(messages[index])) return true;
                    return false;
                });
                assertWaitingSelection();
            };
            if (_.has(this.globals, path)) return initialized();
            return new Promise((resolve, reject) => {
                let release = () => {};
                const listener = once(`global_${path}_initialized`, () => {
                    release();
                    void initialized().then(resolve, reject);
                });
                release = instance.own(() => { listener.stop(); reject(Error('Script stopped before global initialization.')); });
            });
        };
        const waitGlobalInitialized = (path: string) => waitGlobal(path, false);
        const waitGlobalInitializedBound = (path: string) => waitGlobal(path, true);
        const registerMacroLike = (regex: RegExp, replace: MacroReplacement) => this.events.registerMacro(instance, regex, replace);
        instance.characterExtensions = createCharacterExtensionWrites(host);
        const { writeExtensionField } = instance.characterExtensions;
        const scriptTreeScope = (input: unknown): RuntimeScope => {
            const requested = object(input, 'Script tree options').type;
            if (requested !== 'global' && requested !== 'preset' && requested !== 'character') throw Error('Choose global, preset or character script trees.');
            return requested;
        };
        const getScriptTrees = (input: unknown) => { instance.assertActive(); const requested = scriptTreeScope(input); return structuredClone(scriptTrees(scope(requested).data, requested)); };
        const commitScriptTrees = (trees: unknown, requested: RuntimeScope, record: ScopeRecord, expectedTrees?: string) => {
            instance.assertActive();
            const color = readSettings(session.directories).power_user?.quote_text_color;
            const next = structuredClone(parseNativeScriptTrees(trees, typeof color === 'string' ? color : ''));
            instance.assertActive();
            if (scope(requested) !== record) throw Error('Script scope changed before the tree update could be applied. Reload before saving.');
            if (expectedTrees !== undefined && JSON.stringify(scriptTrees(record.data, requested)) !== expectedTrees) throw Error('Script trees changed while the updater was pending. Reload before saving.');
            if (record.failure) throw record.failure;
            const data = { ...record.data };
            setScriptTrees(data, requested, next);
            validateHelperData(requested, data);
            const proposed = new Map(this.scopeRecords);
            proposed.set(requested, { ...record, data });
            const candidates = this.treeCandidates(proposed);
            record.data = data;
            // Retained realms must resolve script data and buttons from the new tree immediately.
            for (const item of candidates) {
                const owner = this.instances.get(item.key);
                if (!owner || owner.item.script.content !== item.script.content) continue;
                owner.item.script = item.script;
                owner.state.buttons = item.script.button.enabled ? structuredClone(item.script.button.buttons) : [];
            }
            void this.persist(instance, record).catch(() => undefined);
            const executionId = this.executionId!;
            void this.serialize(() => this.refreshScriptTrees(executionId)).catch(error => instance.report(error));
        };
        const replaceScriptTrees = (trees: unknown, input: unknown) => {
            instance.assertActive(); const requested = scriptTreeScope(input);
            commitScriptTrees(trees, requested, scope(requested));
        };
        const updateScriptTreesWith = (updater: (trees: unknown[]) => unknown, input: unknown) => {
            instance.assertActive(); const requested = scriptTreeScope(input); const record = scope(requested);
            const trees = structuredClone(scriptTrees(record.data, requested)); const expectedTrees = JSON.stringify(trees);
            const apply = (result: unknown) => {
                commitScriptTrees(result, requested, record, expectedTrees);
                return getScriptTrees(input);
            };
            const result = updater(trees);
            return result !== null && (typeof result === 'object' || typeof result === 'function') && typeof (result as PromiseLike<unknown>).then === 'function'
                ? Promise.resolve(result).then(apply) : apply(result);
        };
        const allVariables = () => {
            const result: Record<string, unknown> = { ...variables.get({ type: 'global' }) };
            if (selection.characterId) Object.assign(result, variables.get({ type: 'character' }));
            Object.assign(result, variables.get({ type: 'script' }));
            if (selection.chatId || this.temporaryChat) Object.assign(result, variables.get({ type: 'chat' }));
            return result;
        };
        const errorCatched = (bound: boolean) => (callback: ScriptCallback) => {
            const onError = (error: unknown): never => {
                const { name, message } = scriptErrorDetails(error, instance.key);
                if (instance.isActive()) {
                    this.diagnostic(instance.key, message);
                    if (bound) instance.writeLog(instance.iframeName, 'error', message);
                    // Neither a missing display nor an unconfirmed toast changes what the caller catches.
                    void withDisplay(async (_, view) => {
                        const screen = view.api.nativeDisplay;
                        const surface = screen.getSurface();
                        if (!surface.connected) return;
                        const title = bound ? `[${instance.iframeName}] ${name}` : name;
                        await screen.showToast(surface.handle, message, 'text', title.slice(0, 8192), 'error');
                    }).catch(() => {
                        if (instance.isActive()) this.diagnostic(instance.key, 'Script error notification was not confirmed.');
                    });
                }
                throw error;
            };
            return (...args: unknown[]) => {
                try {
                    const result = callback(...args);
                    if (result !== null && (typeof result === 'object' || typeof result === 'function') && typeof (result as PromiseLike<unknown>).then === 'function') {
                        return (result as PromiseLike<unknown>).then(undefined, onError);
                    }
                    return result;
                } catch (error) { return onError(error); }
            };
        };
        const bind: Record<string, unknown> = {
            _eventOn: on, _eventOnce: once, _eventOnButton: (name: string, callback: ScriptCallback) => { on(buttonEvent(name), callback); }, _eventMakeLast: last,
            _eventMakeFirst: (event: string, callback: ScriptCallback) => this.events.on(instance, event, callback, 'first'), _eventEmit: emit, _eventEmitAndWait: emitAndWait,
            _eventRemoveListener: (event: string, callback: ScriptCallback) => this.events.remove(instance, event, callback), _eventClearEvent: (event: string) => this.events.remove(instance, event),
            _eventClearListener: (callback: ScriptCallback) => this.events.remove(instance, undefined, callback), _eventClearAll: () => this.events.remove(instance),
            _getScriptName: () => currentScript()?.name ?? '', _getScriptInfo: () => currentScript()?.info ?? '', _getScriptId: () => instance.item.script.id,
            _replaceScriptInfo: (info: string) => { const script = currentScript(); if (!script) return; script.info = String(info); persistScript(); },
            _getButtonEvent: buttonEvent, _getScriptButtons: getButtons, _replaceScriptButtons: replaceButtons, _updateScriptButtonsWith: updateButtons,
            _appendInexistentScriptButtons: (first: unknown, second?: unknown) => updateButtons(current => [...current, ...buttons(typeof first === 'string' ? second : first).filter(button => !current.some(item => item.name === button.name))]),
            _getVariables: variables.get, _getAllVariables: allVariables, _replaceVariables: variables.replace, _updateVariablesWith: variables.update, _insertOrAssignVariables: variables.insertOrAssign, _insertVariables: variables.insert, _deleteVariable: variables.remove,
            _initializeGlobal: initializeGlobal, _waitGlobalInitialized: waitGlobalInitializedBound, _registerMacroLike: registerMacroLike,
            _getIframeName: () => instance.iframeName, _getCurrentMessageId: () => getMessageId(instance.iframeName),
            _reloadIframe: () => { void this.restartScript(session, instance.item.key).catch(error => instance.report(error)); }, _errorCatched: errorCatched(true),
        };
        const chat = createNativeChatApi(chatHost, text => this.substituteMacros(instance, session, selection, text),
            withDisplay);
        const getTavernHelperVersion = () => NATIVE_VERSION;
        const helper: NativeHelperApi = {
            ...resources, ...audio, ...display.api, ...avatars, ...files, ...createNativeExtensionApi(host), builtin, ...chat, _bind: bind, _th_impl: { _init: (iframeName: unknown) => instance.initLog(iframeName), _log: (iframeName: unknown, level: unknown, ...args: unknown[]) => instance.writeLog(iframeName, level, ...args), _clearLog: (iframeName: unknown) => instance.clearLog(iframeName), writeExtensionField },
            eventSource: this.events.source(instance, emit, emitAndWait), tavern_events: event_types, iframe_events: IFRAME_EVENTS,
            getVariables: publicVariables.get, replaceVariables: publicVariables.replace, updateVariablesWith: publicVariables.update, insertOrAssignVariables: publicVariables.insertOrAssign, insertVariables: publicVariables.insert, deleteVariable: publicVariables.remove,
            initializeGlobal, waitGlobalInitialized, registerMacroLike, unregisterMacroLike: (regex: RegExp) => this.events.unregisterMacro(instance, regex),
            getScriptTrees, replaceScriptTrees, updateScriptTreesWith,
            getAllEnabledScriptButtons: () => {
                instance.assertActive();
                const result: Record<string, { button_id: string; button_name: string }[]> = {};
                for (const script of this.enabledDefinitions()) {
                    if (!script.button.enabled) continue;
                    const visible = script.button.buttons.filter(button => button.visible);
                    if (visible.length) Object.defineProperty(result, script.id, { enumerable: true, configurable: true, writable: true, value: visible.map(button => ({ button_id: `${script.id}_${getStringHash(button.name)}`, button_name: button.name })) });
                }
                return result;
            },
            registerVariableSchema: (schema: z.ZodType, input: unknown) => {
                instance.assertActive();
                const type = object(input, 'Variable schema options').type;
                if (typeof type !== 'string' || !VARIABLE_SCHEMA_SCOPES.includes(type)) throw Error('Invalid variable schema scope.');
                const statusSchema = z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' });
                instance.assertActive();
                const scope = type as VariableSchemaScope;
                this.variableSchemas.get(scope)?.release?.();
                const registration: VariableSchemaRegistration = { owner: instance, schema };
                registration.release = instance.own(() => {
                    if (this.variableSchemas.get(scope) === registration) this.variableSchemas.delete(scope);
                });
                this.variableSchemas.set(scope, registration);
                instance.state.schemas[type] = statusSchema;
            },
            getTavernHelperVersion, getFrontendVersion: getTavernHelperVersion, getTavernVersion: () => 'headless',
            errorCatched: errorCatched(false), substitudeMacros: (text: string) => this.substituteMacros(instance, session, selection, String(text)), getMessageId: (iframe_name: string) => getMessageId(iframe_name),
        };
        let sourceGeneration: NativeSourceGeneration | undefined;
        if (this.sourceRequest) {
            const generation = createNativeGenerationApi(host, this.sourceRequest, (text: string) => this.substituteMacros(instance, session, selection, text), {
                sourceFunctionTools: () => this.functionTools.snapshot(instance),
            });
            Object.assign(helper, generation.api);
            instance.own(generation.dispose);
            instance.generation = generation;
            sourceGeneration = createNativeSourceGeneration(host, this.sourceRequest, {
                worldInfoListeners: (_record, assertActive) => captureTavernHelperWorldInfoListeners(session, assertActive) ?? {},
                sourceFunctionTools: () => this.functionTools.snapshot(instance),
                processCommands: async (text, signal) => { await instance.slash!.trigger(text, signal); },
                onGenerationStopped: callback => this.events.onGenerationStopped(callback),
            });
            instance.own(sourceGeneration.dispose);
            instance.sourceGeneration = sourceGeneration;
        }
        else for (const name of ['generate', 'generateRaw', 'injectPrompts', 'uninjectPrompts', 'stopGenerationById', 'stopAllGeneration']) helper[name] = () => { throw Error('Start this native runtime from an authenticated API request before using generation operations.'); };
        const slash = new NativeHelperSlash(instance.logId, host, helper, text => this.substituteMacros(instance, session, selection, text), {
            functionTools: this.createFunctionToolCommands(instance), sourceGeneration,
            macroNames: () => this.events.macroNames(instance, readSettings(session.directories).power_user?.experimental_macro_engine !== false),
        });
        instance.slash = slash;
        instance.own(slash.dispose);
        helper.triggerSlash = helper.triggerSlashWithResult = (command: unknown) => slash.trigger(command);
        return helper;
    }
}
const runtimes = new Map<string, NativeTavernHelperRuntime>();
export function getTavernHelperRuntime(session: HeadlessSession) {
    let runtime = runtimes.get(session.directories.root);
    if (!runtime) { runtime = new NativeTavernHelperRuntime(); runtimes.set(session.directories.root, runtime); }
    return runtime;
}
export function acquireLegacyTavernHelperRuntime(session: HeadlessSession, close: () => void) { return getTavernHelperRuntime(session).claimLegacy(session, close); }
export function readTavernHelperRuntimeMode(session: HeadlessSession) { const mode = getMode(session); return { mode: mode.record.mode, revision: mode.revision }; }
export function executeTavernHelperFunctionTool(session: HeadlessSession, requestId: string, batchId: string, input: unknown) { return getTavernHelperRuntime(session).executeFunctionTool(session, requestId, batchId, input); }
function normalizeSelection(input: unknown): HelperSelection | undefined {
    if (input === undefined) return undefined;
    const body = object(input, 'Tavern Helper runtime selection');
    if (!['presetName', 'characterId', 'groupId', 'chatId'].some(key => Object.hasOwn(body, key))) return undefined;
    const selection: HelperSelection = {};
    if (body.presetName !== undefined && body.presetName !== '') selection.presetName = requireSafeId(body.presetName, 'presetName');
    if (body.characterId !== undefined && body.characterId !== '') selection.characterId = requireSafeId(body.characterId, 'characterId');
    if (body.groupId !== undefined && body.groupId !== '') selection.groupId = requireSafeId(body.groupId, 'groupId');
    if (body.chatId !== undefined && body.chatId !== '') selection.chatId = requireSafeId(body.chatId, 'chatId');
    if (selection.characterId && selection.groupId) throw new ApiError(400, 'validation', 'Select characterId or groupId, not both.');
    if (selection.groupId && !selection.chatId) throw new ApiError(400, 'validation', 'groupId requires chatId.');
    if (selection.chatId && !selection.characterId && !selection.groupId) throw new ApiError(400, 'validation', 'chatId requires characterId or groupId.');
    return selection;
}
export function readTavernHelperScriptLogs(session: HeadlessSession, scriptKey: unknown) { return getTavernHelperRuntime(session).readScriptLogs(session, scriptKey); }
export function clearTavernHelperScriptLogs(session: HeadlessSession, scriptKey: unknown, logId: unknown) { return getTavernHelperRuntime(session).clearScriptLogs(session, scriptKey, logId); }
export function readTavernHelperSlashCatalog(session: HeadlessSession, scriptKey: unknown) { return getTavernHelperRuntime(session).readSlashCatalog(session, scriptKey); }
export function executeTavernHelperSlash(session: HeadlessSession, scriptKey: unknown, input: unknown) { return getTavernHelperRuntime(session).executeSlash(session, scriptKey, input); }
export function readTavernHelperSlash(session: HeadlessSession, scriptKey: unknown, instanceId: unknown, commandId: unknown) { return getTavernHelperRuntime(session).readSlash(session, scriptKey, instanceId, commandId); }
export function cancelTavernHelperSlash(session: HeadlessSession, scriptKey: unknown, commandId: unknown, input: unknown) { return getTavernHelperRuntime(session).cancelSlash(session, scriptKey, commandId, input); }
export function controlTavernHelperSlashDebug(session: HeadlessSession, scriptKey: unknown, commandId: unknown, input: unknown) { return getTavernHelperRuntime(session).controlSlashDebug(session, scriptKey, commandId, input); }
export function setTavernHelperRuntimeMode(session: HeadlessSession, input: { mode: unknown; expectedRevision: unknown; presetName?: unknown; characterId?: unknown; groupId?: unknown; chatId?: unknown; nativeContext?: unknown }, request?: Request) { return getTavernHelperRuntime(session).setMode(session, input.mode, input.expectedRevision, normalizeSelection(input), request, input.nativeContext); }
export function startTavernHelperRuntime(session: HeadlessSession, input?: unknown, request?: Request) { return getTavernHelperRuntime(session).start(session, normalizeSelection(input), request, input == null ? undefined : object(input, 'Tavern Helper runtime input').nativeContext); }
export function restartTavernHelperScript(session: HeadlessSession, scriptKey: unknown) { return getTavernHelperRuntime(session).restartScript(session, scriptKey); }
export function emitTavernHelperScriptButton(session: HeadlessSession, scriptKey: unknown, buttonName: unknown, input: unknown) { return getTavernHelperRuntime(session).emitButton(session, scriptKey, buttonName, input); }
export async function stopTavernHelperRuntime(session: HeadlessSession, expectedExecutionId?: unknown) { const runtime = getTavernHelperRuntime(session); await runtime.stop(expectedExecutionId); return runtime.getStatus(session); }
export function emitTavernHelperRuntimeEvent(session: HeadlessSession, event: unknown, args: unknown[] = [], binding?: unknown) { const runtime = getTavernHelperRuntime(session); return binding === undefined ? runtime.emit(event, args) : runtime.emitBound(session, event, args, binding); }
export function tavernHelperRuntimeApi(session: HeadlessSession) { return getTavernHelperRuntime(session).getStatus(session); }
export function validateTavernHelperVariables(session: HeadlessSession, input: unknown) { return getTavernHelperRuntime(session).validateVariables(session, input); }
export function saveTavernHelperAudioSettings(session: HeadlessSession, input: unknown) { return getTavernHelperRuntime(session).saveAudioSettings(session, input); }
export function readTavernHelperQuickReplyAutomation(session: HeadlessSession, includePlan = true) { return getTavernHelperRuntime(session).readQuickReplyAutomation(session, includePlan); }
export function readTavernHelperQuickReplyButtons(session: HeadlessSession, selection: HelperSelection) { return getTavernHelperRuntime(session).readQuickReplyButtons(session, selection); }
export function executeTavernHelperQuickReplyButton(session: HeadlessSession, input: unknown) { return getTavernHelperRuntime(session).executeQuickReplyButton(session, input); }
export function armTavernHelperQuickReplyAutomation(session: HeadlessSession, input: unknown) { return getTavernHelperRuntime(session).armQuickReplyAutomation(session, input); }
export function stopTavernHelperQuickReplyAutomation(session: HeadlessSession, input: unknown) { return getTavernHelperRuntime(session).stopQuickReplyAutomation(session, input); }
export async function emitTavernHelperNativeEvent(session: HeadlessSession, event: string, ...args: unknown[]): Promise<void> {
    const runtime = runtimes.get(session.directories.root);
    if (runtime?.getStatus(session).active) await runtime.emit(event, args);
}

/** Capture one native flag owner; observation never starts or rebinds a runtime. */
export function captureTavernHelperIgnoredMessages(session: HeadlessSession, selection: Pick<HelperSelection, 'characterId' | 'groupId' | 'chatId'>): (() => number[]) | undefined {
    const runtime = runtimes.get(session.directories.root);
    const status = runtime?.getStatus(session);
    const matches = (value: HelperSelection) => value.characterId === selection.characterId && value.groupId === selection.groupId && value.chatId === selection.chatId;
    if (!runtime || !status?.active || status.mode !== 'native' || !matches(status.selection)) return undefined;
    const executionId = status.executionId;
    return () => {
        const current = runtime.getStatus(session);
        if (!current.active || current.executionId !== executionId || current.mode !== 'native' || !matches(current.selection)) throw new ApiError(409, 'conflict', 'Ignored-message script ownership changed during generation.');
        return runtime.readIgnoredMessages();
    };
}

/** Capture one native execution for all scan events; never transfer listeners to its replacement. */
export function captureTavernHelperWorldInfoListeners(session: HeadlessSession, assertActive: () => void): {
    onWorldInfoEntriesLoaded?: (lores: WorldInfoLoadedLores, external?: Map<string, any>) => Promise<void>;
    onWorldInfoScanDone?: (data: WorldInfoScanData, external?: Map<string, any>) => Promise<void>;
    onWorldInfoActivated?: (entries: any[], external?: Map<string, any>) => Promise<void>;
    onWorldInfoExternalReset?: () => Promise<void>;
} | undefined {
    const runtime = runtimes.get(session.directories.root);
    const status = runtime?.getStatus(session);
    if (!runtime || !status?.active || status.mode !== 'native') return undefined;
    const executionId = status.executionId;
    const selection = JSON.stringify(status.selection);
    let claim: ReturnType<NativeWorldInfoForceQueue['claim']> = new Map();
    const assertCurrent = () => {
        assertActive();
        const current = runtime.getStatus(session);
        if (runtimes.get(session.directories.root) !== runtime || !current.active || current.mode !== 'native' || current.executionId !== executionId || JSON.stringify(current.selection) !== selection) {
            throw new ApiError(409, 'conflict', 'Native World Info listener ownership changed during generation.');
        }
        runtime.worldInfoForce.assert(claim);
    };
    const emit = async (event: string, value: WorldInfoLoadedLores | WorldInfoScanData | any[], external?: Map<string, any>) => {
        assertCurrent();
        await runtime.worldInfoForce.run(claim, external, assertCurrent, () => runtime.events.emit(event, [value], assertCurrent));
        assertCurrent();
    };
    return {
        onWorldInfoEntriesLoaded: (lores, external) => {
            assertCurrent();
            claim = runtime.worldInfoForce.claim(external);
            return emit(event_types.WORLDINFO_ENTRIES_LOADED, lores, external);
        },
        onWorldInfoScanDone: (data, external) => emit(event_types.WORLDINFO_SCAN_DONE, data, external),
        onWorldInfoExternalReset: async () => { assertCurrent(); runtime.worldInfoForce.consume(claim); },
        onWorldInfoActivated: entries => emit(event_types.WORLD_INFO_ACTIVATED, entries),
    };
}
export function applyTavernHelperMacros(session: HeadlessSession, text: string, context: { message_id?: number; role?: 'user' | 'assistant' | 'system' }): string {
    return runtimes.get(session.directories.root)?.events.applyMacros(text, context) ?? text;
}
export async function stopAllTavernHelperRuntimes(): Promise<void> {
    clearNativeAudioPlayers();
    await Promise.all([...runtimes.values()].map(runtime => runtime.stop()));
    runtimes.clear();
    releaseSourceTokenizer();
}
