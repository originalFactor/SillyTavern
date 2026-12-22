import crypto from 'node:crypto';
import { z } from 'zod';
import { ApiError, detachBoundedJson, requireObject, requireSafeId } from './contract.js';
import { editableSettings } from './macro-management.js';
import { migrateGlobalRegex } from './regex-runtime.js';
import { writeSettings } from './session.js';
import { hasCredentialValues } from './redaction.js';
import type { HeadlessSession } from './session.js';

/** Modern source options ignore deprecated filters; legacy options still validate them. */
export const tavernHelperRegexOptionSchema = z.union([
    z.object({
        type: z.enum(['global', 'character', 'preset']), name: z.string().max(512).optional(),
        scope: z.unknown().optional(), enable_state: z.unknown().optional(),
    }).strict().transform(({ type, name }) => name === undefined ? { type } : { type, name }),
    z.object({
        name: z.string().max(512).optional(), scope: z.enum(['all', 'global', 'character']).optional(),
        enable_state: z.enum(['all', 'enabled', 'disabled']).optional(),
    }).strict(),
]);

function strings(value: any, label: any, maxBytes = 240) {
    if (!Array.isArray(value) || value.length > 512 || value.some(item => typeof item !== 'string' || !item.trim() || Buffer.byteLength(item) > maxBytes) || new Set(value).size !== value.length) throw new ApiError(400, 'validation', `${label} must contain at most 512 unique names.`);
}
function validateScripts(scripts: unknown): asserts scripts is Record<string, unknown>[] {
    if (!Array.isArray(scripts) || scripts.length > 512 || Buffer.byteLength(JSON.stringify(scripts)) > 1_048_576) throw new ApiError(400, 'validation', 'Regex scripts must contain at most 512 scripts and 1 MiB of JSON.');
    for (const value of scripts) {
        const script: Record<string, unknown> = requireObject(value, 'Regex script');
        if (typeof script.findRegex !== 'string' || typeof script.replaceString !== 'string' || !Array.isArray(script.placement) || script.placement.some(value => ![0, 1, 2, 3, 5, 6].includes(value))) throw new ApiError(400, 'validation', 'Regex scripts require string findRegex/replaceString and a placement array.');
        if (script.trimStrings !== undefined && (!Array.isArray(script.trimStrings) || script.trimStrings.some(value => typeof value !== 'string'))) throw new ApiError(400, 'validation', 'Regex trimStrings must be a string array.');
        for (const key of ['disabled', 'markdownOnly', 'promptOnly', 'runOnEdit']) if (key in script && typeof script[key] !== 'boolean') throw new ApiError(400, 'validation', `${key} must be boolean.`);
        for (const key of ['minDepth', 'maxDepth']) {
            const depth = script[key];
            if (depth != null && (typeof depth !== 'number' || !Number.isInteger(depth) || depth < -1 || depth > 10000)) throw new ApiError(400, 'validation', 'Regex depth limits must be null or integers in -1..10000.');
        }
        if (script.substituteRegex !== undefined && (typeof script.substituteRegex !== 'number' || ![0, 1, 2].includes(script.substituteRegex))) throw new ApiError(400, 'validation', 'Regex macro substitution must be 0, 1 or 2.');
    }
}
function validate(document: any) {
    requireObject(document, 'Regex settings');
    if (Object.keys(document).some(key => !['enabled', 'scripts', 'characterAllowed', 'presetAllowed'].includes(key))) throw new ApiError(400, 'validation', 'Unknown regex settings field.');
    if (typeof document.enabled !== 'boolean' || !Array.isArray(document.scripts) || document.scripts.length > 512 || Buffer.byteLength(JSON.stringify(document)) > 1_048_576) throw new ApiError(400, 'validation', 'Regex settings need enabled, at most 512 scripts, and a 1 MiB JSON limit.');
    validateScripts(document.scripts);
    strings(document.characterAllowed, 'Character regex scopes', 244);
    document.characterAllowed.forEach((value: any) => requireSafeId(value.endsWith('.png') ? value.slice(0, -4) : value, 'Character avatar'));
    requireObject(document.presetAllowed, 'Preset regex scopes');
    if (Object.keys(document.presetAllowed).length > 32) throw new ApiError(400, 'validation', 'Too many preset API scope lists.');
    Object.values(document.presetAllowed).forEach(value => strings(value, 'Preset regex scopes'));
    return document;
}
function state(settings: any) {
    const ext = settings.extension_settings ?? {};
    if (ext.disabledExtensions != null && !Array.isArray(ext.disabledExtensions)) throw new ApiError(422, 'storage', 'Stored disabled extension list is malformed.');
    if (!Array.isArray(ext.regex ?? []) || !Array.isArray(ext.character_allowed_regex ?? [])) throw new ApiError(422, 'storage', 'Stored regex scripts or permissions are malformed.');
    const preset = ext.preset_allowed_regex ?? {};
    if (typeof preset !== 'object' || Array.isArray(preset) || Object.values(preset).some(value => !Array.isArray(value))) throw new ApiError(422, 'storage', 'Stored preset regex permissions are malformed.');
    const document = { enabled: !ext.disabledExtensions?.includes('regex'), scripts: ext.regex ?? [], characterAllowed: ext.character_allowed_regex ?? [], presetAllowed: ext.preset_allowed_regex ?? {} };
    if (Buffer.byteLength(JSON.stringify(document)) > 1_048_576) throw new ApiError(422, 'storage', 'Stored regex settings exceed the 1 MiB native editor bound. Nothing has been truncated.');
    const revision = crypto.createHash('sha256').update(JSON.stringify(document)).digest('hex');
    return { revision, settings: { ...document, scripts: document.scripts.map(migrateGlobalRegex) } };
}
export const getRegexSettings = (session: any) => state(editableSettings(session));

