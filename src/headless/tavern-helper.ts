import crypto from 'node:crypto';

import { ApiError, requireObject, requirePresetName, requireSafeId } from './contract.js';
import { acquireGenerationOwner } from './generation-owner.js';
import { prepareCharacterSave, saveCharacter } from './character-management.js';
import { readTavernHelperPreset, saveTavernHelperPreset, saveTavernHelperPresetScripts } from './presets.js';
import { readCharacter, readCharacterSync, readSettings, writeSettings, type HeadlessSession } from './session.js';
import type { HelperScope, HelperSnapshot, HelperScript, HelperTree } from './tavern-helper-types.js';

const HELPER_KEY = 'tavern_helper';
const LEGACY_HELPER_KEY = 'TavernHelper';
const MAX_HELPER_BYTES = 7 * 1024 * 1024;
const MAX_SCRIPT_TREES = 10_000;

function digest(value: unknown) {
    const json = JSON.stringify(value);
    if (json === undefined) throw new ApiError(400, 'validation', 'Tavern Helper data must be JSON-serializable.');
    return crypto.createHash('sha256').update(json).digest('hex');
}

function stableMigrationId(value: unknown, path: string) {
    return `migrated-${crypto.createHash('sha256').update(`${path}:${JSON.stringify(value)}`).digest('hex').slice(0, 24)}`;
}

function assertSafeJson(value: unknown) {
    let encoded: string;
    try {
        encoded = JSON.stringify(value) ?? '';
    } catch {
        throw new ApiError(400, 'validation', 'Tavern Helper data must be JSON-serializable.');
    }
    if (Buffer.byteLength(encoded) > MAX_HELPER_BYTES) throw new ApiError(413, 'validation', 'Tavern Helper data exceeds 7 MiB.');

    const pending: Array<{ value: unknown; depth: number }> = [{ value, depth: 0 }];
    while (pending.length) {
        const current = pending.pop();
        if (!current) continue;
        if (current.depth > 64) throw new ApiError(400, 'validation', 'Tavern Helper data exceeds the supported nesting depth.');
        if (!current.value || typeof current.value !== 'object') continue;
        for (const child of Object.values(current.value)) {
            pending.push({ value: child, depth: current.depth + 1 });
        }
    }
}
function validateScript(value: unknown, index: number): Record<string, unknown> {
    const script = requireObject(value, `script tree ${index}`);
    if (script.type === 'folder') {
        const children = script.scripts;
        if (children !== undefined) {
            if (!Array.isArray(children)) throw new ApiError(422, 'validation', `Script folder ${index} must contain a scripts array.`);
            if (children.length > MAX_SCRIPT_TREES) throw new ApiError(413, 'validation', 'Tavern Helper script tree is too large.');
            for (const [childIndex, child] of children.entries()) {
                const item = requireObject(child, `script folder ${index} child ${childIndex}`);
                if (item.type !== 'script') throw new ApiError(422, 'validation', 'Nested folders are not supported by the pinned script-tree contract.');
                validateScript(item, childIndex);
            }
        }
        for (const key of ['id', 'name', 'icon', 'color']) {
            if (script[key] !== undefined && typeof script[key] !== 'string') throw new ApiError(422, 'validation', `Script folder ${index} field ${key} must be text.`);
        }
        if (script.enabled !== undefined && typeof script.enabled !== 'boolean') throw new ApiError(422, 'validation', `Script folder ${index} enabled state must be boolean.`);
        return script;
    }

    if (script.type !== 'script') throw new ApiError(422, 'validation', `Script tree ${index} must be a script or folder.`);
    for (const key of ['id', 'name', 'content', 'info']) {
        if (script[key] !== undefined && typeof script[key] !== 'string') throw new ApiError(422, 'validation', `Script ${index} field ${key} must be text.`);
    }
    if (script.enabled !== undefined && typeof script.enabled !== 'boolean') throw new ApiError(422, 'validation', `Script ${index} enabled state must be boolean.`);
    if (script.data !== undefined) requireObject(script.data, `script ${index} data`);
    if (script.button !== undefined) {
        const button = requireObject(script.button, `script ${index} button`);
        if (button.enabled !== undefined && typeof button.enabled !== 'boolean') throw new ApiError(422, 'validation', `Script ${index} button state must be boolean.`);
        if (button.buttons !== undefined) {
            if (!Array.isArray(button.buttons)) throw new ApiError(422, 'validation', `Script ${index} buttons must be an array.`);
            for (const [buttonIndex, item] of button.buttons.entries()) {
                const entry = requireObject(item, `script ${index} button ${buttonIndex}`);
                if (entry.name !== undefined && typeof entry.name !== 'string') throw new ApiError(422, 'validation', `Script ${index} button names must be text.`);
                if (entry.visible !== undefined && typeof entry.visible !== 'boolean') throw new ApiError(422, 'validation', `Script ${index} button visibility must be boolean.`);
            }
        }
    }
    if (script.export_with !== undefined) {
        const exportWith = requireObject(script.export_with, `script ${index} export settings`);
        for (const key of ['data', 'button']) if (exportWith[key] !== undefined && typeof exportWith[key] !== 'boolean') {
            throw new ApiError(422, 'validation', `Script ${index} export setting ${key} must be boolean.`);
        }
    }
    return script;
}

