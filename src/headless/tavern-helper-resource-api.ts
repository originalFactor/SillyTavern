import crypto from 'node:crypto';
import { Blob } from 'node:buffer';
import { AsyncLocalStorage } from 'node:async_hooks';
import _ from 'lodash';
import { z } from 'zod';
import type { NativeHelperHost } from './tavern-helper-host-types.js';
import type { NativeDisplayApi } from './tavern-helper-display.js';
import type { HeadlessSession } from './session.js';
import { listCharactersSync, readCharacter, readCharacterSync } from './session.js';
import { saveCharacter, prepareCharacterSave, deleteCharacter as removeCharacter } from './character-management.js';
import { listPersonas, readPersonaChatLock, savePersona, deletePersona as removePersona } from './persona-management.js';
import { parseHTML } from 'linkedom';
import {
    listPresets, getPreset as readPreset, activePreset, activeTavernHelperSourcePreset, savePreset, getDefaultPreset, projectSourcePreset,
    activateTavernHelperSourcePreset, saveActiveTavernHelperSourcePreset, saveTavernHelperSourcePreset, mutateTavernHelperSourcePreset, migrateChatCompletionPreset, rebaseTavernHelperSourcePreset,
    type TavernHelperPresetMutationSelection,
    prepareActiveTavernHelperSourcePresetSave,
    prepareTavernHelperSourcePresetCopy,
    saveSourcePresetManagerFile, prepareSourcePresetExtensionEdit, writeSourcePresetExtensionField,
    selectSourcePresetManagerTemplate, saveAndSelectSourcePresetManagerTemplate,
    prepareSourcePresetManagerDeletion, type SourcePresetManagerDeletion,
    prepareSourcePresetManagerRename, type SourcePresetManagerRename,
    prepareSourcePresetManagerListUpdate, type SourcePresetManagerListUpdate,
} from './presets.js';
import {
    listWorldBooks, getWorldBook, saveWorldBook, deleteWorldBook,
    getWorldSettings, preflightTavernHelperWorldSettings, saveTavernHelperWorldSettings,
    preflightWorldBookSave, preflightWorldBookDeletion,
} from './world-info-management.js';
import { getRegexSettings, saveRegexSettings, detachRegexJson, validateRawRegexScripts, prepareRegexReplacement, tavernHelperRegexOptionSchema } from './regex-management.js';
import { readSettings } from './session.js';
import { runNativeText, listExtensions } from './prompt.js';
import { editableSettings, localChat } from './macro-management.js';
import { getNativeHelperCharacterHistoryBrief, getNativeHelperCharacterHistoryDetail } from './tavern-helper-character-history.js';
import { createNativeRawCharacterApi, lookupNativeRawCharacter } from './tavern-helper-raw-character.js';
import { getNativeGroupChatHistoryDetail } from './tavern-helper-group-chat-history.js';
import { event_types } from './extension-runtime/events.js';
import { installExtensionPresets } from './extension-runtime/presets.js';
import { PRESET_SETTING_KEYS } from './preset-mapping.js';
import { applyNativeVariableMacros } from './tavern-helper-variable-macros.js';
import type { NativeVariableApi } from './tavern-helper-variables.js';
import { publicConfiguration, hasCredentialValues } from './redaction.js';
import { ApiError } from './contract.js';
import { refreshPersonaGreeting } from './persona-greeting.js';
import { TavernHelperPresetControls, type TavernHelperPresetControlTable } from './tavern-helper-preset-controls.js';
import { personaAvatarRevision, prepareSourcePersonaAvatar } from './tavern-helper-avatars.js';
import { readSourcePersonaLifecycleAvatar } from './source-persona-lifecycle.js';
import type { HelperSelection } from './tavern-helper-runtime-types.js';
import { convertCharacterBook, parseRegexFromString } from './world-info-runtime/compat/engine.js';
import { captureHelperMacroConversation } from './tavern-helper-context.js';
import { notifyNativeRegexRefresh, readNativeChatWorldbook, prepareNativeChatWorldbookBinding } from './tavern-helper-chat-api.js';
import type { BrowserSourcePresetSave } from './tavern-helper-browser-slash-contract.js';

type Data = Record<string, unknown>;
type CharacterDocument = { id: string; avatar: string; name: string; data: Data; raw: Data; revision: string };
type WorldBookDocument = { name: string; revision: string; book: Data };
type WorldEntry = Data & { uid?: number };
type LoreEntry = Data & { uid?: number; display_index?: number };
type Regex = Data;
type RegexTarget = { type: 'global' | 'character' | 'preset'; name: string };

const clone = <T>(value: T): T => structuredClone(value);
const record = (value: unknown): Data => value && typeof value === 'object' && !Array.isArray(value) ? value as Data : {};
const arr = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
const text = (value: unknown, fallback = ''): string => typeof value === 'string' ? value : fallback;
const bool = (value: unknown): boolean => value === true;
const number = (value: unknown, fallback = 0): number => typeof value === 'number' && Number.isFinite(value) ? value : fallback;
const promptExtras = new WeakMap<object, Data>();
const PRESET_SYSTEM_IDS = new Set(['main', 'nsfw', 'jailbreak', 'enhanceDefinitions']);
const PRESET_PLACEHOLDER_IDS = new Set(['worldInfoBefore', 'personaDescription', 'charDescription', 'charPersonality', 'scenario', 'worldInfoAfter', 'dialogueExamples', 'chatHistory']);

const presetControlOwners = new WeakMap<NativeHelperHost, TavernHelperPresetControls>();
function presetControlsFor(host: NativeHelperHost): TavernHelperPresetControls {
    if (host.presetControls) return host.presetControls;
    let controls = presetControlOwners.get(host);
    if (!controls) { controls = new TavernHelperPresetControls(); presetControlOwners.set(host, controls); }
    return controls;
}
function mergeObjects(base: Data, patch: Data): Data {
    const result = clone(base);
    for (const [key, value] of Object.entries(patch)) {
        const before = result[key];
        result[key] = value && typeof value === 'object' && !Array.isArray(value) && before && typeof before === 'object' && !Array.isArray(before)
            ? mergeObjects(before as Data, value as Data)
            : clone(value);
    }
    return result;
}
function helper(host: Pick<NativeHelperHost, 'session' | 'selection' | 'assertActive'>) {
    return {
        session() { host.assertActive(); return host.session(); },
        selection() { host.assertActive(); return { ...host.selection() }; },
        afterAwait() { host.assertActive(); },
        sameSelection(before: HelperSelection, keys: Array<keyof HelperSelection> = ['presetName', 'characterId', 'groupId', 'chatId']) {
            host.assertActive();
            const now = host.selection();
            if (keys.some(key => before[key] !== now[key])) throw new Error('Tavern Helper resource selection changed while the operation was pending.');
        },
    };
}
function withPresetScope(host: NativeHelperHost, name: string, preset: Data): Data {
    const scope = host.readPresetScope?.();
    if (!scope || scope.presetName !== name) return preset;
    const extensions = record(preset.extensions);
    const data = { ...record(extensions.tavern_helper) };
    if (scope.data.variables !== undefined) data.variables = publicConfiguration(scope.data.variables);
    return { ...preset, extensions: { ...extensions, tavern_helper: data } };
}

// Selection reads during BEFORE follow the source selector without publishing
// settings or granting the incoming preset's script scope ahead of activation.
const presetSelectionView = new AsyncLocalStorage<{ root: string; name: string; active: boolean }>();
export class NativeHelperPresetListenerError extends Error {
    constructor(error: unknown, readonly callbackResult?: unknown) {
        const message = record(error).message;
        super(typeof message === 'string' ? message : String(error), { cause: error });
    }
}

async function prepareNativeHelperPresetChange(host: NativeHelperHost, name: string, preset: Data, current: { name: string }, revisions: Map<string, string | undefined>, sourceName = name, catalog?: { beforeSave(): void; afterSave(): void; publishSave?(publish: () => void): void; rebase?: boolean }): Promise<{ preset: Data; settingsPatch: Data; presetControls: TavernHelperPresetControlTable; listenerError?: NativeHelperPresetListenerError }> {
    const h = helper(host);
    const controls = presetControlsFor(host);
    controls.snapshot();
    const callbackLegacyMedia = new Set(['image_inlining', 'video_inlining', 'audio_inlining'].filter(key => Object.hasOwn(preset, key)));
    migrateChatCompletionPreset(preset);
    const original = clone(preset), originalRevision = revisions.get(sourceName);
    const settings: Data = { ...withPresetScope(host, current.name, publicConfiguration(readSettings(h.session().directories).oai_settings ?? {})), preset_settings_openai: name };
    const originalSettings = clone(settings);
    // The event bus supplies the receiving script's guard as the private fourth argument.
    const savePresetCallback = async (target: string, value: Data = settings, triggerUi = true, assertReceiverActive = host.assertActive): Promise<void> => {
        assertReceiverActive();
        const before = h.selection();
        if (typeof target !== 'string' || !value || typeof value !== 'object' || Array.isArray(value) || typeof triggerUi !== 'boolean') throw new ApiError(400, 'validation', 'savePreset requires a preset name, a settings object and an optional boolean triggerUi.');
        const proposed = clone(Object.fromEntries(Object.entries(controls.snapshot())
            .filter(([, [, alias]]) => value[alias] !== undefined).map(([key, [, alias]]) => [key, value[alias]])));
        if (!revisions.has(target)) {
            try { revisions.set(target, readPreset(h.session(), 'chat-completion', target).revision); }
            catch (error) { if (record(error).status !== 404) throw error; revisions.set(target, undefined); }
        }
        if (host.flushSettings) await host.flushSettings();
        assertReceiverActive(); h.sameSelection(before);
        catalog?.beforeSave();
        const expectedRevision = revisions.get(target);
        let saved!: ReturnType<typeof savePreset>;
        const publish = () => {
            saved = expectedRevision === undefined
                ? savePreset(h.session(), 'chat-completion', target, { preset: proposed })
                : saveTavernHelperSourcePreset(h.session(), target, proposed, expectedRevision);
        };
        if (catalog?.publishSave) catalog.publishSave(publish);
        else publish();
        revisions.set(target, saved.revision);
        host.updatePresetCatalogOrder?.(names => names.includes(target) ? names : [...names, target]);
        catalog?.afterSave();
        if (triggerUi) {
            try {
                assertReceiverActive();
                if (!await loadNativeHelperPreset({ ...host, presetControls: controls, assertActive: () => { host.assertActive(); assertReceiverActive(); } }, target)) throw new Error('Saved preset is no longer available.');
                assertReceiverActive(); h.afterAwait();
            } catch (error) {
                if (error instanceof NativeHelperPresetListenerError) throw error;
                throw new ApiError(409, 'unknown', 'The preset was saved, but its requested activation could not be confirmed. Inspect the preset and active settings; do not automatically retry.');
            }
        }
    };
    let listenerError: NativeHelperPresetListenerError | undefined;
    const view = { root: h.session().directories.root, name, active: true };
    try {
        await presetSelectionView.run(view, () => host.emit(event_types.OAI_PRESET_CHANGED_BEFORE, [{ preset, presetName: name, presetNameBefore: current.name, settings, settingsToUpdate: controls.table, savePreset: savePresetCallback }]));
    } catch (error) {
        h.afterAwait();
        if (!(error instanceof NativeHelperPresetListenerError)) throw error;
        listenerError = error;
    } finally { view.active = false; }
    h.afterAwait();
    if (callbackLegacyMedia.has('image_inlining') && Object.hasOwn(preset, 'image_inlining')) preset.media_inlining = preset.image_inlining;
    if ((callbackLegacyMedia.has('video_inlining') && preset.video_inlining === true)
        || (callbackLegacyMedia.has('audio_inlining') && preset.audio_inlining === true)) preset.media_inlining = true;
    let proposed = clone(preset);
    const settingsPatch = Object.fromEntries([...new Set([...Object.keys(originalSettings), ...Object.keys(settings)])]
        .filter(key => JSON.stringify(originalSettings[key]) !== JSON.stringify(settings[key]))
        .map(key => [key, clone(settings[key])]));
    if (catalog?.rebase !== false && revisions.get(sourceName) !== originalRevision) {
        const updated = readPreset(h.session(), 'chat-completion', sourceName);
        if (updated.revision !== revisions.get(sourceName)) throw new ApiError(409, 'conflict', 'Preset changed after its before-change save. Reload before selecting.');
        proposed = rebaseTavernHelperSourcePreset(original, updated.preset, proposed);
    }
    return { preset: proposed, settingsPatch, presetControls: controls.snapshot(), listenerError };
}

export async function loadNativeHelperPreset(host: NativeHelperHost, name: string, expected?: { expectedRevision: string; expectedActiveRevision: string }): Promise<boolean> {
    const h = helper(host);
    const before = h.selection();
    const selectionView = presetSelectionView.getStore();
    if (host.flushSettings) { await host.flushSettings(); h.sameSelection(before); }
    let selected;
    try { selected = readPreset(h.session(), 'chat-completion', name); }
    catch (error) { if (!expected && record(error).status === 404) return false; throw error; }
    const current = activeTavernHelperSourcePreset(h.session());
    if (expected && (selected.revision !== expected.expectedRevision || current.revision !== expected.expectedActiveRevision)) throw new ApiError(409, 'conflict', 'Preset or active settings changed after the source save. Reload before selecting.');
    const revisions = new Map<string, string | undefined>([[name, selected.revision]]);
    const proposed = await prepareNativeHelperPresetChange(host, name, selected.preset, current, revisions);
    h.sameSelection(before);
    const activate = () => {
        h.sameSelection(before);
        activateTavernHelperSourcePreset(h.session(), name, { expectedRevision: revisions.get(name), expectedActiveRevision: current.revision, allowConnectionChanges: false }, proposed.preset, proposed.settingsPatch, proposed.presetControls);
        host.presetControlsApplied?.(proposed.preset, proposed.presetControls);
        if (selectionView?.active && selectionView.root === h.session().directories.root) selectionView.name = name;
    };
    if (host.selectPreset) await host.selectPreset(name, activate);
    else activate();
    h.afterAwait();
    if (proposed.listenerError) throw proposed.listenerError;
    return true;
}

export async function saveAndLoadNativeHelperSourcePreset(host: NativeHelperHost, input: BrowserSourcePresetSave): Promise<boolean> {
    const h = helper(host), before = h.selection();
    if (host.flushSettings) await host.flushSettings();
    h.sameSelection(before);
    let savedRevision!: string;
    const publish = () => {
        h.sameSelection(before);
        savedRevision = saveSourcePresetManagerFile(h.session(), 'chat-completion', input.name, input.expectedRevision, input.expectedActiveRevision, input.preset).revision;
    };
    if (host.publishNativeEffect) host.publishNativeEffect(publish);
    else publish();
    try {
        h.sameSelection(before);
        host.updatePresetCatalogOrder?.(names => names.includes(input.name) ? names : [...names, input.name]);
        if (!await loadNativeHelperPreset(host, input.name, { expectedRevision: savedRevision, expectedActiveRevision: input.expectedActiveRevision })) throw new Error('Saved preset is no longer available.');
        h.afterAwait();
        return true;
    } catch {
        throw new ApiError(409, 'unknown', 'The source preset was saved, but its requested activation could not be confirmed. The saved file is retained. Inspect the preset and active settings; do not automatically retry.');
    }
}

type PresetDisplay = (operation: (scoped: NativeHelperHost, display: NativeDisplayApi) => Promise<void>) => Promise<void>;
type SourceList = { presets: Data[]; preset_names: string[] | Record<string, number>; settings: Data };

/** Each script shares a write fence across its independently inspected managers. */
export function createSourcePresetManager(host: NativeHelperHost, withDisplay?: PresetDisplay) {
    const h = helper(host);
    const kinds = new Map([['openai', 'chat-completion'], ['context', 'context'], ['instruct', 'instruct'], ['sysprompt', 'sysprompt'], ['reasoning', 'reasoning']]);
    const managers = new Map<string, ReturnType<typeof createNativePresetSelector>>();
    const state = { pending: false, listFailed: false };
    const list = (api: string): SourceList => {
        const manager = getManager(api);
        if (!manager) throw new ApiError(422, 'unsupported', 'Unsupported preset manager.');
        return manager.getPresetList();
    };
    const getManager = (apiId = '') => {
        const session = h.session();
        const api = apiId || readSettings(session.directories).main_api;
        const kind = kinds.get(api);
        if (!kind) return null;
        if (!managers.has(api)) managers.set(api, createNativePresetSelector(host, withDisplay, api, kind, state, list));
        return managers.get(api)!;
    };
    return getManager;
}

