import type { BrowserSourcePresetDeletion, BrowserSourcePresetRename, BrowserSourcePresetSave, BrowserSourcePresetListUpdate } from './tavern-helper-browser-slash-contract.js';

export interface BrowserPresetFacade {
    dispose(): void;
    isActive(): boolean;
    loadPreset(target: unknown): Promise<boolean>;
    saveSourcePreset(args: Record<string, unknown>): Promise<void>;
    deleteSourcePreset(args: Record<string, unknown>): Promise<boolean>;
    renameSourcePreset(args: Record<string, unknown>): Promise<boolean>;
    updateSourcePresetList(args: Record<string, unknown>): Promise<boolean>;
    writePresetExtension(args: Record<string, unknown>): Promise<void>;
    selectTemplate(args: Record<string, unknown>): Promise<void>;
}

type BrowserPresetHost = {
    enabled: boolean;
    request(operation: string, args: object): Promise<unknown>;
    mutate?(action: 'load' | 'delete' | 'rename' | 'import-raw', name: string, newNameOrContent?: string): Promise<boolean>;
    selectPreset?(name: string): Promise<boolean>;
    saveAndLoad?(args: BrowserSourcePresetSave): Promise<boolean>;
    deleteSource?(args: BrowserSourcePresetDeletion): Promise<boolean>;
    renameSource?(args: BrowserSourcePresetRename): Promise<boolean>;
    updateSourceList?(args: BrowserSourcePresetListUpdate): Promise<boolean>;
};