function validateTrees(value: unknown, field: string) {
    if (!Array.isArray(value) || value.length > MAX_SCRIPT_TREES) throw new ApiError(422, 'validation', `${field} must be an array of script trees.`);
    return value.map((item, index) => validateScript(item, index));
}

export function validateHelperData(scope: HelperScope, value: unknown) {
    const data = requireObject(value, 'Tavern Helper data');
    assertSafeJson(data);
    if (scope === 'global') {
        if (data.script !== undefined) {
            const script = requireObject(data.script, 'Tavern Helper script settings');
            if (script.scripts !== undefined) validateTrees(script.scripts, 'Global scripts');
            if (script.enabled !== undefined) {
                const enabled = requireObject(script.enabled, 'Global script enablement');
                if (enabled.global !== undefined && typeof enabled.global !== 'boolean') throw new ApiError(422, 'validation', 'Global script enablement must be boolean.');
                for (const key of ['presets', 'characters']) if (enabled[key] !== undefined && (!Array.isArray(enabled[key]) || !enabled[key].every(item => typeof item === 'string'))) {
                    throw new ApiError(422, 'validation', `Global script ${key} must be an array of names.`);
                }
            }
        }
    } else {
        if (data.scripts !== undefined) validateTrees(data.scripts, `${scope} scripts`);
        if (data.variables !== undefined) requireObject(data.variables, `${scope} variables`);
    }
    return data;
}


function convertedButton(value: unknown, fallback: unknown, path: string) {
    const button = value === undefined ? {} : requireObject(value, `${path} button`);
    const sourceButtons = button.buttons ?? fallback;
    const buttons = Array.isArray(sourceButtons) ? sourceButtons.map((item, index) => {
        let entry: Record<string, unknown>;
        try { entry = requireObject(item, `${path} button ${index}`); } catch { entry = {}; }
        return { ...entry, name: typeof entry.name === 'string' ? entry.name : '', visible: typeof entry.visible === 'boolean' ? entry.visible : true };
    }) : [];
    return { ...button, enabled: typeof button.enabled === 'boolean' ? button.enabled : true, buttons };
}