/** The native source context has no authority to publish opaque extension fields. */
export function sourceRegexSettings(settings: Record<string, unknown>) {
    const { scripts, characterAllowed, presetAllowed } = validate(state(settings).settings);
    const fields = ['id', 'scriptName', 'findRegex', 'replaceString', 'placement', 'disabled', 'markdownOnly', 'promptOnly', 'runOnEdit', 'substituteRegex', 'minDepth', 'maxDepth'];
    const regex = scripts.map((script: Record<string, unknown>) => {
        for (const key of ['id', 'scriptName']) {
            if (script[key] !== undefined && typeof script[key] !== 'string') throw new ApiError(422, 'storage', 'Invalid stored regex identity.');
        }
        return { ...Object.fromEntries(fields.filter(key => Object.hasOwn(script, key)).map(key => [key, script[key]])), trimStrings: script.trimStrings ?? [] };
    });
    return { regex, character_allowed_regex: characterAllowed, preset_allowed_regex: presetAllowed };
}
export function saveRegexSettings(session: any, body: any) {
    requireObject(body, 'Regex settings edit');
    if (Object.keys(body).some(key => !['expectedRevision', 'settings', 'confirmScopeChanges'].includes(key))) throw new ApiError(400, 'validation', 'Unknown regex settings edit field.');
    if (body.confirmScopeChanges !== undefined && typeof body.confirmScopeChanges !== 'boolean') throw new ApiError(400, 'validation', 'confirmScopeChanges must be boolean.');
    const settings = editableSettings(session), before = state(settings);
    if (body.expectedRevision !== before.revision) throw new ApiError(409, 'conflict', 'Regex scripts or permissions changed. Reload before saving; your draft has not been applied.');
    const next = validate(body.settings), current = before.settings;
    const presetEntries = Object.entries(next.presetAllowed) as Array<[string, any[]]>;
    const added = next.characterAllowed.some((value: any) => !current.characterAllowed.includes(value)) || presetEntries.some(([api, values]) => values.some((value: any) => !(Object.hasOwn(current.presetAllowed, api) ? current.presetAllowed[api] : []).includes(value)));
    const reenabling = next.enabled && !current.enabled && (next.characterAllowed.length || presetEntries.some(([, values]) => values.length));
    if ((added || reenabling) && body.confirmScopeChanges !== true) throw new ApiError(409, 'confirmation_required', 'Explicitly authorize the listed character/preset scopes before enabling their regex scripts. Imported cards and presets never grant this permission.');
    const ext = settings.extension_settings ??= {};
    ext.regex = next.scripts;
    ext.character_allowed_regex = next.characterAllowed;
    ext.preset_allowed_regex = next.presetAllowed;
    ext.disabledExtensions = [...(ext.disabledExtensions ?? []).filter((value: any) => value !== 'regex'), ...(next.enabled ? [] : ['regex'])];
    writeSettings(session.directories, settings);
    return state(settings);
}