/** Self-contained for serialization into the approved source realm; storage authority remains in the host. */
export function installBrowserPresets(w: Pick<Window, 'addEventListener'> & {
    TavernHelper?: unknown;
    _?: { defaultsDeep?: (value: unknown, source: unknown) => unknown };
}, host: BrowserPresetHost): BrowserPresetFacade {
    let disposed = false;
    const pending = new Set<() => void>();
    let mutationPending = false;
    let sourceDefaultPreset: unknown;
    let hasSourceDefaultPreset = false;
    const inactive = () => new Error('Browser preset access is disabled or this realm requires new approval. Do not replay preset operations.');
    const assertActive = () => {
        if (!host.enabled || disposed) throw inactive();
    };
    const dispose = () => {
        disposed = true;
        for (const cancel of pending) cancel();
        pending.clear();
    };
    const awaitActive = async <T>(value: T | PromiseLike<T>): Promise<T> => {
        let cancel!: () => void;
        const cancelled = new Promise<never>((_resolve, reject) => { cancel = () => reject(inactive()); });
        pending.add(cancel);
        // Always observe the supplied promise, even if it synchronously caused disposal before returning.
        if (!host.enabled || disposed) cancel();
        try {
            const result = await Promise.race([value, cancelled]);
            assertActive();
            return result;
        } finally {
            pending.delete(cancel);
        }
    };
    const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
    const objectConstructor = Function.prototype.toString.call(Object);
    const plain = (value: unknown): value is Record<string, unknown> => {
        if (!object(value)) return false;
        const prototype = Object.getPrototypeOf(value);
        if (prototype === null || prototype === Object.prototype) return true;
        const constructor = Object.getOwnPropertyDescriptor(prototype, 'constructor');
        return Object.getPrototypeOf(prototype) === null && typeof constructor?.value === 'function'
            && Function.prototype.toString.call(constructor.value) === objectConstructor;
    };
    const serialize = (value: unknown, copy = true, seen = new Set<object>(), depth = 0, sourceBudget?: { nodes: number }): unknown => {
        if (depth > (sourceBudget ? 64 : 96) || sourceBudget && ++sourceBudget.nodes > 200_000) throw new TypeError('Preset data exceeds its structural limit.');
        if (value === null || typeof value === 'boolean' || typeof value === 'string') {
            if (sourceBudget && typeof value === 'string' && /^https?:\/\//i.test(value) && value.slice(value.indexOf('//') + 2).split(/[/?#]/, 1)[0].includes('@')) throw new TypeError('Source preset data cannot contain credentials.');
            return value;
        }
        if (typeof value === 'number' && Number.isFinite(value)) return value;
        if (!Array.isArray(value) && !plain(value)) throw new TypeError('Preset data must be JSON; Blob values, functions and other non-JSON values are not bridged.');
        if (seen.has(value)) throw new TypeError('Preset JSON data cannot contain cycles.');
        if (Object.getOwnPropertySymbols(value).length) throw new TypeError('Preset data must be JSON without symbol keys.');
        seen.add(value);
        try {
            const array = Array.isArray(value);
            if (sourceBudget && array && value.length > 200_000) throw new TypeError('Preset data exceeds its structural limit.');
            const keys = Object.keys(value);
            if (array && (keys.length !== value.length || keys.some((key, index) => key !== String(index)))) throw new TypeError('Preset JSON arrays cannot contain holes or additional properties.');
            const result: Record<string, unknown> | unknown[] = copy ? (array ? [] : Object.create(null)) : value;
            for (const key of keys) {
                if (sourceBudget && /^(?:__proto__|prototype|constructor|api[_-]?key|.*[_-]api[_-]?key|authorization|access[_-]?token|refresh[_-]?token|token|key|.*password|secret|.*[_-]secret|custom_include_headers|custom_include_body|custom_exclude_body|custom_url|reverse_proxy|apiurl|api_server|server_urls|streaming_url|azure_base_url|azure_deployment_name|vertexai_region|vertexai_express_project_id|workers_ai_account_id|proxy_preset|proxies|proxy|headers|url)$/i.test(key)) throw new TypeError('Source preset data cannot contain private or prototype keys.');
                const descriptor = Object.getOwnPropertyDescriptor(value, key);
                if (!descriptor || !('value' in descriptor)) throw new TypeError('Preset JSON data cannot contain accessors.');
                const item = serialize(descriptor.value, copy, seen, depth + 1, sourceBudget);
                if (copy) {
                    if (Array.isArray(result)) result.push(item);
                    else result[key] = item;
                }
            }
            return result;
        } finally {
            seen.delete(value);
        }
    };
    const nonempty = (value: unknown): value is string => typeof value === 'string' && value.length > 0;
    const only = (value: Record<string, unknown>, keys: string[]) => Object.keys(value).every(key => keys.includes(key));
    const exact = (value: unknown, keys: string[]): value is Record<string, unknown> => plain(value) && !Object.getOwnPropertySymbols(value).length
        && Object.getOwnPropertyNames(value).length === keys.length && Object.keys(value).length === keys.length && only(value, keys)
        && keys.every(key => Object.hasOwn(Object.getOwnPropertyDescriptor(value, key) ?? {}, 'value'));
    const array = (value: unknown): value is unknown[] => Array.isArray(value) && !Object.getOwnPropertySymbols(value).length
        && Object.getOwnPropertyNames(value).length === value.length + 1 && Object.keys(value).length === value.length
        && Object.keys(value).every((key, index) => key === String(index) && Object.hasOwn(Object.getOwnPropertyDescriptor(value, key)!, 'value'));
    const validName = (value: unknown): value is string => typeof value === 'string' && value !== 'in_use' && !!value.trim() && value === value.trim()
        && new TextEncoder().encode(value).length <= 200 && !/[\\/:*?"<>|\x00-\x1f]/.test(value) && !value.includes('..') && !value.endsWith('.');
    const renderOption = (options: unknown): 'debounced' | 'immediate' | 'none' => {
        if (!plain(options) || !only(options, ['render'])) throw new TypeError('Invalid source preset options.');
        const render = options.render === undefined ? 'debounced' : options.render;
        if (render !== 'debounced' && render !== 'immediate' && render !== 'none') throw new TypeError('Unsupported source preset render option.');
        return render;
    };
    const presetName = (name: unknown): string => {
        if (typeof name !== 'string' || !name || name.length > 512 || name.includes('\0')) throw new TypeError('A bounded nonempty preset name is required.');
        return name;
    };
    const exists = (name: string) => {
        assertActive();
        const helper = w.TavernHelper;
        if (!object(helper) || typeof helper.getPresetNames !== 'function') throw new Error('Source preset creation requires the realm getPresetNames.');
        const names: unknown = helper.getPresetNames();
        if (!Array.isArray(names)) throw new TypeError('Source getPresetNames must return a JSON string array.');
        serialize(names, false);
        if (!names.every(name => typeof name === 'string')) throw new TypeError('Source getPresetNames must return a JSON string array.');
        assertActive();
        return names.includes(name);
    };
    const releaseBinding = async (readId: string) => {
        if (!host.enabled || disposed) return;
        try {
            assertActive();
            const value = await awaitActive(host.request('presets.release', { readId }));
            if (!plain(value) || !only(value, ['released', 'fresh']) || typeof value.released !== 'boolean' || value.fresh !== true) throw new Error('Preset read release has no verified result. Do not replay it.');
        } catch (error) {
            // A lost or observation-only release is uncertain; do not retry it or use this adapter again.
            dispose();
            throw error;
        }
    };
    const read = async (target: unknown) => {
        assertActive();
        const name = presetName(target);
        const value = await awaitActive(host.request('presets.read', { name }));
        let readId: string | undefined;
        try {
            if (plain(value) && value.fresh === true && nonempty(value.readId)) readId = value.readId;
            if (!plain(value) || !only(value, ['readId', 'name', 'revision', 'scope', 'data', 'fresh'])
                || value.name !== name || !nonempty(value.readId) || !nonempty(value.revision)
                || typeof value.fresh !== 'boolean' || !plain(value.scope) || !plain(value.data)) throw new Error('Preset read has no verified result. Inspect state; do not replay the updater.');
            serialize(value.scope, false);
            serialize(value.data, false);
            assertActive();
            if (!value.fresh) throw new Error('A duplicate preset read is observation-only. Its updater and write must not run again.');
            return { readId: value.readId, name, revision: value.revision, data: value.data };
        } catch (error) {
            if (readId) await releaseBinding(readId);
            throw error;
        }
    };
    const withRead = async <T>(target: unknown, action: (snapshot: { readId: string; name: string; revision: string; data: Record<string, unknown> }) => T | PromiseLike<T>): Promise<T> => {
        const snapshot = await read(target);
        try {
            assertActive();
            return await action(snapshot);
        } finally {
            if (!disposed && host.enabled) await releaseBinding(snapshot.readId);
        }
    };
    const commit = async (snapshot: { readId: string; name: string; revision: string } | string, preset: unknown, render: 'debounced' | 'immediate' | 'none') => {
        assertActive();
        if (mutationPending) throw new Error('A preset mutation is already pending. Inspect its result; do not replay it.');
        if (preset === undefined) {
            if (!hasSourceDefaultPreset) throw new Error('The source default preset is not loaded.');
            preset = sourceDefaultPreset;
        }
        if (!plain(preset)) throw new TypeError('A source preset JSON object is required.');
        const creating = typeof snapshot === 'string';
        const name = creating ? snapshot : snapshot.name;
        const args: Record<string, unknown> = creating ? { name, render }
            : { readId: snapshot.readId, name, expectedRevision: snapshot.revision, render };
        args.preset = serialize(preset);
        assertActive();
        if (mutationPending) throw new Error('A preset mutation is already pending. Inspect its result; do not replay it.');
        // A dispatched write consumes this realm even if its outcome is unknown. Never retry it locally.
        dispose();
        const value = await host.request(creating ? 'presets.create' : 'presets.commit', args);
        if (!plain(value) || !only(value, creating ? ['name', 'created', 'revision', 'promptIds', 'requiresReview', 'render', 'fresh'] : ['name', 'revision', 'promptIds', 'requiresReview', 'render', 'fresh'])
            || value.name !== name || (creating && value.created !== true) || !nonempty(value.revision) || value.requiresReview !== true || value.fresh !== true
            || !plain(value.render) || !only(value.render, ['requested', 'performed', 'reason'])
            || value.render.requested !== render || value.render.performed !== false || value.render.reason !== 'approval-required') throw new Error('Preset save has no verified receipt. Inspect state; do not replay it.');
        const ids = value.promptIds;
        if (!plain(ids) || !only(ids, ['prompts', 'prompts_unused'])) throw new Error('Preset save has no verified prompt identities. Inspect state; do not replay it.');
        const used = new Set<string>(), normalized: Record<string, unknown[]> = {};
        for (const key of ['prompts', 'prompts_unused']) {
            const prompts = preset[key], identifiers = ids[key];
            if (!Array.isArray(prompts) || !Array.isArray(identifiers) || prompts.length !== identifiers.length) throw new Error('Preset save has invalid prompt identities. Inspect state; do not replay it.');
            for (const id of identifiers) {
                if (!nonempty(id) || used.has(id)) throw new Error('Preset save has invalid prompt identities. Inspect state; do not replay it.');
                used.add(id);
            }
            normalized[key] = prompts.map((prompt, index) => ({ ...prompt, id: identifiers[index] }));
        }
        // The host normalizes collisions while preserving native-only prompt fields.
        // Publish those same IDs into the caller's object without replacing its identity.
        preset.prompts = normalized.prompts;
        preset.prompts_unused = normalized.prompts_unused;
        // The parent retires the realm for reapproval. No prompt-manager render or DOM refresh is fabricated.
    };
    const updatePresetWith = async (name: unknown, updater: unknown, options: unknown = {}) => {
        assertActive();
        if (typeof updater !== 'function') throw new TypeError('Preset updater must be a function.');
        const render = renderOption(options);
        return await withRead(name, async snapshot => {
            assertActive();
            const preset: unknown = await awaitActive(updater(snapshot.data));
            assertActive();
            await commit(snapshot, preset, render);
            // Preserve the updater's exact result, including identity and undefined.
            return preset;
        });
    };
    const mutatePreset = async (action: 'load' | 'delete' | 'rename' | 'import-raw', target: unknown, replacement?: unknown): Promise<boolean> => {
        assertActive();
        const name = presetName(target);
        if (action !== 'load' && action !== 'delete' && action !== 'rename' && action !== 'import-raw') throw new TypeError('Invalid source preset mutation action.');
        if (action !== 'rename' && action !== 'import-raw' && replacement !== undefined) throw new TypeError('Only preset rename or raw import accepts another argument.');
        if (mutationPending) throw new Error('A preset mutation is already pending. Inspect its result; do not replay it.');
        if (action === 'import-raw') {
            if (typeof replacement !== 'string') throw new TypeError('Raw preset content must be a string within 1 MiB UTF-8.');
            let bytes = 0;
            for (let index = 0; index < replacement.length; index++) {
                const code = replacement.charCodeAt(index);
                if (code >= 0xd800 && code <= 0xdbff && index + 1 < replacement.length && replacement.charCodeAt(index + 1) >= 0xdc00 && replacement.charCodeAt(index + 1) <= 0xdfff) { bytes += 4; index++; }
                else bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : 3;
                if (bytes > 1024 * 1024) throw new TypeError('Raw preset content must be a string within 1 MiB UTF-8.');
            }
            let preset: unknown;
            try { preset = JSON.parse(replacement); }
            catch { return false; }
            if (preset !== null && !plain(preset)) return false;
        }
        const mutate = host.mutate;
        assertActive();
        if (typeof mutate !== 'function') throw new Error('Managed browser preset mutation is unavailable.');
        if (action === 'rename' && !exists(name)) return false;
        const newName = action === 'rename' ? presetName(replacement) : undefined;
        mutationPending = true;
        try {
            const validate = (result: unknown) => {
                if (typeof result !== 'boolean') throw new Error('Preset mutation has no verified boolean result. Inspect state; do not replay it.');
            };
            const operation = () => awaitActive(action === 'rename' || action === 'import-raw' ? mutate.call(host, action, name, action === 'rename' ? newName : replacement as string) : mutate.call(host, action, name));
            const result = await operation();
            validate(result);
            // A missing native name returns false without consuming approval. Successful writes retire this realm.
            if (result) dispose();
            return result;
        } catch (error) {
            dispose();
            throw error;
        } finally {
            mutationPending = false;
        }
    };
    const loadPreset = (name: unknown) => mutatePreset('load', name);
    const api = {
        deletePreset: async (name: unknown) => mutatePreset('delete', name),
        renamePreset: async (name: unknown, newName: unknown) => mutatePreset('rename', name, newName),
        loadPreset: async (target: unknown) => {
            assertActive();
            const name = presetName(target);
            return typeof host.selectPreset === 'function' ? host.selectPreset(name) : loadPreset(name);
        },
        importRawPreset: async (name: unknown, content: unknown) => mutatePreset('import-raw', name, content),
        createPreset: async (target: unknown, preset?: unknown) => {
            assertActive();
            const name = presetName(target);
            if (exists(name)) return false;
            await commit(name, preset, 'debounced');
            return true;
        },
        createOrReplacePreset: async (target: unknown, preset?: unknown, options: unknown = {}) => {
            assertActive();
            const name = presetName(target);
            const render = renderOption(options);
            const existing = exists(name);
            if (existing) await withRead(name, snapshot => commit(snapshot, preset, render));
            else await commit(name, preset, render);
            return !existing;
        },
        replacePreset: async (name: unknown, preset: unknown, options: unknown = {}) => {
            assertActive();
            const render = renderOption(options);
            await withRead(name, snapshot => commit(snapshot, preset, render));
        },
        updatePresetWith,
        setPreset: async (name: unknown, patch: unknown, options: unknown = {}) => {
            assertActive();
            if (!plain(patch)) throw new TypeError('A source preset patch object is required.');
            const lodash = w._;
            if (!lodash || typeof lodash.defaultsDeep !== 'function') throw new Error('Source preset setPreset requires the realm lodash _.defaultsDeep.');
            const defaultsDeep = lodash.defaultsDeep;
            return await updatePresetWith(name, (old: Record<string, unknown>) => ({
                settings: defaultsDeep.call(lodash, patch.settings, old.settings),
                prompts: patch.prompts ?? old.prompts,
                prompts_unused: patch.prompts_unused ?? old.prompts_unused,
                extensions: defaultsDeep.call(lodash, patch.extensions, old.extensions),
            }), options);
        },
    };
    const saveSourcePreset = async (args: Record<string, unknown>): Promise<void> => {
        assertActive();
        if (mutationPending) throw new Error('A preset mutation is already pending. Inspect its result; do not replay it.');
        mutationPending = true;
        try {
            const fields = ['kind', 'name', 'expectedRevision', 'expectedActiveRevision', 'preset'];
            const keys = plain(args) ? Object.keys(args) : [];
            const hasSelection = plain(args) && Object.hasOwn(args, 'select'), hasMigration = plain(args) && Object.hasOwn(args, 'systemPromptMigration');
            const allowed = [...fields, ...(hasSelection ? ['select', 'revisions'] : []), ...(hasMigration ? ['systemPromptMigration'] : [])];
            if (!plain(args) || Object.getOwnPropertySymbols(args).length || keys.length !== allowed.length || Object.getOwnPropertyNames(args).length !== keys.length || !only(args, allowed)
                || keys.some(key => !Object.hasOwn(Object.getOwnPropertyDescriptor(args, key)!, 'value'))) throw new TypeError('Source preset saves require exact JSON arguments.');
            const { kind, name, expectedRevision, expectedActiveRevision } = args;
            if (typeof kind !== 'string' || !['chat-completion', 'context', 'instruct', 'sysprompt', 'reasoning'].includes(kind)) throw new TypeError('Unsupported source preset kind.');
            if (typeof name !== 'string' || name === 'in_use' || !name.trim() || name !== name.trim() || new TextEncoder().encode(name).length > 200 || /[\\/:*?"<>|\x00-\x1f]/.test(name) || name.includes('..') || name.endsWith('.')) throw new TypeError('Source preset name is invalid.');
            if (!(expectedRevision === null || nonempty(expectedRevision)) || !nonempty(expectedActiveRevision)) throw new TypeError('Source preset saves require inspected file and active revisions.');
            let selection: { select: true; revisions: { kind: string; revision: string | null; activeRevision: string }[] } | undefined;
            if (Object.hasOwn(args, 'select')) {
                if (args.select !== true) throw new TypeError('Source preset save selection requires select:true.');
                const related = kind === 'context' || kind === 'instruct' ? ['context', 'instruct'] : [kind];
                const rows = args.revisions;
                if (!Array.isArray(rows) || rows.length !== related.length || Object.getOwnPropertySymbols(rows).length || Object.getOwnPropertyNames(rows).length !== rows.length + 1 || Object.keys(rows).length !== rows.length || Object.keys(rows).some((key, index) => key !== String(index))) throw new TypeError('Source preset save selection requires exact inspected revisions.');
                const seen = new Set<string>();
                const revisions = related.map((_kind, index) => {
                    const descriptor = Object.getOwnPropertyDescriptor(rows, String(index));
                    if (!descriptor || !('value' in descriptor)) throw new TypeError('Source preset save selection requires exact inspected revisions.');
                    const row = descriptor.value;
                    if (!plain(row) || Object.getOwnPropertySymbols(row).length || Object.keys(row).length !== 3 || Object.getOwnPropertyNames(row).length !== 3 || !only(row, ['kind', 'revision', 'activeRevision'])
                        || Object.keys(row).some(key => !Object.hasOwn(Object.getOwnPropertyDescriptor(row, key)!, 'value'))
                        || typeof row.kind !== 'string' || !related.includes(row.kind) || seen.has(row.kind) || !(row.revision === null || nonempty(row.revision)) || !nonempty(row.activeRevision)) throw new TypeError('Source preset save selection requires exact inspected revisions.');
                    if (row.kind === kind && (row.revision !== expectedRevision || row.activeRevision !== expectedActiveRevision)) throw new TypeError('Source preset save selection target revisions must match the save.');
                    seen.add(row.kind);
                    return { kind: row.kind, revision: row.revision, activeRevision: row.activeRevision };
                });
                selection = { select: true, revisions };
            }
            if (!plain(args.preset)) throw new TypeError('A source preset JSON object is required.');
            const preset = serialize(args.preset, true, new Set<object>(), 0, { nodes: 0 }) as Record<string, unknown>;
            if (new TextEncoder().encode(JSON.stringify(preset)).length > 1_048_576) throw new TypeError('Source preset JSON exceeds 1 MiB.');
            let systemPromptMigration: { save: false } | { save: true; revision: string | null; activeRevision: string } | undefined;
            if (hasMigration) {
                const migration = args.systemPromptMigration;
                if (kind !== 'instruct' || !preset.system_prompt || !plain(migration) || Object.getOwnPropertySymbols(migration).length
                    || Object.getOwnPropertyNames(migration).length !== Object.keys(migration).length
                    || Object.keys(migration).some(key => !Object.hasOwn(Object.getOwnPropertyDescriptor(migration, key)!, 'value'))
                    || typeof migration.save !== 'boolean' || Object.keys(migration).length !== (migration.save ? 3 : 1)
                    || !only(migration, migration.save ? ['save', 'revision', 'activeRevision'] : ['save'])
                    || migration.save && (!(migration.revision === null || nonempty(migration.revision)) || !nonempty(migration.activeRevision))) throw new TypeError('Source system prompt migration requires exact instruct confirmation and inspected revisions.');
                const migratedName = `[Migrated] ${name}`;
                if (migration.save && new TextEncoder().encode(migratedName).length > 200) throw new TypeError('Source preset name is invalid.');
                systemPromptMigration = migration.save ? { save: true, revision: migration.revision as string | null, activeRevision: migration.activeRevision as string } : { save: false };
            } else if (kind === 'instruct' && preset.system_prompt) throw new Error('Embedded instruct system_prompt requires source confirmation and extraction, which is not bound.');
            assertActive();
            if (kind === 'chat-completion' && selection) {
                const saveAndLoad = host.saveAndLoad;
                assertActive();
                if (typeof saveAndLoad !== 'function') throw new Error('Managed browser source preset save and load is unavailable.');
                try {
                    const result = await awaitActive(saveAndLoad.call(host, { name, expectedRevision, expectedActiveRevision, preset }));
                    if (result !== true) throw new Error('Source preset save has no verified true result. Inspect saved state; do not replay it.');
                    dispose();
                    return;
                } catch (error) {
                    dispose();
                    throw error;
                }
            }
            dispose();
            const value = await host.request('presets.source.save', { kind, name, expectedRevision, expectedActiveRevision, preset, ...selection, ...(systemPromptMigration ? { systemPromptMigration } : {}) });
            if (!plain(value) || Object.getOwnPropertySymbols(value).length || Object.keys(value).length !== 5 || !only(value, ['kind', 'name', 'revision', 'requiresReview', 'fresh'])
                || Object.keys(value).some(key => !Object.hasOwn(Object.getOwnPropertyDescriptor(value, key)!, 'value')) || value.kind !== kind || value.name !== name
                || !nonempty(value.revision) || value.requiresReview !== true || value.fresh !== true) throw new Error('Source preset save has no verified receipt. Inspect state; do not replay it.');
        } finally {
            mutationPending = false;
        }
    };
    const deleteSourcePreset = async (args: Record<string, unknown>): Promise<boolean> => {
        assertActive();
        if (mutationPending) throw new Error('A preset mutation is already pending. Inspect its result; do not replay it.');
        mutationPending = true;
        try {
            if (!exact(args, ['kind', 'name', 'expectedRevision', 'expectedActiveRevision', 'catalog', 'selectFallback', 'revisions'])) throw new TypeError('Source preset deletion requires exact JSON arguments.');
            const { kind, name, expectedRevision, expectedActiveRevision, selectFallback } = args;
            if (typeof kind !== 'string' || !['chat-completion', 'context', 'instruct', 'sysprompt', 'reasoning'].includes(kind)) throw new TypeError('Unsupported source preset kind.');
            if (!validName(name)) throw new TypeError('Source preset name is invalid.');
            if (!nonempty(expectedRevision) || !nonempty(expectedActiveRevision) || typeof selectFallback !== 'boolean') throw new TypeError('Source preset deletion requires inspected file and active revisions and a fallback decision.');
            if (!array(args.catalog) || !args.catalog.length || args.catalog.length > 128) throw new TypeError('Source preset deletion requires an exact inspected catalog.');
            const names = new Set<string>();
            const entries: { name: string; revision: string }[] = [];
            for (const row of args.catalog) {
                if (!exact(row, ['name', 'revision']) || !validName(row.name) || !nonempty(row.revision) || names.has(row.name)) throw new TypeError('Source preset deletion requires an exact inspected catalog.');
                names.add(row.name);
                entries.push({ name: row.name, revision: row.revision });
            }
            if (entries.find(row => row.name === name)?.revision !== expectedRevision) throw new TypeError('Source preset deletion target must match its inspected catalog revision.');
            const remaining = entries.filter(row => row.name !== name);
            const fallbackName = selectFallback && remaining.length && kind !== 'chat-completion' ? remaining[0].name : undefined;
            const related = fallbackName ? kind === 'context' || kind === 'instruct' ? ['context', 'instruct'] : [kind] : [];
            if (!array(args.revisions) || args.revisions.length !== related.length) throw new TypeError('Source preset deletion requires exact inspected fallback revisions.');
            const seen = new Set<string>();
            const revisions: { kind: string; revision: string | null; activeRevision: string }[] = [];
            for (const row of args.revisions) {
                if (!exact(row, ['kind', 'revision', 'activeRevision']) || typeof row.kind !== 'string' || !related.includes(row.kind) || seen.has(row.kind)
                    || !(row.revision === null || nonempty(row.revision)) || !nonempty(row.activeRevision)) throw new TypeError('Source preset deletion requires exact inspected fallback revisions.');
                if (row.kind === kind && (row.revision !== entries.find(entry => entry.name === fallbackName)?.revision || row.activeRevision !== expectedActiveRevision)) throw new TypeError('Source preset deletion fallback revisions must match the inspected catalog and active revision.');
                seen.add(row.kind);
                revisions.push({ kind: row.kind, revision: row.revision, activeRevision: row.activeRevision });
            }
            const payload = { kind, name, expectedRevision, expectedActiveRevision, catalog: entries, selectFallback, revisions };
            assertActive();
            if (kind === 'chat-completion') {
                const deleteSource = host.deleteSource;
                assertActive();
                if (typeof deleteSource !== 'function') throw new Error('Managed browser source preset deletion is unavailable.');
                try {
                    const result = await awaitActive(deleteSource.call(host, payload));
                    if (result !== true) throw new Error('Source preset deletion has no verified true result. Inspect state; do not replay it.');
                    dispose();
                    return true;
                } catch (error) {
                    dispose();
                    throw error;
                }
            }
            dispose();
            const value = await host.request('presets.source.delete', payload);
            if (!exact(value, ['kind', 'name', 'deleted', 'requiresReview', 'fresh']) || value.kind !== kind || value.name !== name
                || value.deleted !== true || value.requiresReview !== true || value.fresh !== true) throw new Error('Source preset deletion has no verified receipt. Inspect state; do not replay it.');
            return true;
        } finally {
            mutationPending = false;
        }
    };
    const renameSourcePreset = async (args: Record<string, unknown>): Promise<boolean> => {
        assertActive();
        if (mutationPending) throw new Error('A preset mutation is already pending. Inspect its result; do not replay it.');
        mutationPending = true;
        try {
            if (!exact(args, ['kind', 'name', 'newName', 'expectedRevision', 'expectedNewRevision', 'expectedActiveRevision', 'catalog', 'preset', 'revisions'])) throw new TypeError('Source preset rename requires exact JSON arguments.');
            const { kind, name, newName, expectedRevision, expectedNewRevision, expectedActiveRevision } = args;
            if (typeof kind !== 'string' || !['chat-completion', 'context', 'instruct', 'sysprompt', 'reasoning'].includes(kind)) throw new TypeError('Unsupported source preset kind.');
            if (!validName(name) || !validName(newName)) throw new TypeError('Source preset name is invalid.');
            const normalize = (value: string) => value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
            if (normalize(name) === normalize(newName)) throw new TypeError('New name must be different from old name.');
            if (!nonempty(expectedRevision) || !(expectedNewRevision === null || nonempty(expectedNewRevision)) || !nonempty(expectedActiveRevision)) throw new TypeError('Source preset rename requires inspected file and active revisions.');
            if (!array(args.catalog) || !args.catalog.length || args.catalog.length > 128) throw new TypeError('Source preset rename requires an exact inspected catalog.');
            const names = new Set<string>(), entries: { name: string; revision: string }[] = [];
            for (const row of args.catalog) {
                if (!exact(row, ['name', 'revision']) || !validName(row.name) || !nonempty(row.revision) || names.has(row.name)) throw new TypeError('Source preset rename requires an exact inspected catalog.');
                names.add(row.name);
                entries.push({ name: row.name, revision: row.revision });
            }
            if (entries.find(row => row.name === name)?.revision !== expectedRevision || (entries.find(row => row.name === newName)?.revision ?? null) !== expectedNewRevision) throw new TypeError('Source preset rename targets must match the inspected catalog.');
            const related = kind === 'chat-completion' ? [] : kind === 'context' || kind === 'instruct' ? ['context', 'instruct'] : [kind];
            if (!array(args.revisions) || args.revisions.length !== related.length) throw new TypeError('Source preset rename requires exact inspected replacement revisions.');
            const seen = new Set<string>(), revisions: { kind: string; revision: string | null; activeRevision: string }[] = [];
            for (const row of args.revisions) {
                if (!exact(row, ['kind', 'revision', 'activeRevision']) || typeof row.kind !== 'string' || !related.includes(row.kind) || seen.has(row.kind)
                    || !(row.revision === null || nonempty(row.revision)) || !nonempty(row.activeRevision)) throw new TypeError('Source preset rename requires exact inspected replacement revisions.');
                if (row.kind === kind && (row.revision !== expectedNewRevision || row.activeRevision !== expectedActiveRevision)) throw new TypeError('Source preset rename replacement revisions must match the inspected target and active revision.');
                seen.add(row.kind);
                revisions.push({ kind: row.kind, revision: row.revision, activeRevision: row.activeRevision });
            }
            if (!plain(args.preset)) throw new TypeError('A source preset JSON object is required.');
            const preset = serialize(args.preset, true, new Set<object>(), 0, { nodes: 0 }) as Record<string, unknown>;
            if (new TextEncoder().encode(JSON.stringify(preset)).length > 1_048_576) throw new TypeError('Source preset JSON exceeds 1 MiB.');
            const payload = { kind, name, newName, expectedRevision, expectedNewRevision, expectedActiveRevision, catalog: entries, preset, revisions };
            assertActive();
            if (kind === 'chat-completion') {
                const renameSource = host.renameSource;
                assertActive();
                if (typeof renameSource !== 'function') throw new Error('Managed browser source preset rename is unavailable.');
                try {
                    const result = await awaitActive(renameSource.call(host, payload));
                    if (result !== true) throw new Error('Source preset rename has no verified true result. Inspect state; do not replay it.');
                    dispose();
                    return true;
                } catch (error) { dispose(); throw error; }
            }
            dispose();
            const value = await host.request('presets.source.rename', payload);
            if (!exact(value, ['kind', 'name', 'newName', 'revision', 'renamed', 'requiresReview', 'fresh']) || value.kind !== kind || value.name !== name || value.newName !== newName
                || !nonempty(value.revision) || value.renamed !== true || value.requiresReview !== true || value.fresh !== true) throw new Error('Source preset rename has no verified receipt. Inspect state; do not replay it.');
            return true;
        } finally { mutationPending = false; }
    };
    const updateSourcePresetList = async (args: Record<string, unknown>): Promise<boolean> => {
        assertActive();
        if (mutationPending) throw new Error('A preset mutation is already pending. Inspect its result; do not replay it.');
        mutationPending = true;
        try {
            if (!exact(args, ['kind', 'name', 'expectedRevision', 'expectedActiveRevision', 'catalog', 'preset', 'revisions'])) throw new TypeError('Source list updates require exact JSON arguments.');
            const { kind, name, expectedRevision, expectedActiveRevision } = args;
            if (typeof kind !== 'string' || !['chat-completion', 'context', 'instruct', 'sysprompt', 'reasoning'].includes(kind) || !validName(name)
                || !(expectedRevision === null || nonempty(expectedRevision)) || !nonempty(expectedActiveRevision)) throw new TypeError('Source list updates require inspected target and active revisions.');
            if (!array(args.catalog) || args.catalog.length > 128) throw new TypeError('Source list updates require an inspected catalog.');
            const names = new Set<string>(), entries: { name: string; revision: string }[] = [];
            for (const row of args.catalog) {
                if (!exact(row, ['name', 'revision']) || !validName(row.name) || !nonempty(row.revision) || names.has(row.name)) throw new TypeError('Source list updates require an exact inspected catalog.');
                names.add(row.name); entries.push({ name: row.name, revision: row.revision });
            }
            if ((entries.find(row => row.name === name)?.revision ?? null) !== expectedRevision) throw new TypeError('Source list target must match the inspected catalog.');
            const related = kind === 'chat-completion' ? [] : kind === 'context' || kind === 'instruct' ? ['context', 'instruct'] : [kind];
            if (!array(args.revisions) || args.revisions.length !== related.length) throw new TypeError('Source list updates require inspected paired revisions.');
            const seen = new Set<string>(), revisions: { kind: string; revision: string | null; activeRevision: string }[] = [];
            for (const row of args.revisions) {
                if (!exact(row, ['kind', 'revision', 'activeRevision']) || typeof row.kind !== 'string' || !related.includes(row.kind) || seen.has(row.kind)
                    || !(row.revision === null || nonempty(row.revision)) || !nonempty(row.activeRevision)
                    || row.kind === kind && (row.revision !== expectedRevision || row.activeRevision !== expectedActiveRevision)) throw new TypeError('Source list updates require exact inspected paired revisions.');
                seen.add(row.kind); revisions.push({ kind: row.kind, revision: row.revision, activeRevision: row.activeRevision });
            }
            if (!plain(args.preset)) throw new TypeError('A source preset JSON object is required.');
            const preset = serialize(args.preset, true, new Set<object>(), 0, { nodes: 0 }) as Record<string, unknown>;
            if (new TextEncoder().encode(JSON.stringify(preset)).length > 1_048_576) throw new TypeError('Source preset JSON exceeds 1 MiB.');
            const payload = { kind, name, expectedRevision, expectedActiveRevision, catalog: entries, preset, revisions };
            assertActive();
            if (kind === 'chat-completion') {
                const update = host.updateSourceList;
                assertActive();
                if (typeof update !== 'function') throw new Error('Managed browser source list selection is unavailable.');
                try {
                    const result = await awaitActive(update.call(host, payload));
                    if (result !== true) throw new Error('Source list selection has no verified true result. Inspect state; do not replay it.');
                    dispose(); return true;
                } catch (error) { dispose(); throw error; }
            }
            dispose();
            const value = await host.request('presets.source.update-list', payload);
            if (!exact(value, ['kind', 'name', 'updated', 'requiresReview', 'fresh']) || value.kind !== kind || value.name !== name
                || value.updated !== true || value.requiresReview !== true || value.fresh !== true) throw new Error('Source list selection has no verified receipt. Inspect state; do not replay it.');
            return true;
        } finally { mutationPending = false; }
    };
    const writePresetExtension = async (args: Record<string, unknown>) => {
        assertActive();
        if (mutationPending) throw new Error('A preset mutation is already pending. Inspect its result; do not replay it.');
        const payload = serialize(args);
        if (!plain(payload)) throw new TypeError('Preset extension writes require JSON arguments.');
        assertActive();
        if (mutationPending) throw new Error('A preset mutation is already pending. Inspect its result; do not replay it.');
        dispose();
        const value = await host.request('presets.extensions.write', payload);
        if (!plain(value) || !only(value, ['kind', 'name', 'revision', 'requiresReview', 'fresh']) || value.kind !== args.kind || value.name !== args.name
            || !(value.revision === null || nonempty(value.revision)) || value.requiresReview !== true || value.fresh !== true) throw new Error('Preset extension write has no verified receipt. Inspect state; do not replay it.');
    };
    const selectTemplate = async (args: Record<string, unknown>) => {
        assertActive();
        if (mutationPending) throw new Error('A preset mutation is already pending. Inspect its result; do not replay it.');
        const payload = serialize(args);
        if (!plain(payload)) throw new TypeError('Template selection requires JSON arguments.');
        assertActive();
        if (mutationPending) throw new Error('A preset mutation is already pending. Inspect its result; do not replay it.');
        dispose();
        const value = await host.request('presets.template.select', payload);
        if (!plain(value) || !only(value, ['kind', 'name', 'requiresReview', 'fresh']) || value.kind !== args.kind || value.name !== args.name
            || value.requiresReview !== true || value.fresh !== true) throw new Error('Template selection has no verified receipt. Inspect state; do not replay it.');
    };
    const install = (value: unknown) => {
        if (!object(value)) return value;
        // Source functions close over their module's mutable export, not a later
        // replacement of the public helper property.
        if (!hasSourceDefaultPreset && Object.hasOwn(value, 'default_preset')) {
            sourceDefaultPreset = value.default_preset;
            hasSourceDefaultPreset = true;
        }
        Object.assign(value, api);
        return value;
    };
    // Preserve every earlier managed accessor, including generation, character and Slash installers.
    const previous = Object.getOwnPropertyDescriptor(w, 'TavernHelper');
    let helper = install(w.TavernHelper);
    Object.defineProperty(w, 'TavernHelper', { configurable: true, enumerable: true, get: () => helper, set: value => {
        previous?.set?.call(w, value);
        helper = install(previous?.get ? previous.get.call(w) : value);
    } });
    w.addEventListener('pagehide', dispose, { once: true });
    w.addEventListener('freeze', dispose, { once: true });
    return { dispose, isActive: () => host.enabled && !disposed && !mutationPending, saveSourcePreset, deleteSourcePreset, renameSourcePreset, updateSourcePresetList, writePresetExtension, selectTemplate, loadPreset };
}