function convertLegacyTree(value: unknown, path: string): Record<string, unknown> {
    const source = requireObject(value, `legacy script tree ${path}`);
    if (source.type === 'folder') {
        const rawChildren = Array.isArray(source.scripts) ? source.scripts : Array.isArray(source.value) ? source.value : [];
        const children = rawChildren.map((child, index) => convertLegacyTree(child, `${path}.${index}`));
        if (children.some(child => child.type !== 'script')) throw new ApiError(422, 'validation', `Legacy folder ${path} contains a nested folder.`);
        const output = { ...source };
        delete output.value;
        output.type = 'folder';
        output.id = typeof source.id === 'string' && source.id ? source.id : stableMigrationId(source, path);
        output.name = typeof source.name === 'string' ? source.name : '';
        output.enabled = typeof source.enabled === 'boolean' ? source.enabled : true;
        output.icon = typeof source.icon === 'string' ? source.icon : 'fa-solid fa-folder';
        output.scripts = children;
        return output;
    }

    const wrapped = source.type === 'script' && source.value !== undefined && typeof source.value === 'object' && source.value !== null && !Array.isArray(source.value);
    const content = wrapped ? requireObject(source.value, `legacy script ${path}`) : source;
    const wrapperFields = wrapped ? Object.fromEntries(Object.entries(source).filter(([key]) => key !== 'type' && key !== 'value')) : {};
    const output: Record<string, unknown> = { ...wrapperFields, ...content };
    const legacyButtons = content.buttons;
    const originalButton = content.button;
    const button = convertedButton(originalButton, legacyButtons, path);
    const exportWithValue = content.export_with === undefined ? {} : requireObject(content.export_with, `legacy script ${path} export settings`);
    delete output.buttons;
    output.type = 'script';
    output.id = typeof content.id === 'string' && content.id ? content.id : stableMigrationId(content, path);
    output.name = typeof content.name === 'string' ? content.name : '';
    output.enabled = typeof content.enabled === 'boolean' ? content.enabled : false;
    output.content = typeof content.content === 'string' ? content.content : '';
    output.info = typeof content.info === 'string' ? content.info : '';
    output.data = content.data === undefined ? {} : requireObject(content.data, `legacy script ${path} data`);
    output.button = button;
    output.export_with = { ...exportWithValue, data: typeof exportWithValue.data === 'boolean' ? exportWithValue.data : true, button: typeof exportWithValue.button === 'boolean' ? exportWithValue.button : true };
    return output;
}

function convertTrees(value: unknown, label: string) {
    if (!Array.isArray(value)) throw new ApiError(422, 'validation', `${label} must be an array.`);
    return value.map((item, index) => convertLegacyTree(item, `${label}.${index}`));
}

function convertLegacyLocal(value: unknown, label: string) {
    const legacy = requireObject(value, label);
    const converted = { ...legacy };
    converted.scripts = convertTrees(legacy.scripts ?? [], `${label} scripts`);
    converted.variables = legacy.variables === undefined ? {} : requireObject(legacy.variables, `${label} variables`);
    return validateHelperData('character', converted);
}

function convertLegacyGlobal(value: unknown) {
    const legacy = requireObject(value, 'Legacy Tavern Helper settings');
    const converted = { ...legacy };
    const oldScript = legacy.script === undefined ? {} : requireObject(legacy.script, 'Legacy script settings');
    const oldEnabled = oldScript.enabled === undefined ? {} : requireObject(oldScript.enabled, 'Legacy script enablement');
    const sourceTrees = oldScript.scripts ?? oldScript.scriptsRepository ?? [];
    const oldCharacters = oldScript.characters_with_scripts;
    const enabledCharacters = Array.isArray(oldCharacters) ? oldCharacters.filter((item): item is string => typeof item === 'string') : oldEnabled.characters;
    const presets = Array.isArray(oldEnabled.presets) ? oldEnabled.presets.filter((item): item is string => typeof item === 'string') : [];
    const convertedScript = {
        ...oldScript,
        enabled: {
            ...oldEnabled,
            global: typeof oldScript.global_script_enabled === 'boolean' ? oldScript.global_script_enabled : typeof oldEnabled.global === 'boolean' ? oldEnabled.global : true,
            presets,
            characters: Array.isArray(enabledCharacters) ? enabledCharacters.filter((item): item is string => typeof item === 'string') : [],
        },
        scripts: convertTrees(sourceTrees, 'Global scripts'),
    };
    converted.script = convertedScript;

    if (legacy.macro !== undefined) {
        const oldMacro = requireObject(legacy.macro, 'Legacy macro settings');
        converted.macro = { ...oldMacro, enabled: typeof oldMacro.enabled === 'boolean' ? oldMacro.enabled : oldMacro.replace !== false };
    }
    if (legacy.render !== undefined) {
        const oldRender = requireObject(legacy.render, 'Legacy render settings');
        converted.render = {
            ...oldRender,
            enabled: typeof oldRender.enabled === 'boolean' ? oldRender.enabled : oldRender.render_enabled !== false,
            collapse_code_block: 'frontend_only',
            allow_streaming: false,
            use_blob_url: oldRender.render_blob_url === true,
            use_cleanup_protector: false,
            optimize_hljs: true,
            depth: typeof oldRender.render_depth === 'number' ? oldRender.render_depth : 0,
            depth_ignore_hidden: false,
        };
    }
    return validateHelperData('global', converted);
}