function createNativePresetSelector(host: NativeHelperHost, withDisplay: PresetDisplay | undefined, apiId: string, kind: string,
    state: { pending: boolean; listFailed: boolean }, getList: (api: string) => SourceList) {
    const h = helper(host), openai = apiId === 'openai';
    const related = kind === 'context' || kind === 'instruct' ? ['context', 'instruct'] : [kind];
    let peers: Catalog[] = [];
    let globals: ReturnType<typeof contextGlobals> | undefined;
    type Catalog = ReturnType<typeof listPresets>;
    let observed: Catalog | undefined;
    const options = new Map<string, string>();
    const drafts = new WeakMap<object, { name: string; revision?: string }>();
    let transient: { name: string; preset: Data; activeRevision: string; revision?: string } | undefined;
    let listing = false;
    let saveAs: { host: NativeHelperHost; input(header: string, hint: string, value: string): Promise<string | null> } | undefined;
    const staged = () => {
        const view = presetSelectionView.getStore();
        return view?.active && view.root === h.session().directories.root ? view.name : undefined;
    };
    const assertWritable = () => {
        host.assertActive();
        if (state.listFailed) throw new ApiError(409, 'conflict', 'Inspect preset settings and restart this script after the unconfirmed list update.');
        if (staged() !== undefined || host.generationOwner?.()) throw new ApiError(409, 'conflict', 'Preset changes are unavailable inside a staged preset or generation tool callback.');
    };
    const flush = async () => {
        const before = h.selection();
        await host.flushSettings?.();
        h.sameSelection(before);
        assertWritable();
        checkGlobals();
    };
    const confirmMigration = async (content: HTMLElement) => {
        if (!withDisplay) throw new ApiError(422, 'unsupported', 'System prompt migration requires a native display.');
        const before = h.selection();
        const text = Array.from(content.children, child => child.tagName === 'TEXTAREA'
            ? '<pre>' + _.escape((child as HTMLTextAreaElement).value) + '</pre>' : child.outerHTML).join('');
        let confirmed = false;
        await withDisplay(async (scoped, display) => {
            const surface = display.getSurface();
            if (!surface.connected) throw new ApiError(409, 'conflict', 'Connect the chat display to confirm system prompt migration.');
            const result = await display.showDialog(surface.handle, text, {
                scroll: true, large: false, wide: false, wider: false, transparent: false, okButton: 'Yes', cancelButton: 'No',
            });
            scoped.assertActive();
            h.sameSelection(before);
            if (result === null) throw new ApiError(409, 'conflict', 'System prompt migration cancelled.');
            confirmed = result === 1;
        });
        return confirmed;
    };
    const contextGlobals = () => {
        const power = readSettings(h.session().directories).power_user;
        return { always_force_name2: Boolean(power.always_force_name2), trim_sentences: Boolean(power.trim_sentences), single_line: Boolean(power.single_line) };
    };
    const checkGlobals = () => {
        if (globals && !_.isEqual(globals, contextGlobals())) throw new ApiError(409, 'conflict', 'Context settings changed. Reload before writing.');
    };
    const source = installExtensionPresets({ _, get document() { return parseHTML('<html></html>').document; }, console: { error() {
        state.listFailed = true;
        host.diagnostic('Preset list activation could not be confirmed. Inspect settings and restart this script; do not replay.');
    } } }, {
        settingKeys: PRESET_SETTING_KEYS,
        popup: {
            Popup: { show: { input: (header: string, hint: string, value: string) => saveAs!.input(header, hint, value) } },
            POPUP_TYPE: { CONFIRM: 1 }, callGenericPopup: confirmMigration,
        },
        isPresetActive: () => { assertWritable(); return true; },
        async updateSourcePresetList(input: SourcePresetManagerListUpdate) {
            listing = true;
            try {
                if (openai) await updateNativeHelperSourcePresetList(host, input);
                else {
                    await flush();
                    prepareSourcePresetManagerListUpdate(h.session(), input).publish();
                }
                const active = activePreset(h.session(), kind);
                if (active.name !== input.name) throw new ApiError(409, 'conflict', 'Preset changed during activation.');
                transient = { name: input.name, preset: input.preset, revision: input.expectedRevision ?? undefined, activeRevision: active.revision };
                return true;
            } finally {
                observed = undefined;
                listing = state.pending = false;
            }
        },
        unsupported(feature: string): never { throw new ApiError(422, 'unsupported', feature); },
        request(operation: string, input: { name: string }) {
            if (operation !== 'presets.default') throw new ApiError(422, 'unsupported', 'Unsupported preset resource.');
            const result = getDefaultPreset(h.session(), kind, input.name);
            return { isDefault: result.isDefault, preset: projectSourcePreset(result.preset) };
        },
        async selectPreset(name: string) {
            assertWritable();
            const row = observed!.presets.find(item => item.name === name)!;
            await loadNativeHelperPreset(host, name, { expectedRevision: row.revision, expectedActiveRevision: observed!.activeRevision });
        },
        async selectTemplate(input: Pick<SourcePresetManagerListUpdate, 'name' | 'revisions'>) {
            await flush();
            selectSourcePresetManagerTemplate(h.session(), kind, input.name, input.revisions);
        },
        async saveSourcePreset(input: BrowserSourcePresetSave & { select?: boolean; revisions?: SourcePresetManagerListUpdate['revisions']; systemPromptMigration?: unknown }) {
            assertWritable();
            if (openai && input.select) return saveAndLoadNativeHelperSourcePreset(saveAs?.host ?? host, input);
            await flush();
            if (input.select) {
                saveAndSelectSourcePresetManagerTemplate(h.session(), kind, input.name, input.expectedRevision, input.expectedActiveRevision, input.preset, input.revisions!, input.systemPromptMigration, assertWritable);
            } else {
                saveSourcePresetManagerFile(h.session(), kind, input.name, input.expectedRevision, input.expectedActiveRevision, input.preset, input.systemPromptMigration, assertWritable);
            }
        },
        async deleteSourcePreset(input: SourcePresetManagerDeletion) {
            assertWritable();
            if (openai) return deleteNativeHelperSourcePreset(host, input);
            await flush();
            return prepareSourcePresetManagerDeletion(h.session(), input).publish().deleted;
        },
        async renameSourcePreset(input: SourcePresetManagerRename) {
            assertWritable();
            if (openai) return renameNativeHelperSourcePreset(host, input);
            await flush();
            return prepareSourcePresetManagerRename(h.session(), input).publishTemplate(assertWritable).renamed;
        },
        async writePresetExtension(input: { name: string; expectedRevision: string | null; expectedActiveRevision: string; path: string | string[]; value?: unknown }) {
            assertWritable();
            const edit = prepareSourcePresetExtensionEdit(input.path, input.value);
            await flush();
            writeSourcePresetExtensionField(h.session(), kind, input.name, input.expectedRevision, input.expectedActiveRevision, edit.path, edit.value, openai);
        },
    })['/scripts/preset-manager.js'];
    const applySnapshot = Reflect.get(source, 'applySavedPresetState') as (snapshot: unknown) => void;
    const inspect = () => {
        host.assertActive();
        if (listing) return;
        const session = h.session(), current = listPresets(session, kind);
        const companions = related.filter(item => item !== kind).map(item => listPresets(session, item));
        if (kind === 'instruct') companions.push(listPresets(session, 'sysprompt'));
        const context = related.includes('context') ? contextGlobals() : undefined;
        if ([current, ...companions].some(item => item.warnings.length || item.presets.length > 128)) throw new ApiError(409, 'conflict', 'Unreadable or oversized source preset catalog.');
        const activeName = openai ? staged() ?? current.activeName : current.activeName;
        if (observed && observed.activeName === activeName && observed.activeRevision === current.activeRevision && _.isEqual(observed.presets, current.presets)
            && _.isEqual(peers, companions) && _.isEqual(globals, context)) return;
        if (transient && (transient.name !== activeName || transient.activeRevision !== current.activeRevision
            || transient.revision !== current.presets.find(row => row.name === transient!.name)?.revision)) transient = undefined;
        const budget = { bytes: 0, nodes: 0 };
        const load = (catalog: Catalog) => {
            const active = activePreset(session, catalog.kind);
            const settings = projectSourcePreset(active.preset, budget);
            const presets: Array<{ name: string; revision?: string; preset: Data }> = catalog.presets.map(({ name, revision }) => {
                const saved = readPreset(session, catalog.kind, name);
                if (saved.revision !== revision) throw new ApiError(409, 'conflict', 'Preset changed while loading the catalog.');
                return { name, revision, preset: projectSourcePreset(saved.preset, budget) };
            });
            if (active.revision !== catalog.activeRevision || !_.isEqual(catalog, listPresets(session, catalog.kind))) throw new ApiError(409, 'conflict', 'Preset catalog changed while loading.');
            return { kind: catalog.kind, activeName: catalog.activeName, activeRevision: catalog.activeRevision, settings, presets };
        };
        const primary = load(current), presets = primary.presets;
        if (transient) {
            const slot = presets.findIndex(row => row.name === transient!.name);
            const row = { name: transient.name, revision: transient.revision, preset: transient.preset };
            if (slot === -1) presets.push(row);
            else presets[slot] = row;
        }
        // The shared selector needs the companion revisions even when no matching file exists.
        const catalogs = [{ ...primary, activeName }, ...companions.map(item => item.kind === 'sysprompt' ? load(item) : item)];
        applySnapshot({ mainApi: apiId, contextGlobals: context, catalogs });
        peers = companions;
        globals = context;
        observed = { ...current, activeName };
    };
    const read = () => {
        inspect();
        return source.getPresetManager(apiId)!;
    };
    const remember = (name: string, preset: Data | undefined) => {
        if (preset) drafts.set(preset, { name, revision: observed!.presets.find(item => item.name === name)?.revision });
        return preset;
    };
    const option = (value: string | undefined, name: string) => {
        if (value !== undefined) options.set(value, name);
        return value;
    };
    // Transient options are readable, never evidence that a named file exists.
    const prepareWrite = () => {
        assertWritable();
        if (state.pending) throw new ApiError(409, 'conflict', 'Another preset change is pending.');
        if (transient) {
            const before = observed, previous = transient;
            transient = undefined;
            observed = undefined;
            inspect();
            if (observed!.activeRevision !== previous.activeRevision || previous.revision !== observed!.presets.find(row => row.name === previous.name)?.revision
                || (before && !_.isEqual(before.presets, observed!.presets))) {
                throw new ApiError(409, 'conflict', 'Preset catalog changed after the temporary selection. Reload before writing.');
            }
        }
        if (!observed) inspect();
    };
    const checkDraft = (name: string, preset: unknown) => {
        const draft = preset && typeof preset === 'object' ? drafts.get(preset) : undefined;
        if (draft?.name === name && draft.revision !== observed!.presets.find(row => row.name === name)?.revision) {
            throw new ApiError(409, 'conflict', 'Preset changed after this draft was read. Reload before saving.');
        }
    };
    const requireSelectedFile = () => {
        // An absent active name makes the source selector fall back to its first row.
        // That fallback is never authority to overwrite, rename or delete the row.
        if (!observed!.presets.some(row => row.name === observed!.activeName)) {
            throw new ApiError(409, 'conflict', 'Select a saved preset or save the temporary preset by exact name first.');
        }
    };
    const write = async <T>(operation: (manager: ReturnType<typeof read>) => Promise<T>) => {
        prepareWrite();
        state.pending = true;
        try { return await operation(source.getPresetManager(apiId)!); }
        finally { state.pending = false; observed = undefined; }
    };
    const savePresetAs = () => write(async current => {
        if (!withDisplay) throw new ApiError(422, 'unsupported', 'Save As requires a native display.');
        const before = h.selection(), catalog = observed!;
        await withDisplay(async (scoped, display) => {
            const surface = display.getSurface();
            if (!surface.connected) throw new ApiError(409, 'conflict', 'Connect the selected chat display before saving a preset as a new name.');
            let confirmed = false;
            saveAs = { host: scoped, async input(header, hint, defaultValue) {
                const enter = readSettings(h.session().directories).power_user.send_on_enter;
                const name = await display.showInput(surface.handle, '<h3>' + header + '</h3>' + hint, {
                    defaultValue: catalog.activeName || defaultValue, rows: 1, wide: false, large: false, okButton: 'Ok', placeholder: '', tooltip: '',
                    submitOnEnter: enter === 1 || ((enter === 0 || enter === undefined) && !host.nativeContext?.isMobile),
                });
                scoped.assertActive();
                if (!name) return name;
                h.sameSelection(before);
                // A read by another callback can advance the manager snapshot during the prompt.
                if (catalog !== observed || !_.isEqual(catalog, listPresets(h.session(), kind))) throw new ApiError(409, 'conflict', 'Preset catalog changed during Save As. Inspect the new list before saving.');
                confirmed = true;
                return name;
            } };
            try {
                await current.savePresetAs();
                if (confirmed) await display.showToast(surface.handle, openai ? 'Preset saved' : 'Template saved', 'text', undefined, 'success');
            } finally { saveAs = undefined; }
        });
    });
    const manager = Object.freeze({
        apiId,
        isAdvancedFormatting: () => read().isAdvancedFormatting(),
        isKeyedApi: () => read().isKeyedApi(),
        getAllPresets: () => read().getAllPresets(),
        getSelectedPreset() {
            const current = read();
            return option(current.getSelectedPreset(), current.getSelectedPresetName());
        },
        getSelectedPresetName: () => read().getSelectedPresetName(),
        findPreset: (name: string) => option(read().findPreset(name), name),
        getPresetList(api = apiId): SourceList {
            if (api !== apiId) return getList(api);
            const list = read().getPresetList();
            if (openai) {
                for (const [name, index] of Object.entries(list.preset_names)) remember(name, list.presets[Number(index)]);
            } else {
                list.preset_names.forEach((name: string, index: number) => remember(name, list.presets[index]));
            }
            return list;
        },
        getCompletionPresetByName: (name: string) => remember(name, read().getCompletionPresetByName(name)),
        getPresetSettings: (name?: string) => read().getPresetSettings(name),
        getDefaultPreset: (name: string) => read().getDefaultPreset(name),
        readPresetExtensionField: (options: { name?: string; path?: string | string[] }) => read().readPresetExtensionField(options),
        selectPreset: (value: string) => write(current => {
            const name = options.get(value);
            if (name !== undefined && current.findPreset(name) !== value) throw new ApiError(409, 'conflict', 'Preset option changed. Find the preset again before selecting.');
            return current.selectPreset(value);
        }),
        savePreset: (name: string, preset?: unknown, options?: { skipUpdate?: boolean }) => write(async current => {
            checkDraft(name, preset);
            await current.savePreset(name, preset, options);
        }),
        updatePreset: (options?: { skipUpdate?: boolean }) => write(current => {
            requireSelectedFile();
            return current.updatePreset(options);
        }),
        savePresetAs,
        updateList(name: string, preset: unknown) {
            prepareWrite();
            checkDraft(name, preset);
            state.pending = true;
            try { source.getPresetManager(apiId)!.updateList(name, preset); }
            finally { if (!listing) state.pending = false; }
        },
        deletePreset: (name?: string) => write(current => {
            if (!name) requireSelectedFile();
            return current.deletePreset(name);
        }),
        renamePreset: (newName: string) => write(current => {
            requireSelectedFile();
            return current.renamePreset(newName);
        }),
        writePresetExtensionField: (input: { name?: string; path?: string | string[]; value?: unknown }) => write(current => {
            if (!input.name) requireSelectedFile();
            return current.writePresetExtensionField(input);
        }),
    });
    return manager;
}

/** Source manager deletion is not Helper deletion: an explicit name never activates fallback settings. */
export async function deleteNativeHelperSourcePreset(host: NativeHelperHost, input: SourcePresetManagerDeletion): Promise<boolean> {
    if (input.kind !== 'chat-completion') throw new ApiError(400, 'validation', 'Managed source deletion requires an OpenAI preset.');
    const h = helper(host), before = h.selection();
    if (host.flushSettings) await host.flushSettings();
    h.sameSelection(before);
    let prepared = prepareSourcePresetManagerDeletion(h.session(), input);
    let proposed: Awaited<ReturnType<typeof prepareNativeHelperPresetChange>> | undefined;
    let expectedCatalog = input.catalog;
    const assertCatalog = () => {
        const current = listPresets(h.session(), input.kind);
        if (current.warnings.length || !equalCatalog(current.presets, expectedCatalog)) throw new ApiError(409, 'conflict', 'The source preset catalog changed during deletion. Inspect state before changing its identity.');
    };
    const equalCatalog = (left: { name: string; revision: string }[], right: { name: string; revision: string }[]) => JSON.stringify(left.map(({ name, revision }) => ({ name, revision }))) === JSON.stringify(right);
    if (prepared.fallback) {
        const fallback = prepared.fallback, current = activeTavernHelperSourcePreset(h.session());
        const next = readPreset(h.session(), 'chat-completion', fallback.name);
        const revisions = new Map<string, string | undefined>(input.catalog.map(row => [row.name, row.revision]));
        proposed = await prepareNativeHelperPresetChange(host, fallback.name, next.preset, current, revisions, fallback.name, {
            beforeSave: assertCatalog,
            afterSave() {
                const catalog = listPresets(h.session(), input.kind);
                expectedCatalog = catalog.presets.map(({ name, revision }) => ({ name, revision }));
                if (catalog.warnings.length || expectedCatalog.some(row => revisions.get(row.name) !== row.revision)) throw new ApiError(409, 'conflict', 'The source preset catalog changed outside its before-change save. Inspect state before deleting.');
            },
        });
        h.sameSelection(before);
        assertCatalog();
        prepared = prepareSourcePresetManagerDeletion(h.session(), { ...input, catalog: expectedCatalog, expectedRevision: revisions.get(input.name)! });
        if (prepared.fallback?.name !== fallback.name) throw new ApiError(409, 'conflict', 'The source fallback changed during its before-change callback. Inspect state before deleting.');
    }
    h.sameSelection(before);
    const publish = () => {
        h.sameSelection(before);
        assertCatalog();
        const fallback = prepared.fallback;
        prepared.publish(fallback ? () => {
            activateTavernHelperSourcePreset(h.session(), fallback.name, { expectedRevision: fallback.revision, expectedActiveRevision: fallback.activeRevision, allowConnectionChanges: false }, proposed!.preset, proposed!.settingsPatch, proposed!.presetControls);
            host.presetControlsApplied?.(proposed!.preset, proposed!.presetControls);
        } : undefined);
    };
    if (prepared.fallback && host.selectPreset) await host.selectPreset(prepared.fallback.name, publish);
    else if (host.publishNativeEffect) host.publishNativeEffect(publish);
    else publish();
    h.afterAwait();
    host.updatePresetCatalogOrder?.(names => names.filter(name => name !== input.name));
    if (proposed?.listenerError) throw proposed.listenerError;
    return true;
}

/** Source rename saves current settings, activates the replacement and only then deletes the old file. */
export async function renameNativeHelperSourcePreset(host: NativeHelperHost, input: SourcePresetManagerRename): Promise<boolean> {
    if (input.kind !== 'chat-completion') throw new ApiError(400, 'validation', 'Managed source rename requires an OpenAI preset.');
    const h = helper(host), before = h.selection();
    if (host.flushSettings) await host.flushSettings();
    h.sameSelection(before);
    const prepared = prepareSourcePresetManagerRename(h.session(), input);
    let savedRevision!: string;
    const save = () => {
        h.sameSelection(before);
        savedRevision = prepared.saveFile(host.assertActive).revision;
    };
    if (host.publishNativeEffect) host.publishNativeEffect(save);
    else save();
    try {
        const revisions = new Map<string, string | undefined>(input.catalog.map(row => [row.name, row.revision]));
        revisions.set(input.newName, savedRevision);
        const expectedCatalog = new Map(revisions);
        const assertCatalog = () => {
            const current = listPresets(h.session(), input.kind);
            if (current.warnings.length || current.presets.length !== expectedCatalog.size || current.presets.some(row => expectedCatalog.get(row.name) !== row.revision)) throw new ApiError(409, 'conflict', 'The source rename catalog changed outside its admitted save. Inspect state before changing its identity.');
        };
        h.sameSelection(before);
        assertCatalog();
        host.updatePresetCatalogOrder?.(names => names.includes(input.newName) ? names : [...names, input.newName]);
        const current = activeTavernHelperSourcePreset(h.session());
        const next = readPreset(h.session(), input.kind, input.newName);
        const proposed = await prepareNativeHelperPresetChange(host, input.newName, next.preset, current, revisions, input.newName, {
            beforeSave: assertCatalog,
            afterSave() {
                const current = listPresets(h.session(), input.kind);
                let size = 0;
                for (const revision of revisions.values()) if (revision !== undefined) size++;
                if (current.warnings.length || current.presets.length !== size || current.presets.some(row => revisions.get(row.name) !== row.revision)) throw new ApiError(409, 'conflict', 'The source rename catalog changed outside its before-change save. Inspect state before changing its identity.');
                expectedCatalog.clear();
                for (const row of current.presets) expectedCatalog.set(row.name, row.revision);
            },
        });
        h.sameSelection(before);
        assertCatalog();
        const activate = () => {
            h.sameSelection(before);
            assertCatalog();
            activateTavernHelperSourcePreset(h.session(), input.newName, { expectedRevision: revisions.get(input.newName), expectedActiveRevision: input.expectedActiveRevision, allowConnectionChanges: false }, proposed.preset, proposed.settingsPatch, proposed.presetControls);
            host.presetControlsApplied?.(proposed.preset, proposed.presetControls);
            prepared.deleteOriginal(revisions.get(input.name));
        };
        if (host.selectPreset) await host.selectPreset(input.newName, activate);
        else if (host.publishNativeEffect) host.publishNativeEffect(activate);
        else activate();
        h.afterAwait();
        host.updatePresetCatalogOrder?.(names => names.filter(name => name !== input.name));
        if (proposed.listenerError) throw proposed.listenerError;
        return true;
    } catch {
        throw new ApiError(409, 'unknown', 'The source rename saved its replacement, but activation or old-file deletion could not be fully confirmed. Retain both files and settings, inspect their state, and do not replay.');
    }
}

