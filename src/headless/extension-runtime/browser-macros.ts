// Serialized into the approved browser realm; keep every dependency in this function.
export function installBrowserMacros(w: {
    __extensionDisplayLibrary?: unknown;
    document?: {
        body?: { classList: Pick<DOMTokenList, 'toggle'> };
        documentElement?: { style: Pick<CSSStyleDeclaration, 'setProperty' | 'removeProperty'> };
        getElementById?: (id: string) => { classList: Pick<DOMTokenList, 'toggle'> } | null;
        querySelector: (selector: string) => { value?: unknown; getAttribute?: (name: string) => string | null } | null;
    };
}, host: {
    unsupported: (feature: string) => never;
    diagnostic: (error: Error) => void;
    request: (operation: string, args: Record<string, unknown>) => Promise<unknown>;
    getContext: () => unknown;
    getPersonaDescription?: () => unknown;
    getIsMobile: () => boolean;
    locale?: string;
}) {
    type Variables = Record<string, unknown>;
    type Scope = { name: 'chat' | 'global'; revision: string; variables: Variables; changed: number; committed: number; available: boolean; view?: Variables; viewChanged?: number; viewEncoded?: string };
    type GenerationCallback = { invocationId: string; callbackId: string };
    type Frame = Record<string, unknown> & {
        limitExceeded: boolean;
        metadata: Record<string, unknown>;
        powerUser: Record<string, unknown>;
        ui: Record<string, unknown>;
        extensionSettings: { variables: { global: Variables } };
    };
    type Library = {
        substitute: (frame: Frame, content: unknown, ...options: unknown[]) => unknown;
        evaluateMacros: (frame: Frame, content: unknown, ...options: unknown[]) => unknown;
        macroRegistry: (frame: Frame, method: string | symbol, args: unknown[], bindBuiltin?: (value: Function) => Function) => any;
        exampleParser: (content: string, appendNames?: boolean) => unknown;
        characterCardFieldsLazy?: (frame: Frame, chid?: number) => Record<string, unknown>;
        groupCharacterCardsLazy?: (frame: Frame, group: Record<string, unknown>, characterId: unknown) => Record<string, unknown> | null;
    };
    const MAX_VARIABLE_BYTES = 7_340_032;
    const encoder = new TextEncoder();
    const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
    const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value));
    const bytes = (value: string) => encoder.encode(value).byteLength;
    let initialization: Promise<void> | undefined;
    let frame: Frame | undefined;
    let liveChat: unknown[] | undefined;
    let liveCharacters: unknown[] | undefined;
    let liveCharacterCatalogRevision: unknown;
    let library: Library | undefined;
    let failure: Error | undefined;
    let queued = false;
    let queue: Promise<void> = Promise.resolve();
    let refreshQueue: Promise<void> = Promise.resolve();
    let callbackQueue: Promise<void> = Promise.resolve();
    let generationCallback: GenerationCallback | undefined;
    let cancelledCallbacks = 0;
    let scopes: Scope[] = [];
    let experimental: boolean;

    function fail(): Error {
        if (!failure) {
            failure = new Error('Browser macros failed closed. A macro evaluation or durable variable commit failed or requires review. Destroy this realm and inspect saved state before restarting; no operation will be retried.');
            try { host.diagnostic(failure); } catch { /* Diagnostics cannot reopen the fenced adapter. */ }
        }
        return failure;
    }
    function assertReady() {
        if (failure) throw failure;
        if (!frame || !library) return host.unsupported('substituteParams (browser macro snapshot is not initialized)');
        return { frame, library };
    }
    function retire(): void {
        failure ??= new Error('Browser macros retired after transcript publication. Destroy this realm and review the saved transcript before evaluating macros or saving variables.');
    }
    function assertNoCancelledCallback(): void {
        if (cancelledCallbacks) throw Error('Browser macro evaluation and variable writes are fenced while a cancelled source callback remains pending. Wait for it to settle or destroy this realm; no effects were saved.');
    }
    function canonical() {
        const context = host.getContext();
        if (!isObject(context) || !Array.isArray(context.chat) || !Array.isArray(context.characters) || !isObject(context.chatMetadata) || typeof context.name1 !== 'string' || typeof context.name2 !== 'string') throw Error('Canonical browser macro context is unavailable.');
        if (context.characterId !== undefined && (typeof context.characterId !== 'number' || !Number.isSafeInteger(context.characterId) || context.characterId < 0)) throw Error('Invalid canonical character index.');
        if (context.groupId != null && typeof context.groupId !== 'string' || context.chatId !== undefined && typeof context.chatId !== 'string' || context.extensionPrompts !== undefined && !isObject(context.extensionPrompts)) throw Error('Invalid canonical conversation context.');
        return {
            chat: context.chat, characters: context.characters, characterCatalogRevision: context.characterCatalogRevision, chatMetadata: context.chatMetadata,
            name1: context.name1, name2: context.name2, characterId: context.characterId,
            groupId: context.groupId, chatId: context.chatId, extensionPrompts: context.extensionPrompts,
        };
    }
    function variableDocument(value: unknown) {
        if (!isObject(value)) throw Error('Macro variables must be a JSON object.');
        const encoded = JSON.stringify(value);
        if (bytes(encoded) > MAX_VARIABLE_BYTES) throw Error('Macro variable document exceeds 7 MiB.');
        // Parsing our own object serialization preserves its validated container shape.
        const parsed: unknown = JSON.parse(encoded);
        if (!isObject(parsed)) throw Error('Macro variables must serialize to a JSON object.');
        return { encoded, value: parsed };
    }
    function variableMap(scope: Scope, value: unknown): Variables {
        const document = variableDocument(value);
        const target: Variables = Object.assign(Object.create(null), document.value);
        const sizes = new Map<string, number>();
        for (const key of Object.keys(target)) sizes.set(key, bytes(JSON.stringify(key)) + 1 + bytes(JSON.stringify(target[key])));
        let total = bytes(document.encoded);
        const invalid = (): never => {
            if (frame) frame.limitExceeded = true;
            throw Error('Macro variable mutation is unavailable or exceeds 7 MiB.');
        };
        return new Proxy(target, {
            set(object, key, entry: unknown) {
                if (failure || !scope.available || typeof key !== 'string') return invalid();
                let encoded: string | undefined;
                try { encoded = JSON.stringify(entry); } catch { return invalid(); }
                if (encoded === undefined || bytes(encoded) > MAX_VARIABLE_BYTES) return invalid();
                const size = bytes(JSON.stringify(key)) + 1 + bytes(encoded);
                const previous = sizes.get(key);
                const next = total - (previous ?? 0) + size + (previous === undefined && sizes.size ? 1 : 0);
                if (next > MAX_VARIABLE_BYTES) return invalid();
                // Own JSON values prevent prototype setters and nested aliases into canonical state.
                Object.defineProperty(object, key, { value: JSON.parse(encoded), enumerable: true, configurable: true, writable: true });
                sizes.set(key, size); total = next; scope.changed++;
                return true;
            },
            deleteProperty(object, key) {
                if (failure || !scope.available || typeof key !== 'string') return invalid();
                const size = sizes.get(key);
                if (size !== undefined) { total -= size + (sizes.size > 1 ? 1 : 0); sizes.delete(key); scope.changed++; }
                return Reflect.deleteProperty(object, key);
            },
            defineProperty: invalid,
            setPrototypeOf: invalid,
        });
    }
    function scope(name: Scope['name'], document: unknown): Scope {
        if (document !== null && (!isObject(document) || typeof document.revision !== 'string' || !document.revision || document.revision.length > 256)) throw Error('Invalid macro variable revision snapshot.');
        const result: Scope = { name, revision: document === null ? '' : String(document.revision), variables: {}, changed: 0, committed: 0, available: document !== null };
        result.variables = variableMap(result, document === null ? {} : document.variables);
        return result;
    }
    function dirty() { return scopes.some(value => value.changed !== value.committed); }
    async function drain() {
        // Local effects precede global effects, matching the source-derived native frame.
        while (dirty()) {
            for (const current of scopes) {
                if (failure) throw failure;
                if (current.changed === current.committed) continue;
                const changed = current.changed;
                const document = variableDocument(current.variables);
                const result = await host.request('macro.commit', { scope: current.name, expectedRevision: current.revision, variables: document.value,
                    ...(generationCallback ? { generation: generationCallback } : {}),
                });
                if (!isObject(result) || result.requiresReview !== false || typeof result.revision !== 'string' || !result.revision || result.revision.length > 256 || current.name === 'global' && result.experimental !== undefined && result.experimental !== experimental) throw Error('Macro commit requires review or has an unknown outcome.');
                if (variableDocument(result.variables).encoded !== document.encoded) throw Error('Macro commit returned unexpected variables.');
                // Never replace newer synchronous effects with the acknowledged older document.
                current.revision = result.revision;
                current.committed = changed;
            }
        }
    }
    function schedule() {
        if (queued || failure || !dirty()) return;
        queued = true;
        queue = Promise.resolve().then(drain).catch(() => { throw fail(); }).finally(() => {
            queued = false;
            if (!failure && dirty()) schedule();
        });
        // Automatic persistence is observable through flush, never an unhandled rejection.
        void queue.catch(() => {});
    }
    function initialize(): Promise<void> {
        if (failure) return Promise.reject(failure);
        if (initialization) return initialization;
        initialization = (async () => {
            if (failure) throw failure;
            const runtime = w.__extensionDisplayLibrary;
            if (!isObject(runtime) || typeof runtime.substitute !== 'function' || typeof runtime.evaluateMacros !== 'function' || typeof runtime.macroRegistry !== 'function' || typeof runtime.exampleParser !== 'function') throw Error('The browser source macro runtime is missing.');
            // These checked functions are the separately bundled source runtime's DI boundary.
            library = runtime as unknown as Library;
            const snapshot = await host.request('macro.snapshot', {});
            if (!isObject(snapshot) || !isObject(snapshot.context) || !isObject(snapshot.global) || typeof snapshot.global.experimental !== 'boolean' || snapshot.chat !== null && !isObject(snapshot.chat)) throw Error('Invalid browser macro snapshot.');
            if (bytes(JSON.stringify(snapshot.context)) > 1_048_576) throw Error('Browser macro context exceeds 1 MiB.');
            const context = canonical();
            const configuration = copy(snapshot.context);
            if (!isObject(configuration.powerUser) || !isObject(configuration.powerUser.instruct) || !isObject(configuration.powerUser.context) || !isObject(configuration.powerUser.sysprompt)) throw Error('Invalid public macro engine configuration.');
            const groups = configuration.groups;
            if (!Array.isArray(groups) || groups.length > 1 || groups.some(group => {
                if (!isObject(group) || typeof group.id !== 'string' || typeof group.name !== 'string' || typeof group.generation_mode !== 'number' || ![0, 1, 2].includes(group.generation_mode)) return true;
                const members = group.members, disabled = group.disabled_members;
                return !Array.isArray(members) || members.length > 32 || members.some(member => typeof member !== 'string') || !Array.isArray(disabled) || disabled.some(member => typeof member !== 'string');
            }) || (context.groupId ? groups.length !== 1 || groups[0].id !== context.groupId : groups.length !== 0)) throw Error('Invalid public group macro context.');
            if (configuration.powerUser.user_prompt_bias !== undefined && (typeof configuration.powerUser.user_prompt_bias !== 'string' || bytes(configuration.powerUser.user_prompt_bias) > 65_536)) throw Error('Invalid public prompt bias.');
            configuration.powerUser.send_on_enter = sendOnEnterSetting(configuration.powerUser.send_on_enter);
            configuration.tokenizerModel = tokenizerModel(configuration.tokenizerModel);
            configuration.maxContext = tokenBudget(configuration.maxContext);
            configuration.maxResponse = tokenBudget(configuration.maxResponse);
            experimental = snapshot.global.experimental;
            liveChat = context.chat;
            liveCharacters = context.characters;
            liveCharacterCatalogRevision = context.characterCatalogRevision;
            frame = {
                ...configuration,
                operations: 0, generatedCharacters: 0, warnings: [], limitExceeded: false,
                localDirty: false, globalDirty: false, bannedWords: [],
                userName: context.name1, characterName: context.name2,
                characterIndex: context.characterId,
                selectedGroup: context.groupId ?? null,
                chatId: context.chatId ?? '', groups,
                chat: copy(context.chat), metadata: copy(context.chatMetadata), characters: copy(context.characters),
                extensionSettings: { variables: { global: {} } }, extensionPrompts: {}, ui: {},
                powerUser: { ...configuration.powerUser, experimental_macro_engine: experimental },
                locale: host.locale ?? configuration.locale,
                exampleParser: library.exampleParser,
            };
            scopes = [scope('chat', snapshot.chat), scope('global', snapshot.global)];
            Object.defineProperty(frame.metadata, 'variables', { get: () => scopes[0].variables, enumerable: true });
            frame.extensionSettings.variables.global = scopes[1].variables;
            w.document?.body?.classList.toggle('waifuMode', frame.powerUser.waifuMode === true);
            applyTheme(configuration.theme);
        })().catch(() => { throw fail(); });
        void initialization.catch(() => {});
        return initialization;
    }
    // Don't clobber frame-local /css-var overrides on unrelated macro refreshes.
    let previousVariables: Variables = {}, previousClasses: Variables = {};
    function applyTheme(theme: unknown) {
        if (!isObject(theme) || !isObject(theme.properties) || !isObject(theme.classes)) return;
        const root = w.document?.documentElement?.style;
        for (const key of Object.keys(previousVariables)) if (!Object.hasOwn(theme.properties, key)) root?.removeProperty(key);
        for (const [key, value] of Object.entries(theme.properties)) {
            if (typeof value === 'string' && previousVariables[key] !== value) root?.setProperty(key, value);
        }
        for (const key of Object.keys(previousClasses)) if (!Object.hasOwn(theme.classes, key)) w.document?.body?.classList.toggle(key, false);
        for (const [key, enabled] of Object.entries(theme.classes)) {
            if (typeof enabled === 'boolean' && previousClasses[key] !== enabled) w.document?.body?.classList.toggle(key, enabled);
        }
        w.document?.getElementById?.('send_form')?.classList.toggle('compact', theme.compact === true);
        previousVariables = theme.properties;
        previousClasses = theme.classes;
    }
    function syncPersonaDescription(current: Frame): void {
        if (!host.getPersonaDescription) return;
        const description = host.getPersonaDescription();
        if (typeof description !== 'string') throw Error('Invalid canonical Persona description.');
        current.powerUser.persona_description = description;
    }
    function syncEvaluationContext(current: Frame): void {
        syncCardContext(current);
        syncPersonaDescription(current);
        // Canonical snapshots remain untouched, including metadata hash caches made by {{pick}}.
        const input = w.document?.querySelector('#send_textarea');
        const first = w.document?.querySelector('#chat .mes');
        current.ui = { ...current.ui, isMobile: host.getIsMobile(), ...(input && typeof input.value === 'string' ? { input: input.value } : {}), firstDisplayedMessageId: first?.getAttribute?.('mesid') ?? current.ui.firstDisplayedMessageId };
    }
    function evaluate(content: unknown, options: unknown[], legacy = false): string {
        assertNoCancelledCallback();
        const active = assertReady();
        try {
            syncEvaluationContext(active.frame);
            active.frame.localDirty = false; active.frame.globalDirty = false;
            const result = legacy ? active.library.evaluateMacros(active.frame, content, ...options) : active.library.substitute(active.frame, content, ...options);
            if (typeof result !== 'string' || active.frame.limitExceeded || failure) throw Error('Macro evaluation failed.');
            schedule();
            return result;
        } catch { throw fail(); }
    }
    function substituteParams(content: unknown, ...options: unknown[]): string { return evaluate(content, options); }
    function evaluateMacros(content: unknown, env: unknown, postProcessFn?: unknown): string { return evaluate(content, [env, postProcessFn], true); }
    const builtinCallbacks = new WeakMap<Function, Function>();
    function bindBuiltin(callback: Function): Function {
        let bound = builtinCallbacks.get(callback);
        if (!bound) {
            bound = function (this: unknown, ...args: unknown[]) {
                assertNoCancelledCallback();
                const active = assertReady();
                try {
                    syncEvaluationContext(active.frame);
                    return active.library.macroRegistry(active.frame, 'invokeBuiltin', [callback, this, args]);
                } catch { throw fail(); }
            };
            builtinCallbacks.set(callback, bound);
        }
        return bound;
    }
    function registry(method: string | symbol, args: unknown[]): any {
        assertNoCancelledCallback();
        const active = assertReady();
        return active.library.macroRegistry(active.frame, method, args, bindBuiltin);
    }
    class MacrosParser {
        static* [Symbol.iterator]() { yield* registry(Symbol.iterator, []); }
        static get(key: unknown) { return registry('get', [key]); }
        static has(key: unknown) { return registry('has', [key]); }
        static registerMacro(key: unknown, value: unknown, description = '') { return registry('registerMacro', [key, value, description]); }
        static unregisterMacro(key: unknown) { return registry('unregisterMacro', [key]); }
        static populateEnv(env: unknown) { return registry('populateEnv', [env]); }
        static sanitizeMacroValue(value: unknown) { return registry('sanitizeMacroValue', [value]); }
    }
    function substituteParamsExtended(content: unknown, additionalMacro: unknown = {}, postProcessFn: unknown = (value: unknown) => value): string {
        return substituteParams(content, { dynamicMacros: additionalMacro, postProcessFn });
    }
    function tokenizerModel(value: unknown): string | null | undefined {
        if (value !== undefined && value !== null && (typeof value !== 'string' || value.length > 8192)) throw fail();
        return value as string | null | undefined;
    }
    function getTokenizerModel(): string | null | undefined {
        return tokenizerModel(assertReady().frame.tokenizerModel);
    }
    function getUserPromptBias(): string | undefined {
        return assertReady().frame.powerUser.user_prompt_bias as string | undefined;
    }
    function sendOnEnterSetting(value: unknown): number | undefined {
        if (value !== undefined && (typeof value !== 'number' || !Number.isFinite(value))) throw fail();
        return value as number | undefined;
    }
    function getSendOnEnterSetting(): number | undefined {
        return sendOnEnterSetting(assertReady().frame.powerUser.send_on_enter);
    }
    function getContinueOnSendSetting(): boolean {
        const value = assertReady().frame.powerUser.continue_on_send;
        if (value !== undefined && typeof value !== 'boolean') throw fail();
        return value ?? false;
    }
    function entitySortSettings(power: Record<string, unknown>): Readonly<{ field: string; order: string; rule: string | null }> {
        const field = power.sort_field ?? 'name', order = power.sort_order ?? 'asc', rule = power.sort_rule ?? null;
        if (typeof field !== 'string' || typeof order !== 'string' || rule !== null && typeof rule !== 'string') throw fail();
        return Object.freeze({ field, order, rule });
    }
    function getEntitySortSettings() { return entitySortSettings(assertReady().frame.powerUser); }
    function getAuthorNoteSettings(): Readonly<Record<string, any>> {
        assertNoCancelledCallback();
        const value = assertReady().frame.authorNote;
        if (!isObject(value)) return host.unsupported('Author\'s Note settings (browser snapshot is not initialized)');
        if (!Object.isFrozen(value) && Array.isArray(value.chara)) { for (const note of value.chara) Object.freeze(note); Object.freeze(value.chara); }
        return Object.freeze(value);
    }
    function getAutoContinueSetting(): Readonly<{ enabled: boolean; allow_chat_completions: boolean; target_length: number }> {
        const value = assertReady().frame.powerUser.auto_continue;
        if (!isObject(value) || typeof value.enabled !== 'boolean' || typeof value.allow_chat_completions !== 'boolean'
            || typeof value.target_length !== 'number' || !Number.isFinite(value.target_length)) throw fail();
        return Object.freeze(value) as Readonly<{ enabled: boolean; allow_chat_completions: boolean; target_length: number }>;
    }
    function messageEditSettings(value: unknown): Readonly<{ trimSpaces: boolean; autoSave: boolean; confirmDelete: boolean; clickToEdit: boolean }> {
        if (!isObject(value) || typeof value.trim_spaces !== 'boolean' || typeof value.auto_save_msg_edits !== 'boolean' || value.confirm_message_delete !== undefined && typeof value.confirm_message_delete !== 'boolean' || value.click_to_edit !== undefined && typeof value.click_to_edit !== 'boolean') throw fail();
        return Object.freeze({ trimSpaces: value.trim_spaces, autoSave: value.auto_save_msg_edits, confirmDelete: value.confirm_message_delete ?? true, clickToEdit: value.click_to_edit ?? false });
    }
    function getMessageEditSettings(): Readonly<{ trimSpaces: boolean; autoSave: boolean; confirmDelete: boolean; clickToEdit: boolean }> {
        return messageEditSettings(assertReady().frame.powerUser);
    }
    function getMessageTokenCountEnabled(): boolean {
        const value = assertReady().frame.powerUser.message_token_count_enabled;
        if (typeof value !== 'boolean') throw fail();
        return value;
    }
    function getTimestampModelIconEnabled(): boolean {
        const value = assertReady().frame.powerUser.timestamp_model_icon;
        if (typeof value !== 'boolean') throw fail();
        return value;
    }
    function getChatScrollSetting(name: 'auto_scroll_chat_to_bottom' | 'waifuMode'): boolean {
        const value = assertReady().frame.powerUser[name];
        if (typeof value !== 'boolean') throw fail();
        return value;
    }
    function getMediaDisplaySetting(): string {
        const value = assertReady().frame.powerUser.media_display;
        if (typeof value !== 'string') throw fail();
        return value;
    }
    function tokenBudget(value: unknown): number {
        if (typeof value !== 'number' || !Number.isFinite(value)) throw Error('Invalid public token budget.');
        return value;
    }
    function getTokenLimit(name: 'maxContext' | 'maxResponse' | 'rawMaxContext'): number {
        return tokenBudget(assertReady().frame[name]);
    }
    function getTextCompletionSettings(): Record<string, unknown> {
        const value = assertReady().frame.textCompletionSettings;
        if (!isObject(value)) throw fail();
        return copy(value);
    }
    function getCharacterCardFieldSetting(name: 'persona_description' | 'prefer_character_prompt' | 'prefer_character_jailbreak' | 'never_resize_avatars'): unknown {
        const current = assertReady().frame;
        if (name === 'persona_description') {
            try { syncPersonaDescription(current); } catch { throw fail(); }
        }
        return current.powerUser[name];
    }
    function syncCardContext(current: Frame): void {
        const context = canonical();
        if (context.chat !== liveChat) {
            current.chat = copy(context.chat);
            liveChat = context.chat;
        }
        if (context.characters !== liveCharacters || context.characterCatalogRevision !== liveCharacterCatalogRevision) {
            current.characters = copy(context.characters);
            liveCharacters = context.characters;
            liveCharacterCatalogRevision = context.characterCatalogRevision;
        }
        current.userName = context.name1;
        current.characterName = context.name2;
        current.characterIndex = context.characterId;
        current.extensionPrompts = context.extensionPrompts ?? {};
        // Keep the private variable facade and source hash caches across live card and pick changes.
        for (const key of ['system_prompt', 'scenario', 'mes_example', 'pick_reroll_seed', 'note_prompt']) current.metadata[key] = context.chatMetadata[key];
    }
    function wrapCardFields(active: { frame: Frame }, fields: Record<string, unknown>): Record<string, unknown> {
        return Object.defineProperties({}, Object.fromEntries(Object.keys(fields).map(field => {
            let resolved = false;
            return [field, {
                enumerable: true, configurable: true,
                get() {
                    assertNoCancelledCallback();
                    assertReady();
                    try {
                        if (!resolved) {
                            syncCardContext(active.frame);
                            if (field === 'persona') syncPersonaDescription(active.frame);
                        }
                        const value = fields[field];
                        if (active.frame.limitExceeded) throw Error('Macro evaluation failed.');
                        resolved = true;
                        schedule();
                        return value;
                    } catch { throw fail(); }
                },
            }];
        })));
    }
    function getGroupCharacterCardsLazy(group: Record<string, unknown>, characterId: unknown): Record<string, unknown> | null {
        assertNoCancelledCallback();
        const active = assertReady();
        if (!active.library.groupCharacterCardsLazy) return host.unsupported('getGroupCharacterCardsLazy (source group card runtime is unavailable)');
        try {
            syncCardContext(active.frame);
            const fields = active.library.groupCharacterCardsLazy(active.frame, group, characterId);
            return fields ? wrapCardFields(active, fields) : null;
        } catch { throw fail(); }
    }
    function getCharacterCardFieldsLazy(chid?: number): Record<string, unknown> {
        assertNoCancelledCallback();
        const active = assertReady();
        if (!active.library.characterCardFieldsLazy) return host.unsupported('getCharacterCardFields (source card runtime is unavailable)');
        try {
            syncCardContext(active.frame);
            return wrapCardFields(active, active.library.characterCardFieldsLazy(active.frame, chid));
        } catch { throw fail(); }
    }
    async function flush(): Promise<void> {
        await initialize();
        for (;;) {
            if (failure) throw failure;
            schedule();
            const current = queue;
            await current;
            if (failure) throw failure;
            if (current === queue && !dirty()) return;
        }
    }
    function withGenerationCallback(identity: GenerationCallback, run: () => Promise<void>, refreshVariables = false, signal?: AbortSignal): Promise<void> {
        const generation = { invocationId: identity.invocationId, callbackId: identity.callbackId };
        const work = callbackQueue.then(async () => {
            if (signal?.aborted) return;
            // Previously queued ordinary effects must never inherit callback authority.
            await flush();
            if (signal?.aborted) return;
            generationCallback = generation;
            let detached = false;
            let finished = false;
            let cancel: (() => void) | undefined;
            const cancelled = signal ? new Promise<void>(resolve => { cancel = resolve; }) : undefined;
            const abort = () => {
                if (finished || detached) return;
                // Async JavaScript cannot be killed. Do not let a late listener
                // borrow another callback's mutable macro namespace.
                detached = true;
                cancelledCallbacks++;
                cancel!();
            };
            try {
                if (refreshVariables) await refresh();
                if (signal?.aborted) return;
                signal?.addEventListener('abort', abort, { once: true });
                const pending = Promise.resolve().then(run);
                const settled = () => {
                    finished = true;
                    if (detached) cancelledCallbacks--;
                };
                // Consume late rejection too; cancellation never emits a late ACK.
                void pending.then(settled, settled);
                await (cancelled ? Promise.race([pending, cancelled]) : pending);
            } finally {
                signal?.removeEventListener('abort', abort);
                try {
                    await flush();
                } finally {
                    // A failed evaluation can fence flush before an older commit settles.
                    // Keep its identity until every in-flight drain has stopped.
                    await queue.catch(() => {});
                    generationCallback = undefined;
                }
            }
        });
        callbackQueue = work.catch(() => {});
        return work;
    }
    function sourceScope(name: Scope['name']) {
        assertReady();
        const current = scopes.find(value => value.name === name);
        if (!current) throw Error('Unknown browser variable scope.');
        return current;
    }
    function getVariables(name: Scope['name']): Variables {
        const current = sourceScope(name);
        if (current.view && current.viewChanged === current.changed) return current.view;
        const encoded = JSON.stringify(current.variables);
        if (current.view && current.viewEncoded === encoded) { current.viewChanged = current.changed; return current.view; }
        const view = JSON.parse(encoded), pending: unknown[] = [view];
        while (pending.length) {
            const next = pending.pop();
            if (next === null || typeof next !== 'object' || Object.isFrozen(next)) continue;
            Object.freeze(next);
            for (const child of Object.values(next)) if (child !== null && typeof child === 'object') pending.push(child);
        }
        current.view = view; current.viewChanged = current.changed; current.viewEncoded = encoded;
        return view;
    }
    function replaceVariables(name: Scope['name'], value: unknown): void {
        assertNoCancelledCallback();
        const current = sourceScope(name);
        if (!current.available) return host.unsupported(`${name} variables (no selected native scope)`);
        const variables = variableMap(current, value);
        current.variables = variables; current.changed++;
        if (name === 'global') assertReady().frame.extensionSettings.variables.global = variables;
        schedule();
    }
    function refresh(): Promise<void> {
        const work = refreshQueue.then(async () => {
            try {
                await flush();
                const active = assertReady();
                const before = scopes.map(value => ({ scope: value, revision: value.revision, changed: value.changed }));
                const snapshot = await host.request('macro.snapshot', {});
                if (failure || before.some((value, index) => value.scope !== scopes[index] || value.revision !== value.scope.revision || value.changed !== value.scope.changed) || dirty()) throw Error('Macro effects changed while refreshing their native snapshot.');
                if (!isObject(snapshot) || !isObject(snapshot.global) || snapshot.global.experimental !== experimental || (snapshot.chat !== null) !== scopes[0].available) throw Error('Macro engine or conversation changed during refresh.');
                if (!isObject(snapshot.context) || !isObject(snapshot.context.powerUser)) throw Error('Invalid public keyboard configuration.');
                if (!isObject(snapshot.context.textCompletionSettings) || bytes(JSON.stringify(snapshot.context)) > 1_048_576) throw Error('Invalid or oversized public Text Completion configuration.');
                const textCompletionSettings = copy(snapshot.context.textCompletionSettings);
                const nextTokenizerModel = tokenizerModel(snapshot.context.tokenizerModel);
                const maxContext = tokenBudget(snapshot.context.maxContext);
                const maxResponse = tokenBudget(snapshot.context.maxResponse);
                const sendOnEnter = sendOnEnterSetting(snapshot.context.powerUser.send_on_enter);
                const messageEdits = messageEditSettings(snapshot.context.powerUser);
                const entitySort = entitySortSettings(snapshot.context.powerUser);
                const autoScroll = snapshot.context.powerUser.auto_scroll_chat_to_bottom;
                const waifuMode = snapshot.context.powerUser.waifuMode;
                const mediaDisplay = snapshot.context.powerUser.media_display;
                const timestampModelIcon = snapshot.context.powerUser.timestamp_model_icon;
                if (typeof timestampModelIcon !== 'boolean') throw Error('Invalid public model icon configuration.');
                if (typeof mediaDisplay !== 'string') throw Error('Invalid public media display configuration.');
                if (typeof autoScroll !== 'boolean' || typeof waifuMode !== 'boolean') throw Error('Invalid public scrolling configuration.');
                const next = [snapshot.chat, snapshot.global].map((document, index) => {
                    const current = scopes[index];
                    // Identity-only refreshes retain the owned scope and its read-only view.
                    if (document !== null && isObject(document) && typeof document.revision === 'string' && document.revision.length > 0 && document.revision.length <= 256
                        && variableDocument(current.variables).encoded === variableDocument(document.variables).encoded) {
                        current.revision = document.revision;
                        return current;
                    }
                    return scope(current.name, document);
                });
                scopes = next;
                active.frame.extensionSettings.variables.global = next[1].variables;
                active.frame.powerUser.send_on_enter = sendOnEnter;
                active.frame.powerUser.sort_field = entitySort.field;
                active.frame.powerUser.sort_order = entitySort.order;
                active.frame.powerUser.sort_rule = entitySort.rule;
                active.frame.powerUser.auto_scroll_chat_to_bottom = autoScroll;
                active.frame.powerUser.waifuMode = waifuMode;
                w.document?.body?.classList.toggle('waifuMode', waifuMode);
                applyTheme(snapshot.context.theme);
                active.frame.authorNote = snapshot.context.authorNote;
                active.frame.textCompletionSettings = textCompletionSettings;
                active.frame.tokenizerModel = nextTokenizerModel;
                active.frame.maxContext = maxContext;
                active.frame.rawMaxContext = snapshot.context.rawMaxContext;
                active.frame.maxResponse = maxResponse;
                active.frame.novel = snapshot.context.novel;
                active.frame.powerUser.media_display = mediaDisplay;
                active.frame.powerUser.timestamp_model_icon = timestampModelIcon;
                active.frame.powerUser.trim_spaces = messageEdits.trimSpaces;
                active.frame.powerUser.auto_save_msg_edits = messageEdits.autoSave;
                active.frame.powerUser.confirm_message_delete = messageEdits.confirmDelete;
                active.frame.powerUser.click_to_edit = messageEdits.clickToEdit;
                active.frame.powerUser.auto_continue = snapshot.context.powerUser.auto_continue;
                active.frame.powerUser.continue_on_send = snapshot.context.powerUser.continue_on_send;
            } catch { throw fail(); }
        });
        refreshQueue = work;
        void work.catch(() => {});
        return work;
    }
    return { initialize, substituteParams, substituteParamsExtended, evaluateMacros, MacrosParser, getTokenizerModel, getUserPromptBias, getCharacterCardFieldSetting, getCharacterCardFieldsLazy, getGroupCharacterCardsLazy, getSendOnEnterSetting, getContinueOnSendSetting, getEntitySortSettings, getAuthorNoteSettings, getAutoContinueSetting, getMessageTokenCountEnabled, getTimestampModelIconEnabled, getChatScrollSetting, getMediaDisplaySetting, getTextCompletionSettings, getTokenLimit, getMessageEditSettings, flush, withGenerationCallback, refresh, retire, getVariables, replaceVariables };
}