function globalTarget(session: HeadlessSession) {
    const settings = readSettings(session.directories);
    const extensionSettings = requireObject(settings.extension_settings ?? {}, 'Extension settings');
    const currentPresent = Object.hasOwn(extensionSettings, HELPER_KEY);
    const legacyValue = extensionSettings[LEGACY_HELPER_KEY];
    const legacyData = legacyValue === undefined ? undefined : requireObject(legacyValue, 'Legacy Tavern Helper settings');
    const data = validateHelperData('global', currentPresent ? extensionSettings[HELPER_KEY] : {});
    return {
        settings,
        extensionSettings,
        currentPresent,
        data,
        legacyData,
        legacyRevision: legacyData ? digest(legacyData) : undefined,
        revision: digest(settings),
    };
}

async function characterTarget(session: HeadlessSession, characterIdValue: unknown) {
    const characterId = requireSafeId(characterIdValue, 'characterId');
    const character = await readCharacter(session, characterId);
    const cardData = character.raw.data === undefined ? character.raw : requireObject(character.raw.data, 'Character card data');
    const extensions = cardData.extensions === undefined ? {} : requireObject(cardData.extensions, 'Character extensions');
    const currentPresent = Object.hasOwn(extensions, HELPER_KEY);
    const oldScripts = extensions.TavernHelper_scripts;
    const oldVariables = extensions.TavernHelper_characterScriptVariables;
    const legacyPresent = oldScripts !== undefined || oldVariables !== undefined;
    const legacyData = legacyPresent ? { scripts: oldScripts ?? [], variables: oldVariables ?? {} } : undefined;
    const data = validateHelperData('character', currentPresent ? extensions[HELPER_KEY] : {});
    return {
        characterId,
        character,
        cardData,
        extensions,
        currentPresent,
        data,
        legacyData,
        legacyRevision: legacyData ? digest({ scripts: oldScripts, variables: oldVariables }) : undefined,
        revision: character.revision,
    };
}

function targetScope(value: unknown): HelperScope {
    if (value === 'global' || value === 'preset' || value === 'character') return value;
    throw new ApiError(400, 'validation', 'Choose global, preset or character scope.');
}

export async function readTavernHelperScope(session: HeadlessSession, input: { scope: unknown; presetName?: unknown; characterId?: unknown }) {
    const scope = targetScope(input.scope);
    if (scope === 'global') {
        const target = globalTarget(session);
        return {
            scope, name: 'Global', revision: target.revision, data: target.data,
            legacyRevision: target.legacyRevision, migrationAvailable: !!target.legacyRevision && !target.currentPresent,
        } satisfies HelperSnapshot & { migrationAvailable: boolean };
    }
    if (scope === 'preset') {
        if (typeof input.presetName !== 'string' || !input.presetName.trim()) throw new ApiError(400, 'validation', 'A Chat Completion preset name is required.');
        const target = readTavernHelperPreset(session, input.presetName);
        const data = validateHelperData(scope, target.data);
        return {
            scope, name: target.name, revision: target.revision, data,
            legacyRevision: target.legacyRevision, migrationAvailable: !!target.legacyRevision && !target.hasData,
        } satisfies HelperSnapshot & { migrationAvailable: boolean };
    }
    const target = await characterTarget(session, input.characterId);
    return {
        scope, name: target.character.name, characterId: target.characterId, revision: target.revision, data: target.data,
        legacyRevision: target.legacyRevision, migrationAvailable: !!target.legacyRevision && !target.currentPresent,
    } satisfies HelperSnapshot & { migrationAvailable: boolean };
}

