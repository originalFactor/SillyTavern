import _ from 'lodash';
import { detachBoundedJson, requireObject } from './contract.js';
import { inMacroFrame } from './macro-runtime/index.js';
import { SillyTavern as macroPlatform } from './macro-runtime/platform.js';
import type { StagedHook } from './source-group-reload.js';
import { assertChatIdle, publishGenerationMacroVariables } from './generation-store.js';
import { editableSettings, helperMessageSwipeIndex, localChat, readGlobalMacros, readLocalMacros, saveGlobalMacros, saveLocalMacros } from './macro-management.js';
import { writeBoundedChat, writeSettings } from './session.js';
import type { NativeHelperHost } from './tavern-helper-host-types.js';
import type { HelperScript } from './tavern-helper-types.js';

type Variables = Record<string, unknown>;
type VariableOption = { type: 'global' | 'preset' | 'character' | 'chat' | 'message' | 'script' | 'extension'; message_id?: number | 'latest'; script_id?: string; extension_id?: string };
type ScriptBinding = 'current' | 'explicit';
export type NativeScriptVariableTarget = {
    script: HelperScript;
    identity: object;
    persist(): void;
};
export type NativeVariableHost = NativeHelperHost & {
    script(): HelperScript | undefined;
    scope(type: 'preset' | 'character'): { data: Variables; persist(): void };
    persistScript(): void;
    resolveScript?(id: string): NativeScriptVariableTarget | undefined;
};
export type NativeVariableApi = {
    get(option?: unknown): Variables;
    replace(variables: unknown, option?: unknown): void;
    update(updater: unknown, option?: unknown): Variables | Promise<Variables>;
    insertOrAssign(variables: unknown, option?: unknown): Variables;
    insert(variables: unknown, option?: unknown): Variables;
    remove(path: unknown, option?: unknown): { variables: Variables; delete_occurred: boolean };
};
function jsonObject(value: unknown): Variables {
    const object = requireObject(value, 'Variables');
    const encoded = JSON.stringify(object);
    if (Buffer.byteLength(encoded) > 7_340_032) throw Error('Variable document exceeds 7 MiB.');
    return JSON.parse(encoded) as Variables;
}
function option(value: unknown): VariableOption {
    const candidate = value === undefined ? { type: 'chat' } : requireObject(value, 'Variable option');
    if (!['global', 'preset', 'character', 'chat', 'message', 'script', 'extension'].includes(String(candidate.type))) throw Error('Unknown variable scope.');
    if (candidate.type === 'extension' && (typeof candidate.extension_id !== 'string' || !candidate.extension_id || _.toPath(candidate.extension_id).some(part => ['__proto__', 'constructor', 'prototype'].includes(part)))) throw Error('A valid extension_id is required.');
    if (candidate.message_id !== undefined && candidate.message_id !== 'latest' && (typeof candidate.message_id !== 'number' || !Number.isFinite(candidate.message_id))) throw Error('message_id must be a finite number or latest.');
    return candidate as VariableOption;
}
function materializeMessageVariableOption(value: unknown) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return;
    const candidate = value as Record<string, unknown>;
    if (candidate.type === 'message' && (candidate.message_id === undefined || candidate.message_id === 'latest')) candidate.message_id = -1;
}
export function createNativeVariableApi(host: NativeVariableHost, scriptBinding: ScriptBinding = 'current'): NativeVariableApi {
    const explicitScript = (selected: VariableOption) => {
        if (typeof selected.script_id !== 'string' || !selected.script_id) throw Error('A script_id is required for public script-variable operations.');
        return host.resolveScript?.(selected.script_id);
    };
    const conversation = () => {
        const temporary = host.temporaryChat?.();
        if (temporary) return { kind: 'temporary' as const, temporary };
        const selection = host.selection();
        const id = selection.groupId ?? selection.characterId;
        if (!id || !selection.chatId) throw Error('Select a conversation before accessing chat or message variables.');
        return { session: host.session(), characterId: id, chatId: selection.chatId, kind: selection.groupId ? 'group' as const : 'character' as const };
    };
    const message = (selected: VariableOption, writing = false) => {
        const target = conversation();
        const document = target.kind === 'temporary'
            ? { temporary: target.temporary, revision: target.temporary.revision, chat: target.temporary.rows() }
            : { ...localChat(target.session, target.characterId, target.chatId, undefined, target.kind), target };
        const messages: Variables[] = document.chat.slice(1);
        const latest = selected.message_id === undefined || selected.message_id === 'latest';
        if (!latest && ((selected.message_id as number) < -messages.length || (selected.message_id as number) >= messages.length)) {
            throw Error('Message variable index is outside the selected transcript.');
        }
        const explicitIndex = Math.trunc(selected.message_id as number);
        const index = latest ? writing ? messages.length - 1 : messages.findLastIndex(row => !row.is_system) : explicitIndex < 0 ? messages.length + explicitIndex : explicitIndex;
        const row = messages[index];
        if (!row && (writing || !latest || messages.length === 0)) throw Error('Message variable index is outside the selected transcript.');
        const swipe = helperMessageSwipeIndex(row?.swipe_id);
        return { document, row, swipe, index };
    };
    const messageState = (selected: VariableOption) => {
        const target = message(selected, true);
        return `${target.index}:${JSON.stringify(target.row)}`;
    };
    const get = (input?: unknown): Variables => {
        host.assertActive();
        const selected = option(input);
        switch (selected.type) {
            case 'script': return jsonObject((scriptBinding === 'current' ? host.script() : explicitScript(selected)?.script)?.data ?? {});
            case 'global': return jsonObject(readGlobalMacros(host.session()).variables);
            case 'preset': case 'character': return jsonObject(host.scope(selected.type).data.variables ?? {});
            case 'chat': {
                const target = conversation();
                if (target.kind === 'temporary') return jsonObject(target.temporary.variables());
                return jsonObject(readLocalMacros(target.session, target.characterId, target.chatId, target.kind).variables);
            }
            case 'message': {
                const target = message(selected);
                const variables = target.row?.variables as Record<number, unknown> | undefined;
                return jsonObject(variables?.[target.swipe] ?? {});
            }
            case 'extension': {
                const settings = editableSettings(host.session());
                return jsonObject(_.get(settings.extension_settings, selected.extension_id!) ?? {});
            }
        }
    };
    const replace = (value: unknown, input?: unknown): void => {
        host.assertActive();
        const next = jsonObject(value);
        materializeMessageVariableOption(input);
        const selected = option(input);
        switch (selected.type) {
            case 'script': {
                if (scriptBinding === 'current') { const script = host.script(); if (script) { script.data = next; host.persistScript(); } }
                else {
                    const target = explicitScript(selected);
                    if (target) { target.script.data = next; target.persist(); }
                }
                break;
            }
            case 'preset': case 'character': {
                const scope = host.scope(selected.type); scope.data.variables = next; scope.persist(); break;
            }
            case 'global': {
                const session = host.session(); const current = readGlobalMacros(session);
                host.assertActive();
                saveGlobalMacros(session, { expectedRevision: current.revision, experimental: current.experimental, variables: next }); break;
            }
            case 'chat': {
                const target = conversation();
                if (target.kind === 'temporary') {
                    const rows = target.temporary.rows();
                    (rows[0].chat_metadata as Variables).variables = next;
                    host.assertActive();
                    target.temporary.replace(rows, target.temporary.revision);
                    break;
                }
                const current = readLocalMacros(target.session, target.characterId, target.chatId, target.kind);
                host.assertActive();
                const owner = host.generationOwner?.();
                const saved = saveLocalMacros(target.session, target.characterId, target.chatId, { expectedRevision: current.revision, variables: next }, owner, target.kind);
                if (owner) publishGenerationMacroVariables(owner, saved.variables);
                break;
            }
            case 'message': {
                const target = message(selected, true);
                const { document } = target;
                if (!document.temporary) {
                    const { session, characterId, chatId, kind } = document.target;
                    assertChatIdle(session.handle, characterId, chatId, session.directories, kind);
                }
                const existing = target.row.variables;
                const count = Array.isArray(target.row.swipes) ? target.row.swipes.length : 1;
                // Reject impossible array sizes before filling slots or serializing sparse holes.
                if (Math.max(target.swipe + 1, count) * 3 > 8 * 1024 * 1024) throw Error('Message variables exceed the 8 MiB chat limit.');
                const legacy = Array.isArray(existing) || existing == null ? undefined : requireObject(existing, 'Message variables');
                const variables = Array.isArray(existing) ? existing : Array.from({ length: count }, (_, index) => legacy?.[index] ?? {});
                variables[target.swipe] = next;
                target.row.variables = variables;
                host.assertActive();
                if (document.temporary) document.temporary.replace(document.chat, document.revision);
                else writeBoundedChat(document.file, document.headerPresent ? document.chat : document.chat.slice(1));
                break;
            }
            case 'extension': {
                const session = host.session(); const settings = editableSettings(session);
                settings.extension_settings ??= {}; _.set(settings.extension_settings, selected.extension_id!, next);
                host.assertActive(); writeSettings(session.directories, settings); break;
            }
        }
    };
    const update = (updater: unknown, input?: unknown): Variables | Promise<Variables> => {
        if (typeof updater !== 'function') throw Error('Variable updater must be a function.');
        const callback = updater as (variables: Variables) => unknown;
        const requested = option(input);
        const selected = requested.type === 'script'
            ? { type: 'script' as const, script_id: scriptBinding === 'explicit' ? requested.script_id : undefined }
            : { ...requested };
        const destinationConversation = selected.type === 'chat' || selected.type === 'message' ? conversation() : undefined;
        const before = get(selected);
        const scriptIdentity = selected.type === 'script' ? scriptBinding === 'current' ? host.script() : explicitScript(selected)?.identity : undefined;
        const presetData = selected.type === 'preset' ? host.scope('preset').data : undefined;
        const snapshot = JSON.stringify(before);
        // Source latest reads may select a different row than the eventual write.
        const destination = selected.type === 'message' ? messageState(selected) : undefined;
        const apply = (value: unknown) => {
            host.assertActive();
            if (destinationConversation) {
                const current = conversation();
                const same = current.kind === 'temporary' || destinationConversation.kind === 'temporary'
                    ? current.kind === 'temporary' && destinationConversation.kind === 'temporary' && current.temporary === destinationConversation.temporary
                    : current.kind === destinationConversation.kind && current.characterId === destinationConversation.characterId && current.chatId === destinationConversation.chatId
                        && current.session.handle === destinationConversation.session.handle && current.session.directories.root === destinationConversation.session.directories.root;
                if (!same) throw Error('Conversation changed while the variable updater was pending. Reload before saving.');
            }
            if (selected.type === 'script' && (scriptBinding === 'current' ? host.script() : explicitScript(selected)?.identity) !== scriptIdentity) throw Error('Script target changed while the variable updater was pending. Reload before saving.');
            if (selected.type === 'preset' && host.scope('preset').data !== presetData) throw Error('Preset changed while the variable updater was pending. Reload before saving.');
            if (JSON.stringify(get(selected)) !== snapshot) throw Error('Variables changed while the updater was pending. Reload before saving.');
            if (selected.type === 'message' && messageState(selected) !== destination) throw Error('Message changed while the variable updater was pending. Reload before saving.');
            replace(value, selected);
            if (selected.type === 'message') materializeMessageVariableOption(input);
            return value as Variables;
        };
        const result = callback(before);
        return result !== null && (typeof result === 'object' || typeof result === 'function') && typeof (result as PromiseLike<unknown>).then === 'function'
            ? Promise.resolve(result).then(apply) : apply(result);
    };
    const merge = (value: unknown, input: unknown, overwrite: boolean): Variables => {
        const incoming = jsonObject(value); const current = get(input);
        const arraysReplace = (_left: unknown, right: unknown): unknown => Array.isArray(right) ? right : undefined;
        const next = overwrite ? _.mergeWith(current, incoming, arraysReplace) : _.mergeWith({}, incoming, current, arraysReplace);
        replace(next, input);
        return next;
    };
    return {
        get, replace, update,
        insertOrAssign: (value, input) => merge(value, input, true),
        insert: (value, input) => merge(value, input, false),
        remove: (path, input) => {
            if (typeof path !== 'string' || !path || _.toPath(path).some(part => ['__proto__', 'constructor', 'prototype'].includes(part))) throw Error('A valid variable path is required.');
            const current = get(input); const occurred = _.unset(current, path);
            replace(current, input);
            return { variables: current, delete_occurred: occurred };
        },
    };
}