type ImportedRegexScript = Record<string, unknown> & { id: string; scriptName: string };

/** Detach only bounded JSON, without invoking accessors or source toJSON hooks. */
export function detachRegexJson(input: unknown, maxBytes = 1_048_576): unknown {
    return detachBoundedJson(input, maxBytes, 'Regex data');
}

/** Native source saves preserve public opaque JSON, IDs and names exactly as supplied. */
export function validateRawRegexScripts(input: unknown): Record<string, unknown>[] {
    const scripts = detachRegexJson(input);
    if (hasCredentialValues(scripts)) throw new ApiError(400, 'validation', 'Remove credential fields and credential-bearing URLs before saving regex scripts. Configure credentials separately.');
    validateScripts(scripts);
    return scripts;
}

function importedScripts(input: unknown): ImportedRegexScript[] {
    const detached = detachRegexJson(input);
    if (!Array.isArray(detached) || !detached.length || detached.length > 512) throw new ApiError(400, 'validation', 'Raw regex imports must contain 1 to 512 scripts.');
    const scripts: ImportedRegexScript[] = [];
    const ids = new Set<string>();
    for (const value of detached) {
        const script = requireObject(value, 'Imported regex script');
        const { id, scriptName } = script;
        if (typeof id !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(id) || typeof scriptName !== 'string') throw new ApiError(400, 'validation', 'Imported regex scripts require a UUID id and string scriptName.');
        if (ids.has(id.toLowerCase())) throw new ApiError(400, 'validation', 'Imported regex script IDs must be unique.');
        ids.add(id.toLowerCase());
        scripts.push(Object.assign(script, { id, scriptName }));
    }
    if (hasCredentialValues(scripts)) throw new ApiError(400, 'validation', 'Remove credential fields and credential-bearing URLs before importing regex scripts. Configure credentials separately.');
    return scripts;
}

export interface PreparedRawRegexAppend {
    readonly revision: string;
    readonly ids: readonly string[];
    assertCurrent(): void;
    publish(): void;
}

/** Prepare an append without enabling regex or granting character/preset scopes. */
export function prepareRawRegexAppend(session: HeadlessSession, expectedRevision: string, input: unknown): PreparedRawRegexAppend {
    const scripts = importedScripts(input);
    const current = () => {
        const settings = editableSettings(session), snapshot = state(settings);
        if (typeof expectedRevision !== 'string' || snapshot.revision !== expectedRevision) throw new ApiError(409, 'conflict', 'Regex scripts or permissions changed. Reload before importing; nothing has been appended.');
        const document = { ...snapshot.settings, scripts: settings.extension_settings?.regex ?? [] };
        validate(document);
        return { settings, document };
    };
    const before = current();
    const ids = new Set(before.document.scripts.map((script: Record<string, unknown>) => typeof script.id === 'string' ? script.id.toLowerCase() : script.id));
    if (scripts.some(script => ids.has(script.id.toLowerCase()))) throw new ApiError(409, 'conflict', 'An imported regex script ID already exists. Nothing has been appended.');
    const next = validate({ ...before.document, scripts: [...before.document.scripts, ...scripts] });
    const revision = crypto.createHash('sha256').update(JSON.stringify(next)).digest('hex');
    let consumed = false;
    const assertCurrent = () => {
        if (consumed) throw new ApiError(409, 'conflict', 'This prepared regex import has already been published or attempted.');
        return current();
    };
    return {
        revision,
        ids: Object.freeze(scripts.map(script => script.id)),
        assertCurrent() { assertCurrent(); },
        publish() {
            const latest = assertCurrent();
            // Re-read the complete document so unrelated/private concurrent edits win.
            (latest.settings.extension_settings ??= {}).regex = [...latest.document.scripts, ...scripts];
            consumed = true;
            try { writeSettings(session.directories, latest.settings); }
            catch { throw new ApiError(503, 'unknown', 'Regex import publication was attempted, but its outcome could not be confirmed. Inspect saved settings; do not retry.', { retryable: false }); }
        },
    };
}

