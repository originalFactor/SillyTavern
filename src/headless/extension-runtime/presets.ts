// Source-derived read interfaces from STOriginal/public/scripts/preset-manager.js.
// Serialized into an opaque frame. All native operations stay in the parent.
export function installExtensionPresets(w: any, host: any) {
    const kinds: Record<string, string> = { openai: 'chat-completion', context: 'context', instruct: 'instruct', sysprompt: 'sysprompt', reasoning: 'reasoning' };
    type PresetCatalog = { kind: string; activeName: string; activeRevision: string; settings: Record<string, unknown>; presets: { name: string; revision?: string; preset: Record<string, unknown> }[] };
    let snapshot: { mainApi: string; contextGlobals: Record<string, boolean>; catalogs: PresetCatalog[] } | undefined;
    const selectionViews = new Set<{ name: string }>();
    const catalogViews = new Map<string, { catalog: PresetCatalog; options?: Map<string, number> }>();
    let pendingRename: { api: string; name: string; catalog: PresetCatalog; preset: Record<string, unknown>; activated: boolean } | undefined;
    let pendingListUpdate: { api: string; name: string; callbackDepth: number } | undefined;
    let sourceListPreparing = false;
    let sourceListFailed = false;
    let sourceSavePending = false;
    let sourceSelectionPending: { api: string; name: string; projected: boolean } | undefined;
    const assertPresetActive = () => {
        if (sourceListFailed || typeof host.isPresetActive === 'function' && !host.isPresetActive()) throw Error('Browser preset access is disabled or this realm requires new approval. Do not replay preset operations.');
    };
    const assertNoListMutation = () => {
        if (sourceListFailed) assertPresetActive();
        if (sourceListPreparing || pendingListUpdate) throw Error('A source preset list update is already pending. Inspect its result; do not replay it.');
    };
    const validateSourceName = (name: unknown) => {
        if (typeof name !== 'string' || name === 'in_use' || !name.trim() || name !== name.trim() || new TextEncoder().encode(name).length > 200 || /[\\/:*?"<>|\x00-\x1f]/.test(name) || name.includes('..') || name.endsWith('.')) throw new TypeError('Source preset name is invalid.');
    };
    const clone = (value: any) => value === undefined ? undefined : JSON.parse(JSON.stringify(value));
    const requireSnapshot = () => {
        if (!snapshot) return host.unsupported('preset manager (preset snapshot is not loaded)');
        return snapshot;
    };
    const catalog = (api: string): any => {
        const staged = catalogViews.get(api);
        if (staged) return staged.catalog;
        const kind = Object.hasOwn(kinds, api) ? kinds[api] : undefined;
        const found = kind && requireSnapshot().catalogs.find((item: any) => item.kind === kind);
        if (!found) return host.unsupported(`preset manager API: ${api}`);
        return found;
    };
    const presetIndex = (api: string, name: string): number => {
        const options = catalogViews.get(api)?.options;
        return options ? options.get(name) ?? -1 : catalog(api).presets.findIndex((item: { name: string }) => item.name === name);
    };
    // These are the source selector IDs, not an upstream settings application.
    const selectorIds: Record<string, string> = { openai: 'settings_preset_openai', context: 'context_presets', instruct: 'instruct_presets', sysprompt: 'sysprompt_select', reasoning: 'reasoning_select' };
    const selectorDocument: Document | undefined = w.document?.defaultView === w && w.parent === w && typeof w.document?.getElementById === 'function' ? w.document : undefined;
    const selectorHolder = selectorDocument?.getElementById('top-settings-holder');
    const selectorJQuery: JQueryStatic | undefined = w.jQuery;
    const selectors = new Map<string, { element: HTMLSelectElement; select: JQuery<HTMLSelectElement>; options: Map<string, HTMLOptionElement>; changing: boolean }>();
    let selectorsRetired = false;
    if (selectorDocument && typeof w.addEventListener === 'function') {
        const retire = () => { selectorsRetired = true; syncPresetSelectors(); };
        w.addEventListener('pagehide', retire, { once: true });
        w.addEventListener('freeze', retire, { once: true });
    }
    const ownsSelector = (api: string) => {
        const projection = selectors.get(api);
        return !selectorsRetired && selectorDocument && w.document === selectorDocument && selectorDocument.defaultView === w && w.parent === w
            && selectorHolder?.isConnected && selectorDocument.getElementById('top-settings-holder') === selectorHolder
            && w.jQuery === selectorJQuery && projection && projection.element.parentElement === selectorHolder
            && selectorDocument.getElementById(selectorIds[api]) === projection.element;
    };
    const assertSelectorOwner = (api: string) => {
        if (!selectors.has(api) || !ownsSelector(api)) syncPresetSelector(api);
        if (selectors.has(api) && !ownsSelector(api)) throw Error('Preset selection requires its active browser selector owner. Inspect the replacement realm; do not replay.');
    };
    const syncPresetSelector = (api: string) => {
        let projection = selectors.get(api);
        if (projection && !ownsSelector(api)) {
            projection.element.disabled = true;
            projection.element.value = managers.get(api)?.getSelectedPreset() ?? '';
            return;
        }
        if (!snapshot || !selectorDocument || !selectorHolder?.isConnected || selectorsRetired
            || typeof selectorJQuery !== 'function' || typeof selectorJQuery.fn?.jquery !== 'string') return;
        if (!projection) {
            if (w.document !== selectorDocument || w.parent !== w || w.jQuery !== selectorJQuery
                || selectorDocument.getElementById('top-settings-holder') !== selectorHolder || selectorDocument.getElementById(selectorIds[api])) return;
            const element = selectorDocument.createElement('select');
            const select = selectorJQuery(element);
            if (!(select instanceof selectorJQuery) || select[0] !== element) return;
            element.id = selectorIds[api];
            element.className = 'flex1 text_pole';
            element.setAttribute('data-preset-manager-for', api);
            element.setAttribute('aria-label', `${api} preset`);
            projection = { element, select, options: new Map(), changing: false };
            selectors.set(api, projection);
            selectorHolder.append(element);
            const owned = projection;
            select.on('change.nativePresetProjection', () => {
                const value = element.value;
                // Programmatic notifications already own the native application. A
                // later UI change cannot admit another operation while it is pending.
                if (owned.changing) return;
                if (sourceSelectionPending) { syncPresetSelector(api); return; }
                void selectPreset(presetsModule.getPresetManager(api)!, value, false).catch(() => {
                    const message = 'Preset selection could not be verified. Inspect state and approval; do not replay.';
                    try { w.toastr?.error?.(message); } catch { /* Reporting must not reject the event handler. */ }
                    try { w.console?.error?.(message); } catch { /* Never expose native failure payloads. */ }
                }).finally(() => {
                    // A request never becomes inspected state merely by firing change.
                    syncPresetSelector(api);
                });
            });
        }
        if (!ownsSelector(api)) return;
        projection.element.disabled = sourceListFailed || typeof host.isPresetActive === 'function' && !host.isPresetActive();
        const manager = presetsModule.getPresetManager(api)!, names = manager.getAllPresets();
        for (const [name, option] of projection.options) {
            if (names.includes(name)) continue;
            option.remove();
            projection.options.delete(name);
        }
        let position = 0;
        for (const name of names) {
            let option = projection.options.get(name);
            if (!option) {
                option = selectorDocument.createElement('option');
                projection.options.set(name, option);
            }
            if (option.text !== name) option.text = name;
            // Read the existing staged slot map; deletion must not compact OpenAI values.
            const value = manager.findPreset(name)!;
            if (option.value !== value) option.value = value;
            const current = projection.element.children[position++];
            if (current !== option) projection.element.insertBefore(option, current ?? null);
        }
        while (projection.element.children.length > position) projection.element.lastElementChild!.remove();
        projection.element.value = manager.getSelectedPreset() ?? '';
    };
    const syncPresetSelectors = () => {
        if (!snapshot) return;
        for (const api of Object.keys(selectorIds)) if (snapshot.catalogs.some(item => item.kind === kinds[api])) syncPresetSelector(api);
    };
    const objectConstructor = Function.prototype.toString.call(Object);
    const serializeSourcePreset = (preset: unknown): Record<string, unknown> => {
        const seen = new Set<object>(), budget = { nodes: 0 };
        const privateKey = /^(?:__proto__|prototype|constructor|api[_-]?key|.*[_-]api[_-]?key|authorization|access[_-]?token|refresh[_-]?token|token|key|.*password|secret|.*[_-]secret|custom_include_headers|custom_include_body|custom_exclude_body|custom_url|reverse_proxy|apiurl|api_server|server_urls|streaming_url|azure_base_url|azure_deployment_name|vertexai_region|vertexai_express_project_id|workers_ai_account_id|proxy_preset|proxies|proxy|headers|url)$/i;
        const visit = (value: unknown, depth: number): unknown => {
            if (++budget.nodes > 200_000 || depth > 64) throw new TypeError('Source preset data exceeds its structural limit.');
            if (typeof value === 'string') {
                if (/^https?:\/\//i.test(value)) {
                    const authority = value.slice(value.indexOf('//') + 2).split(/[/?#]/, 1)[0];
                    if (authority.includes('@')) throw new TypeError('Source preset data cannot contain credentials.');
                }
                return value;
            }
            if (value === null || typeof value === 'boolean' || typeof value === 'number' && Number.isFinite(value)) return value;
            if (!value || typeof value !== 'object') throw new TypeError('Source preset data must be JSON.');
            const array = Array.isArray(value), prototype = Object.getPrototypeOf(value);
            if (!array && prototype !== null && prototype !== Object.prototype) {
                const constructor = Object.getOwnPropertyDescriptor(prototype, 'constructor');
                if (Object.getPrototypeOf(prototype) !== null || typeof constructor?.value !== 'function'
                    || Function.prototype.toString.call(constructor.value) !== objectConstructor) throw new TypeError('Source preset data must be plain JSON.');
            }
            if (seen.has(value) || Object.getOwnPropertySymbols(value).length) throw new TypeError('Source preset JSON cannot contain cycles or symbol keys.');
            if (array && value.length > 200_000) throw new TypeError('Source preset JSON arrays must be bounded and dense.');
            const keys = Object.keys(value);
            if (array && (keys.length !== value.length || keys.some((key, index) => key !== String(index)))) throw new TypeError('Source preset JSON arrays must be bounded and dense.');
            seen.add(value);
            const result: Record<string, unknown> | unknown[] = array ? [] : Object.create(null);
            try {
                for (const key of keys) {
                    if (privateKey.test(key)) throw new TypeError('Source preset data cannot contain credential or prototype keys.');
                    const descriptor = Object.getOwnPropertyDescriptor(value, key);
                    if (!descriptor || !('value' in descriptor)) throw new TypeError('Source preset JSON cannot contain accessors.');
                    const item = visit(descriptor.value, depth + 1);
                    if (Array.isArray(result)) result.push(item);
                    else result[key] = item;
                }
            } finally { seen.delete(value); }
            return result;
        };
        if (!preset || typeof preset !== 'object' || Array.isArray(preset)) throw new TypeError('A source preset JSON object is required.');
        const result = visit(preset, 0) as Record<string, unknown>;
        if (new TextEncoder().encode(JSON.stringify(result)).length > 1_048_576) throw new TypeError('Source preset JSON exceeds 1 MiB.');
        return result;
    };
    const selectPreset = async (manager: PresetManager, value: string, notify = true) => {
        const api = manager.apiId;
        assertSelectorOwner(api);
        assertNoListMutation();
        assertPresetActive();
        if (sourceSavePending) throw Error('A source preset mutation is already pending. Inspect its result; do not replay it.');
        let apply: () => unknown;
        let requestedName: string;
        if (api === 'openai') {
            if (typeof host.selectPreset !== 'function') return host.unsupported('PresetManager.selectPreset (native revision and confirmation lifecycle is not bound)');
            const row = manager.getAllPresets().find(name => manager.findPreset(name) === value);
            if (!row) throw new TypeError('Preset selection requires an inspected OpenAI option value. Reload before selecting.');
            requestedName = row;
            apply = () => host.selectPreset(row);
        } else {
            if (typeof host.selectTemplate !== 'function') return host.unsupported('PresetManager.selectPreset (native template selection lifecycle is not bound)');
            if (selectionViews.size) throw Error('Template selection cannot publish inside a staged preset-change callback. Inspect the replacement realm first.');
            const current: PresetCatalog = catalog(api);
            if (typeof value !== 'string' || !current.presets.some(item => item.name === value)) throw new TypeError('Template selection requires an inspected exact option name. Reload before selecting.');
            requestedName = value;
            const related = api === 'context' || api === 'instruct' ? ['context', 'instruct'] : [api];
            const revisions = related.map(relatedApi => {
                const item: PresetCatalog = catalog(relatedApi), row = item.presets.find(preset => preset.name === value);
                if (typeof item.activeRevision !== 'string' || row && typeof row.revision !== 'string') throw Error('Template selection requires inspected revisions. Reload before selecting.');
                return { kind: kinds[relatedApi], revision: row?.revision ?? null, activeRevision: item.activeRevision };
            });
            apply = () => host.selectTemplate({ kind: kinds[api], name: value, revisions });
        }
        sourceSavePending = true;
        sourceSelectionPending = { api, name: requestedName, projected: true };
        try {
            const projection = selectors.get(api);
            if (notify && projection) {
                // Source change is synchronous and exposes the incoming option, not a
                // successful native receipt. The owned handler must not replay it.
                projection.changing = true;
                try { projection.select.val(value).trigger('change'); }
                finally { projection.changing = false; }
            } else if (!notify) {
                // Let every listener in the original DOM event see its incoming value
                // before native BEFORE callbacks can project another inspected view.
                await Promise.resolve();
            }
            assertSelectorOwner(api);
            assertPresetActive();
            syncPresetSelector(api);
            const result = await apply();
            assertSelectorOwner(api);
            return result;
        } finally {
            sourceSavePending = false;
            sourceSelectionPending = undefined;
            syncPresetSelector(api);
        }
    };
    class PresetManager {
        constructor(public apiId: string) {}
        getAllPresets(): string[] {
            const options = catalogViews.get(this.apiId)?.options;
            return options ? Array.from(options.keys()) : catalog(this.apiId).presets.map((item: { name: string }) => item.name);
        }
        findPreset(name: string) {
            const index = presetIndex(this.apiId, name);
            return index < 0 ? undefined : this.isKeyedApi() ? name : String(index);
        }
        getSelectedPreset() { return this.findPreset(this.getSelectedPresetName()); }
        getSelectedPresetName() {
            const current = catalog(this.apiId);
            let name = presetIndex(this.apiId, current.activeName) >= 0 ? current.activeName : this.getAllPresets()[0] ?? '';
            // Source selection accessors observe the requested DOM option while its
            // application is pending; the catalog/settings remain native-owned.
            if (sourceSelectionPending?.api === this.apiId && sourceSelectionPending.projected && ownsSelector(this.apiId)
                && presetIndex(this.apiId, sourceSelectionPending.name) >= 0) name = sourceSelectionPending.name;
            if (this.apiId === 'openai') for (const view of selectionViews) name = view.name;
            return name;
        }
        isKeyedApi() { return this.apiId === 'textgenerationwebui' || this.isAdvancedFormatting(); }
        isAdvancedFormatting() { return ['context', 'instruct', 'sysprompt', 'reasoning'].includes(this.apiId); }
        getPresetList(api = this.apiId) {
            const value = catalog(api);
            const presets = value.presets.map((item: any) => clone(item.preset));
            const preset_names = api === 'openai' ? Object.fromEntries(catalogViews.get(api)?.options ?? value.presets.map((item: { name: string }, index: number) => [item.name, index])) : value.presets.map((item: { name: string }) => item.name);
            const settings = api === 'openai' ? Object.fromEntries(Object.entries(value.settings).map(([key, item]) => [Object.hasOwn(host.settingKeys, key) ? host.settingKeys[key] : key, clone(item)])) : clone(value.settings);
            return { presets, preset_names, settings };
        }
        getCompletionPresetByName(name: string) { return clone(catalog(this.apiId).presets[presetIndex(this.apiId, name)]?.preset); }
        getPresetSettings(name?: string) {
            // Upstream's generic manager intentionally has no OpenAI serializer.
            if (this.apiId === 'openai') { catalog(this.apiId); w.console?.warn?.('Unknown API ID openai'); return {}; }
            const active = catalog(this.apiId).settings;
            let settings: any;
            if (this.apiId === 'context') {
                settings = {};
                for (const key of ['story_string', 'example_separator', 'chat_start', 'use_stop_strings', 'names_as_stop_strings', 'story_string_position', 'story_string_depth', 'story_string_role']) {
                    settings[key] = key === 'use_stop_strings' || key === 'names_as_stop_strings' ? Boolean(active[key]) : clone(active[key]);
                }
                Object.assign(settings, requireSnapshot().contextGlobals);
            } else settings = clone(active);
            settings.name = name || active.preset;
            for (const key of [
                'api_server', 'preset', 'streaming', 'truncation_length', 'n', 'streaming_url', 'stopping_strings', 'can_use_tokenization', 'can_use_streaming',
                'preset_settings_novel', 'preset_settings', 'streaming_novel', 'nai_preamble', 'model_novel', 'streaming_kobold', 'enabled', 'bind_to_context',
                'seed', 'legacy_api', 'mancer_model', 'togetherai_model', 'ollama_model', 'vllm_model', 'aphrodite_model', 'llamacpp_model', 'server_urls', 'type',
                'custom_model', 'bypass_status_check', 'infermaticai_model', 'dreamgen_model', 'openrouter_model', 'featherless_model', 'max_tokens_second',
                'openrouter_providers', 'openrouter_quantizations', 'openrouter_allow_fallbacks', 'tabby_model', 'derived', 'generic_model', 'include_reasoning',
                'global_banned_tokens', 'send_banned_tokens', 'auto_parse', 'add_to_prompts', 'auto_expand', 'show_hidden', 'max_additions',
            ]) delete settings[key];
            return settings;
        }
        readPresetExtensionField({ name, path }: { name?: string; path?: string | string[] }) {
            const value = catalog(this.apiId);
            const selectedName = this.getSelectedPresetName();
            const presetName = name || selectedName;
            const preset = selectedName === presetName ? value.settings : value.presets[presetIndex(this.apiId, presetName)]?.preset;
            if (!preset) return null;
            const extensions = preset.extensions && typeof preset.extensions === 'object' && !Array.isArray(preset.extensions) ? preset.extensions : {};
            if (!path) return clone(extensions);
            const keys = typeof path === 'string' && Object.hasOwn(extensions, path) ? [path] : w._.toPath(path);
            let current: any = extensions;
            for (const key of keys) {
                if (['__proto__', 'prototype', 'constructor'].includes(key) || current == null || !Object.hasOwn(Object(current), key)) return null;
                current = current[key];
            }
            return current === undefined ? null : clone(current);
        }
        updateList(name: string, preset: unknown): void {
            if (typeof host.updateSourcePresetList !== 'function') return host.unsupported('PresetManager.updateList (native source list update lifecycle is not bound)');
            assertPresetActive();
            if (sourceSavePending) throw Error('A source preset mutation is already pending. Inspect its result; do not replay it.');
            if (selectionViews.size) throw Error('Source preset list updates cannot publish inside a staged preset-change callback. Inspect the replacement realm first.');
            sourceSavePending = true;
            sourceListPreparing = true;
            let admitted = false;
            const api = this.apiId;
            try {
                validateSourceName(name);
                const current = catalog(api);
                const inspectedCatalog = (value: PresetCatalog) => {
                    if (typeof value.activeRevision !== 'string' || !value.activeRevision || value.presets.length > 128) throw Error('Source preset list updates require an inspected bounded catalog and active revisions. Reload before updating.');
                    const names = new Set<string>();
                    return value.presets.map(item => {
                        validateSourceName(item.name);
                        if (names.has(item.name) || typeof item.revision !== 'string' || !item.revision) throw Error('Source preset list updates require exact inspected names and file revisions. Reload before updating.');
                        names.add(item.name);
                        return { name: item.name, revision: item.revision };
                    });
                };
                const inspected = inspectedCatalog(current);
                const index = current.presets.findIndex((item: { name: string }) => item.name === name);
                const revisions = api === 'openai' ? [] : (api === 'context' || api === 'instruct' ? ['context', 'instruct'] : [api]).map(related => {
                    const value = related === api ? current : catalog(related);
                    const rows = related === api ? inspected : inspectedCatalog(value);
                    return { kind: kinds[related], revision: rows.find((item: { name: string }) => item.name === name)?.revision ?? null, activeRevision: value.activeRevision };
                });
                // Detach before admitting callbacks: neither accessors nor later caller edits
                // may change the bounded public input sent to the native owner.
                const input = serializeSourcePreset(preset);
                const presets = current.presets.map((item: PresetCatalog['presets'][number]) => ({ ...item }));
                if (index >= 0) presets[index].preset = clone(input);
                else presets.push({ name, preset: clone(input) });
                const options = api === 'openai' ? new Map<string, number>(presets.map((item: { name: string }, slot: number) => [item.name, slot])) : undefined;
                assertPresetActive();
                catalogViews.set(api, { catalog: { ...current, presets, activeName: name }, options });
                pendingListUpdate = { api, name, callbackDepth: 0 };
                syncPresetSelector(api);
                sourceListPreparing = false;
                admitted = true;
                // Source returns void. Observe the managed transport here, including synchronous
                // throws, and never expose its payload or rejection to source logging.
                void (async () => {
                    let failed = false;
                    try { failed = await host.updateSourcePresetList({ kind: kinds[api], name, expectedRevision: inspected[index]?.revision ?? null, expectedActiveRevision: current.activeRevision, catalog: inspected, preset: input, revisions }) !== true; }
                    catch { failed = true; }
                    finally {
                        catalogViews.delete(api);
                        pendingListUpdate = undefined;
                        sourceSavePending = false;
                        syncPresetSelector(api);
                    }
                    if (failed) {
                        sourceListFailed = true;
                        syncPresetSelectors();
                        const message = 'Source preset list update could not be verified. Inspect state and obtain new approval; do not replay.';
                        try { w.toastr?.error?.(message); } catch { /* Reporting must not create an unhandled rejection. */ }
                        try { w.console?.error?.(message); } catch { /* Reporting must not create an unhandled rejection. */ }
                    }
                })();
            } finally {
                if (!admitted) {
                    sourceListPreparing = false;
                    sourceSavePending = false;
                }
            }
        }
        async selectPreset(value: string) {
            await selectPreset(this, value);
        }
        async getDefaultPreset(name: string) {
            const kind = Object.hasOwn(kinds, this.apiId) ? kinds[this.apiId] : undefined;
            if (!kind) return host.unsupported(`preset manager API: ${this.apiId}`);
            return host.request('presets.default', { kind, name });
        }
        async writePresetExtensionField({ name, path, value }: { name?: string; path?: string | string[]; value?: unknown }) {
            assertNoListMutation();
            if (typeof host.writePresetExtension !== 'function') return host.unsupported('PresetManager.writePresetExtensionField (native revision and confirmation lifecycle is not bound)');
            if (selectionViews.size) throw Error('Preset extension writes cannot publish inside a staged preset-change callback. Save after inspecting the replacement realm.');
            const current = catalog(this.apiId), target = name || this.getSelectedPresetName();
            const row = current.presets.find((item: any) => item.name === target);
            if (!row && current.activeName !== target) return;
            if (typeof current.activeRevision !== 'string' || row && typeof row.revision !== 'string') throw Error('Preset extension writes require an inspected revision. Reload before saving.');
            if (path !== undefined && typeof path !== 'string' && !(Array.isArray(path) && path.every(key => typeof key === 'string'))) throw new TypeError('Preset extension paths must be strings or string arrays.');
            await host.writePresetExtension({ kind: kinds[this.apiId], name: target, expectedRevision: row?.revision ?? null, expectedActiveRevision: current.activeRevision, path: path ?? '', ...(value === undefined ? {} : { value }) });
        }
        async deletePreset(name?: unknown): Promise<boolean> {
            if (typeof host.deleteSourcePreset !== 'function') return host.unsupported('PresetManager.deletePreset (native source deletion lifecycle is not bound)');
            assertPresetActive();
            if (sourceSavePending) throw Error('A source preset save or deletion is already pending. Inspect its result; do not replay it.');
            if (selectionViews.size) throw Error('Source preset deletions cannot publish inside a staged preset-change callback. Inspect the replacement realm first.');
            sourceSavePending = true;
            let staged = false;
            try {
                const implicit = !name, target = implicit ? this.getSelectedPresetName() : name;
                validateSourceName(target);
                const current = catalog(this.apiId);
                const row = current.presets.find((item: { name: string; revision?: string }) => item.name === target);
                if (!row) throw new TypeError('Source preset deletion requires an inspected exact preset name. Reload before deleting.');
                if (typeof current.activeRevision !== 'string' || !current.activeRevision || current.presets.length > 128
                    || current.presets.some((item: { revision?: string }) => typeof item.revision !== 'string' || !item.revision)) throw Error('Source preset deletion requires inspected file and active revisions. Reload before deleting.');
                const inspected = current.presets.map((item: { name: string; revision: string }) => ({ name: item.name, revision: item.revision }));
                const remaining = inspected.filter((item: { name: string }) => item.name !== target);
                const switchFallback = implicit && remaining.length > 0;
                const fallbackName = switchFallback && this.apiId !== 'openai' ? remaining[0].name : undefined;
                const revisions = fallbackName ? (this.apiId === 'context' || this.apiId === 'instruct' ? ['context', 'instruct'] : [this.apiId]).map(api => {
                    const item = api === this.apiId ? current : catalog(api), fallback = item.presets.find((entry: { name: string; revision?: string }) => entry.name === fallbackName);
                    if (typeof item.activeRevision !== 'string' || !item.activeRevision || fallback && (typeof fallback.revision !== 'string' || !fallback.revision)) throw Error('Source preset deletion requires inspected file and active revisions. Reload before deleting.');
                    return { kind: kinds[api], revision: fallback?.revision ?? null, activeRevision: item.activeRevision };
                }) : [];
                // Source removes the option/name before the awaited change listener.
                // OpenAI keeps its raw array slots; advanced templates splice theirs.
                const options = this.apiId === 'openai' ? new Map<string, number>(current.presets.flatMap((item: { name: string }, index: number): [string, number][] => item.name === target ? [] : [[item.name, index]])) : undefined;
                const presets = this.apiId === 'openai' ? current.presets.map((item: PresetCatalog['presets'][number]) => ({ ...item })) : current.presets.filter((item: { name: string }) => item.name !== target);
                const selected = this.getSelectedPresetName();
                const activeName = implicit ? (options ? Object.keys(Object.fromEntries(options))[0] : presets[0]?.name) ?? ''
                    : selected === target ? remaining[0]?.name ?? '' : selected;
                assertPresetActive();
                catalogViews.set(this.apiId, { catalog: { ...current, presets, activeName }, options });
                syncPresetSelector(this.apiId);
                staged = true;
                const result = await host.deleteSourcePreset({ kind: kinds[this.apiId], name: target, expectedRevision: row.revision, expectedActiveRevision: current.activeRevision, catalog: inspected, selectFallback: implicit, revisions });
                if (result !== true) throw Error('Source preset deletion has no verified true result. Inspect state; do not replay it.');
                return true;
            } finally {
                if (staged) catalogViews.delete(this.apiId);
                sourceSavePending = false;
                syncPresetSelector(this.apiId);
            }
        }
        async renamePreset(newName: string): Promise<void> {
            if (typeof host.renameSourcePreset !== 'function') return host.unsupported('PresetManager.renamePreset (native source rename lifecycle is not bound)');
            assertPresetActive();
            if (sourceSavePending) throw Error('A source preset save, deletion or rename is already pending. Inspect its result; do not replay it.');
            if (selectionViews.size) throw Error('Source preset renames cannot publish inside a staged preset-change callback. Inspect the replacement realm first.');
            sourceSavePending = true;
            try {
                validateSourceName(newName);
                const name = this.getSelectedPresetName();
                validateSourceName(name);
                const normalize = (value: string) => value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
                if (normalize(name) === normalize(newName)) throw Error('New name must be different from old name');
                const current = catalog(this.apiId), row = current.presets.find((item: { name: string }) => item.name === name);
                const target = current.presets.find((item: { name: string }) => item.name === newName);
                if (!row) throw new TypeError('Source preset rename requires an inspected exact selected preset name. Reload before renaming.');
                if (typeof current.activeRevision !== 'string' || !current.activeRevision || current.presets.length > 128
                    || current.presets.some((item: { revision?: string }) => typeof item.revision !== 'string' || !item.revision)) throw Error('Source preset rename requires inspected file and active revisions. Reload before renaming.');
                const inspected = current.presets.map((item: { name: string; revision: string }) => ({ name: item.name, revision: item.revision }));
                const revisions = this.apiId === 'openai' ? [] : (this.apiId === 'context' || this.apiId === 'instruct' ? ['context', 'instruct'] : [this.apiId]).map(api => {
                    const item = api === this.apiId ? current : catalog(api), target = item.presets.find((entry: { name: string }) => entry.name === newName);
                    if (typeof item.activeRevision !== 'string' || !item.activeRevision || target && (typeof target.revision !== 'string' || !target.revision)) throw Error('Source preset rename requires inspected file and active revisions. Reload before renaming.');
                    return { kind: kinds[api], revision: target?.revision ?? null, activeRevision: item.activeRevision };
                });
                const preset = serializeSourcePreset(clone(this.getPresetSettings(newName)));
                assertPresetActive();
                pendingRename = { api: this.apiId, name: newName, catalog: clone(current), preset: clone(preset), activated: false };
                const result = await host.renameSourcePreset({ kind: kinds[this.apiId], name, newName, expectedRevision: row.revision, expectedNewRevision: target?.revision ?? null, expectedActiveRevision: current.activeRevision, catalog: inspected, preset, revisions });
                if (result !== true) throw Error('Source preset rename has no verified true result. Inspect state; do not replay it.');
            } finally {
                if (pendingRename) catalogViews.delete(pendingRename.api);
                pendingRename = undefined;
                sourceSavePending = false;
                syncPresetSelectors();
            }
        }
        async updatePreset(option: { skipUpdate?: boolean } = { skipUpdate: false }): Promise<void> {
            await this.savePreset(this.getSelectedPresetName(), null, option);
            w.toastr?.success?.(this.isAdvancedFormatting() ? 'Template updated' : 'Preset updated');
        }
        async savePresetAs(): Promise<void> {
            if (typeof host.popup?.Popup?.show?.input !== 'function' || typeof host.isPresetActive !== 'function') return host.unsupported('PresetManager.savePresetAs (source input and native save lifecycle is not bound)');
            assertPresetActive();
            if (sourceSavePending) throw Error('A source preset save is already pending. Inspect its result; do not replay it.');
            if (selectionViews.size) throw Error('Source preset saves cannot publish inside a staged preset-change callback. Inspect the replacement realm first.');
            const advanced = this.isAdvancedFormatting();
            const name = await host.popup.Popup.show.input(advanced ? 'Template name:' : 'Preset name:', advanced ? '' : '<h4>Hint: Use a character/group name to bind preset to a specific chat.</h4>', this.getSelectedPresetName());
            assertPresetActive();
            if (!name) return;
            await this.savePreset(name);
            w.toastr?.success?.(advanced ? 'Template saved' : 'Preset saved');
        }
        async savePreset(name: string, preset?: unknown, options?: { skipUpdate?: boolean }): Promise<void> {
            if (typeof host.saveSourcePreset !== 'function') return host.unsupported('PresetManager.savePreset (native source save lifecycle is not bound)');
            assertPresetActive();
            if (sourceSavePending) throw Error('A source preset save is already pending. Inspect its result; do not replay it.');
            sourceSavePending = true;
            try {
                let select = true;
                if (options !== undefined) {
                    if (!options || typeof options !== 'object' || Array.isArray(options)) throw new TypeError('Source preset save options must be a plain object with only boolean skipUpdate.');
                    const prototype = Object.getPrototypeOf(options), constructor = prototype && Object.getOwnPropertyDescriptor(prototype, 'constructor');
                    if (prototype !== null && prototype !== Object.prototype && (Object.getPrototypeOf(prototype) !== null || typeof constructor?.value !== 'function' || Function.prototype.toString.call(constructor.value) !== objectConstructor)) throw new TypeError('Source preset save options must be a plain object with only boolean skipUpdate.');
                    if (Object.getOwnPropertySymbols(options).length || Object.getOwnPropertyNames(options).some(key => key !== 'skipUpdate')) throw new TypeError('Source preset save options must contain only boolean skipUpdate.');
                    const descriptor = Object.getOwnPropertyDescriptor(options, 'skipUpdate');
                    if (descriptor && (!('value' in descriptor) || descriptor.value !== undefined && typeof descriptor.value !== 'boolean')) throw new TypeError('Source preset save options must contain only boolean skipUpdate.');
                    select = descriptor?.value !== true;
                }
                if (selectionViews.size) throw Error('Source preset saves cannot publish inside a staged preset-change callback. Inspect the replacement realm first.');
                validateSourceName(name);
                const current = catalog(this.apiId), row = current.presets.find((item: { name: string; revision?: string }) => item.name === name);
                if (typeof current.activeRevision !== 'string' || !current.activeRevision || row && (typeof row.revision !== 'string' || !row.revision)) throw Error('Source preset saves require inspected file and active revisions. Reload before saving.');
                const expectedRevision = row?.revision ?? null, expectedActiveRevision = current.activeRevision;
                const kind = kinds[this.apiId];
                const revisions = select ? (this.apiId === 'context' || this.apiId === 'instruct' ? ['context', 'instruct'] : [this.apiId]).map(api => {
                    const item = api === this.apiId ? current : catalog(api), target = api === this.apiId ? row : item.presets.find((entry: { name: string; revision?: string }) => entry.name === name);
                    if (typeof item.activeRevision !== 'string' || !item.activeRevision || target && (typeof target.revision !== 'string' || !target.revision)) throw Error('Source preset saves require inspected file and active revisions. Reload before saving.');
                    return { kind: kinds[api], revision: target?.revision ?? null, activeRevision: item.activeRevision };
                }) : undefined;
                // JSON.stringify in the source omits absent fields from its current-settings serializer.
                const input = serializeSourcePreset(preset ?? clone(this.getPresetSettings(name)));
                let systemPromptMigration: { save: false } | { save: true; revision: string | null; activeRevision: string } | undefined;
                if (this.apiId === 'instruct' && input.system_prompt) {
                    if (preset == null || typeof host.popup?.callGenericPopup !== 'function' || host.popup.POPUP_TYPE?.CONFIRM === undefined || typeof host.isPresetActive !== 'function') throw Error('Embedded instruct system_prompt requires source confirmation and extraction, which is not bound.');
                    const migratedName = `[Migrated] ${name}`;
                    const sysprompt = catalog('sysprompt'), migrated = sysprompt.presets.find((entry: { name: string }) => entry.name === migratedName);
                    const migrationRevision = migrated?.revision ?? null, migrationActiveRevision = sysprompt.activeRevision;
                    const existing = sysprompt.presets.find((entry: { preset: Record<string, unknown> }) => entry.preset?.content === input.system_prompt);
                    const content = w.document.createElement('div');
                    const heading = w.document.createElement('h3');
                    heading.textContent = 'System prompt found in instruct template';
                    const explanation = w.document.createElement('p');
                    explanation.textContent = `Import and select this system prompt as "${migratedName}"? Yes saves and selects it. No discards it and leaves the current system prompt unchanged.`;
                    content.append(heading, explanation);
                    if (existing) {
                        const note = w.document.createElement('p');
                        note.textContent = `A saved system prompt with matching content already exists: "${existing.name}".`;
                        content.append(note);
                    }
                    const prompt = w.document.createElement('textarea');
                    prompt.readOnly = true;
                    prompt.className = 'text_pole';
                    prompt.rows = 8;
                    prompt.value = typeof input.system_prompt === 'string' ? input.system_prompt : JSON.stringify(input.system_prompt);
                    prompt.setAttribute('aria-label', 'Embedded system prompt');
                    content.append(prompt);
                    assertPresetActive();
                    const confirm = await host.popup.callGenericPopup(content, host.popup.POPUP_TYPE.CONFIRM, '', { okButton: 'Yes', cancelButton: 'No' });
                    assertPresetActive();
                    if (selectionViews.size) throw Error('Source preset saves cannot publish inside a staged preset-change callback. Inspect the replacement realm first.');
                    if (confirm) {
                        validateSourceName(migratedName);
                        if (typeof migrationActiveRevision !== 'string' || !migrationActiveRevision || migrated && (typeof migrationRevision !== 'string' || !migrationRevision)) throw Error('System prompt migration requires inspected file and active revisions. Reload before saving.');
                        systemPromptMigration = { save: true, revision: migrationRevision, activeRevision: migrationActiveRevision };
                    } else systemPromptMigration = { save: false };
                    if (!Reflect.deleteProperty(preset as object, 'system_prompt')) throw new TypeError('Cannot delete embedded system_prompt from the source instruct template.');
                }
                assertPresetActive();
                await host.saveSourcePreset({ kind, name, expectedRevision, expectedActiveRevision, preset: input, ...(select ? { select: true, revisions } : {}), ...(systemPromptMigration ? { systemPromptMigration } : {}) });
            } finally {
                sourceSavePending = false;
            }
        }
    }
    Object.defineProperty(PresetManager.prototype, 'select', { get(this: PresetManager) {
        const projection = selectors.get(this.apiId);
        if (projection && ownsSelector(this.apiId)) {
            projection.element.disabled = sourceListFailed || typeof host.isPresetActive === 'function' && !host.isPresetActive();
            return projection.select;
        }
        if (projection) syncPresetSelector(this.apiId);
        return host.unsupported('PresetManager.select (upstream preset selector DOM)');
    } });
    const managers = new Map<string, PresetManager>();
    const presetsModule = {
        getPresetManager(apiId = '') {
            let api = apiId || requireSnapshot().mainApi;
            if (api === 'koboldhorde') api = 'kobold';
            if (!Object.hasOwn(kinds, api)) return null;
            catalog(api);
            if (!managers.has(api)) managers.set(api, new PresetManager(api));
            return managers.get(api)!;
        },
        initPresetManager: async () => host.unsupported('initPresetManager (upstream DOM and slash command registration)'),
    };
    Object.defineProperty(presetsModule, 'initialize', { value: async () => { snapshot = await host.request('presets.snapshot', {}); syncPresetSelectors(); } });
    Object.defineProperty(presetsModule, 'applySavedPresetState', { value: (value: typeof snapshot) => {
        snapshot = value;
        if (sourceSelectionPending) sourceSelectionPending.projected = false;
        syncPresetSelectors();
    } });
    Object.defineProperty(presetsModule, 'selectPreset', { value: async (name: string) => {
        if (typeof name !== 'string' || !name || name.length > 512 || name.includes('\0')) throw new TypeError('A bounded nonempty preset name is required.');
        assertSelectorOwner('openai');
        assertPresetActive();
        const manager = presetsModule.getPresetManager('openai')!, value = manager.findPreset(name);
        if (value === undefined) return false;
        const result = await selectPreset(manager, value);
        if (typeof result !== 'boolean') throw Error('Preset selection has no verified boolean result. Inspect state; do not replay it.');
        return result;
    } });
    Object.defineProperty(presetsModule, 'withPresetChange', { value: async (name: string, emit: () => unknown) => {
        if (typeof name !== 'string') throw Error('Invalid staged preset name.');
        if (sourceListPreparing) throw Error('Source preset list input has not been admitted. Do not publish preset-change callbacks.');
        const listUpdate = pendingListUpdate;
        if (listUpdate && name !== listUpdate.name) throw Error('Source preset list updates require the matching preset-change callback.');
        if (listUpdate) listUpdate.callbackDepth++;
        const rename = pendingRename?.name === name && !pendingRename.activated ? pendingRename : undefined;
        if (rename) {
            // A matching native BEFORE callback proves updateList's initial save happened.
            // Keep the old option until source rename's later explicit deletion.
            rename.activated = true;
            const current = rename.catalog, index = current.presets.findIndex(item => item.name === name);
            if (index >= 0) current.presets[index].preset = rename.preset;
            else current.presets.push({ name, preset: rename.preset });
            current.activeName = name;
            const options = rename.api === 'openai' ? new Map(current.presets.map((item, index): [string, number] => [item.name, index])) : undefined;
            catalogViews.set(rename.api, { catalog: current, options });
        }
        const notify = !sourceSelectionPending && !selectionViews.size;
        const view = { name };
        selectionViews.add(view);
        try {
            syncPresetSelectors();
            const projection = selectors.get('openai');
            if (notify && projection) {
                assertSelectorOwner('openai');
                if (projection.element.selectedIndex >= 0) {
                    // Native fallback/Slash application is already admitted. Notify
                    // source observers without letting the owned handler apply it again.
                    const saving = sourceSavePending;
                    sourceSavePending = true;
                    projection.changing = true;
                    try { projection.select.trigger('change'); }
                    finally { projection.changing = false; sourceSavePending = saving; }
                }
            }
            return await emit();
        } finally {
            selectionViews.delete(view);
            if (listUpdate) listUpdate.callbackDepth--;
            if (rename) catalogViews.delete(rename.api);
            syncPresetSelectors();
        }
    } });
    Object.defineProperty(presetsModule, 'applySavedPreset', { value: (saved: { name: string; preset: any }) => {
        if (sourceListPreparing || pendingListUpdate && (pendingListUpdate.api !== 'openai' || !pendingListUpdate.callbackDepth)) throw Error('Source preset list updates only admit saved snapshots inside their matching preset-change callback.');
        if (sourceListFailed) assertPresetActive();
        if (!saved || typeof saved.name !== 'string' || !saved.preset || typeof saved.preset !== 'object' || Array.isArray(saved.preset)) throw Error('Invalid saved preset snapshot.');
        const value = catalog('openai');
        const preset = pendingListUpdate ? serializeSourcePreset(saved.preset) : clone(saved.preset);
        const view = catalogViews.get('openai'), index = presetIndex('openai', saved.name);
        if (index >= 0) value.presets[index].preset = preset;
        else {
            const index = value.presets.length;
            value.presets.push({ name: saved.name, preset });
            view?.options?.set(saved.name, index);
        }
        if (view) value.activeName = pendingListUpdate?.name ?? saved.name;
        syncPresetSelector('openai');
    } });
    return { '/scripts/preset-manager.js': presetsModule };
}