export async function saveTavernHelperScope(session: HeadlessSession, input: { scope: unknown; presetName?: unknown; characterId?: unknown; data: unknown; expectedRevision: unknown }) {
    const scope = targetScope(input.scope);
    if (typeof input.expectedRevision !== 'string' || !input.expectedRevision) throw new ApiError(400, 'validation', 'An inspected revision is required.');
    const data = validateHelperData(scope, input.data);
    if (scope === 'global') {
        const target = globalTarget(session);
        if (input.expectedRevision !== target.revision) throw new ApiError(409, 'conflict', 'Settings changed since they were opened. Reload before saving.');
        target.extensionSettings[HELPER_KEY] = structuredClone(data);
        target.settings.extension_settings = target.extensionSettings;
        writeSettings(session.directories, target.settings);
        return readTavernHelperScope(session, { scope });
    }
    if (scope === 'preset') {
        if (typeof input.presetName !== 'string' || !input.presetName.trim()) throw new ApiError(400, 'validation', 'A Chat Completion preset name is required.');
        const target = readTavernHelperPreset(session, input.presetName);
        if (input.expectedRevision !== target.revision) throw new ApiError(409, 'conflict', 'Preset changed since it was opened. Reload before saving.');
        saveTavernHelperPreset(session, input.presetName, data, target.revision);
        return readTavernHelperScope(session, { scope, presetName: input.presetName });
    }
    const target = await characterTarget(session, input.characterId);
    if (input.expectedRevision !== target.revision) throw new ApiError(409, 'conflict', 'Character changed since it was opened. Reload before saving.');
    target.extensions[HELPER_KEY] = structuredClone(data);
    target.cardData.extensions = target.extensions;
    await saveCharacter(session, { characterId: target.characterId, card: target.character.raw, expectedRevision: target.revision, create: false });
    return readTavernHelperScope(session, { scope, characterId: target.characterId });
}

type ScriptTransferSelection = { presetName?: string; characterId?: string };
type ScriptTransferTarget = { scope: HelperScope; presetName?: string; characterId?: string };

function transferTarget(value: unknown, selection: ScriptTransferSelection): ScriptTransferTarget {
    if (value === 'global') return { scope: 'global' };
    if (value === 'preset') {
        if (!selection.presetName) throw new ApiError(409, 'conflict', 'A selected active preset is required for script transfer.');
        return { scope: 'preset', presetName: selection.presetName };
    }
    if (value === 'character') {
        if (!selection.characterId) throw new ApiError(409, 'conflict', 'A selected character is required for script transfer.');
        return { scope: 'character', characterId: selection.characterId };
    }
    throw new ApiError(400, 'validation', 'Script transfer scope must be global, character or preset.');
}
function transferTrees(data: Record<string, unknown>, scope: HelperScope): HelperTree[] {
    const container = scope === 'global' ? requireObject(data.script ??= {}, 'Global script settings') : data;
    return (container.scripts ??= []) as HelperTree[];
}

function findTransferTree(trees: HelperTree[], id: string) {
    let found: { scripts: HelperTree[]; index: number; script: HelperTree } | undefined;
    const inspect = (scripts: HelperTree[]) => {
        for (const [index, script] of scripts.entries()) {
            if (script.id !== id) continue;
            if (found) throw new ApiError(409, 'conflict', 'The source tree ID is ambiguous within a library. Reload before transferring it.');
            found = { scripts, index, script };
        }
    };
    inspect(trees);
    for (const tree of trees) if (tree.type === 'folder' && tree.scripts) inspect(tree.scripts);
    return found;
}

async function transferSource(session: HeadlessSession, value: unknown, selection: ScriptTransferSelection, id: string): Promise<ScriptTransferTarget> {
    if (value !== 'auto') return transferTarget(value, selection);
    const candidates: ScriptTransferTarget[] = [{ scope: 'global' }, ...(selection.presetName ? [{ scope: 'preset' as const, presetName: selection.presetName }] : []), ...(selection.characterId ? [{ scope: 'character' as const, characterId: selection.characterId }] : [])];
    const matches: ScriptTransferTarget[] = [];
    for (const target of candidates) {
        const snapshot = await readTavernHelperScope(session, target);
        if (findTransferTree(transferTrees(snapshot.data, target.scope), id)) matches.push(target);
    }
    if (matches.length === 0) throw new ApiError(404, 'not_found', 'The source script was not found in the inspected libraries. Reload before transferring it.');
    if (matches.length > 1) throw new ApiError(409, 'conflict', 'The source script ID is ambiguous across inspected libraries. Reload before transferring it.');
    return matches[0];
}