/** Prepare a source replacement without changing extension enablement or scope grants. */
export function prepareRegexReplacement(session: HeadlessSession, expectedRevision: string, input: unknown): { assertCurrent(): void; publish(): void } {
    const scripts = validateRawRegexScripts(input);
    const current = () => {
        const settings = editableSettings(session), snapshot = state(settings);
        if (snapshot.revision !== expectedRevision) throw new ApiError(409, 'conflict', 'Regex scripts or permissions changed. Reload before replacing them.');
        validate({ ...snapshot.settings, scripts });
        return settings;
    };
    current();
    let consumed = false;
    const assertCurrent = () => {
        if (consumed) throw new ApiError(409, 'conflict', 'This regex replacement has already been published or attempted.');
        return current();
    };
    return {
        assertCurrent() { assertCurrent(); },
        publish() {
            const settings = assertCurrent();
            (settings.extension_settings ??= {}).regex = scripts;
            consumed = true;
            try { writeSettings(session.directories, settings); }
            catch { throw new ApiError(503, 'unknown', 'Regex replacement publication could not be confirmed. Inspect saved settings; do not retry.', { retryable: false }); }
        },
    };
}

export const regexScopeRevocationTargetSchema = z.discriminatedUnion('type', [
    z.object({ type: z.literal('character'), avatar: z.string().max(512) }).strict(),
    z.object({ type: z.literal('preset'), apiId: z.string().max(256), presetName: z.string().max(512) }).strict(),
]);

/** Remove only the first source permission entry; never normalize scripts or add authority. */
export function prepareRegexScopeRevocation(session: HeadlessSession, expectedRevision: string, input: unknown): { readonly requiresReview: boolean; assertCurrent(): void; publish(): void } {
    const parsed = regexScopeRevocationTargetSchema.safeParse(detachRegexJson(input));
    if (!parsed.success || typeof expectedRevision !== 'string' || !expectedRevision.length || expectedRevision.length > 512) throw new ApiError(400, 'validation', 'Invalid regex scope revocation arguments.');
    const target = parsed.data;
    const current = () => {
        const settings = editableSettings(session, false);
        if (state(settings).revision !== expectedRevision) throw new ApiError(409, 'conflict', 'Regex scripts or permissions changed. Reload before revoking a scope.');
        const ext = settings.extension_settings;
        const list = target.type === 'character' ? ext?.character_allowed_regex
            : ext?.preset_allowed_regex && Object.hasOwn(ext.preset_allowed_regex, target.apiId) ? ext.preset_allowed_regex[target.apiId] : undefined;
        const name = target.type === 'character' ? target.avatar : target.apiId && target.presetName;
        return { settings, list, index: name && Array.isArray(list) ? list.indexOf(name) : -1 };
    };
    const requiresReview = current().index !== -1;
    let consumed = false;
    const assertCurrent = () => {
        if (consumed) throw new ApiError(409, 'conflict', 'This regex scope revocation has already been published or attempted.');
        return current();
    };
    return {
        requiresReview,
        assertCurrent() { assertCurrent(); },
        publish() {
            const latest = assertCurrent();
            consumed = true;
            if (latest.index === -1) return;
            latest.list.splice(latest.index, 1);
            try { writeSettings(session.directories, latest.settings); }
            catch { throw new ApiError(503, 'unknown', 'Regex scope revocation publication could not be confirmed. Inspect saved settings; do not retry.', { retryable: false }); }
        },
    };
}