/** Bind only one variable document per synchronous call, never the live macro platform. */
export function createSourceVariables(host: NativeHelperHost, stagedHook: () => StagedHook | undefined, assertInvocation: () => void) {
    const document = (global: boolean) => {
        const staged = stagedHook();
        if (staged) {
            const { metadata, globals } = staged;
            return {
                variables: jsonObject(global ? globals : metadata.variables ?? {}),
                save: (next: Variables) => staged.stageMacroEffects({
                    localDirty: !global, globalDirty: global,
                    metadata: global ? metadata : { ...metadata, variables: jsonObject(next) },
                    globals: global ? jsonObject(next) : globals,
                }),
            };
        }
        const session = host.session();
        if (global) {
            const { variables, revision, experimental } = readGlobalMacros(session);
            return { variables, save: (next: Variables) => saveGlobalMacros(session, { variables: next, expectedRevision: revision, experimental }) };
        }
        const temporary = host.temporaryChat?.();
        if (temporary) {
            const revision = temporary.revision;
            return { variables: jsonObject(temporary.variables()), save: (next: Variables) => {
                const rows = temporary.rows();
                (rows[0].chat_metadata as Variables).variables = jsonObject(next);
                temporary.replace(rows, revision);
            } };
        }
        const { groupId, characterId, chatId } = host.selection();
        const id = groupId ?? characterId, kind = groupId ? 'group' : 'character';
        if (!id || !chatId) throw Error('Select a conversation before accessing local variables.');
        const { variables, revision } = readLocalMacros(session, id, chatId, kind);
        return { variables, save: (next: Variables) => {
            const owner = host.generationOwner?.();
            const saved = saveLocalMacros(session, id, chatId, { variables: next, expectedRevision: revision }, owner, kind);
            if (owner) publishGenerationMacroVariables(owner, saved.variables);
        } };
    };
    const scope = (type: 'local' | 'global') => {
        const api = macroPlatform.getContext().variables[type];
        const call = (method: keyof typeof api, name: string, value?: unknown, options?: unknown) => {
            host.assertActive(); assertInvocation();
            if (typeof name !== 'string') throw Error('A variable name must be text.');
            const args = options === undefined ? {} : requireObject(detachBoundedJson(options, 7_340_032, 'Variable options', true), 'Variable options');
            if (args.index !== undefined && typeof args.index !== 'string' && typeof args.index !== 'number') throw Error('A variable index must be text or a number.');
            if (args.key != null && typeof args.key !== 'string') throw Error('A variable key must be text.');
            if (typeof args.index === 'string' && ['__proto__', 'constructor', 'prototype'].includes(args.index)) throw Error('Invalid variable index.');
            const input = method === 'set' || method === 'add' ? detachBoundedJson(value, 7_340_032, 'Variable value', true) : undefined;
            const { variables, save } = document(type === 'global');
            // Literal keys, including prototype names, must not resolve inherited values.
            Object.setPrototypeOf(variables, null);
            const frame = { metadata: { variables: type === 'local' ? variables : {} },
                extensionSettings: { variables: { global: type === 'global' ? variables : {} } },
                localDirty: false, globalDirty: false, warnings: [] };
            const result = inMacroFrame(frame, () => {
                if (method === 'set' && args.index === 'length' && /^\s*\[/.test(String(variables[name]))) throw Error('Cannot resize a variable array by length.');
                if (method === 'get') return api.get(name, args);
                return api[method](name, input, args);
            });
            if (frame.localDirty || frame.globalDirty) {
                host.assertActive(); assertInvocation();
                save(variables);
            }
            if (typeof result === 'function') return '';
            return method === 'set' ? value : result;
        };
        return Object.freeze({
            get: (name: string, options?: unknown) => call('get', name, undefined, options),
            set: (name: string, value: unknown, options?: unknown) => call('set', name, value, options),
            add: (name: string, value: unknown) => call('add', name, value),
            inc: (name: string) => call('inc', name), dec: (name: string) => call('dec', name),
            has: (name: string) => call('has', name), del: (name: string) => call('del', name),
        });
    };
    return Object.freeze({ local: scope('local'), global: scope('global') });
}