/** updateList selects a detached in-memory preset, never publishing its named file. */
export async function updateNativeHelperSourcePresetList(host: NativeHelperHost, input: SourcePresetManagerListUpdate): Promise<boolean> {
    if (input.kind !== 'chat-completion') throw new ApiError(400, 'validation', 'Managed source list updates require an OpenAI preset.');
    const h = helper(host), before = h.selection();
    if (host.flushSettings) await host.flushSettings();
    h.sameSelection(before);
    const prepared = prepareSourcePresetManagerListUpdate(h.session(), input);
    const current = activeTavernHelperSourcePreset(h.session());
    const revisions = new Map<string, string | undefined>(input.catalog.map(row => [row.name, row.revision]));
    const expectedCatalog = new Map(revisions);
    const assertCatalog = () => {
        const observed = listPresets(h.session(), input.kind);
        if (observed.warnings.length || observed.presets.length !== expectedCatalog.size || observed.presets.some(row => expectedCatalog.get(row.name) !== row.revision)) throw new ApiError(409, 'conflict', 'The source list catalog changed outside its admitted callback saves. Inspect state before selecting.');
    };
    let effects = false;
    const publish = (effect: () => void) => {
        effects = true;
        if (host.publishNativeEffect) host.publishNativeEffect(effect);
        else effect();
    };
    try {
        const proposed = await prepareNativeHelperPresetChange(host, input.name, prepared.preset, current, revisions, input.name, {
            beforeSave: assertCatalog,
            afterSave() {
                const observed = listPresets(h.session(), input.kind);
                let size = 0;
                for (const revision of revisions.values()) if (revision !== undefined) size++;
                if (observed.warnings.length || observed.presets.length !== size || observed.presets.some(row => revisions.get(row.name) !== row.revision)) throw new ApiError(409, 'conflict', 'The source list catalog changed outside its admitted callback saves. Inspect state before selecting.');
                expectedCatalog.clear();
                for (const row of observed.presets) expectedCatalog.set(row.name, row.revision);
            },
            publishSave: publish,
            rebase: false,
        });
        h.sameSelection(before); assertCatalog();
        const latest = listPresets(h.session(), input.kind);
        const selection = prepareSourcePresetManagerListUpdate(h.session(), { ...input, expectedRevision: revisions.get(input.name) ?? null, catalog: latest.presets.map(({ name, revision }) => ({ name, revision })) });
        const activate = () => {
            h.sameSelection(before); assertCatalog();
            publish(() => selection.publish(proposed.preset, proposed.settingsPatch, proposed.presetControls));
            host.presetControlsApplied?.(proposed.preset, proposed.presetControls);
        };
        if (!revisions.get(input.name) && host.selectUnsavedPreset) await host.selectUnsavedPreset(input.name, activate);
        else if (host.selectPreset) await host.selectPreset(input.name, activate);
        else activate();
        h.afterAwait();
        if (proposed.listenerError) throw proposed.listenerError;
        return true;
    } catch (error) {
        if (effects) throw new ApiError(409, 'unknown', 'The source list update changed settings or callback-owned files, but completion could not be confirmed. Inspect state; do not replay.');
        throw error;
    }
}

function rawExtensions(raw: Data): Data {
    const data = record(raw.data);
    return record(data.extensions ?? raw.extensions);
}
async function readCharacterByName(host: NativeHelperHost, nameOrId: string, mode: 'selection' | 'speaker' = 'selection') {
    const h = helper(host), lookup = lookupNativeRawCharacter(host, nameOrId, mode);
    const { selected, speaker } = lookup;
    const checkOwner = () => {
        h.afterAwait();
        if (nameOrId === 'current') h.sameSelection(selected, speaker ? ['characterId', 'groupId', 'chatId'] : ['characterId']);
        if (speaker && host.draftedSpeaker?.() !== speaker) throw new ApiError(409, 'conflict', 'The drafted member turn ended during lookup.');
    };
    const item = await lookup.item;
    checkOwner();
    if (!item) return null;
    const value = await readCharacter(h.session(), item.id);
    checkOwner();
    if (value.revision !== item.revision) throw new ApiError(409, 'conflict', 'Character changed during lookup. Reload before saving.');
    return value;
}
function regexToSource(value: unknown): Regex {
    const raw = record(value), placement = raw.placement as unknown[];
    return clone({
        id: raw.id, script_name: raw.scriptName, enabled: !raw.disabled,
        find_regex: raw.findRegex, trim_strings: raw.trimStrings || [], replace_string: raw.replaceString,
        source: { user_input: placement.includes(1), ai_output: placement.includes(2), slash_command: placement.includes(3), world_info: placement.includes(5), reasoning: placement.includes(6) },
        destination: { display: raw.markdownOnly, prompt: raw.promptOnly }, run_on_edit: raw.runOnEdit,
        min_depth: typeof raw.minDepth === 'number' ? raw.minDepth : null, max_depth: typeof raw.maxDepth === 'number' ? raw.maxDepth : null,
    });
}
function regexFromSource(value: Regex): Data {
    const source = value.source as Data, destination = value.destination as Data;
    const result: Data = {
        id: value.id, scriptName: value.script_name, disabled: !value.enabled, runOnEdit: value.run_on_edit,
        findRegex: value.find_regex, trimStrings: clone(value.trim_strings || []), replaceString: value.replace_string,
        placement: [ ...(source.user_input ? [1] : []), ...(source.ai_output ? [2] : []), ...(source.slash_command ? [3] : []), ...(source.world_info ? [5] : []), ...(source.reasoning ? [6] : []) ],
        substituteRegex: 0, minDepth: value.min_depth, maxDepth: value.max_depth,
        markdownOnly: destination.display, promptOnly: destination.prompt,
    };
    for (const key in result) if (result[key] === undefined) delete result[key];
    return result;
}
function findRegexOptions(option: unknown, selection: HelperSelection): RegexTarget[] {
    const input = record(option);
    if (input.type === undefined) {
        const scope = input.scope === undefined ? 'all' : input.scope;
        if (scope !== 'all' && scope !== 'global' && scope !== 'character') throw new Error(`Invalid Tavern Regex scope '${String(scope)}'.`);
        const targets: RegexTarget[] = [];
        if (scope === 'all' || scope === 'global') targets.push({ type: 'global', name: '' });
        if (scope === 'all' || scope === 'character') targets.push({ type: 'character', name: 'current' });
        return targets;
    }
    if (input.type !== 'character' && input.type !== 'preset' && input.type !== 'global') throw new Error(`Invalid Tavern Regex type '${String(input.type)}'.`);
    if (input.type === 'character') {
        const name = input.name ?? 'current';
        if (typeof name !== 'string') throw new Error('Character name must be text.');
        return [{ type: 'character', name }];
    }
    return [{ type: input.type, name: text(input.name, input.type === 'preset' ? 'in_use' : selection.presetName ?? 'in_use') }];
}
function regexScriptsForCharacter(raw: Data) { return arr(rawExtensions(raw).regex_scripts).map(regexToSource); }

type RegexHost = Pick<NativeHelperHost, 'session' | 'selection' | 'assertActive'>;
type RegexResource = { choice: RegexTarget; revision: string | null; scripts: unknown[]; character?: CharacterDocument | null; writable?: boolean; preset?: Data };
const sourceRegexSchema = z.object({
    id: z.string().max(512), script_name: z.string(), enabled: z.boolean(), find_regex: z.string(), replace_string: z.string(),
    trim_strings: z.array(z.string()).max(512).optional(),
    source: z.object({ user_input: z.boolean(), ai_output: z.boolean(), slash_command: z.boolean(), world_info: z.boolean(), reasoning: z.boolean() }).strict(),
    destination: z.object({ display: z.boolean().optional(), prompt: z.boolean().optional() }).strict(), run_on_edit: z.boolean().optional(),
    min_depth: z.number().int().min(-1).max(10000).nullable().optional(), max_depth: z.number().int().min(-1).max(10000).nullable().optional(),
    scope: z.enum(['global', 'character']).optional(),
}).strict();
const sourceRegexesSchema = z.array(sourceRegexSchema).max(1024);

function regexOption(option: unknown): Data {
    const parsed = tavernHelperRegexOptionSchema.safeParse(option === undefined ? {} : detachRegexJson(option));
    if (!parsed.success) throw new ApiError(400, 'validation', 'Invalid Tavern Regex option.');
    return parsed.data;
}

/** Capture both read fallback and write identity: the source reads .at(-1) for a missing character. */
function captureTavernHelperRegex(host: RegexHost, option: Data, project = true, characterReadFallback = true) {
    const h = helper(host), selected = h.selection(), session = h.session(), choices = findRegexOptions(option, selected);
    const legacy = option.type === undefined, regexes: Regex[] = [], identities: unknown[] = [];
    const resources = choices.map((choice): RegexResource => {
        if (choice.type === 'global') {
            const current = getRegexSettings(session);
            identities.push([choice, current.revision]);
            return { choice, revision: current.revision, scripts: current.settings.scripts as unknown[] };
        }
        if (choice.type === 'character') {
            // lookupNativeRawCharacter only consumes this minimal host surface.
            const lookup = lookupNativeRawCharacter(host as NativeHelperHost, choice.name), item = lookup.item ?? (characterReadFallback ? lookup.items.at(-1) : undefined);
            const current = item ? readCharacterSync(session, item.id) : null;
            if (current && current.revision !== item!.revision) throw new ApiError(409, 'conflict', 'Character changed during Regex lookup.');
            identities.push([choice, lookup.items.map(item => [item.id, item.avatar, item.name]), lookup.item?.id ?? null, current?.id ?? null, current?.revision ?? null]);
            return { choice, revision: current?.revision ?? null, character: current, writable: !!lookup.item, scripts: current ? arr(rawExtensions(current.raw).regex_scripts) : [] };
        }
        try {
            const current = choice.name === 'in_use' ? activeTavernHelperSourcePreset(session) : readPreset(session, 'chat-completion', choice.name);
            // Active native revisions redact credentials. The bridge fence includes the
            // complete live settings subtree as well, without ever returning it.
            const privateRevision = choice.name === 'in_use' ? crypto.createHash('sha256').update(JSON.stringify(readSettings(session.directories).oai_settings ?? {})).digest('hex') : current.revision;
            identities.push([choice, current.name, 'origin' in current ? current.origin : 'active', current.revision, privateRevision]);
            return { choice, revision: current.revision, preset: current.preset as Data, scripts: arr(record(current.preset.extensions).regex_scripts) };
        } catch (error) {
            if (!(error instanceof ApiError) || error.status !== 404) throw error;
            identities.push([choice, null]);
            return { choice, revision: null, scripts: [] as unknown[] };
        }
    });
    for (const resource of resources) {
        if (resource.scripts.length > 512) throw new ApiError(422, 'storage', 'Stored Tavern Regex scope exceeds the 512-script editor bound. Nothing has been truncated.');
        if (!project) continue;
        for (const raw of resource.scripts) {
            if (!Array.isArray(record(raw).placement)) throw new ApiError(422, 'storage', 'Stored Tavern Regex placement is malformed.');
            const regex = regexToSource(raw);
            if (legacy) regex.scope = resource.choice.type;
            if (!legacy || option.enable_state === undefined || option.enable_state === 'all' || regex.enabled === (option.enable_state === 'enabled')) regexes.push(regex);
        }
    }
    h.sameSelection(selected);
    const revision = crypto.createHash('sha256').update(JSON.stringify([session.handle, session.directories.root, option, [selected.presetName ?? null, selected.characterId ?? null, selected.groupId ?? null, selected.chatId ?? null], identities])).digest('hex');
    return { revision, regexes, resources, selected };
}

/** Detached public source projection; no owner receipt or publication is needed for reads. */
export async function readTavernHelperRegexSnapshot(host: RegexHost, option?: Data): Promise<{ revision: string; regexes: Record<string, unknown>[] }> {
    const snapshot = captureTavernHelperRegex(host, regexOption(option));
    const regexes: Regex[] = publicConfiguration(snapshot.regexes);
    for (const regex of regexes) {
        for (const key of Object.keys(regex)) if (regex[key] === undefined) delete regex[key];
        const destination = record(regex.destination);
        for (const key of Object.keys(destination)) if (destination[key] === undefined) delete destination[key];
    }
    if (!sourceRegexesSchema.safeParse(regexes).success || Buffer.byteLength(JSON.stringify(regexes)) > 2_097_152) throw new ApiError(422, 'storage', 'Stored Tavern Regex source fields exceed the typed editor bounds. Nothing has been truncated.');
    return { revision: snapshot.revision, regexes };
}

/** Prepare every scoped native document before the first write, then fence the whole plan again. */
export async function prepareTavernHelperRegexReplacement(host: RegexHost, option: Data | undefined, expectedRevision: string, values: Record<string, unknown>[]): Promise<{ assertCurrent(): void; publish(): Promise<void> }> {
    const boundOption = regexOption(option);
    const parsed = sourceRegexesSchema.safeParse(detachRegexJson(values, 2_097_152));
    if (!parsed.success || hasCredentialValues(parsed.data)) throw new ApiError(400, 'validation', 'Replacement regexes must contain bounded, typed public source fields only.');
    const regexes: Regex[] = parsed.data;
    for (const regex of regexes) if (regex.script_name === '') regex.script_name = `未命名-${regex.id}`;
    const before = captureTavernHelperRegex(host, boundOption, false), h = helper(host), session = h.session();
    if (typeof expectedRevision !== 'string' || before.revision !== expectedRevision) throw new ApiError(409, 'conflict', 'Tavern Regex resources changed. Inspect them again before replacing them.');
    const assertSelection = () => h.sameSelection(before.selected);
    const partitions = boundOption.type === undefined ? _.partition(regexes, regex => regex.scope === 'global') : null;
    const publications: Array<() => void> = [];
    for (const resource of before.resources) {
        const { choice } = resource;
        const scoped = partitions ? partitions[choice.type === 'global' ? 0 : 1]! : regexes;
        if (scoped.length > 512) throw new ApiError(400, 'validation', 'Each Tavern Regex scope accepts at most 512 scripts.');
        const scripts = scoped.map(regexFromSource);
        if (Buffer.byteLength(JSON.stringify(scripts)) > 1_048_576) throw new ApiError(400, 'validation', 'Each Tavern Regex scope accepts at most 1 MiB of native scripts.');
        if (choice.type === 'global') {
            const prepared = prepareRegexReplacement(session, resource.revision!, scripts);
            publications.push(() => { assertSelection(); prepared.publish(); });
        } else if (choice.type === 'character') {
            if (!resource.writable || !resource.character) {
                if (boundOption.type === undefined) continue;
                throw new ApiError(404, 'not_found', 'No character matches this scoped regex replacement.');
            }
            const current = resource.character, card = clone(current.raw), data = record(card.data ?? card), extensions = rawExtensions(card);
            extensions.regex_scripts = scripts; data.extensions = extensions;
            const publish = prepareCharacterSave(session, { characterId: current.id, card, create: false, expectedRevision: current.revision, assertActive: assertSelection });
            publications.push(publish);
        } else if (resource.revision !== null && resource.preset) {
            const preset = clone(resource.preset), extensions = clone(record(preset.extensions));
            extensions.regex_scripts = scripts; preset.extensions = extensions;
            if (choice.name === 'in_use') {
                const publish = prepareActiveTavernHelperSourcePresetSave(session, { expectedRevision: resource.revision, preset: { extensions } });
                publications.push(() => { assertSelection(); publish(); });
            } else {
                const prepared = prepareTavernHelperSourcePresetCopy(session, choice.name, resource.revision, preset);
                publications.push(() => { assertSelection(); saveTavernHelperSourcePreset(session, choice.name, prepared.preset, resource.revision!); });
            }
        }
    }
    let consumed = false;
    const assertCurrent = () => {
        if (consumed) throw new ApiError(409, 'conflict', 'This regex replacement has already been published or attempted.');
        if (captureTavernHelperRegex(host, boundOption, false).revision !== expectedRevision) throw new ApiError(409, 'conflict', 'Tavern Regex resources or selection changed before publication.');
    };
    assertCurrent();
    return {
        assertCurrent,
        async publish() {
            assertCurrent();
            consumed = true;
            try {
                for (const publish of publications) { assertSelection(); publish(); assertSelection(); }
            } catch {
                throw new ApiError(503, 'unknown', 'Scoped regex publication was attempted, but its complete outcome could not be confirmed. Inspect every targeted resource; do not retry.', { retryable: false });
            }
        },
    };
}

export type SourceRegexType = 'global' | 'character';

function captureSourceRegex(host: RegexHost, type: SourceRegexType) {
    if (type !== 'global' && type !== 'character') throw new ApiError(400, 'validation', 'Invalid native regex source type.');
    const snapshot = captureTavernHelperRegex(host, { type }, false, false);
    const resource = snapshot.resources[0]!;
    if (type === 'character' && (!resource.writable || !resource.character)) throw new ApiError(404, 'not_found', 'No selected character is available for scoped regex saving.');
    // Character scripts remain subject to the current global enablement/grant
    // configuration, even though source saving must never change those grants.
    const globalRevision = getRegexSettings(host.session()).revision;
    const revision = crypto.createHash('sha256').update(JSON.stringify([snapshot.revision, globalRevision])).digest('hex');
    host.assertActive();
    return { ...snapshot, resource, revision };
}

/** Opaque source CAS only: no scripts, credentials, receipts or review side effects. */
export function readTavernHelperSourceRegexSnapshot(host: RegexHost, type: SourceRegexType): { revision: string } {
    return { revision: captureSourceRegex(host, type).revision };
}

/** Prepare one native scope, preserving every unrelated document leaf and permission. */
export function prepareTavernHelperSourceRegexSave(host: RegexHost, type: SourceRegexType, expectedRevision: string, input: unknown): { assertCurrent(): void; publish(): void } {
    const scripts = validateRawRegexScripts(input), before = captureSourceRegex(host, type);
    const assertFence = () => {
        if (captureSourceRegex(host, type).revision !== expectedRevision) throw new ApiError(409, 'conflict', 'Native regex resources, permissions or selection changed. Inspect again before saving.');
    };
    if (before.revision !== expectedRevision) throw new ApiError(409, 'conflict', 'Native regex resources changed. Inspect again before saving.');
    const session = host.session();
    let publish: () => void;
    if (type === 'global') {
        publish = prepareRegexReplacement(session, before.resource.revision!, scripts).publish;
    } else {
        const current = before.resource.character!, card = clone(current.raw), data = record(card.data ?? card), extensions = rawExtensions(card);
        extensions.regex_scripts = scripts;
        data.extensions = extensions;
        publish = prepareCharacterSave(session, { characterId: current.id, card, create: false, expectedRevision: current.revision, assertActive: assertFence });
    }
    let consumed = false;
    const assertCurrent = () => {
        if (consumed) throw new ApiError(409, 'conflict', 'This native regex save has already been published or attempted.');
        assertFence();
    };
    assertCurrent();
    return {
        assertCurrent,
        publish() {
            assertCurrent();
            consumed = true;
            try { publish(); }
            catch { throw new ApiError(503, 'unknown', 'Native regex publication was attempted, but its outcome could not be confirmed. Inspect saved resources; do not retry.', { retryable: false }); }
        },
    };
}