/** No awaits between the final plan check and the scope publications. */
function publishTransferScope(session: HeadlessSession, target: ScriptTransferTarget, before: Record<string, unknown>, proposed: Record<string, unknown>, assertActive: () => void) {
    const unchanged = (data: Record<string, unknown>) => {
        if (JSON.stringify(data) !== JSON.stringify(before)) throw new ApiError(409, 'conflict', 'Script library changed before transfer. Reload before saving.');
    };
    if (target.scope === 'global') {
        const current = globalTarget(session);
        unchanged(current.data);
        current.extensionSettings[HELPER_KEY] = proposed;
        current.settings.extension_settings = current.extensionSettings;
        assertActive();
        writeSettings(session.directories, current.settings);
        return globalTarget(session).revision;
    }
    if (target.scope === 'preset') {
        const current = readTavernHelperPreset(session, target.presetName!);
        unchanged(validateHelperData('preset', current.data));
        assertActive();
        return saveTavernHelperPresetScripts(session, target.presetName!, proposed.scripts as HelperTree[], current.revision).revision;
    }
    const character = readCharacterSync(session, target.characterId!);
    const card = structuredClone(character.raw);
    const data = requireObject(card.data ?? card, 'Character card data');
    const extensions = requireObject(data.extensions ?? {}, 'Character extensions');
    unchanged(validateHelperData('character', extensions[HELPER_KEY] ?? {}));
    extensions[HELPER_KEY] = proposed;
    data.extensions = extensions;
    return prepareCharacterSave(session, { characterId: character.id, card, expectedRevision: character.revision, create: false, assertActive })().revision;
}

function transferRevision(session: HeadlessSession, target: ScriptTransferTarget) {
    return target.scope === 'global' ? globalTarget(session).revision
        : target.scope === 'preset' ? readTavernHelperPreset(session, target.presetName!).revision
            : readCharacterSync(session, target.characterId!).revision;
}

/** Publish the destination before removing the source; partial outcomes never authorize replay. */
export async function transferTavernHelperScript(session: HeadlessSession, selection: ScriptTransferSelection, input: unknown, assertActive: () => void, assertPrepared: () => Promise<void>, inspected?: { source: string; target: string }) {
    const args = requireObject(input, 'Script transfer');
    if (Object.keys(args).some(key => !['mode', 'source', 'target', 'id'].includes(key)) || (args.mode !== 'move' && args.mode !== 'copy')
        || typeof args.id !== 'string' || !args.id || args.id.length > 512) throw new ApiError(400, 'validation', 'Script transfer requires mode, source, target and a bounded script ID.');
    const sourceTarget = await transferSource(session, args.source, selection, args.id), destinationTarget = transferTarget(args.target, selection);
    const sameLibrary = sourceTarget.scope === destinationTarget.scope;
    if (sameLibrary && args.mode === 'move') throw new ApiError(400, 'validation', 'Script moves require different source and destination libraries.');
    assertActive();
    const sourceBefore = await readTavernHelperScope(session, sourceTarget);
    const destinationBefore = sameLibrary ? sourceBefore : await readTavernHelperScope(session, destinationTarget);
    if (inspected && (inspected.source !== sourceBefore.revision || inspected.target !== destinationBefore.revision)) {
        throw new ApiError(409, 'conflict', 'A script library changed since inspection. Reload both libraries before transferring.');
    }
    const sourceData = args.mode === 'move' ? structuredClone(sourceBefore.data) : sourceBefore.data;
    const destinationData = structuredClone(destinationBefore.data);
    const found = findTransferTree(transferTrees(sourceData, sourceTarget.scope), args.id);
    if (!found) throw new ApiError(404, 'not_found', 'The source tree was not found. Reload the source library before transferring it.');
    if (found.script.type === 'folder' && args.mode === 'copy') throw new ApiError(400, 'validation', 'The source folder menu supports moving, not copying a folder.');
    const destinationTrees = transferTrees(destinationData, destinationTarget.scope);
    if (args.mode === 'move') {
        const ids = new Set([found.script.id]);
        if (found.script.type === 'folder') for (const script of found.script.scripts ?? []) {
            if (typeof script.id !== 'string' || !script.id || script.id.length > 512 || ids.has(script.id)) {
                throw new ApiError(409, 'conflict', 'The moved folder contains missing or ambiguous script IDs. Repair the source library before transferring it.');
            }
            ids.add(script.id);
        }
        for (const tree of destinationTrees) {
            if (ids.has(tree.id) || (tree.type === 'folder' && tree.scripts?.some(script => ids.has(script.id)))) {
                throw new ApiError(409, 'conflict', 'The destination already contains a transferred tree ID. Reload before transferring it.');
            }
        }
    }
    const transferred: HelperTree = args.mode === 'move' ? found.script : { ...structuredClone(found.script), id: crypto.randomUUID(), enabled: false };
    if (args.mode === 'move') found.scripts.splice(found.index, 1);
    destinationTrees.push(transferred);
    const touched = [{ target: destinationTarget, before: destinationBefore.data, proposed: destinationData },
        ...(args.mode === 'move' ? [{ target: sourceTarget, before: sourceBefore.data, proposed: sourceData }] : [])];
    for (const item of touched) validateHelperData(item.target.scope, item.proposed);
    await assertPrepared();
    if (inspected && (inspected.source !== transferRevision(session, sourceTarget) || inspected.target !== transferRevision(session, destinationTarget))) {
        throw new ApiError(409, 'conflict', 'A script library changed before publication. Reload both libraries before transferring.');
    }
    const attempted: typeof touched = [];
    try {
        for (const item of touched) {
            assertActive();
            attempted.push(item);
            publishTransferScope(session, item.target, item.before, item.proposed, assertActive);
        }
    } catch (error) {
        let uncertain = false;
        for (const item of attempted.reverse()) {
            // Preset publication spans active settings and a named file. A partial
            // write cannot be safely undone through the shared helper document.
            if (item.target.scope === 'preset') { uncertain = true; break; }
            try {
                const current = await readTavernHelperScope(session, item.target);
                if (JSON.stringify(current.data) === JSON.stringify(item.before)) continue;
                publishTransferScope(session, item.target, item.proposed, item.before, assertActive);
            } catch { uncertain = true; break; }
        }
        if (uncertain) throw new ApiError(409, 'unknown', 'Script transfer may be partial. Inspect both source libraries and active/named preset settings; do not replay the transfer.');
        throw error;
    }
    const revision = destinationTarget.scope === 'global' ? globalTarget(session).revision
        : destinationTarget.scope === 'preset' ? readTavernHelperPreset(session, destinationTarget.presetName!).revision
            : readCharacterSync(session, destinationTarget.characterId!).revision;
    assertActive();
    return { mode: args.mode, source: sourceTarget.scope, target: destinationTarget.scope, id: args.id, scriptId: transferred.id, revision, requiresReview: true };
}