export function characterToSource(character: CharacterDocument) {
    const data = record(character.data);
    const extensions = clone(record(data.extensions));
    if (Array.isArray(extensions.tavern_helper)) extensions.tavern_helper = Object.fromEntries(extensions.tavern_helper as Array<[string, unknown]>);
    if (Array.isArray(extensions.regex_scripts)) extensions.regex_scripts = arr(extensions.regex_scripts).map(regexToSource);
    for (const key of ['TavernHelper_scripts', 'TavernHelper_characterScriptVariables', 'fav', 'talkativeness', 'world', 'depth_prompt', 'pygmalion_id', 'github_repo', 'source_url', 'chub', 'risuai', 'sd_character_prompt']) delete extensions[key];
    return {
        avatar: character.avatar, version: data.character_version ?? '', creator: data.creator ?? '',
        creator_notes: character.raw.creatorcomment ?? data.creator_notes ?? '', worldbook: clone(record(data.extensions).world || null),
        description: character.raw.description ?? data.description ?? '', first_messages: [character.raw.first_mes ?? data.first_mes, ...clone(arr(data.alternate_greetings))],
        extensions,
    };
}
const characterBlobSize = Object.getOwnPropertyDescriptor(Blob.prototype, 'size')!.get!;
const characterBlobArrayBuffer = Blob.prototype.arrayBuffer;
function nativeCharacterImage(avatar: unknown): Promise<Buffer> | undefined {
    if (!(avatar instanceof Blob)) return undefined;
    const size = characterBlobSize.call(avatar);
    if (size > 4 * 1024 * 1024) throw new ApiError(413, 'validation', 'Character image exceeds 4 MiB.');
    return characterBlobArrayBuffer.call(avatar).then(bytes => Buffer.from(bytes));
}

export function characterFromSource(current: Data | null, id: string, input: Data): Data {
    if (input.avatar !== undefined && input.avatar !== null && typeof input.avatar !== 'string') throw new Error('Blob and object avatar fields are unsupported in native character edits; use the revision-checked character avatar endpoint.');
    const raw = current ? clone(current) : { spec: 'chara_card_v2', spec_version: '2.0', data: {} };
    const data = record(raw.data ?? raw);
    const extensionPatch = record(input.extensions);
    const extensions = { ...rawExtensions(raw), ...extensionPatch };
    if (Array.isArray(extensionPatch.regex_scripts)) extensions.regex_scripts = arr(extensionPatch.regex_scripts).map(item => regexFromSource(item as Regex));
    if (input.worldbook !== undefined) {
        if (input.worldbook === null || input.worldbook === '') delete extensions.world;
        else extensions.world = input.worldbook;
    }
    data.name = text(data.name ?? raw.name, id);
    const description = input.description ?? data.description;
    if (description !== undefined) {
        data.description = description;
        if (Object.hasOwn(raw, 'description')) raw.description = description;
    }
    const messages = input.first_messages as unknown[] | null | undefined;
    data.first_mes = (messages?.[0] ?? data.first_mes) || '';
    data.alternate_greetings = (messages?.slice(1) ?? data.alternate_greetings) || [];
    if (Object.hasOwn(raw, 'first_mes')) raw.first_mes = data.first_mes;
    const version = input.version ?? data.character_version;
    if (version !== undefined) data.character_version = version;
    const creator = input.creator ?? data.creator;
    if (creator !== undefined) data.creator = creator;
    const notes = input.creator_notes ?? data.creator_notes;
    if (notes !== undefined) {
        data.creator_notes = notes;
        if (Object.hasOwn(raw, 'creatorcomment')) raw.creatorcomment = notes;
    }
    data.extensions = extensions;
    raw.name = data.name;
    return raw;
}

const getExtensionType = (host: NativeHelperHost, extensionId: unknown): 'local' | 'global' | 'system' | null => {
    if (typeof extensionId !== 'string') return null;
    const type = listExtensions(host.session()).find(({ id, type }) => {
        if (id === extensionId) return true;
        if (type === 'system' || !extensionId.includes('/')) return id.endsWith(extensionId);
        // Helper matches suffixes of public extensionTypes keys, not storage scopes.
        return ('third-party/' + id.slice(id.indexOf('/') + 1)).endsWith(extensionId);
    })?.type;
    return type === 'local' || type === 'global' || type === 'system' ? type : null;
};

const builtinPromptDefaultOrder = ['world_info_before', 'persona_description', 'char_description', 'char_personality', 'scenario', 'world_info_after', 'dialogue_examples', 'chat_history', 'user_input'];
const tavernHelperExtensionId = 'JS-Slash-Runner';

const defaultPreset = {
    settings: {
        max_context: 2_000_000, max_completion_tokens: 300, reply_count: 1, should_stream: false,
        temperature: 1, frequency_penalty: 0, presence_penalty: 0, repetition_penalty: 1, top_p: 1, min_p: 0, top_k: 0, top_a: 0,
        seed: -1, squash_system_messages: false, reasoning_effort: 'auto', request_thoughts: false, request_images: false,
        enable_function_calling: false, enable_web_search: false, allow_sending_images: 'disabled', allow_sending_videos: false,
        character_name_prefix: 'none', wrap_user_messages_in_quotes: false,
    },
    prompts: [
        ['worldInfoBefore', 'World Info (before) - 角色定义之前', 'system'], ['personaDescription', 'Persona Description - 玩家描述', 'system'],
        ['charDescription', 'Char Description - 角色描述', 'system'], ['charPersonality', 'Char Personality - 角色性格', 'system'], ['scenario', 'Scenario - 情景', 'system'],
        ['worldInfoAfter', 'World Info (after) - 角色定义之后', 'system'], ['dialogueExamples', 'Chat Examples - 对话示例', 'system'], ['chatHistory', 'Chat History - 聊天记录', 'system'],
    ].map(([id, name, role]) => ({ id, name, enabled: true, position: { type: 'relative' }, role })),
    prompts_unused: [] as Data[], extensions: { tavern_helper: { scripts: [], variables: {} } },
};
function nativePromptToSource(rawValue: unknown, promptOrder: Data[]): Data {
    const raw = record(rawValue), id = raw.identifier == null ? crypto.randomUUID() : text(raw.identifier);
    const placeholder = raw.marker === true;
    const system = raw.system_prompt === true && (raw.marker === undefined || raw.marker === false);
    const normal = raw.system_prompt === false && (raw.marker === undefined || raw.marker === false);
    const ordered = promptOrder.find(item => item.identifier === id);
    const result: Data = {
        id, name: text(raw.name, 'unnamed'), enabled: typeof ordered?.enabled === 'boolean' ? ordered.enabled : raw.enabled !== false,
        role: text(raw.role, 'system'),
    };
    if (normal || placeholder) {
        result.position = { type: number(raw.injection_position) === 1 ? 'in_chat' : 'relative', ...(number(raw.injection_position) === 1 ? { depth: number(raw.injection_depth, 4), order: number(raw.injection_order, 100) } : {}) };
    }
    if (normal || system) result.content = text(raw.content);
    if (raw.extra) result.extra = clone(raw.extra);
    promptExtras.set(result, clone(raw));
    return result;
}
function sourcePromptToNative(value: Data, id: string, previous: Data = {}) {
    const old = promptExtras.get(value) ?? previous;
    const placeholder = PRESET_PLACEHOLDER_IDS.has(id);
    const system = PRESET_SYSTEM_IDS.has(id);
    const position = record(value.position);
    const result: Data = {
        ...clone(old), identifier: id, name: text(value.name, 'unnamed'), enabled: value.enabled !== false,
        role: text(value.role, 'system'), system_prompt: system || placeholder, marker: placeholder, forbid_overrides: false,
    };
    if (placeholder) delete result.content;
    else result.content = value.content;
    if (!system && id !== 'dialogueExamples' && id !== 'chatHistory') {
        result.injection_position = position.type === 'in_chat' ? 1 : 0;
        result.injection_depth = number(position.depth, 4);
        result.injection_order = number(position.order, 100);
    } else {
        delete result.injection_position; delete result.injection_depth; delete result.injection_order;
    }
    if (value.extra) result.extra = clone(value.extra);
    else delete result.extra;
    return result;
}
export function presetToSource(rawValue: unknown, inUse = false): Data {
    const raw = record(rawValue);
    const promptOrder = arr(raw.prompt_order).map(record).find(order => number(order.character_id) === 100001);
    const order = arr(promptOrder?.order).map(record);
    const allPrompts = arr(raw.prompts).map(prompt => nativePromptToSource(prompt, order));
    const usedIds = order.map(entry => text(entry.identifier));
    const used = usedIds.map(id => allPrompts.find(prompt => prompt.id === id)).filter((item): item is Data => !!item);
    const unused = allPrompts.filter(prompt => !usedIds.includes(text(prompt.id)));
    const extensions = clone(record(raw.extensions));
    extensions.regex_scripts ??= [];
    if (Array.isArray(extensions.regex_scripts)) extensions.regex_scripts = arr(extensions.regex_scripts).map(regexToSource);
    const numeric = (key: string, fallback = 0, activeKey?: string): number => {
        const activeValue = inUse && activeKey ? raw[activeKey] : undefined;
        const value = activeValue === undefined ? raw[key] : activeValue;
        const projected = value === undefined ? fallback : Number(value);
        if (!Number.isFinite(projected)) throw new Error(`Preset setting '${key}' must project to a finite number.`);
        return projected;
    };
    return {
        settings: {
            max_context: numeric('openai_max_context'), max_completion_tokens: numeric('openai_max_tokens'), reply_count: numeric('n', 1),
            should_stream: Boolean(raw.stream_openai), temperature: numeric('temperature', 1, 'temp_openai'),
            frequency_penalty: numeric('frequency_penalty', 0, 'freq_pen_openai'),
            presence_penalty: numeric('presence_penalty', 0, 'pres_pen_openai'),
            repetition_penalty: numeric('repetition_penalty', 1, 'repetition_penalty_openai'),
            top_p: numeric('top_p', 1, 'top_p_openai'), min_p: numeric('min_p', 0, 'min_p_openai'),
            top_k: numeric('top_k', 0, 'top_k_openai'), top_a: numeric('top_a', 0, 'top_a_openai'),
            seed: numeric('seed', -1), squash_system_messages: Boolean(raw.squash_system_messages),
            reasoning_effort: String(raw.reasoning_effort), request_thoughts: Boolean(raw.show_thoughts), request_images: Boolean(raw.request_images),
            enable_function_calling: Boolean(raw.function_calling), enable_web_search: Boolean(raw.enable_web_search),
            allow_sending_images: raw.image_inlining ? String(raw.inline_image_quality) : 'disabled', allow_sending_videos: Boolean(raw.video_inlining),
            character_name_prefix: ({ '-1': 'none', '0': 'default', '2': 'content', '1': 'completion' } as Record<string, string>)[String(Number(raw.names_behavior))],
            wrap_user_messages_in_quotes: Boolean(raw.wrap_in_quotes),
        }, prompts: used, prompts_unused: unused, extensions,
    };
}
const PRESET_SOURCE_SETTINGS: Record<string, string> = {
    max_context: 'openai_max_context', max_completion_tokens: 'openai_max_tokens', reply_count: 'n', should_stream: 'stream_openai',
    temperature: 'temperature', frequency_penalty: 'frequency_penalty', presence_penalty: 'presence_penalty', repetition_penalty: 'repetition_penalty',
    top_p: 'top_p', min_p: 'min_p', top_k: 'top_k', top_a: 'top_a', seed: 'seed', squash_system_messages: 'squash_system_messages',
    reasoning_effort: 'reasoning_effort', request_thoughts: 'show_thoughts', request_images: 'request_images', enable_function_calling: 'function_calling',
    enable_web_search: 'enable_web_search', allow_sending_videos: 'video_inlining', wrap_user_messages_in_quotes: 'wrap_in_quotes',
};

function presetFromSource(value: Data, base: Data = {}): Data {
    if (!Array.isArray(value.prompts) || !Array.isArray(value.prompts_unused)) throw new Error('Preset prompts and prompts_unused must be arrays.');
    const preset = clone(base);
    const settings = record(value.settings);
    for (const [source, target] of Object.entries(PRESET_SOURCE_SETTINGS)) {
        if (settings[source] !== undefined) preset[target] = clone(settings[source]);
    }
    const prefix = text(settings.character_name_prefix);
    if (settings.allow_sending_images !== undefined) {
        preset.image_inlining = settings.allow_sending_images !== 'disabled';
        preset.inline_image_quality = settings.allow_sending_images === 'disabled' ? 'auto' : settings.allow_sending_images;
    }
    preset.names_behavior = ({ none: -1, default: 0, content: 2, completion: 1 } as Record<string, number>)[prefix];
    preset.max_context_unlocked = true;
    for (const [source, target] of Object.entries(PRESET_SOURCE_SETTINGS)) {
        const alias = (PRESET_SETTING_KEYS as Record<string, string>)[target];
        if (alias && alias !== target && settings[source] !== undefined) preset[alias] = clone(settings[source]);
    }
    const previousPrompts = new Map(arr(preset.prompts).map(value => { const prompt = record(value); return [text(prompt.identifier), prompt] as const; }));
    const ids = new Set<string>();
    const normalizeIds = (values: unknown[]): Data[] => values.map(value => {
        const prompt = record(value), id = text(prompt.id);
        if (!ids.has(id)) { ids.add(id); return prompt; }
        if (PRESET_SYSTEM_IDS.has(id) || PRESET_PLACEHOLDER_IDS.has(id)) throw new Error(`Preset contains duplicate system or placeholder prompt '${id}'.`);
        const duplicate = { ...prompt, id: crypto.randomUUID() };
        promptExtras.set(duplicate, promptExtras.get(prompt) ?? previousPrompts.get(id) ?? {});
        ids.add(duplicate.id);
        return duplicate;
    });
    const activePrompts = normalizeIds(arr(value.prompts)), unusedPrompts = normalizeIds(arr(value.prompts_unused));
    const prompts = [...activePrompts, ...unusedPrompts].map(prompt => sourcePromptToNative(prompt, text(prompt.id), previousPrompts.get(text(prompt.id))));
    const order = activePrompts.map(prompt => ({ identifier: text(prompt.id), enabled: prompt.enabled !== false }));
    const oldOrders = arr(preset.prompt_order).map(record).filter(item => number(item.character_id) !== 100001);
    preset.prompts = prompts;
    preset.prompt_order = [...oldOrders, { character_id: 100001, order }];
    const extensionPatch = clone(record(value.extensions));
    if (Array.isArray(extensionPatch.regex_scripts) && Object.hasOwn(record(extensionPatch.regex_scripts[0]), 'source')) extensionPatch.regex_scripts = extensionPatch.regex_scripts.map(script => regexFromSource(script as Regex));
    preset.extensions = extensionPatch;
    value.prompts = activePrompts;
    value.prompts_unused = unusedPrompts;
    return preset;
}

/** Prepare source-shaped edits once; callers retain their own lifecycle/ownership fence. */
export function prepareTavernHelperPresetSave(session: Parameters<typeof activeTavernHelperSourcePreset>[0], name: string, value: Data = clone(defaultPreset), expectedRevision?: string) {
    if (name === 'in_use') {
        const existing = activeTavernHelperSourcePreset(session);
        const before = presetToSource(existing.preset, true);
        const preset = presetFromSource(value, record(existing.preset));
        const newSettings = record(value.settings);
        const patch: Data = {};
        // Source writes every converted public setting, even if its normalized
        // projection is unchanged (for example stored null -> numeric zero).
        for (const [source, target] of Object.entries(PRESET_SOURCE_SETTINGS)) {
            if (newSettings[source] !== undefined) patch[target] = preset[target];
        }
        if (newSettings.allow_sending_images !== undefined) {
            patch.image_inlining = preset.image_inlining;
            patch.inline_image_quality = preset.inline_image_quality;
        }
        patch.names_behavior = preset.names_behavior;
        patch.max_context_unlocked = true;
        if (value.extensions !== undefined && JSON.stringify(value.extensions) !== JSON.stringify(before.extensions)) patch.extensions = preset.extensions;
        // The Helper projection omits native flags such as forbid_overrides.
        // Saving still applies the source conversion when no prompt was edited.
        if (JSON.stringify(preset.prompts) !== JSON.stringify(existing.preset.prompts) || JSON.stringify(preset.prompt_order) !== JSON.stringify(existing.preset.prompt_order)) {
            patch.prompts = preset.prompts; patch.prompt_order = preset.prompt_order;
        }
        return { name: existing.name, commit: () => saveActiveTavernHelperSourcePreset(session, { expectedRevision: expectedRevision ?? existing.revision, preset: patch }) };
    }
    let base: Data = {};
    let revision = expectedRevision;
    try {
        const existing = readPreset(session, 'chat-completion', name);
        revision ??= existing.revision;
        base = record(existing.preset);
    } catch (error) { if (record(error).status !== 404) throw error; }
    const preset = presetFromSource(value, base);
    return { name, commit: () => saveTavernHelperSourcePreset(session, name, preset, revision) };
}

/** New browser presets never acquire an existing file's private fields or overwrite authority. */
export function createTavernHelperPreset(session: Parameters<typeof activeTavernHelperSourcePreset>[0], name: string, value: Data = clone(defaultPreset)) {
    return saveTavernHelperSourcePreset(session, name, presetFromSource(value));
}

function parseRegexKey(value: unknown): string | RegExp {
    return parseRegexFromString(value) ?? value as string;
}
const defaultImplicit = {
    addMemo: true, matchPersonaDescription: false, matchCharacterDescription: false, matchCharacterPersonality: false,
    matchCharacterDepthPrompt: false, matchScenario: false, matchCreatorNotes: false, group: '', groupOverride: false,
    groupWeight: 100, caseSensitive: null, matchWholeWords: null, useGroupScoring: null, automationId: '',
    ignoreBudget: false, outletName: '', triggers: [], characterFilter: { isExclude: false, names: [], tags: [] },
};
function worldEntryLabel(labels: Record<number, string>, value: unknown) {
    return (typeof value === 'number' || typeof value === 'string') && Object.hasOwn(labels, value) ? labels[Number(value)] : undefined;
}