/** The native manager transfers saved trees, never unsaved editor drafts. */
export async function transferTavernHelperLibraries(session: HeadlessSession, input: unknown) {
    const body = requireObject(input, 'Script library transfer');
    if (Object.keys(body).some(key => !['mode', 'source', 'target', 'id'].includes(key))) throw new ApiError(400, 'validation', 'Unknown script library transfer field.');
    const parseTarget = (value: unknown) => {
        const target = requireObject(value, 'Inspected script library');
        const scope = targetScope(target.scope);
        const fields = ['scope', 'expectedRevision', ...(scope === 'preset' ? ['presetName'] : scope === 'character' ? ['characterId'] : [])];
        if (Object.keys(target).some(key => !fields.includes(key)) || typeof target.expectedRevision !== 'string' || !target.expectedRevision || target.expectedRevision.length > 512) {
            throw new ApiError(400, 'validation', 'A script library requires its exact target and inspected revision.');
        }
        return { scope, expectedRevision: target.expectedRevision,
            ...(scope === 'preset' ? { presetName: requirePresetName(target.presetName) } : {}),
            ...(scope === 'character' ? { characterId: requireSafeId(target.characterId, 'characterId') } : {}),
        };
    };
    const source = parseTarget(body.source), target = parseTarget(body.target);
    if (source.scope === target.scope) throw new ApiError(400, 'validation', 'Native library transfers require different scopes. Use the same-scope draft editor instead.');
    const assertOwned = () => acquireGenerationOwner(session.directories.root);
    return transferTavernHelperScript(session, {
        presetName: source.presetName ?? target.presetName,
        characterId: source.characterId ?? target.characterId,
    }, { mode: body.mode, source: source.scope, target: target.scope, id: body.id }, assertOwned, async () => assertOwned(), {
        source: source.expectedRevision, target: target.expectedRevision,
    });
}