// Only the browser DTO requires a complete record. Native scripts see sparse
// fields as stored; defaults are applied on write, not when reading the book.
function worldEntryToSource(rawValue: unknown, wire = false): WorldEntry {
    const raw = record(rawValue);
    const logic = worldEntryLabel({ 0: 'and_any', 1: 'not_all', 2: 'not_any', 3: 'and_all' }, raw.selectiveLogic) ?? (wire ? 'and_any' : undefined);
    const positions: Record<number, string> = { 0: 'before_character_definition', 1: 'after_character_definition', 2: 'before_author_note', 3: 'after_author_note', 4: 'at_depth', 5: 'before_example_messages', 6: 'after_example_messages', 7: 'outlet' };
    const type = worldEntryLabel(positions, raw.position) ?? (wire ? 'before_character_definition' : undefined);
    const role = worldEntryLabel({ 0: 'system', 1: 'user', 2: 'assistant' }, raw.role ?? 0) ?? (wire ? 'system' : undefined);
    const result: WorldEntry = {
        uid: wire ? number(raw.uid) : typeof raw.uid === 'number' ? raw.uid : undefined,
        name: wire ? text(raw.comment) : raw.comment, enabled: !raw.disable,
        strategy: { type: raw.constant ? 'constant' : raw.vectorized ? 'vectorized' : 'selective', keys: arr(raw.key).map(parseRegexKey),
            keys_secondary: { logic, keys: arr(raw.keysecondary).map(parseRegexKey) }, scan_depth: raw.scanDepth == null ? 'same_as_global' : raw.scanDepth },
        position: { type, role, depth: wire ? number(raw.depth, 4) : raw.depth, order: wire ? number(raw.order, 100) : raw.order },
        content: wire ? text(raw.content) : raw.content, probability: raw.useProbability ? (wire ? number(raw.probability, 100) : raw.probability) : 100,
        recursion: { prevent_incoming: wire ? bool(raw.excludeRecursion) : raw.excludeRecursion, prevent_outgoing: wire ? bool(raw.preventRecursion) : raw.preventRecursion, delay_until: numberOrNull(raw.delayUntilRecursion) },
        effect: { sticky: numberOrNull(raw.sticky), cooldown: numberOrNull(raw.cooldown), delay: numberOrNull(raw.delay) },
        ...Object.fromEntries(Object.keys(defaultImplicit).filter(key => Object.hasOwn(raw, key)).map(key => [key, clone(raw[key])])),
        ...(raw.extra ? { extra: clone(raw.extra) } : {}),
    };
    return result;
}
function numberOrNull(value: unknown): number | null { return typeof value === 'number' && value > 0 ? value : null; }
function worldEntryKeys(keys: unknown) {
    if (keys == null) return [];
    if (!Array.isArray(keys)) throw new TypeError('Worldbook keys must be an array.');
    return keys.map(_.toString);
}
function worldEntryFromSource(value: WorldEntry, displayIndex: number): Data {
    const strategy = record(value.strategy), secondary = record(strategy.keys_secondary), position = record(value.position), recursion = record(value.recursion), effect = record(value.effect);
    const logic = ({ and_any: 0, not_all: 1, not_any: 2, and_all: 3 } as Record<string, number>)[text(secondary.logic)] ?? 0;
    const pos = ({ before_character_definition: 0, after_character_definition: 1, before_author_note: 2, after_author_note: 3, at_depth: 4, before_example_messages: 5, after_example_messages: 6, outlet: 7 } as Record<string, number>)[text(position.type)] ?? 4;
    const role = ({ system: 0, user: 1, assistant: 2 } as Record<string, number>)[text(position.role)] ?? 0;
    const known: Data = {
        uid: value.uid, displayIndex, comment: text(value.name), disable: value.enabled === false,
        constant: strategy.type ? strategy.type === 'constant' : true,
        selective: strategy.type === 'selective',
        vectorized: strategy.type === 'vectorized',
        key: worldEntryKeys(strategy.keys), keysecondary: worldEntryKeys(secondary.keys), selectiveLogic: logic,
        scanDepth: strategy.scan_depth == null || strategy.scan_depth === 'same_as_global' ? null : strategy.scan_depth, position: pos, role, depth: number(position.depth, 4), order: number(position.order, 100),
        content: text(value.content), useProbability: true, probability: number(value.probability, 100),
        excludeRecursion: bool(recursion.prevent_incoming), preventRecursion: bool(recursion.prevent_outgoing), delayUntilRecursion: recursion.delay_until ?? false,
        sticky: effect.sticky ?? null, cooldown: effect.cooldown ?? null, delay: effect.delay ?? null,
    };
    _.merge(known, defaultImplicit, _.pick(value, Object.keys(defaultImplicit)));
    if (value.extra) known.extra = clone(value.extra);
    return known;
}
function loreEntryToSource(rawValue: unknown): LoreEntry {
    const raw = record(rawValue);
    const keys = clone(raw.key), filters = clone(raw.keysecondary);
    return {
        uid: raw.uid as number | undefined, display_index: raw.displayIndex as number | undefined, comment: raw.comment, enabled: !raw.disable,
        type: raw.constant ? 'constant' : raw.vectorized ? 'vectorized' : 'selective',
        position: ({ 0: 'before_character_definition', 1: 'after_character_definition', 2: 'before_author_note', 3: 'after_author_note', 5: 'before_example_messages', 6: 'after_example_messages' } as Record<number, string>)[raw.position as number] ?? (raw.role === 1 ? 'at_depth_as_user' : raw.role === 2 ? 'at_depth_as_assistant' : 'at_depth_as_system'),
        depth: raw.position === 4 ? raw.depth : null, order: raw.order, probability: raw.probability,
        key: keys, keys, logic: ({ 0: 'and_any', 1: 'not_all', 2: 'not_any', 3: 'and_all' } as Record<number, string>)[raw.selectiveLogic as number],
        filter: filters, filters, scan_depth: raw.scanDepth ?? 'same_as_global',
        case_sensitive: raw.caseSensitive ?? 'same_as_global', match_whole_words: raw.matchWholeWords ?? 'same_as_global', use_group_scoring: raw.useGroupScoring ?? 'same_as_global',
        automation_id: raw.automationId || null, exclude_recursion: raw.excludeRecursion, prevent_recursion: raw.preventRecursion,
        delay_until_recursion: raw.delayUntilRecursion, content: raw.content, group: raw.group, group_prioritized: raw.groupOverride,
        group_weight: raw.groupWeight, sticky: raw.sticky || null, cooldown: raw.cooldown || null, delay: raw.delay || null,
    };
}
const defaultLoreEntry: Data = {
    key: [], keysecondary: [], comment: '', content: '', constant: false, vectorized: false, selective: true, selectiveLogic: 0,
    addMemo: true, order: 100, position: 0, disable: false, excludeRecursion: false, preventRecursion: false,
    matchPersonaDescription: false, matchCharacterDescription: false, matchCharacterPersonality: false,
    matchCharacterDepthPrompt: false, matchScenario: false, matchCreatorNotes: false, delayUntilRecursion: 0,
    probability: 100, useProbability: true, depth: 4, group: '', groupOverride: false, groupWeight: 100,
    scanDepth: null, caseSensitive: null, matchWholeWords: null, useGroupScoring: null, automationId: '', role: 0,
    sticky: null, cooldown: null, delay: null,
};
const loreEntryFields: Record<string, string> = {
    uid: 'uid', display_index: 'displayIndex', comment: 'comment', order: 'order', probability: 'probability',
    keys: 'key', filters: 'keysecondary', exclude_recursion: 'excludeRecursion', prevent_recursion: 'preventRecursion',
    delay_until_recursion: 'delayUntilRecursion', content: 'content', group: 'group', group_prioritized: 'groupOverride', group_weight: 'groupWeight',
};
const loreEntryTransformers: Record<string, (value: unknown) => Data> = {
    enabled: value => ({ disable: !value }),
    type: value => ({ constant: value === 'constant', vectorized: value === 'vectorized' }),
    position: value => ({
        position: ({ before_character_definition: 0, after_character_definition: 1, before_author_note: 2, after_author_note: 3, before_example_messages: 5, after_example_messages: 6, at_depth_as_system: 4, at_depth_as_user: 4, at_depth_as_assistant: 4 } as Record<string, number>)[String(value)],
        role: ({ at_depth_as_system: 0, at_depth_as_user: 1, at_depth_as_assistant: 2 } as Record<string, number>)[String(value)] ?? null,
    }),
    depth: value => ({ depth: value === null ? 4 : value }),
    logic: value => ({ selectiveLogic: ({ and_any: 0, not_all: 1, not_any: 2, and_all: 3 } as Record<string, number>)[String(value)] }),
    scan_depth: value => ({ scanDepth: value === 'same_as_global' ? null : value }),
    case_sensitive: value => ({ caseSensitive: value === 'same_as_global' ? null : value }),
    match_whole_words: value => ({ matchWholeWords: value === 'same_as_global' ? null : value }),
    use_group_scoring: value => ({ useGroupScoring: value === 'same_as_global' ? null : value }),
    automation_id: value => ({ automationId: value === null ? '' : value }),
    sticky: value => ({ sticky: value === null ? 0 : value }),
    cooldown: value => ({ cooldown: value === null ? 0 : value }),
    delay: value => ({ delay: value === null ? 0 : value }),
};
function loreEntryFromSource(value: LoreEntry): Data {
    const result = _.merge({}, defaultLoreEntry);
    for (const [key, field] of Object.entries(value)) {
        if (field === undefined) continue;
        if (Object.hasOwn(loreEntryFields, key)) _.merge(result, { [loreEntryFields[key]]: field });
        else if (Object.hasOwn(loreEntryTransformers, key)) _.merge(result, loreEntryTransformers[key](field));
    }
    return result;
}
function bookData(entries: unknown[]) {
    const maxUid = 1_000_000;
    const map: Data = {};
    // Resume repeated collision walks: occupied IDs only grow during this conversion.
    const collisions = new Map<number, { uid: number; collision: number }>();
    const ids = new Set<number>();
    for (const [index, value] of entries.entries()) {
        const item = record(value) as WorldEntry;
        let uid = item.uid === undefined ? _.random(0, maxUid - 1) : item.uid;
        const start = uid, previous = collisions.get(start);
        let collision = previous?.collision ?? 1;
        uid = previous?.uid ?? uid;
        while (ids.has(uid)) {
            uid = (uid + collision * collision) % maxUid;
            ++collision;
        }
        ids.add(uid);
        collisions.set(start, { uid, collision });
        map[String(uid)] = worldEntryFromSource({ ...item, uid }, index);
    }
    return { entries: map };
}
function loreBookData(entries: unknown[]) {
    const map: Data = {};
    const ids = new Set<number>();
    let next = _.max(entries.map(value => (record(value) as LoreEntry).display_index ?? -1)) ?? -1;
    for (const value of entries) {
        const item = record(value) as LoreEntry;
        let uid = item.uid === undefined ? _.random(0, 999_999) : item.uid;
        let collision = 1;
        while (ids.has(uid)) {
            uid = (uid + collision * collision) % 1_000_000;
            ++collision;
        }
        ids.add(uid);
        const displayIndex = typeof item.display_index === 'number' ? item.display_index : ++next;
        map[String(uid)] = loreEntryFromSource({ ...item, uid, display_index: displayIndex });
    }
    return { entries: map };
}

function readBoundedWorldbook(session: HeadlessSession, name: string): WorldBookDocument | null {
    listWorldBooks(session);
    try { return getWorldBook(session, name); }
    catch (error) {
        if (error instanceof ApiError && error.status === 404) return null;
        throw error;
    }
}

/** Raw ST books are not Helper entry arrays. Only a loaded draft can replace existing bytes. */
export function createSourceWorldInfo(host: NativeHelperHost) {
    type Draft = { name: string; revision: string | null; protected: boolean };
    const drafts = new WeakMap<object, Draft>();
    const names = () => { host.assertActive(); return listWorldBooks(host.session()).books.map(item => item.name); };
    let pending: { name: string; book: Data; draft: Draft; timer: NodeJS.Timeout } | undefined;
    function clearPending() {
        if (!pending) return;
        clearTimeout(pending.timer);
        pending = undefined;
    }
    host.own?.(clearPending);
    async function publish(draft: Draft, book: Data) {
        host.assertActive();
        const committed = saveWorldBook(host.session(), draft.name, { expectedRevision: draft.revision, book }, () => { host.assertActive(); clearPending(); });
        draft.revision = committed.revision;
        await host.emit(event_types.WORLDINFO_UPDATED, [draft.name, committed.book]);
        host.assertActive();
    }
    return {
        getWorldInfoNames: names,
        convertCharacterBook(characterBook: Data) {
            host.assertActive();
            if (!Array.isArray(characterBook?.entries) || characterBook.entries.length > 20000) throw new Error('Character book requires an array of at most 20000 entries.');
            // The converter assigns missing source IDs. Detach template arrays and omit undefined optional fields as on disk.
            const json = JSON.stringify(convertCharacterBook(characterBook));
            if (Buffer.byteLength(json) > 4_194_304) throw new Error('Converted World Info book exceeds 4 MiB.');
            return JSON.parse(json);
        },
        async updateWorldInfoList() { names(); },
        async loadWorldInfo(name: string) {
            host.assertActive();
            if (!name) return;
            if (pending?.name === name) {
                const copy = clone(pending.book);
                drafts.set(copy, { ...pending.draft });
                return copy;
            }
            const current = readBoundedWorldbook(host.session(), name);
            const book = current?.book ?? { entries: {} };
            const sensitive = hasCredentialValues(book);
            const copy: Data = sensitive ? publicConfiguration(book) : book;
            drafts.set(copy, { name, revision: current?.revision ?? null, protected: sensitive });
            return copy;
        },
        async saveWorldInfo(name: string, data: Data, immediately = false) {
            host.assertActive();
            if (!name || !data) return;
            const loaded = drafts.get(data);
            if (loaded?.protected) throw new Error('A redacted World Info draft cannot be saved.');
            const draft = loaded?.name === name ? loaded : { name, revision: null, protected: false };
            const book = clone(data);
            const seen = new Set<object>();
            function validate(value: unknown, depth: number) {
                if (depth > 128) throw new Error('World Info nesting exceeds 128 levels.');
                if (value === null || typeof value === 'string' || typeof value === 'boolean' || typeof value === 'number' && Number.isFinite(value)) return;
                if (typeof value !== 'object' || seen.has(value) || !Array.isArray(value) && !_.isPlainObject(value)) throw new Error('World Info requires a JSON document.');
                seen.add(value);
                if (Array.isArray(value)) {
                    for (const child of value) validate(child, depth + 1);
                } else {
                    for (const child of Object.values(value)) validate(child, depth + 1);
                }
                seen.delete(value);
            }
            validate(book, 0);
            if (hasCredentialValues(book)) throw new Error('World Info cannot contain credentials.');
            host.assertActive();
            // The source uses one relaxed debounce. Never discard a valid pending save for an invalid edit.
            if (immediately) {
                await publish(draft, book);
            } else {
                preflightWorldBookSave(host.session(), name, { book, expectedRevision: draft.revision });
                clearPending();
                const timer = setTimeout(() => {
                    pending = undefined;
                    void publish(draft, book).catch(error => host.diagnostic(error instanceof Error ? error.message : 'World Info save failed.'));
                }, 1000);
                pending = { name, book, draft, timer };
            }
            if (!loaded) drafts.set(data, draft);
        },
    };
}

/** Native source conversion owns modern display ordering and legacy UID/storage enumeration. */
export type TavernHelperWorldbookSnapshot = { name: string; revision: string | null; entries: WorldEntry[] };
export function readTavernHelperWorldbookSnapshot(session: HeadlessSession, name: string, format?: 'legacy' | 'revision'): TavernHelperWorldbookSnapshot {
    const value = readBoundedWorldbook(session, name);
    return { name, revision: value?.revision ?? null, entries: !value || format === 'revision' ? [] : format === 'legacy' ? Object.values(record(value.book.entries)).map(loreEntryToSource) : _.sortBy(record(value.book.entries), 'displayIndex').map(raw => worldEntryToSource(raw, true)) };
}

export type TavernHelperWorldbookMutationMethod = 'create' | 'upsert' | 'replace' | 'replace-legacy' | 'import-raw' | 'delete';
export type PreparedTavernHelperWorldbookMutation = {
    changed: boolean;
    value?: boolean;
    assertCurrent(): void;
    publish(): WorldBookDocument | void;
};

/** Source raw imports pick only native entries; no helper entry projection may touch them. */
function rawWorldbookData(content: unknown): Data {
    if (typeof content !== 'string' || Buffer.byteLength(content, 'utf8') > 4_194_304) throw new ApiError(400, 'validation', 'Raw Worldbook JSON must be a string of at most 4 MiB.');
    let parsed: unknown;
    try { parsed = JSON.parse(content); }
    catch { throw new ApiError(400, 'validation', 'Raw Worldbook content must be valid JSON.'); }
    return { entries: record(parsed).entries };
}

/** Prepare and validate complete native bytes without emitting events or publishing partial state. */
export function prepareTavernHelperWorldbookMutation(session: HeadlessSession, method: TavernHelperWorldbookMutationMethod, name: string, expectedRevision: string | null, input: WorldEntry[] | string = []): PreparedTavernHelperWorldbookMutation {
    const catalogRevision = JSON.stringify(listWorldBooks(session));
    const current = readBoundedWorldbook(session, name);
    const assertRevision = () => {
        if ((readBoundedWorldbook(session, name)?.revision ?? null) !== expectedRevision) throw new ApiError(409, 'conflict', 'Worldbook changed after inspection. Your entries have not been applied.');
    };
    assertRevision();
    const exists = current !== null;
    const replacing = method === 'replace' || method === 'replace-legacy';
    if (replacing && !exists) throw new ApiError(404, 'not_found', 'Worldbook does not exist.');
    const changed = !(method === 'create' && exists || method === 'delete' && !exists);
    const value = replacing || method === 'import-raw' ? {} : { value: method === 'delete' ? exists : !exists };
    let book: Data | undefined;
    if (changed && method !== 'delete') {
        if (method === 'import-raw') book = rawWorldbookData(input);
        else {
            if (!Array.isArray(input)) throw new ApiError(400, 'validation', 'Worldbook source entries must be an array.');
            book = method === 'replace-legacy' ? loreBookData(input) : bookData(input);
        }
    }
    const body = book ? { expectedRevision, book } : undefined;
    const assertCurrent = () => {
        assertRevision();
        if (JSON.stringify(listWorldBooks(session)) !== catalogRevision) throw new ApiError(409, 'conflict', 'Worldbook catalog changed after preparation. Your entries have not been applied.');
        if (!changed) return;
        if (body) preflightWorldBookSave(session, name, body);
        else preflightWorldBookDeletion(session, name, expectedRevision!);
    };
    assertCurrent();
    return { changed, ...value, assertCurrent, publish() {
        if (!changed) return;
        let started = false;
        const beforePublish = () => { started = true; };
        try {
            if (body) return saveWorldBook(session, name, body, beforePublish);
            else deleteWorldBook(session, name, expectedRevision!, beforePublish);
        } catch (error) {
            if (!started && error instanceof ApiError) throw error;
            throw new ApiError(503, 'unknown', 'Native Worldbook publication could not be confirmed. Inspect saved state; do not retry.');
        }
    } };
}

/** Detached source-format scan, budget and binding settings. */
export function readTavernHelperLorebookSettings(session: HeadlessSession) {
    return lorebookSettingsFromNative(getWorldSettings(session).settings);
}

function lorebookSettingsFromNative(settings: Data) {
    const wi = record(settings.world_info), global = arr(wi.globalSelect).filter((item): item is string => typeof item === 'string');
    return {
        selected_global_lorebooks: global, scan_depth: number(settings.world_info_depth, 2), context_percentage: number(settings.world_info_budget ?? 25),
        budget_cap: number(settings.world_info_budget_cap), min_activations: number(settings.world_info_min_activations),
        max_depth: number(settings.world_info_min_activations_depth_max), max_recursion_steps: number(settings.world_info_max_recursion_steps),
        insertion_strategy: ({ 0: 'evenly', 1: 'character_first', 2: 'global_first' } as Record<number, string>)[number(settings.world_info_character_strategy, 1)] ?? 'evenly',
        include_names: bool(settings.world_info_include_names ?? true), recursive: bool(settings.world_info_recursive), case_sensitive: bool(settings.world_info_case_sensitive),
        match_whole_words: bool(settings.world_info_match_whole_words), use_group_scoring: bool(settings.world_info_use_group_scoring), overflow_alert: bool(settings.world_info_overflow_alert),
    };
}