function convertLegacyCharacter(scripts: unknown, variables: unknown) {
    return convertLegacyLocal({ scripts: convertTrees(scripts, 'Character scripts'), variables: variables ?? {} }, 'Legacy character helper settings');
}


export async function migrateTavernHelperScope(session: HeadlessSession, input: { scope: unknown; presetName?: unknown; characterId?: unknown; expectedRevision: unknown; expectedLegacyRevision: unknown }) {
    const scope = targetScope(input.scope);
    if (typeof input.expectedRevision !== 'string' || typeof input.expectedLegacyRevision !== 'string') throw new ApiError(400, 'validation', 'Inspected current and legacy revisions are required.');

    if (scope === 'global') {
        const target = globalTarget(session);
        if (!target.legacyData || target.legacyRevision !== input.expectedLegacyRevision) throw new ApiError(409, 'conflict', 'Legacy global settings changed or are unavailable. Reload before migrating.');
        const migrated = convertLegacyGlobal(target.legacyData);
        if (target.currentPresent) {
            if (JSON.stringify(target.data) === JSON.stringify(migrated)) return { ...(await readTavernHelperScope(session, { scope })), migrated: true, idempotent: true };
            throw new ApiError(409, 'conflict', 'Native global settings already exist and differ from the legacy data. Review both documents before migrating.');
        }
        if (target.revision !== input.expectedRevision) throw new ApiError(409, 'conflict', 'Settings changed since they were inspected. Reload before migrating.');
        target.extensionSettings[HELPER_KEY] = migrated;
        target.settings.extension_settings = target.extensionSettings;
        writeSettings(session.directories, target.settings);
        return { ...(await readTavernHelperScope(session, { scope })), migrated: true, idempotent: false };
    }

    if (scope === 'preset') {
        if (typeof input.presetName !== 'string' || !input.presetName.trim()) throw new ApiError(400, 'validation', 'A Chat Completion preset name is required.');
        const target = readTavernHelperPreset(session, input.presetName);
        if (!target.legacyData || target.legacyRevision !== input.expectedLegacyRevision) throw new ApiError(409, 'conflict', 'Legacy preset settings changed or are unavailable. Reload before migrating.');
        const migrated = convertLegacyLocal(target.legacyData, 'Legacy preset helper settings');
        if (target.hasData) {
            if (JSON.stringify(validateHelperData(scope, target.data)) === JSON.stringify(migrated)) return { ...(await readTavernHelperScope(session, { scope, presetName: input.presetName })), migrated: true, idempotent: true };
            throw new ApiError(409, 'conflict', 'Native preset settings already exist and differ from the legacy data. Review both documents before migrating.');
        }
        if (target.revision !== input.expectedRevision) throw new ApiError(409, 'conflict', 'Preset changed since it was inspected. Reload before migrating.');
        saveTavernHelperPreset(session, input.presetName, migrated, target.revision);
        return { ...(await readTavernHelperScope(session, { scope, presetName: input.presetName })), migrated: true, idempotent: false };
    }

    const target = await characterTarget(session, input.characterId);
    if (!target.legacyData || target.legacyRevision !== input.expectedLegacyRevision) throw new ApiError(409, 'conflict', 'Legacy character settings changed or are unavailable. Reload before migrating.');
    const migrated = convertLegacyCharacter(target.legacyData.scripts, target.legacyData.variables);
    if (target.currentPresent) {
        if (JSON.stringify(target.data) === JSON.stringify(migrated)) return { ...(await readTavernHelperScope(session, { scope, characterId: target.characterId })), migrated: true, idempotent: true };
        throw new ApiError(409, 'conflict', 'Native character settings already exist and differ from the legacy data. Review both documents before migrating.');
    }
    if (target.revision !== input.expectedRevision) throw new ApiError(409, 'conflict', 'Character changed since it was inspected. Reload before migrating.');
    target.extensions[HELPER_KEY] = migrated;
    target.cardData.extensions = target.extensions;
    await saveCharacter(session, { characterId: target.characterId, card: target.character.raw, expectedRevision: target.revision, create: false });
    return { ...(await readTavernHelperScope(session, { scope, characterId: target.characterId })), migrated: true, idempotent: false };
}