/** Prepare the source setter once; array selections deliberately are not deep-compared. */
export function prepareTavernHelperLorebookSettingsMutation(session: HeadlessSession, patch: Data, assertActive: () => void): PreparedTavernHelperWorldbookMutation {
    if (patch == null) throw new TypeError('Lorebook settings must be an object.');
    const doc = getWorldSettings(session), currentApi: Data = lorebookSettingsFromNative(doc.settings);
    patch = _.omitBy(patch, (value, key) => value === undefined || !Object.hasOwn(currentApi, key) || value === currentApi[key]);
    // Source property getters run once, before this cancellation boundary, even for no-ops.
    assertActive();
    if (Object.keys(patch).length === 0) return { changed: false, assertCurrent: assertActive, publish() {} };
    const settings = clone(doc.settings);
    const scalars: Record<string, string> = {
        scan_depth: 'world_info_depth', min_activations: 'world_info_min_activations', max_depth: 'world_info_min_activations_depth_max',
        max_recursion_steps: 'world_info_max_recursion_steps', include_names: 'world_info_include_names', recursive: 'world_info_recursive',
        case_sensitive: 'world_info_case_sensitive', match_whole_words: 'world_info_match_whole_words', use_group_scoring: 'world_info_use_group_scoring',
        context_percentage: 'world_info_budget', budget_cap: 'world_info_budget_cap', overflow_alert: 'world_info_overflow_alert',
    };
    for (const [source, native] of Object.entries(scalars)) if (patch[source] !== undefined) settings[native] = clone(patch[source]);
    if (patch.selected_global_lorebooks !== undefined) {
        if (!Array.isArray(patch.selected_global_lorebooks)) throw new TypeError('Global worldbooks must be an array.');
        const wi = record(settings.world_info);
        wi.globalSelect = clone(patch.selected_global_lorebooks);
        settings.world_info = wi;
    }
    if (patch.insertion_strategy !== undefined) settings.world_info_character_strategy = ({ evenly: 0, character_first: 1, global_first: 2 } as Record<string, number>)[String(patch.insertion_strategy)];
    const body = { expectedRevision: doc.revision, settings };
    const assertCurrent = () => { assertActive(); preflightTavernHelperWorldSettings(session, body); };
    assertCurrent();
    // The source triggers the changed controls in document order. Minimum
    // activations runs first and clears an already active recursion limit.
    if (settings.world_info_min_activations && settings.world_info_max_recursion_steps) {
        if (patch.min_activations !== undefined && currentApi.max_recursion_steps) settings.world_info_max_recursion_steps = 0;
        else if (patch.max_recursion_steps !== undefined) settings.world_info_min_activations = 0;
    }
    return { changed: true, assertCurrent, publish() {
        assertActive();
        saveTavernHelperWorldSettings(session, body);
        assertActive();
    } };
}

export type PreparedPersonaSave = () => string;

/** Prepare source Persona bytes and metadata without publishing either until commit. */
export async function prepareTavernHelperPersonaSave(session: HeadlessSession, id: string, name: string, value: Data, expectedRevision: string, assertActive: () => void, replaceCurrent = false): Promise<PreparedPersonaSave> {
    assertActive();
    const old = replaceCurrent
        ? record(record(record(readSettings(session.directories).power_user).persona_descriptions)[id])
        : listPersonas(session).personas.find(item => item.id === id);
    const connections = value.connections ?? (replaceCurrent ? old?.connections ?? [] : undefined);
    const input = {
        expectedRevision, name,
        description: text(value.description, text(old?.description)), title: text(value.title, text(old?.title)),
        position: value.position, depth: value.depth ?? old?.depth ?? 2, role: value.role ?? old?.role ?? 0,
        lorebook: value.lorebook ?? old?.lorebook ?? '',
        ...(value.is_default === undefined ? {} : { isDefault: value.is_default }),
        ...(connections == null ? {} : { connections: clone(connections) }),
    };
    const publishAvatar = await prepareSourcePersonaAvatar(session, id, value.avatar, assertActive);
    assertActive();
    return () => { assertActive(); return savePersona(session, id, input, replaceCurrent ? 'replace-current' : true, publishAvatar).revision; };
}

type PersonaDeleteHost = Pick<NativeHelperHost, 'session' | 'selection' | 'assertActive'> & { emit?: NativeHelperHost['emit'] };

/** Delete one resolved source identity, refresh its successor greeting, and optionally notify native listeners. */
export async function deleteNativeHelperPersona(host: PersonaDeleteHost, id: string, expectedRevision: string, onDeleted?: () => Promise<void>): Promise<string> {
    const h = helper(host), catalog = listPersonas(h.session()), selected = h.selection();
    const lock = (selected.characterId || selected.groupId) && selected.chatId
        ? readPersonaChatLock(h.session(), selected.characterId, selected.chatId, selected.groupId) : undefined;
    h.sameSelection(selected);
    const unregistered = catalog.selectedId === id && !catalog.personas.some(item => item.id === id);
    if (unregistered) readSourcePersonaLifecycleAvatar(h.session(), id);
    const result = removePersona(h.session(), id, expectedRevision, lock && {
        ...(lock.groupId ? { groupId: lock.groupId } : { characterId: lock.characterId }), chatId: lock.chatId, expectedRevision: lock.revision,
    }, true, unregistered ? 'delete-current' : true);
    try {
        h.afterAwait();
        if (onDeleted) {
            await onDeleted();
            h.sameSelection(selected);
            if (listPersonas(h.session()).revision !== result.revision) throw new Error('Persona selection changed during deletion callback.');
        }
        if (catalog.selectedId === id && result.selectedId && result.selectedId !== id) {
            const emit = host.emit?.bind(host);
            if (selected.characterId && selected.chatId) {
                await refreshPersonaGreeting(h.session(), { characterId: selected.characterId, chatId: selected.chatId }, {
                    assertActive: () => h.sameSelection(selected), ...(emit ? { emit } : {}),
                });
            }
            h.sameSelection(selected);
            if (emit) await emit(event_types.PERSONA_CHANGED, [result.selectedId]);
            h.sameSelection(selected);
        }
    } catch {
        throw new ApiError(409, 'unknown', 'Persona deletion was committed, but its successor publication could not be confirmed. Inspect Personas, the chat and variables before taking another action. Do not automatically retry.');
    }
    return result.revision;
}

export function readSourceName2(session: HeadlessSession, selection: HelperSelection, temporary: boolean): string {
    if (selection.characterId) return readCharacterSync(session, selection.characterId).name;
    return selection.groupId ? '' : temporary ? 'Assistant' : 'SillyTavern System';
}

export function createNativeResourceApi(host: NativeHelperHost, readVariables?: NativeVariableApi['get']): Record<string, unknown> {
    const h = helper(host);
    const sourceDefaultPreset = clone(defaultPreset);
    const unsupported = (method: string): never => { host.diagnostic(`${method} is not available in the native resource host.`); throw new Error(`${method} is not available in the native resource host.`); };

    const getCharacterNames = () => listCharactersSync(h.session()).map(item => item.name);
    const getCharacterIds = () => listCharactersSync(h.session()).map(item => item.avatar);
    const getCurrentCharacterId = () => {
        host.assertActive();
        return host.draftedSpeaker?.()?.avatar ?? lookupNativeRawCharacter(host, 'current').item?.avatar ?? null;
    };
    const getCurrentCharacterName = () => {
        const before = h.selection();
        const name = host.draftedSpeaker?.()?.name ?? readSourceName2(h.session(), before, !!host.temporaryChat?.());
        h.sameSelection(before, ['characterId', 'groupId']);
        return name === '' ? null : name;
    };
    const getCharacter = async (nameOrId: string) => {
        const item = await readCharacterByName(host, nameOrId, 'speaker');
        if (!item) throw new Error(`Character '${nameOrId}' does not exist.`);
        return characterToSource(item);
    };
    const renderOption = (options: Data) => {
        if (!options || typeof options !== 'object' || Array.isArray(options) || Object.keys(options).some(key => key !== 'render')) throw new TypeError('Invalid source character replace options.');
        const { render = 'debounced' } = options;
        if (render !== 'debounced' && render !== 'immediate' && render !== 'none') throw new TypeError('Unsupported source character render option.');
        return render;
    };
    const saveCharacterValue = async (nameOrId: string, value: Data, create: boolean, render: 'debounced' | 'immediate' | 'none' = 'none') => {
        const h2 = helper(host), before = h2.selection();
        const existing = await readCharacterByName(host, nameOrId);
        h2.afterAwait();
        if (nameOrId === 'current') h2.sameSelection(before, ['characterId']);
        if (create && existing) return false;
        if (!create && !existing) throw new Error(`Character '${nameOrId}' does not exist.`);
        const isId = nameOrId.endsWith('.png');
        const id = existing?.id ?? (isId ? nameOrId.slice(0, -4) : nameOrId);
        if (!id) throw new Error('A character ID or name is required.');
        const avatar = value.avatar;
        const card = characterFromSource(existing?.raw ?? null, id, avatar instanceof Blob ? { ...value, avatar: undefined } : value);
        if (!existing) {
            const displayName = isId ? nameOrId.replace('.png', '') : nameOrId;
            (card.data as Data).name = displayName;
            card.name = displayName;
        }
        const afterSave = existing ? host.prepareCharacterRender?.(id, render) : undefined;
        const pendingImage = nativeCharacterImage(avatar);
        const image = pendingImage ? await pendingImage : undefined;
        h2.afterAwait();
        if (nameOrId === 'current') h2.sameSelection(before, ['characterId']);
        const saved = await saveCharacter(h2.session(), { characterId: id, card, image, create, assertActive: () => { h2.afterAwait(); if (nameOrId === 'current') h2.sameSelection(before, ['characterId']); }, ...(existing ? { expectedRevision: existing.revision } : {}) });
        h2.afterAwait();
        if (afterSave) await afterSave(saved.revision);
        return saved;
    };
    const createCharacter = async (name: string, value: Data = {}) => {
        h.afterAwait();
        if (name === 'current') return false;
        return Boolean(await saveCharacterValue(name, value, true));
    };
    const replaceCharacter = async (name: string, value: Data, options: Data = {}) => { await saveCharacterValue(name, value, false, renderOption(options)); };
    const createOrReplaceCharacter = async (name: string, value: Data = {}, options: Data = {}) => {
        const existing = await readCharacterByName(host, name); h.afterAwait();
        if (!existing) { await createCharacter(name, value); return true; }
        const render = renderOption(options);
        await saveCharacterValue(name, value, false, render);
        return false;
    };
    const updateCharacterWith = async (name: string, updater: unknown) => {
        if (typeof updater !== 'function') throw new Error('Character updater must be a function.');
        const h2 = helper(host), before = h2.selection(), existing = await readCharacterByName(host, name);
        h2.afterAwait(); if (!existing) throw new Error(`Character '${name}' does not exist.`);
        const afterSave = host.prepareCharacterRender?.(existing.id, 'debounced');
        const result = await (updater as (value: Data) => Data | Promise<Data>)(characterToSource(existing));
        h2.afterAwait(); if (name === 'current') h2.sameSelection(before, ['characterId']);
        const value = result, avatar = value.avatar;
        const card = characterFromSource(existing.raw, existing.id, avatar instanceof Blob ? { ...value, avatar: undefined } : value);
        const pendingImage = nativeCharacterImage(avatar);
        const image = pendingImage ? await pendingImage : undefined;
        h2.afterAwait(); if (name === 'current') h2.sameSelection(before, ['characterId']);
        const saved = await saveCharacter(h2.session(), { characterId: existing.id, card, image, create: false, expectedRevision: existing.revision, assertActive: () => { h2.afterAwait(); if (name === 'current') h2.sameSelection(before, ['characterId']); } });
        h2.afterAwait();
        if (afterSave) await afterSave(saved.revision);
        return result;
    };
    const deleteCharacter = async (name: string, options: Data = {}) => {
        const deleteChats = options.delete_chats;
        if (deleteChats !== undefined && typeof deleteChats !== 'boolean') throw new ApiError(400, 'validation', 'delete_chats must be an explicit boolean.');
        const before = h.selection();
        let existing: CharacterDocument | null;
        try { existing = await readCharacterByName(host, name); }
        catch (error) {
            if (!(error instanceof ApiError) || error.code !== 'not_found') throw error;
            existing = null;
        }
        h.afterAwait();
        if (name === 'current') h.sameSelection(before, ['characterId']);
        if (!existing) return false;
        try {
            removeCharacter(h.session(), existing.id, existing.revision, deleteChats === true, {
                preserveChats: deleteChats === false,
                assertActive: () => { h.afterAwait(); if (name === 'current') h.sameSelection(before, ['characterId']); },
            });
        } catch (error) {
            if (error instanceof ApiError && ['conflict', 'not_found', 'validation'].includes(error.code)) throw error;
            throw new ApiError(500, 'unknown', 'Character or chat deletion could not be confirmed. Inspect saved state; do not replay it.');
        }
        return true;
    };

    const personaCatalog = () => listPersonas(h.session());
    const personaById = (nameOrId: string, catalog = personaCatalog(), allowUnregistered = false) => {
        if (!nameOrId || nameOrId === 'current') {
            const id = catalog.selectedId;
            return catalog.personas.find(item => item.id === id) ?? (allowUnregistered && id ? { id, name: id, unregistered: true } : null);
        }
        const exact = catalog.personas.find(item => item.id === nameOrId);
        if (exact) return exact;
        const loweredName = nameOrId.toLowerCase();
        const matches = catalog.personas.filter(item => item.name.toLowerCase() === loweredName);
        return matches.length === 1 ? matches[0] : null;
    };
    const toPersona = (item: Data) => {
        const settings = readSettings(h.session().directories), p = record(settings.power_user);
        const descriptor = { title: '', description: '', position: 0, depth: 2, role: 0, lorebook: '', connections: [], ...record(record(p.persona_descriptions)[String(item.id)]) };
        return {
            avatar_id: item.id, avatar: item.id, name: String(record(p.personas)[String(item.id)] ?? ''),
            title: descriptor.title, description: descriptor.description,
            position: descriptor.position, depth: descriptor.depth,
            role: descriptor.role, lorebook: descriptor.lorebook,
            connections: clone(descriptor.connections), is_default: p.default_persona === item.id,
        };
    };
    const savePersonaValue = async (id: string, personaNameValue: string, value: Data, expectedRevision: string, replaceCurrent = false) => {
        const commit = await prepareTavernHelperPersonaSave(h.session(), id, personaNameValue, value, expectedRevision, () => h.afterAwait(), replaceCurrent);
        commit();
    };
    const getCurrentPersonaName = () => {
        const settings = readSettings(h.session().directories);
        return record(record(settings.power_user).personas)[String(settings.user_avatar ?? '')] ?? null;
    };
    const createPersona = async (name: string, value: Data = {}) => {
        const loweredName = name.toLowerCase();
        const cat = personaCatalog(); if (name === 'current' || cat.personas.some(item => item.name.toLowerCase() === loweredName)) return false;
        const id = text(value.avatar_id, `${Date.now()}-${name.replace(/[^a-zA-Z0-9]/g, '') || 'persona'}.png`);
        if (cat.personas.some(item => item.id === id)) return false;
        await savePersonaValue(id, name, value, cat.revision); return true;
    };
    const createOrReplacePersona = async (name: string, value: Data = {}) => {
        const old = personaById(name, personaCatalog(), true);
        if (!old) {
            if (personaCatalog().personas.filter(item => item.name.toLowerCase() === name.toLowerCase()).length > 1) throw new Error(`Persona '${name}' does not exist or is ambiguous.`);
            return createPersona(name, value);
        }
        // Upsert replaces by registered ID, never by another Persona named after an unbound avatar.
        if ('unregistered' in old) throw new Error(`Persona '${old.id}' does not exist or is ambiguous.`);
        await replacePersona(old.id, value); return false;
    };
    const replacePersona = async (name: string, value: Data) => {
        const catalog = personaCatalog(), old = personaById(name, catalog, true);
        if (!old) throw new Error(`Persona '${name}' does not exist or is ambiguous.`);
        await savePersonaValue(old.id, text(value.name, old.name), value, catalog.revision, ('unregistered' in old));
    };
    const updatePersonaWith = async (name: string, updater: unknown) => {
        if (typeof updater !== 'function') throw new Error('Persona updater must be a function.');
        const catalog = personaCatalog(), current = personaById(name, catalog, true);
        if (!current) throw new Error(`Persona '${name}' does not exist or is ambiguous.`);
        const value = toPersona(current), session = h.session();
        const avatar = personaAvatarRevision(session, current.id);
        const updated = await (updater as (value: Data) => Data | Promise<Data>)(value); h.afterAwait();
        if ((!name || name === 'current') && personaCatalog().selectedId !== catalog.selectedId) throw new Error('The selected Persona changed during the update.');
        if (personaAvatarRevision(session, current.id) !== avatar) throw new ApiError(409, 'conflict', 'Persona avatar changed during the update.');
        await savePersonaValue(current.id, text(updated.name, current.name), updated, catalog.revision, ('unregistered' in current)); return updated;
    };
    const deletePersona = async (name: string) => {
        const catalog = personaCatalog(), old = personaById(name, catalog, true); if (!old) return false;
        await deleteNativeHelperPersona(host, old.id, catalog.revision);
        return true;
    };
    const getPersona = (name: string) => {
        const value = personaById(name, personaCatalog(), true);
        if (value) return toPersona(value);
        throw new Error(`Persona '${name}' does not exist or is ambiguous.`);
    };

    const presetCatalogOrder = () => {
        const sourceNames = listPresets(h.session(), 'chat-completion').presets.map(item => item.name);
        const liveNames = host.readPresetCatalogOrder?.();
        if (!liveNames) return sourceNames;
        const available = new Set(sourceNames), ordered = liveNames.filter(name => available.has(name));
        const seen = new Set(ordered);
        for (const name of sourceNames) if (!seen.has(name)) { ordered.push(name); seen.add(name); }
        return ordered;
    };
    const updatePresetCatalogOrder = (update: (names: string[]) => string[]) => host.updatePresetCatalogOrder?.(names => {
        const sourceNames = listPresets(h.session(), 'chat-completion').presets.map(item => item.name);
        const available = new Set(sourceNames), ordered = names.filter(name => available.has(name)), seen = new Set(ordered);
        for (const name of sourceNames) if (!seen.has(name)) { ordered.push(name); seen.add(name); }
        return update(ordered);
    });
    const presetNames = () => ['in_use', ...presetCatalogOrder()];
    const getLoadedPresetName = () => {
        const session = h.session(), staged = presetSelectionView.getStore();
        return staged?.active && staged.root === session.directories.root ? staged.name : listPresets(session, 'chat-completion').activeName;
    };
    const getPreset = (name: string) => {
        const current = name === 'in_use' ? activeTavernHelperSourcePreset(h.session()) : readPreset(h.session(), 'chat-completion', name);
        return presetToSource(name === 'in_use' ? withPresetScope(host, current.name, current.preset) : current.preset, name === 'in_use');
    };
    const savePresetValue = async (name: string, value: Data = sourceDefaultPreset, expectedRevision?: string, expectedScopeId: string | null = host.readPresetScope?.()?.scopeId ?? null) => {
        const prepared = prepareTavernHelperPresetSave(h.session(), name, value, expectedRevision);
        const commit = () => {
            const result = prepared.commit();
            h.afterAwait();
            return { result, data: record(record(record(result.preset).extensions).tavern_helper) };
        };
        const result = name === 'in_use' && host.commitPresetScope
            ? await host.commitPresetScope(prepared.name, expectedScopeId, commit)
            : commit().result;
        h.afterAwait(); return result;
    };
    const createPreset = async (name: string, value: Data = sourceDefaultPreset) => {
        if (presetNames().includes(name)) return false;
        await savePresetValue(name, value);
        updatePresetCatalogOrder(names => [...names.filter(item => item !== name), name]);
        return true;
    };
    const presetRenderOption = (options: unknown = {}) => {
        if (options == null || typeof options !== 'object' || Array.isArray(options)
            || Object.keys(options).some(key => key !== 'render')) {
            throw new TypeError("Preset render options must contain only render: 'debounced', 'immediate' or 'none'.");
        }
        const render = (options as Data).render;
        if (render !== undefined && render !== 'debounced' && render !== 'immediate' && render !== 'none') {
            throw new TypeError("Preset render options must contain only render: 'debounced', 'immediate' or 'none'.");
        }
        return render ?? 'debounced';
    };
    const renderPreset = (name: string, render: unknown) => {
        h.afterAwait();
        if (name === 'in_use' && render !== 'none') host.renderPresetManager?.(render === 'debounced');
        h.afterAwait();
    };
    const createOrReplacePreset = async (name: string, value: Data = sourceDefaultPreset, options: unknown = {}) => {
        const render = presetRenderOption(options);
        if (host.flushSettings) { await host.flushSettings(); h.afterAwait(); }
        const existing = (() => { try { return name === 'in_use' ? activeTavernHelperSourcePreset(h.session()) : readPreset(h.session(), 'chat-completion', name); } catch (error) { if (record(error).status === 404) return null; throw error; } })();
        const scopeId = host.readPresetScope?.()?.scopeId ?? null;
        await savePresetValue(name, value, existing?.revision, scopeId);
        if (!existing && name !== 'in_use') updatePresetCatalogOrder(names => [...names.filter(item => item !== name), name]);
        renderPreset(name, render);
        return !existing;
    };
    const replacePreset = async (name: string, value: Data, options: unknown = {}) => {
        const render = presetRenderOption(options);
        if (host.flushSettings) { await host.flushSettings(); h.afterAwait(); }
        const existing = name === 'in_use' ? activeTavernHelperSourcePreset(h.session()) : readPreset(h.session(), 'chat-completion', name);
        const scopeId = host.readPresetScope?.()?.scopeId ?? null;
        await savePresetValue(name, value, existing.revision, scopeId);
        renderPreset(name, render);
    };
    const updatePresetWith = async (name: string, updater: unknown, options: unknown = {}) => {
        const render = presetRenderOption(options);
        if (typeof updater !== 'function') throw new Error('Preset updater must be a function.');
        if (host.flushSettings) { await host.flushSettings(); h.afterAwait(); }
        const existing = name === 'in_use' ? activeTavernHelperSourcePreset(h.session()) : readPreset(h.session(), 'chat-completion', name);
        const scopeId = host.readPresetScope?.()?.scopeId ?? null;
        const current = presetToSource(existing.preset, name === 'in_use');
        const result = await (updater as (value: Data) => Data | Promise<Data>)(current);
        h.afterAwait(); await savePresetValue(name, result, existing.revision, scopeId); renderPreset(name, render); return result;
    };
    const setPreset = async (name: string, value: Data, options: unknown = {}) => updatePresetWith(name, (old: Data) => ({
        settings: _.defaultsDeep(record(value.settings), record(old.settings)),
        prompts: value.prompts ?? old.prompts, prompts_unused: value.prompts_unused ?? old.prompts_unused,
        extensions: _.defaultsDeep(record(value.extensions), record(old.extensions)),
    }), options);
    const mutatePreset = async (name: string, renameTo?: string): Promise<boolean> => {
        if (host.flushSettings) { await host.flushSettings(); h.afterAwait(); }
        let found;
        try { found = readPreset(h.session(), 'chat-completion', name); }
        catch (error) { if (record(error).status === 404) return false; throw error; }
        const current = activeTavernHelperSourcePreset(h.session());
        const sourceOrder = presetCatalogOrder();
        let expectedCatalog = sourceOrder;
        const catalog = {
            beforeSave() {
                if (JSON.stringify(presetCatalogOrder()) !== JSON.stringify(expectedCatalog)) throw new ApiError(409, 'conflict', 'Preset catalog changed while the fallback was being prepared. Reload before changing its identity.');
            },
            afterSave() { expectedCatalog = presetCatalogOrder(); },
        };
        const fallbackOrder = sourceOrder.filter(item => item !== name);
        const prepared: TavernHelperPresetMutationSelection = { expectedActiveRevision: current.revision, fallbackOrder };
        if (renameTo !== undefined) prepared.renamedPreset = prepareTavernHelperSourcePresetCopy(h.session(), name, found.revision, presetFromSource(presetToSource(found.preset)));
        let sourceRevision = found.revision;
        let listenerError: NativeHelperPresetListenerError | undefined;
        const selectionView = presetSelectionView.getStore();
        if (current.name === name) {
            const nextName = fallbackOrder[0] ?? renameTo;
            if (nextName) {
                const renamingFallback = nextName === renameTo;
                const next = renamingFallback ? { ...found, preset: clone(prepared.renamedPreset!.preset) } : readPreset(h.session(), 'chat-completion', nextName);
                const nextSourceName = nextName;
                const revisions = new Map<string, string | undefined>([[name, found.revision], [nextSourceName, renamingFallback ? undefined : next.revision]]);
                prepared.nextName = nextName;
                const proposed = await prepareNativeHelperPresetChange(host, nextName, next.preset, current, revisions, nextSourceName, catalog);
                prepared.preset = proposed.preset;
                prepared.settingsPatch = proposed.settingsPatch;
                prepared.presetControls = proposed.presetControls;
                listenerError = proposed.listenerError;
                sourceRevision = revisions.get(name)!;
                prepared.expectedNextRevision = renamingFallback ? prepared.renamedPreset!.revision : revisions.get(nextSourceName);
            }
        }
        h.afterAwait();
        catalog.beforeSave();
        let orderPublished = false;
        const publishOrder = () => {
            updatePresetCatalogOrder(names => renameTo === undefined
                ? names.filter(item => item !== name)
                : [...names.filter(item => item !== name && item !== renameTo), renameTo]);
            orderPublished = true;
        };
        const operation = async (select: NonNullable<NativeHelperHost['selectPreset']>) => {
            h.afterAwait();
            await mutateTavernHelperSourcePreset(h.session(), name, sourceRevision, async (nextName, activate) => {
                await select(nextName, () => {
                    h.afterAwait();
                    // The mutation already created its own renamed copy before this handoff.
                    if (JSON.stringify(presetCatalogOrder().filter(item => item !== renameTo)) !== JSON.stringify(expectedCatalog)) throw new ApiError(409, 'conflict', 'The replacement preset changed during the runtime handoff. Reload before changing its identity.');
                    activate();
                    if (prepared.preset && prepared.presetControls) host.presetControlsApplied?.(prepared.preset, prepared.presetControls);
                    if (selectionView?.active && selectionView.root === h.session().directories.root) selectionView.name = nextName;
                    if (!listPresets(h.session(), 'chat-completion').presets.some(item => item.name === name)) publishOrder();
                });
            }, renameTo, prepared);
            if (!orderPublished) publishOrder();
            h.afterAwait();
            if (listenerError) throw listenerError;
            return true;
        };
        if (host.mutatePreset) return host.mutatePreset(operation);
        return operation(host.selectPreset ?? (async (_name, activate) => { h.afterAwait(); activate(); }));
    };
    const deletePreset = (name: string) => mutatePreset(name);
    const loadPreset = (name: string) => loadNativeHelperPreset(host, name);
    const renamePreset = async (oldName: string, newName: string) => {
        if (oldName === 'in_use') return false;
        // Source createPreset skips an occupied destination, then renamePreset
        // still deletes the original (including a same-name request).
        return mutatePreset(oldName, presetNames().includes(newName) ? undefined : newName);
    };

    const bookNames = () => listWorldBooks(h.session()).books.map(item => item.name);
    const worldbookNameKey = (name: string) => name.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
    const hasWorldbookName = (name: string, names: string[]) => {
        const key = worldbookNameKey(name);
        return names.some(item => worldbookNameKey(item) === key);
    };
    const getWorldbook = async (name: string): Promise<WorldEntry[]> => {
        const value = getWorldBook(h.session(), name);
        return _.sortBy(record(value.book.entries), 'displayIndex').map(raw => worldEntryToSource(raw));
    };
    const notifyWorldbookSaved = async (committed: WorldBookDocument) => {
        h.afterAwait();
        const book = hasCredentialValues(committed.book) ? publicConfiguration(committed.book) : committed.book;
        await host.emit(event_types.WORLDINFO_UPDATED, [committed.name, book]);
        h.afterAwait();
        return committed;
    };
    const worldbookRender = (options: unknown = {}) => {
        if (options == null || typeof options !== 'object' || Array.isArray(options)
            || Object.keys(options).some(key => key !== 'render')) {
            throw new TypeError("Worldbook render options must contain only render: 'debounced' or 'immediate'.");
        }
        const render = (options as Data).render;
        if (render !== undefined && render !== 'debounced' && render !== 'immediate') {
            throw new TypeError("Worldbook render options must contain only render: 'debounced' or 'immediate'.");
        }
        return render ?? 'debounced';
    };
    const renderWorldbook = (name: string, render: unknown) => {
        h.afterAwait();
        host.reloadWorldInfoEditor?.(name, false, render !== 'immediate');
        h.afterAwait();
    };
    const publishWorldbook = (name: string, book: Data, expectedRevision: string | null) => {
        const session = h.session();
        if (expectedRevision === null && hasWorldbookName(name, bookNames())) throw new ApiError(409, 'conflict', 'Worldbook name changed during creation.');
        return notifyWorldbookSaved(saveWorldBook(session, name, { expectedRevision, book }, () => h.afterAwait()));
    };
    const saveWorldbookEntries = (name: string, entries: WorldEntry[] = [], expectedRevision: string | null) => publishWorldbook(name, bookData(entries), expectedRevision);
    const writeWorldbook = async (name: string, entries: WorldEntry[], replace: boolean, options?: unknown) => {
        const render = worldbookRender(options);
        h.afterAwait();
        if (name === '') return false;
        // Validate the storage name and capture its revision before any entry getters run.
        let existing: WorldBookDocument | null = null;
        try { existing = getWorldBook(h.session(), name); }
        catch (error) { if (record(error).status !== 404) throw error; }
        if (existing && !replace) return false;
        const names = bookNames();
        // Upsert addresses an exact name only. Interactive overwrite prompts
        // are disabled by the helper, including case/accent-only collisions.
        if (existing ? !names.includes(name) : hasWorldbookName(name, names)) return false;
        await saveWorldbookEntries(name, entries, existing?.revision ?? null);
        if (existing || entries.length > 0) renderWorldbook(name, render);
        return !existing;
    };
    const createWorldbook = (name: string, entries: WorldEntry[] = []) => writeWorldbook(name, entries, false);
    const createOrReplaceWorldbook = (name: string, entries: WorldEntry[] = [], options?: unknown) => writeWorldbook(name, entries, true, options);
    const replaceWorldbook = async (name: string, entries: WorldEntry[], options?: unknown) => {
        const render = worldbookRender(options);
        const existing = getWorldBook(h.session(), name);
        await saveWorldbookEntries(name, entries, existing.revision);
        renderWorldbook(name, render);
    };
    const updateWorldbookWith = async (name: string, updater: unknown, options?: unknown) => {
        const render = worldbookRender(options);
        if (typeof updater !== 'function') throw new Error('Worldbook updater must be a function.');
        const existing = getWorldBook(h.session(), name);
        const entries = await _.sortBy(record(existing.book.entries), 'displayIndex').map(raw => worldEntryToSource(raw));
        h.afterAwait();
        const result = await (updater as (entries: WorldEntry[]) => WorldEntry[] | Promise<WorldEntry[]>)(entries);
        h.afterAwait(); await saveWorldbookEntries(name, result, existing.revision); renderWorldbook(name, render); return getWorldbook(name);
    };
    const createWorldbookEntries = async (name: string, entries: WorldEntry[], options?: unknown) => {
        let start = 0;
        const worldbook = await updateWorldbookWith(name, (old: WorldEntry[]) => {
            start = old.length;
            return [...old, ...entries];
        }, options);
        return { worldbook, new_entries: worldbook.slice(start) };
    };
    const deleteWorldbookEntries = async (name: string, predicate: unknown, options?: unknown) => {
        if (typeof predicate !== 'function') throw new Error('Worldbook entry predicate must be a function.');
        let deleted: WorldEntry[] = [];
        const worldbook = await updateWorldbookWith(name, (entries: WorldEntry[]) => {
            deleted = _.remove(entries, predicate as (entry: WorldEntry) => boolean);
            return entries;
        }, options);
        return { worldbook, deleted_entries: deleted };
    };
    const deleteWorldbook = async (name: string) => {
        let existing: WorldBookDocument;
        try { existing = getWorldBook(h.session(), name); }
        catch (error) {
            h.afterAwait();
            if (record(error).status === 404) return false;
            throw error;
        }
        deleteWorldBook(h.session(), name, existing.revision); h.afterAwait(); return true;
    };

    const getLorebookEntries = async (name: string, options: Data = {}) => {
        h.afterAwait();
        const filter = options.filter;
        const book = await getWorldBook(h.session(), name);
        h.afterAwait();
        const entries = Object.values(record(book.book.entries)).map(loreEntryToSource);
        if (filter === undefined || filter === 'none') return entries;
        const matches = entries.filter(entry => Object.entries(filter as Data).every(([key, expected]) => {
            const current = entry[key];
            return Array.isArray(current) ? (expected as unknown[]).every(item => current.includes(item)) : typeof current === 'string' ? current.includes(expected as string) : current === expected;
        }));
        h.afterAwait(); return matches;
    };
    const saveLoreEntries = async (name: string, values: LoreEntry[], expectedRevision: string) => {
        const current = getWorldBook(h.session(), name);
        if (current.revision !== expectedRevision) throw new Error('Lorebook changed since it was opened. Reload before saving.');
        const committed = await publishWorldbook(name, loreBookData(values), expectedRevision);
        renderWorldbook(name, 'debounced');
        return committed;
    };
    const replaceLorebookEntries = async (name: string, values: LoreEntry[]) => {
        const current = getWorldBook(h.session(), name); await saveLoreEntries(name, values, current.revision);
    };
    const updateLorebookEntriesWith = async (name: string, updater: unknown) => {
        if (typeof updater !== 'function') throw new Error('Lorebook entry updater must be a function.');
        const current = getWorldBook(h.session(), name);
        const entries = await Object.values(record(current.book.entries)).map(loreEntryToSource);
        h.afterAwait();
        const updated = await (updater as (entries: LoreEntry[]) => LoreEntry[] | Promise<LoreEntry[]>)(entries);
        h.afterAwait(); await saveLoreEntries(name, updated, current.revision); return getLorebookEntries(name);
    };
    const setLorebookEntries = async (name: string, values: LoreEntry[]) => updateLorebookEntriesWith(name, (entries: LoreEntry[]) => {
        for (const update of values) {
            const target = entries.find(item => item.uid === update.uid);
            if (target) _.merge(target, update);
        }
        return entries;
    });
    const createLorebookEntries = async (name: string, values: LoreEntry[]) => {
        const ids: number[] = [];
        const entries = await updateLorebookEntriesWith(name, (current: LoreEntry[]) => {
            const used = new Set(current.map((entry: LoreEntry) => entry.uid));
            const added = values.map(value => {
                let id = 0; while (used.has(id) && id < 1_000_000) id++;
                if (id >= 1_000_000) throw new Error('No available lorebook entry UID.');
                used.add(id); ids.push(id); value.uid = id;
                return value;
            });
            return [...current, ...added];
        });
        return { entries, new_uids: ids };
    };
    const deleteLorebookEntries = async (name: string, ids: number[]) => {
        let deleted = false;
        const entries = await updateLorebookEntriesWith(name, (current: LoreEntry[]) => {
            const kept = current.filter((entry: LoreEntry) => { const remove = typeof entry.uid === 'number' && ids.includes(entry.uid); deleted ||= remove; return !remove; });
            return kept;
        });
        return { entries, delete_occurred: deleted };
    };
    const createLorebookEntry = async (name: string, value: Data) => (await createLorebookEntries(name, [value as LoreEntry])).new_uids[0];
    const deleteLorebookEntry = async (name: string, uid: number) => (await deleteLorebookEntries(name, [uid])).delete_occurred;

    const lorebookSettings = () => readTavernHelperLorebookSettings(h.session());
    const setLorebookSettings = (patch: Data) => {
        if (patch == null) throw new TypeError('Lorebook settings must be an object.');
        let prepared: PreparedTavernHelperWorldbookMutation;
        try { prepared = prepareTavernHelperLorebookSettingsMutation(h.session(), patch, () => h.afterAwait()); }
        catch (error) {
            if (error instanceof ApiError && error.code === 'unsupported') host.diagnostic(error.message);
            throw error;
        }
        if (prepared.changed) prepared.publish();
    };

    const getLorebooks = bookNames;
    const createLorebook = (name: string) => createWorldbook(name);
    const deleteLorebook = deleteWorldbook;
    const getGlobalWorldbookNames = () => clone(arr(record(getWorldSettings(h.session()).settings.world_info).globalSelect));
    const rebindGlobalWorldbooks = async (names: string[]) => {
        h.afterAwait();
        if (!Array.isArray(names)) throw new TypeError('Global worldbooks must be an array.');
        setLorebookSettings({ selected_global_lorebooks: names });
    };
    const getCharWorldbookNames = (name: unknown = 'current') => {
        const { item, selected: before } = lookupNativeRawCharacter(host, name, 'speaker');
        if (!item) { if (name === 'current') return { primary: null, additional: [] }; throw new Error(`Character '${name}' does not exist.`); }
        const value = readCharacterSync(h.session(), item.id); h.afterAwait();
        if (value.revision !== item.revision) throw new ApiError(409, 'conflict', 'Character changed during worldbook lookup.');
        if (name === 'current') h.sameSelection(before, ['characterId']);
        const settings = readSettings(h.session().directories), wi = record(record(settings.world_info_settings).world_info);
        h.afterAwait(); if (name === 'current') h.sameSelection(before, ['characterId']);
        const charName = value.avatar.replace(/\.[^/.]+$/, '');
        const row = arr(wi.charLore).map(record).find(item => item.name === charName);
        return clone({ primary: record(value.data.extensions).world || null, additional: arr(row?.extraBooks) });
    };
    const getCharLorebooks = (options: Data = {}) => {
        h.afterAwait();
        return getCharWorldbookNames(options.name);
    };
    const rebindCharWorldbooks = async (name: string, bindings: Data) => {
        h.afterAwait();
        if (name !== 'current') throw new Error('Only the current character worldbooks can be changed.');
        const before = h.selection(), current = await readCharacterByName(host, name); h.afterAwait();
        h.sameSelection(before, ['characterId']);
        if (!current) throw new Error(`Character '${name}' does not exist.`);
        const session = h.session(), id = current.id;
        const worldSettings = getWorldSettings(session), settings = clone(worldSettings.settings), wi = record(settings.world_info);
        const primary = bindings.primary, supplied = bindings.additional;
        h.afterAwait(); h.sameSelection(before, ['characterId']);
        if (primary != null && typeof primary !== 'string') throw new TypeError('Primary worldbook must be text or null.');
        if (supplied !== undefined && !Array.isArray(supplied)) throw new TypeError('Additional worldbooks must be an array.');
        const additional = supplied === undefined ? undefined : [...supplied];
        const names = primary || additional?.length ? bookNames() : [];
        if (primary && !names.includes(primary)) throw new Error(`Worldbook '${primary}' does not exist.`);
        const body = { expectedRevision: worldSettings.revision, settings };
        if (additional !== undefined) {
            for (const value of additional) {
                if (typeof value !== 'string' || !names.includes(value)) throw new Error(`Worldbook '${value}' does not exist.`);
            }
            const rows = arr(wi.charLore), key = current.avatar.replace(/\.[^/.]+$/, ''), old = rows.findIndex(row => record(row).name === key);
            if (old < 0) rows.push({ name: key, extraBooks: additional });
            else if (additional.length === 0) rows.splice(old, 1);
            else record(rows[old]).extraBooks = additional;
            wi.charLore = rows; settings.world_info = wi;
            h.afterAwait(); h.sameSelection(before, ['characterId']);
            preflightTavernHelperWorldSettings(session, body);
        }
        const card = clone(current.raw);
        if (primary !== undefined) {
            const data = record(card.data ?? card), extensions = rawExtensions(card);
            if (primary === null || primary === '') {
                delete extensions.world;
                if (rawExtensions(current.raw).world) delete data.character_book;
            } else extensions.world = primary;
            data.extensions = extensions;
            await saveCharacter(session, { characterId: id, card, create: false, expectedRevision: current.revision, assertActive: () => { h.afterAwait(); h.sameSelection(before, ['characterId']); } }); h.afterAwait();
            h.sameSelection(before, ['characterId']);
        }
        if (additional !== undefined) {
            h.afterAwait();
            h.sameSelection(before, ['characterId']);
            saveTavernHelperWorldSettings(session, body); h.afterAwait();
        }
    };
    const getChatWorldbookName = (chatName: 'current') => {
        if (chatName !== 'current') throw new Error('Only the current chat worldbook can be read.');
        const selection = h.selection();
        const session = h.session();
        let name = readNativeChatWorldbook(host);
        if (name) {
            try { getWorldBook(session, name); }
            catch (error) {
                if (!(error instanceof ApiError) || error.status !== 404) throw error;
                name = '';
            }
        }
        h.sameSelection(selection);
        return name || null;
    };
    const rebindChatWorldbook = async (chatName: 'current', name: string | null) => {
        if (chatName !== 'current') throw new Error('Only the current chat worldbook can be bound.');
        const selection = h.selection();
        prepareNativeChatWorldbookBinding(host).commit(name);
        h.sameSelection(selection);
    };
    const setChatLorebook = async (name: string | null) => rebindChatWorldbook('current', name);
    const getOrCreateChatWorldbook = async (chatName: 'current', name?: string) => {
        if (chatName !== 'current') throw new Error('Only the current chat worldbook can be created or selected.');
        const current = getChatWorldbookName('current'); if (current) return current;
        const selection = h.selection();
        const binding = prepareNativeChatWorldbookBinding(host);
        const bookName = name || `Chat Book ${selection.chatId}`.replace(/[^a-z0-9]/gi, '_').replace(/_{2,}/g, '_').slice(0, 64);
        if (name && bookNames().includes(name)) throw new Error(`Worldbook '${bookName}' already exists.`);
        const created = await createWorldbook(bookName); h.afterAwait();
        if (!created && (name || !bookNames().includes(bookName))) throw new Error(`Worldbook '${bookName}' already exists.`);
        h.sameSelection(selection);
        binding.commit(bookName); return bookName;
    };

    const getRegexTarget = (choice: RegexTarget, selected: HelperSelection): Regex[] => {
        const session = h.session();
        if (choice.type === 'global') return getRegexSettings(session).settings.scripts.map(regexToSource);
        if (choice.type === 'character') {
            const lookup = lookupNativeRawCharacter(host, choice.name, 'speaker');
            // The source reader uses characters.at(findIndex(...)), including -1.
            const item = lookup.item ?? lookup.items.at(-1);
            if (!item) return [];
            const character = readCharacterSync(session, item.id); h.afterAwait();
            if (character.revision !== item.revision) throw new ApiError(409, 'conflict', 'Character changed during Regex lookup.');
            if (choice.name === 'current') h.sameSelection(selected, ['characterId']);
            return regexScriptsForCharacter(character.raw);
        }
        try {
            const preset = choice.name === 'in_use' ? activePreset(session, 'chat-completion') : readPreset(session, 'chat-completion', choice.name);
            return arr(record(preset.preset.extensions).regex_scripts).map(regexToSource);
        } catch (error) {
            if (record(error).status !== 404) throw error;
            return [];
        }
    };
    const materializePresetRegexOption = (option?: Data) => {
        if (option?.type === 'preset' && option.name == null) option.name = 'in_use';
    };
    const getTavernRegexes = (option?: Data): Regex[] => {
        materializePresetRegexOption(option);
        const selected = h.selection(), choices = findRegexOptions(option, selected);
        const input = record(option), legacy = input.type === undefined, enableState = input.enable_state === undefined ? 'all' : input.enable_state;
        if (legacy && enableState !== 'all' && enableState !== 'enabled' && enableState !== 'disabled') throw new Error(`Invalid Tavern Regex enable_state '${String(enableState)}'.`);
        const result: Regex[] = [];
        for (const choice of choices) {
            for (const regex of getRegexTarget(choice, selected)) {
                if (legacy) regex.scope = choice.type;
                if (!legacy || enableState === 'all' || regex.enabled === (enableState === 'enabled')) result.push(regex);
            }
        }
        return result;
    };
    let regexRefreshTimer: ReturnType<typeof setTimeout> | undefined;
    let refreshSequence = 0;
    host.own?.(() => { ++refreshSequence; clearTimeout(regexRefreshTimer); regexRefreshTimer = undefined; });
    const scheduleRegexRefresh = () => {
        clearTimeout(regexRefreshTimer);
        const scheduled = ++refreshSequence;
        regexRefreshTimer = setTimeout(() => {
            regexRefreshTimer = undefined;
            // A retired realm must not emit into its replacement's event bus.
            try { h.afterAwait(); } catch { return; }
            void (async () => {
                await host.flushSettings?.();
                h.afterAwait();
                if (scheduled !== refreshSequence) return;
                await notifyNativeRegexRefresh(host, () => {
                    h.afterAwait();
                    if (scheduled !== refreshSequence) throw new ApiError(409, 'conflict', 'Regex redraw superseded.');
                });
            })().catch(error => {
                if (scheduled === refreshSequence) host.diagnostic(error instanceof Error ? error.message : String(error));
            });
        }, 1000);
        regexRefreshTimer.unref();
    };
    const replaceTavernRegexes = async (values: Regex[], option?: Data) => {
        materializePresetRegexOption(option);
        const selected = h.selection(), choices = findRegexOptions(option, selected), session = h.session();
        const legacy = record(option).type === undefined;
        let published = false;
        for (const value of values) if (value.script_name === '') value.script_name = `未命名-${value.id}`;
        const partitions = legacy ? _.partition(values, value => value.scope === 'global') : null;
        for (const choice of choices) {
            const scoped = partitions ? partitions[choice.type === 'global' ? 0 : 1]! : values;
            if (choice.type === 'global') {
                const current = getRegexSettings(session), settings = clone(current.settings);
                settings.scripts = scoped.map(item => regexFromSource(item));
                saveRegexSettings(session, { expectedRevision: current.revision, settings }); published = true; h.afterAwait(); continue;
            }
            if (choice.type === 'character') {
                const current = await readCharacterByName(host, choice.name); h.afterAwait();
                if (choice.name === 'current') h.sameSelection(selected, ['characterId']);
                if (!current) {
                    if (legacy) continue;
                    throw new Error('No character is selected for scoped regex replacement.');
                }
                const card = clone(current.raw), data = record(card.data ?? card), extensions = rawExtensions(card);
                extensions.regex_scripts = scoped.map(item => regexFromSource(item)); data.extensions = extensions;
                await saveCharacter(session, { characterId: current.id, card, create: false, expectedRevision: current.revision, assertActive: () => { h.afterAwait(); if (choice.name === 'current') h.sameSelection(selected, ['characterId']); } }); h.afterAwait();
                if (choice.name === 'current') h.sameSelection(selected, ['characterId']);
                published = true;
                continue;
            }
            if (choice.name === 'in_use') {
                const current = activeTavernHelperSourcePreset(session), extensions = clone(record(current.preset.extensions));
                extensions.regex_scripts = scoped.map(item => regexFromSource(item));
                saveActiveTavernHelperSourcePreset(session, { expectedRevision: current.revision, preset: { extensions } });
            } else {
                let current;
                try { current = readPreset(session, 'chat-completion', choice.name); }
                catch (error) { if (record(error).status !== 404) throw error; continue; }
                const preset = clone(current.preset), extensions = clone(record(preset.extensions));
                extensions.regex_scripts = scoped.map(item => regexFromSource(item)); preset.extensions = extensions;
                saveTavernHelperSourcePreset(session, choice.name, preset, current.revision);
            }
            published = true;
            h.afterAwait();
        }
        if (published) scheduleRegexRefresh();
    };
    const regexRevision = async (choice: RegexTarget, selected: HelperSelection) => {
        const session = h.session();
        if (choice.type === 'global') return getRegexSettings(session).revision;
        if (choice.type === 'preset') {
            try { return choice.name === 'in_use' ? activePreset(session, 'chat-completion').revision : readPreset(session, 'chat-completion', choice.name).revision; }
            catch (error) { if (record(error).status !== 404) throw error; return null; }
        }
        const current = await readCharacterByName(host, choice.name); h.afterAwait();
        if (choice.name === 'current') h.sameSelection(selected, ['characterId']);
        return current ? `${current.id}:${current.revision}` : null;
    };
    const updateTavernRegexesWith = async (updater: unknown, option?: Data) => {
        if (typeof updater !== 'function') throw new Error('Regex updater must be a function.');
        const selected = h.selection(), boundOption = { ...option }, choices = findRegexOptions(boundOption, selected);
        const expectedRevisions: Array<string | null> = [];
        for (const choice of choices) { expectedRevisions.push(await regexRevision(choice, selected)); h.afterAwait(); }
        const before = getTavernRegexes(boundOption);
        const result = await (updater as (regexes: Regex[]) => Regex[] | Promise<Regex[]>)(before); h.afterAwait();
        for (const [index, choice] of choices.entries()) {
            if (choice.type === 'character' && choice.name === 'current') h.sameSelection(selected, ['characterId']);
            if (expectedRevisions[index] !== await regexRevision(choice, selected)) throw new Error('Tavern Regex resources changed during the update.');
            h.afterAwait();
        }
        await replaceTavernRegexes(result, boundOption); return result;
    };
    const isCharacterTavernRegexesEnabled = () => {
        const { item, items, selected } = lookupNativeRawCharacter(host, 'current', 'speaker');
        // Source Number(undefined) is NaN, so an unselected .at() reads index zero.
        const avatar = (!item && selected.characterId === undefined ? items[0] : item)?.avatar ?? '';
        const permitted = record(editableSettings(h.session()).extension_settings).character_allowed_regex;
        if (permitted != null && !Array.isArray(permitted)) throw new ApiError(422, 'storage', 'Stored character regex permissions are malformed.');
        h.afterAwait(); h.sameSelection(selected, ['characterId']);
        return (permitted as unknown[] | null | undefined)?.includes(avatar);
    };

    const formatAsTavernRegexedString = async (value: string, source: string, destination: string, options: Data = {}) => {
        if (typeof value !== 'string') throw new Error('Tavern Regex formatting text must be a string.');
        if (!['user_input', 'ai_output', 'slash_command', 'world_info', 'reasoning'].includes(source) || !['display', 'prompt'].includes(destination)) throw new Error('Invalid Tavern Regex formatting source or destination.');
        const selected = h.selection(), requestedName = options.character_name === undefined ? undefined : text(options.character_name);
        const session = h.session();
        const conversation = captureHelperMacroConversation(session, selected, host.temporaryChat, host.draftedSpeaker);
        const { character, chat, options: macroOptions } = conversation;
        h.sameSelection(selected);
        const depth = options.depth;
        if (depth !== undefined && (!Number.isSafeInteger(depth) || Number(depth) < 0 || Number(depth) > 10000)) throw new Error('Tavern Regex depth must be an integer from 0 to 10000.');
        const settings = readSettings(session.directories);
        h.sameSelection(selected);
        const result: any = await runNativeText({ ...session, settings, extensionSettings: settings.extension_settings ?? {} }, character, chat, {
            ...macroOptions, mode: 'format', text: value, source, destination, depth, nativeContext: host.nativeContext,
            characterOverride: requestedName,
        });
        h.afterAwait();
        h.sameSelection(selected);
        conversation.assertCurrent();
        const roles: Record<string, string> = { user_input: 'user', ai_output: 'assistant', slash_command: 'system', world_info: 'system', reasoning: 'system' };
        const messageId = depth !== undefined ? chat.filter(message => typeof message?.mes === 'string').length - Number(depth) - 1 : undefined;
        const context = { role: roles[source], message_id: messageId };
        const formatted = applyNativeVariableMacros(String(result.text ?? ''), context, () =>
            Math.max(-1, chat.findLastIndex(message => _.isObject(message.variables?.[message.swipe_id ?? 0])) - 1), readVariables);
        return host.applyMacroLike(formatted, context);
    };

    const getChatHistoryBrief = (name: unknown = 'current') => getNativeHelperCharacterHistoryBrief(host, name, () => h.afterAwait());
    const getChatHistoryDetail = async (data: unknown, isGroupChat = false) => {
        if (isGroupChat) return getNativeGroupChatHistoryDetail(h.session(), data, () => h.afterAwait());
        const result = await getNativeHelperCharacterHistoryDetail(host, data, () => h.afterAwait());
        h.afterAwait();
        return result;
    };
    const importRawPreset = async (name: string, content: string) => {
        const before = h.selection();
        let preset: unknown;
        try { preset = JSON.parse(content) ?? {}; }
        catch { h.afterAwait(); return false; }
        let publicationAttempted = false, published = false;
        const operation = async (select: NonNullable<NativeHelperHost['selectPreset']>) => {
            h.sameSelection(before);
            if (host.flushSettings) { await host.flushSettings(); h.sameSelection(before); }
            let current;
            try {
                try { current = readPreset(h.session(), 'chat-completion', name); }
                catch (error) { if (!(error instanceof ApiError) || error.status !== 404) throw error; }
                h.sameSelection(before);
                const observePublication = (phase: 'publishing' | 'published') => {
                    publicationAttempted = true;
                    if (phase === 'published') published = true;
                };
                if (current) saveTavernHelperSourcePreset(h.session(), name, preset, current.revision, observePublication);
                else savePreset(h.session(), 'chat-completion', name, { preset }, observePublication);
            } catch (error) {
                h.sameSelection(before);
                if (!publicationAttempted && error instanceof ApiError && (error.code === 'validation' || error.code === 'unsupported')) {
                    return false;
                }
                throw error;
            }
            h.sameSelection(before);
            updatePresetCatalogOrder(names => names.includes(name) ? names : [...names, name]);
            if (!await loadNativeHelperPreset({ ...host, presetControls: presetControlsFor(host), selectPreset: select }, name)) throw new Error('Saved preset is no longer available.');
            h.afterAwait();
            return true;
        };
        try {
            return await (host.mutatePreset
                ? host.mutatePreset(operation)
                : operation(host.selectPreset ?? (async (_name, activate) => { h.afterAwait(); activate(); })));
        } catch (error) {
            if (error instanceof NativeHelperPresetListenerError) throw error;
            if (publicationAttempted) throw new ApiError(409, 'unknown', `The raw preset ${published ? 'was saved' : 'may have been saved'}, but its requested activation could not be confirmed. Inspect the preset and active settings; do not automatically retry.`);
            throw error;
        }
    };
    const importRawWorldbook = async (name: string, content: string) => {
        let prepared;
        try {
            const session = h.session(), revision = readBoundedWorldbook(session, name)?.revision ?? null;
            prepared = prepareTavernHelperWorldbookMutation(session, 'import-raw', name, revision, content);
        } catch { h.afterAwait(); return false; }
        h.afterAwait(); prepared.assertCurrent(); h.afterAwait();
        const committed = prepared.publish();
        if (!committed) return false;
        await notifyWorldbookSaved(committed);
        return true;
    };
    const importRawTavernRegex = (name: string, content: string): boolean => {
        host.assertActive();
        const parsed = record(JSON.parse(content));
        if (!_.has(parsed, 'findRegex')) return false;
        const current = getRegexSettings(h.session()), settings = clone(current.settings);
        const item = { ...parsed, id: crypto.randomUUID(), scriptName: name };
        settings.scripts.push(item);
        saveRegexSettings(h.session(), { expectedRevision: current.revision, settings }); h.afterAwait(); scheduleRegexRefresh(); return true;
    };

    const isPresetNormalPrompt = (prompt: Data) => !isPresetSystemPrompt(prompt) && !isPresetPlaceholderPrompt(prompt);
    const isPresetSystemPrompt = (prompt: Data) => PRESET_SYSTEM_IDS.has(text(prompt.id));
    const isPresetPlaceholderPrompt = (prompt: Data) => PRESET_PLACEHOLDER_IDS.has(text(prompt.id));

    return {
        getTavernHelperExtensionId: () => tavernHelperExtensionId, builtin_prompt_default_order: [...builtinPromptDefaultOrder],
        getExtensionType: (extensionId: unknown) => getExtensionType(host, extensionId),
        isInstalledExtension: (extensionId: unknown) => getExtensionType(host, extensionId) !== null,
        getCharacterNames, getCharacterIds, getCurrentCharacterName, getCurrentCharacterId,
        createCharacter, createOrReplaceCharacter, deleteCharacter, getCharacter, replaceCharacter, updateCharacterWith,
        getPersonaNames: () => personaCatalog().personas.map(item => item.name), getPersonaIds: () => personaCatalog().personas.map(item => item.id),
        getCurrentPersonaName, getCurrentPersonaId: () => personaCatalog().selectedId || null,
        createPersona, createOrReplacePersona, deletePersona, getPersona, replacePersona, updatePersonaWith,
        getPresetNames: presetNames, getLoadedPresetName, loadPreset, createPreset, createOrReplacePreset, deletePreset, renamePreset, getPreset,
        replacePreset, updatePresetWith, setPreset, default_preset: sourceDefaultPreset,
        isPresetNormalPrompt, isPresetSystemPrompt, isPresetPlaceholderPrompt,
        getWorldbookNames: bookNames, getWorldbook, createWorldbook, createOrReplaceWorldbook, deleteWorldbook, replaceWorldbook,
        updateWorldbookWith, createWorldbookEntries, deleteWorldbookEntries,
        getLorebookSettings: lorebookSettings, setLorebookSettings, getLorebooks, createLorebook, deleteLorebook,
        getGlobalWorldbookNames, rebindGlobalWorldbooks, getCharWorldbookNames, rebindCharWorldbooks, getCharLorebooks,
        getChatWorldbookName, rebindChatWorldbook, getOrCreateChatWorldbook, getOrCreateChatLorebook: (name?: string) => getOrCreateChatWorldbook('current', name), getCurrentCharPrimaryLorebook: () => getCharWorldbookNames().primary,
        setCurrentCharLorebooks: async (bindings: Data) => rebindCharWorldbooks('current', bindings),
        getChatLorebook: () => getChatWorldbookName('current'), setChatLorebook,
        getLorebookEntries, replaceLorebookEntries, updateLorebookEntriesWith, setLorebookEntries, createLorebookEntries,
        createLorebookEntry, deleteLorebookEntries, deleteLorebookEntry,
        getTavernRegexes, replaceTavernRegexes, updateTavernRegexesWith, isCharacterTavernRegexesEnabled,
        formatAsTavernRegexedString,
        getChatHistoryBrief, getChatHistoryDetail,
        importRawPreset, importRawWorldbook, importRawTavernRegex,
        ...createNativeRawCharacterApi(host),
    };
}
