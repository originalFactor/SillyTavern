// Source-derived from STOriginal/public/scripts/extensions/regex/engine.js.
// Serialized into the settings frame; native state is a detached read snapshot.
export function installExtensionRegex(_w: any, host: any) {
    const SCRIPT_TYPES = { GLOBAL: 0, PRESET: 2, SCOPED: 1 };
    const SCRIPT_TYPE_UNKNOWN = -1;
    const regex_placement = { MD_DISPLAY: 0, USER_INPUT: 1, AI_OUTPUT: 2, SLASH_COMMAND: 3, WORLD_INFO: 5, REASONING: 6 };
    const substitute_find_regex = { NONE: 0, RAW: 1, ESCAPED: 2 };
    const caches = new WeakMap<RegexProvider, Map<string, RegExp>>();
    class RegexProvider {
        static instance: RegexProvider;
        constructor() { caches.set(this, new Map()); }
        get(regexString: string) {
            const cache = caches.get(this)!;
            const regex = cache.get(regexString) ?? host.regexFromString(regexString);
            if (!regex) return null;
            if (cache.has(regexString)) cache.delete(regexString);
            else if (cache.size >= 1000) cache.delete(cache.keys().next().value!);
            cache.set(regexString, regex);
            if (regex.global || regex.sticky) regex.lastIndex = 0;
            return regex;
        }
        clear() { caches.get(this)!.clear(); }
    }
    RegexProvider.instance = new RegexProvider();
    let snapshot: { revision?: string; enabled: boolean; scripts: any[]; characterAllowed: string[]; presetAllowed: Record<string, string[]>; apiId: string | null; presetName: string | null; presetScripts: any[]; scopedScripts?: any[] } | undefined;
    const clone = (value: any) => JSON.parse(JSON.stringify(value));
    const state = () => {
        const context = host.getContext?.();
        if (!host.browserContext && (host.hasNativeChat ? host.hasNativeChat() : context?.groupId || context?.characterId !== undefined || context?.chat !== undefined)) return host.unsupported('regex scripts (native scoped regex evaluation is not bound)');
        if (!snapshot) return host.unsupported('regex scripts (settings snapshot is not loaded)');
        return snapshot;
    };
    const substitute = (value: string, options?: any) => {
        if (host.browserContext) return host.substituteParams(value, options);
        if (value.includes('{{')) return host.unsupported('regex macro substitution (native macro context is not bound)');
        return value;
    };
    function isScopedScriptsAllowed(character: any) { return !!state().characterAllowed.includes(character?.avatar); }
    function isPresetScriptsAllowed(apiId: string, presetName: string) {
        if (!apiId || !presetName) return false;
        const allowed = state().presetAllowed;
        return Object.hasOwn(allowed, apiId) && allowed[apiId].includes(presetName);
    }
    function getScriptsByType(scriptType: number, { allowedOnly = false } = {}) {
        switch (scriptType) {
            case SCRIPT_TYPES.GLOBAL: return clone(state().scripts);
            case SCRIPT_TYPES.SCOPED: {
                const value = state(), context = host.getContext?.();
                if (!host.browserContext || context?.characterId === undefined) return [];
                const character = context.characters?.[context.characterId];
                if (!character || !Array.isArray(value.scopedScripts)) return host.unsupported('regex scripts (selected character scripts are not bound)');
                return allowedOnly && !isScopedScriptsAllowed(character) ? [] : clone(value.scopedScripts);
            }
            case SCRIPT_TYPES.PRESET: {
                const value = state();
                return allowedOnly && !isPresetScriptsAllowed(value.apiId!, value.presetName!) ? [] : clone(value.presetScripts);
            }
            default: return [];
        }
    }
    function getRegexScripts(options = { allowedOnly: false }) { return Object.values(SCRIPT_TYPES).flatMap(type => getScriptsByType(type, options)); }
    function sanitizeRegexMacro(value: any) {
        return value && typeof value === 'string' ? value.replaceAll(/[\n\r\t\v\f\0.^$*+?{}[\]\\/|()]/gs, (char: string) => {
            const escapes: Record<string, string> = { '\n': '\\n', '\r': '\\r', '\t': '\\t', '\v': '\\v', '\f': '\\f', '\0': '\\0' };
            return escapes[char] ?? `\\${char}`;
        }) : value;
    }
    function runRegexScript(regexScript: any, rawString: string, { characterOverride }: any = {}) {
        if (!regexScript || regexScript.disabled || !regexScript.findRegex || !rawString) return rawString;
        const mode = Number(regexScript.substituteRegex);
        const pattern = host.browserContext && (mode === substitute_find_regex.RAW || mode === substitute_find_regex.ESCAPED)
            ? host.substituteParamsExtended(regexScript.findRegex, {}, mode === substitute_find_regex.ESCAPED ? sanitizeRegexMacro : undefined)
            : mode === substitute_find_regex.RAW || mode === substitute_find_regex.ESCAPED ? substitute(regexScript.findRegex) : regexScript.findRegex;
        const regex = RegexProvider.instance.get(pattern);
        if (!regex) return rawString;
        return rawString.replace(regex, (...args: any[]) => {
            const replacement = regexScript.replaceString.replace(/{{match}}/gi, '$0');
            const withGroups = replacement.replaceAll(/\$(\d+)|\$<([^>]+)>/g, (_: string, num: string, groupName: string) => {
                const groups = args[args.length - 1];
                let match = num ? args[Number(num)] : groups && typeof groups === 'object' && groups[groupName];
                if (!match) return '';
                // Match the backend's normalization of scripts with omitted trimStrings.
                for (const trim of regexScript.trimStrings ?? []) match = match.replaceAll(substitute(trim, { name2Override: characterOverride }), '');
                return match;
            });
            return substitute(withGroups);
        });
    }
    function getRegexedString(rawString: string, placement: number, { characterOverride, isMarkdown, isPrompt, isEdit, depth }: any = {}) {
        if (typeof rawString !== 'string') return '';
        if (!rawString || placement === undefined) return rawString;
        if (!state().enabled) return rawString;
        let finalString = rawString;
        for (const script of getRegexScripts({ allowedOnly: true })) {
            if (!((script.markdownOnly && isMarkdown) || (script.promptOnly && isPrompt) || (!script.markdownOnly && !script.promptOnly && !isMarkdown && !isPrompt))) continue;
            if (isEdit && !script.runOnEdit) continue;
            if (typeof depth === 'number') {
                if (!isNaN(script.minDepth) && script.minDepth !== null && script.minDepth >= -1 && depth < script.minDepth) continue;
                if (!isNaN(script.maxDepth) && script.maxDepth !== null && script.maxDepth >= 0 && depth > script.maxDepth) continue;
            }
            if (script.placement.includes(placement)) finalString = runRegexScript(script, finalString, { characterOverride });
        }
        return finalString;
    }
    const regexModule: Record<string, any> = {
        SCRIPT_TYPES, SCRIPT_TYPE_UNKNOWN, RegexProvider, regex_placement, substitute_find_regex,
        getRegexScripts, getScriptsByType, isScopedScriptsAllowed, isPresetScriptsAllowed,
        getCurrentPresetAPI: () => state().apiId, getCurrentPresetName: () => state().presetName,
        getRegexedString, runRegexScript,
        saveScriptsByType: async () => host.unsupported('saveScriptsByType (native revision and scope confirmation lifecycle is not bound)'),
    };
    for (const name of ['allowScopedScripts', 'disallowScopedScripts', 'allowPresetScripts', 'disallowPresetScripts']) regexModule[name] = () => host.unsupported(`${name} (native scope confirmation lifecycle is not bound)`);
    Object.defineProperty(regexModule, 'initialize', { value: async () => { snapshot = await host.request('regex.snapshot', {}); } });
    Object.defineProperty(regexModule, 'replaceScopedScripts', { value: (scripts: any[]) => {
        // Only the parent-vetted character refresh receipt reaches this private
        // factory hook. Existing grants remain unchanged, including revocations.
        const current = state();
        snapshot = { ...current, scopedScripts: scripts };
    } });
    if (host.browserContext) {
        let retired = false;
        let mutationPending = false;
        const pending = new Set<() => void>();
        let sourceGetter: { read: (option?: unknown) => unknown; owner: unknown } | undefined;
        type RawScript = Record<string, unknown>;
        const record = (value: unknown): value is RawScript => !!value && typeof value === 'object' && !Array.isArray(value);
        let batch: { expectedRevision: string; scripts: RawScript[]; baseScripts: RawScript[]; dispatched: boolean; promise: Promise<void>; reject(reason: unknown): void } | undefined;
        let revocation: { promise: Promise<void>; reject(reason: unknown): void } | undefined;
        const encoder = new TextEncoder();
        const inactive = () => new Error('Raw regex imports are disabled or require renewed approval. Do not replay imports.');
        const invalid = () => new TypeError('Raw regex imports require bounded JSON and valid native regex script fields.');
        const assertActive = () => {
            if (retired || host.enabled === false) throw inactive();
        };
        const retire = (failure?: unknown) => {
            if (retired) return;
            retired = true;
            batch?.reject(failure ?? new Error('Raw regex import saved and requires review. Reload before continuing; do not replay imports.'));
            revocation?.reject(failure ?? new Error('Regex mutation requires review. Reload before continuing; do not replay mutations.'));
            for (const cancel of pending) cancel();
            pending.clear();
            try {
                host.diagnostic?.(batch
                    ? failure
                        ? 'Raw regex import did not produce a fresh durable receipt. Reload and review native regex settings; do not replay it.'
                        : 'Raw regex import saved. Reload and review native regex settings before continuing.'
                    : revocation
                        ? failure
                            ? 'Source regex revocation has no fresh durable receipt. Reload and review native settings; do not replay it.'
                            : 'Source regex revocation saved. Reload and review native settings before continuing.'
                    : failure
                        ? 'Tavern Regex access ended without renewed approval. Reload and review native settings; do not replay mutations.'
                        : 'Tavern Regex replacement saved. Reload and review native settings before continuing.');
            } catch { /* Diagnostics must not turn a handled import into an unhandled rejection. */ }
        };
        const dispose = () => retire(inactive());
        const awaitActive = async <T>(value: T | PromiseLike<T>): Promise<T> => {
            let cancel!: () => void;
            const cancelled = new Promise<never>((_resolve, reject) => { cancel = () => reject(inactive()); });
            pending.add(cancel);
            if (retired || host.enabled === false) cancel();
            try {
                const result = await Promise.race([value, cancelled]);
                assertActive();
                return result;
            } finally { pending.delete(cancel); }
        };
        const objectConstructor = Function.prototype.toString.call(Object);
        const plain = (value: unknown): value is RawScript => {
            if (!record(value)) return false;
            const prototype = Object.getPrototypeOf(value);
            if (prototype === null || prototype === Object.prototype) return true;
            const constructor = Object.getOwnPropertyDescriptor(prototype, 'constructor');
            return Object.getPrototypeOf(prototype) === null && typeof constructor?.value === 'function'
                && Function.prototype.toString.call(constructor.value) === objectConstructor;
        };
        const sourceInvalid = () => new TypeError('Tavern Regex requires bounded public source JSON fields and valid options.');
        const own = (value: RawScript, key: string) => {
            const descriptor = Object.getOwnPropertyDescriptor(value, key);
            if (!descriptor) return undefined;
            if (!descriptor.enumerable || !('value' in descriptor)) throw sourceInvalid();
            return descriptor.value;
        };
        const captureOption = (value: unknown): RawScript | undefined => {
            if (value === undefined) return undefined;
            if (!plain(value)) throw sourceInvalid();
            const type = own(value, 'type');
            const result: RawScript = type === undefined ? {} : { type };
            for (const key of Reflect.ownKeys(value)) {
                if (typeof key !== 'string' || !['type', 'name', 'scope', 'enable_state'].includes(key)) throw sourceInvalid();
                // Modern source paths never read deprecated legacy selectors.
                if (type !== undefined && (key === 'scope' || key === 'enable_state')) continue;
                const item = own(value, key);
                if (item !== undefined) result[key] = item;
            }
            if (result.type !== undefined && !['global', 'character', 'preset'].includes(result.type as string)) throw sourceInvalid();
            if (result.name !== undefined && (typeof result.name !== 'string' || result.name.length > 512 || result.name.includes('\0'))) throw sourceInvalid();
            if (result.scope !== undefined && !['all', 'global', 'character'].includes(result.scope as string)) throw sourceInvalid();
            if (result.enable_state !== undefined && !['all', 'enabled', 'disabled'].includes(result.enable_state as string)) throw sourceInvalid();
            return result;
        };
        const arrayValues = (value: unknown, maximum: number): unknown[] => {
            if (!Array.isArray(value) || value.length > maximum || Reflect.ownKeys(value).length !== value.length + 1) throw sourceInvalid();
            return Array.from({ length: value.length }, (_unused, index) => {
                const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
                if (!descriptor?.enumerable || !('value' in descriptor)) throw sourceInvalid();
                return descriptor.value;
            });
        };
        // The wire carries only the source's public projection, never native/opaque fields.
        // Descriptor reads avoid executing getters or toJSON during serialization.
        const publicRegex = (value: unknown): RawScript => {
            if (!plain(value)) throw sourceInvalid();
            const result: RawScript = {};
            for (const key of ['id', 'script_name', 'find_regex', 'replace_string', 'scope']) {
                const item = own(value, key);
                if (item !== undefined) {
                    if (typeof item !== 'string') throw sourceInvalid();
                    result[key] = item;
                }
            }
            if (typeof result.find_regex !== 'string' || typeof result.replace_string !== 'string') throw sourceInvalid();
            for (const key of ['enabled', 'run_on_edit']) {
                const item = own(value, key);
                if (item !== undefined) {
                    if (typeof item !== 'boolean') throw sourceInvalid();
                    result[key] = item;
                }
            }
            for (const [key, keys] of [['source', ['user_input', 'ai_output', 'slash_command', 'world_info', 'reasoning']], ['destination', ['display', 'prompt']]] as const) {
                const input = own(value, key);
                if (!plain(input)) throw sourceInvalid();
                const output: RawScript = {};
                for (const field of keys) {
                    const item = own(input, field);
                    if (item !== undefined) {
                        if (typeof item !== 'boolean') throw sourceInvalid();
                        output[field] = item;
                    }
                }
                result[key] = output;
            }
            const trim = own(value, 'trim_strings');
            result.trim_strings = trim == null ? [] : arrayValues(trim, 1_048_576).map(item => {
                if (typeof item !== 'string') throw sourceInvalid();
                return item;
            });
            for (const key of ['min_depth', 'max_depth']) {
                const item = own(value, key);
                if (item !== undefined) {
                    if (item !== null && (typeof item !== 'number' || !Number.isInteger(item) || item < -1 || item > 10000)) throw sourceInvalid();
                    result[key] = item;
                }
            }
            return result;
        };
        const publicRegexes = (value: unknown, option?: RawScript) => {
            const combined = option?.type === undefined && (option?.scope === undefined || option.scope === 'all');
            const result = arrayValues(value, combined ? 1024 : 512).map(publicRegex);
            if (encoder.encode(JSON.stringify(result)).length > (combined ? 2 : 1) * 1_048_576) throw sourceInvalid();
            return result;
        };
        const getTavernRegexes = (option?: unknown) => {
            assertActive();
            const bound = captureOption(option);
            // Source already reads the authorized character/openai/preset snapshots,
            // including its native name lookup and legacy scope/filter semantics.
            // Keeping this call synchronous avoids inventing empty named-target data.
            if (!sourceGetter) return host.unsupported('getTavernRegexes (source snapshot reader is not loaded)');
            return publicRegexes(sourceGetter.read.call(sourceGetter.owner, bound), bound);
        };
        const inspect = async (option?: RawScript) => {
            assertActive();
            // A raw publication consumes the realm: flushing must reject rather than
            // dispatch a second, arbitrary operation after that publication.
            await awaitActive(regexModule.flushRawImports());
            assertActive();
            try {
                const value = await awaitActive(host.request('regex.inspect', { option }));
                if (!plain(value) || Object.keys(value).length !== 2 || typeof value.revision !== 'string' || !value.revision || !Object.hasOwn(value, 'regexes')) throw sourceInvalid();
                return { revision: value.revision, regexes: publicRegexes(value.regexes, option) };
            } catch {
                const error = new Error('Tavern Regex inspection has no authoritative snapshot. Reload before continuing; do not replay it.');
                retire(error);
                throw error;
            }
        };
        const replace = async (option: RawScript | undefined, revision: string, values: unknown) => {
            assertActive();
            const regexes = publicRegexes(values, option);
            if (option?.type === undefined) {
                const globals = regexes.reduce((count, regex) => count + Number(regex.scope === 'global'), 0);
                if (((option?.scope ?? 'all') !== 'character' && globals > 512)
                    || ((option?.scope ?? 'all') !== 'global' && regexes.length - globals > 512)) throw sourceInvalid();
            }
            // publicRegexes has validated each original array member as a source record.
            const originals = values as RawScript[];
            // Source replacement normalizes empty names in the caller's value too.
            for (const [index, regex] of regexes.entries()) {
                if (regex.script_name === '') {
                    const name = `未命名-${regex.id}`;
                    originals[index]!.script_name = name;
                    regex.script_name = name;
                }
            }
            assertActive();
            try {
                const receipt = await awaitActive(host.request('regex.replace', { option, expectedRevision: revision, regexes }));
                if (!plain(receipt) || Object.keys(receipt).length !== 2 || receipt.fresh !== true || receipt.requiresReview !== true) throw sourceInvalid();
            } catch {
                const error = new Error('Tavern Regex replacement has no fresh durable receipt. Reload and review native settings; do not replay it.');
                retire(error);
                throw error;
            }
            retire();
        };
        const mutate = async <T>(option: unknown, operation: (bound: RawScript | undefined, read: { revision: string; regexes: RawScript[] }) => Promise<T>) => {
            assertActive();
            if (mutationPending) throw new Error('A Tavern Regex mutation is already in flight. Do not queue or replay it.');
            const bound = captureOption(option);
            mutationPending = true;
            try { return await operation(bound, await inspect(bound)); }
            finally { mutationPending = false; }
        };
        const replaceTavernRegexes = async (values: unknown, option?: unknown) => mutate(option, async (bound, read) => {
            await replace(bound, read.revision, values);
        });
        const updateTavernRegexesWith = async (updater: unknown, option?: unknown) => {
            if (typeof updater !== 'function') throw new TypeError('Tavern Regex updater must be a function.');
            return mutate(option, async (bound, read) => {
                const result = await awaitActive(updater(read.regexes));
                await replace(bound, read.revision, result);
                // Preserve the exact awaited callback result, not its wire clone.
                return result;
            });
        };
        const fields = ['id', 'scriptName', 'findRegex', 'replaceString', 'placement', 'disabled', 'markdownOnly', 'promptOnly', 'runOnEdit', 'substituteRegex', 'minDepth', 'maxDepth'];
        const project = (script: RawScript) => ({
            ...Object.fromEntries(fields.filter(key => Object.hasOwn(script, key)).map(key => {
                const value = script[key];
                return [key, Array.isArray(value) ? [...value] : value];
            })),
            trimStrings: Array.isArray(script.trimStrings) ? [...script.trimStrings] : [],
        });
        const readScripts = () => Object.freeze(state().scripts.map((script: RawScript) => {
            const value = project(script);
            for (const item of Object.values(value)) if (Array.isArray(item)) Object.freeze(item);
            return Object.freeze(value);
        }));
        Object.defineProperty(host.extensionSettings, 'regex', {
            configurable: true,
            enumerable: false,
            get: readScripts,
            set: () => { throw new TypeError('Regex settings are read-only; use the managed raw regex import.'); },
        });
        const validate = (script: RawScript) => {
            if (typeof script.findRegex !== 'string' || typeof script.replaceString !== 'string' || !Array.isArray(script.placement) || script.placement.some((value: unknown) => typeof value !== 'number' || ![0, 1, 2, 3, 5, 6].includes(value))) throw invalid();
            if (script.trimStrings !== undefined && (!Array.isArray(script.trimStrings) || script.trimStrings.some((value: unknown) => typeof value !== 'string'))) throw invalid();
            for (const key of ['disabled', 'markdownOnly', 'promptOnly', 'runOnEdit']) if (Object.hasOwn(script, key) && typeof script[key] !== 'boolean') throw invalid();
            for (const key of ['minDepth', 'maxDepth']) {
                const depth = script[key];
                if (depth != null && (typeof depth !== 'number' || !Number.isInteger(depth) || depth < -1 || depth > 10000)) throw invalid();
            }
            if (script.substituteRegex !== undefined && (typeof script.substituteRegex !== 'number' || ![0, 1, 2].includes(script.substituteRegex))) throw invalid();
            // This mirrors the native credential-leaf boundary without importing a serialized helper.
            const privateField = /^(?:api[_-]?key|.*[_-]api[_-]?key|authorization|access[_-]?token|refresh[_-]?token|token|.*password|secret|.*[_-]secret|custom_include_headers)$/i;
            const pending: unknown[] = [script];
            while (pending.length) {
                const value = pending.pop();
                if (typeof value === 'number' && !Number.isFinite(value)) throw invalid();
                if (typeof value === 'string' && /^https?:\/\//i.test(value)) {
                    let url: URL | undefined;
                    try { url = new URL(value); } catch { /* Invalid URLs are ordinary source strings. */ }
                    if (url?.username || url?.password) throw invalid();
                }
                if (value && typeof value === 'object') {
                    for (const [key, item] of Object.entries(value)) {
                        if (!Array.isArray(value) && privateField.test(key) && item !== null && item !== '') throw invalid();
                        pending.push(item);
                    }
                }
            }
        };
        // Match the native bounded JSON detacher inside this serialized realm.
        // Never serialize caller objects: getters, toJSON and sparse arrays must
        // fail before import flushing or any managed publication can begin.
        const captureScripts = (input: unknown): RawScript[] => {
            if (!Array.isArray(input) || input.length > 512) throw invalid();
            let bytes = 0, nodes = 0;
            const charge = (size: number) => { if ((bytes += size) > 1_048_576) throw invalid(); };
            const text = (value: string) => {
                if (value.length > 1_048_576) throw invalid();
                charge(encoder.encode(JSON.stringify(value)).length);
            };
            const copy = (value: unknown, depth: number): unknown => {
                if (++nodes > 262_144 || depth > 96) throw invalid();
                if (value === null || typeof value === 'boolean' || typeof value === 'number' && Number.isFinite(value)) {
                    charge(String(value).length);
                    return value;
                }
                if (typeof value === 'string') { text(value); return value; }
                if (Array.isArray(value)) {
                    charge(2 + Math.max(0, value.length - 1));
                    if (Reflect.ownKeys(value).length !== value.length + 1) throw invalid();
                    const result: unknown[] = [];
                    for (let index = 0; index < value.length; index++) {
                        const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
                        if (!descriptor?.enumerable || !('value' in descriptor)) throw invalid();
                        result.push(copy(descriptor.value, depth + 1));
                    }
                    return result;
                }
                if (!plain(value)) throw invalid();
                const keys = Reflect.ownKeys(value);
                charge(2 + Math.max(0, keys.length - 1));
                const result: RawScript = {};
                for (const key of keys) {
                    if (typeof key !== 'string') throw invalid();
                    const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
                    if (!descriptor.enumerable || !('value' in descriptor)) throw invalid();
                    text(key); charge(1);
                    Object.defineProperty(result, key, { value: copy(descriptor.value, depth + 1), enumerable: true, writable: true, configurable: true });
                }
                return result;
            };
            const scripts = copy(input, 0) as RawScript[];
            for (const script of scripts) {
                if (!record(script)) throw invalid();
                for (const key of ['id', 'scriptName']) if (Object.hasOwn(script, key) && typeof script[key] !== 'string') throw invalid();
                validate(script);
            }
            return scripts;
        };
        regexModule.saveScriptsByType = async (scripts: unknown, scriptType: unknown): Promise<void> => {
            if (scriptType !== SCRIPT_TYPES.GLOBAL && scriptType !== SCRIPT_TYPES.SCOPED && scriptType !== SCRIPT_TYPES.PRESET) {
                console.warn('saveScriptsByType: Invalid script type', scriptType);
                return;
            }
            assertActive();
            if (mutationPending) throw new Error('A Tavern Regex mutation is already in flight. Do not queue or replay it.');
            mutationPending = true;
            try {
                const captured = captureScripts(scripts);
                try {
                    await awaitActive(regexModule.flushRawImports());
                    if (scriptType === SCRIPT_TYPES.PRESET) {
                        const manager = host.getPresetManager?.();
                        if (!manager) return host.unsupported('saveScriptsByType (selected preset manager is not bound)');
                        // Keep reads available until the existing manager's active
                        // and named preset write lifecycle has settled.
                        await awaitActive(manager.writePresetExtensionField({ path: 'regex_scripts', value: captured }));
                    } else {
                        const type = scriptType === SCRIPT_TYPES.GLOBAL ? 'global' : 'character';
                        const inspected = await awaitActive(host.request('regex.source.inspect', { type }));
                        if (!plain(inspected) || Reflect.ownKeys(inspected).length !== 1) throw invalid();
                        const revision = own(inspected, 'revision');
                        if (typeof revision !== 'string' || !revision) throw invalid();
                        const receipt = await awaitActive(host.request('regex.source.save', { type, expectedRevision: revision, scripts: captured }));
                        if (!plain(receipt) || Reflect.ownKeys(receipt).length !== 2 || own(receipt, 'fresh') !== true || own(receipt, 'requiresReview') !== true) throw invalid();
                    }
                } catch {
                    const error = new Error('Source regex save has no fresh durable receipt. Reload and review native settings; do not replay it.');
                    retire(error);
                    throw error;
                }
                retire();
            } finally { mutationPending = false; }
        };
        const identity = (value: unknown, maximum = 512): string => {
            if (typeof value !== 'string' || !value || value.length > maximum) throw sourceInvalid();
            return value;
        };
        const revoke = (target: { type: 'character'; avatar: string } | { type: 'preset'; apiId: string; presetName: string }, allowed: string[]) => {
            const index = allowed.indexOf(target.type === 'character' ? target.avatar : target.presetName);
            if (index === -1) return;
            if (mutationPending) throw new Error('A Tavern Regex mutation is already in flight. Do not queue or replay it.');
            const expectedRevision = identity(own(state(), 'revision'));
            // This serialized ES2023 realm has no Promise.withResolvers.
            let resolve!: () => void, reject!: (reason: unknown) => void;
            const promise = new Promise<void>((done, failed) => { resolve = done; reject = failed; });
            // The source API is void. Keep its failure observed even without a flush caller.
            void promise.catch(() => {});
            revocation = { promise, reject };
            mutationPending = true;
            allowed.splice(index, 1);
            void Promise.resolve().then(async () => {
                try {
                    // Only drain imports here: the public barrier also waits on this revocation.
                    await awaitActive(flushImports());
                    assertActive();
                    const receipt = await awaitActive(host.request('regex.source.revoke', { expectedRevision, target }));
                    if (!plain(receipt) || Reflect.ownKeys(receipt).length !== 2 || own(receipt, 'fresh') !== true) throw sourceInvalid();
                    const requiresReview = own(receipt, 'requiresReview');
                    if (typeof requiresReview !== 'boolean') throw sourceInvalid();
                    if (requiresReview) retire();
                    else { revocation = undefined; resolve(); }
                } catch {
                    retire(new Error('Source regex revocation has no fresh durable receipt. Reload and review native settings; do not replay it.'));
                } finally { mutationPending = false; }
            });
        };
        regexModule.disallowScopedScripts = (character: unknown): void => {
            assertActive();
            if (!character) return;
            if (!plain(character)) throw sourceInvalid();
            const avatar = own(character, 'avatar');
            if (!avatar) return;
            const captured = identity(avatar), allowed = state().characterAllowed;
            if (Array.isArray(allowed)) revoke({ type: 'character', avatar: captured }, allowed);
        };
        regexModule.disallowPresetScripts = (apiId: unknown, presetName: unknown): void => {
            assertActive();
            if (!apiId || !presetName) return;
            const capturedApi = identity(apiId, 256), capturedName = identity(presetName), allowed = state().presetAllowed;
            if (record(allowed) && Object.hasOwn(allowed, capturedApi) && Array.isArray(allowed[capturedApi])) {
                revoke({ type: 'preset', apiId: capturedApi, presetName: capturedName }, allowed[capturedApi]);
            }
        };
        const dispatch = () => {
            const current = batch;
            if (!current || current.dispatched || retired) return;
            current.dispatched = true;
            const fail = () => { if (!retired) retire(new Error('Raw regex import receipt is missing, duplicate, unknown, or invalid. Do not replay it.')); };
            try {
                // Deliberately bypass the parent's resource-call flush barrier for this operation.
                const pending: unknown = host.request('regex.import-raw', { expectedRevision: current.expectedRevision, scripts: current.scripts });
                Promise.resolve(pending).then(receipt => {
                    if (retired) return;
                    if (!record(receipt)
                        || Object.keys(receipt).length !== 4 || !['fresh', 'requiresReview', 'revision', 'ids'].every(key => Object.hasOwn(receipt, key))
                        || receipt.fresh !== true || receipt.requiresReview !== true || typeof receipt.revision !== 'string' || !receipt.revision
                        || !Array.isArray(receipt.ids) || receipt.ids.length !== current.scripts.length
                        || Object.keys(receipt.ids).length !== current.scripts.length
                        || receipt.ids.some((id: unknown, index: number) => id !== current.scripts[index].id)) { fail(); return; }
                    retire();
                }).catch(fail);
            } catch { fail(); }
        };
        const importRawTavernRegex = (name: unknown, content: unknown): boolean => {
            assertActive();
            if (batch?.dispatched) throw new Error('A raw regex import is already in flight. Do not replay imports.');
            if (mutationPending) throw new Error('A Tavern Regex mutation is already in flight. Do not queue or replay imports.');
            const value = state();
            if (typeof value.revision !== 'string' || !value.revision) throw new Error('Raw regex imports require an initialized revision snapshot.');
            if (typeof name !== 'string' || typeof content !== 'string') throw invalid();
            if (encoder.encode(content).length > 1_048_576) throw invalid();
            // Parse only a primitive JSON string: never invoke a supplied toJSON, getter, or coercion.
            const script: unknown = JSON.parse(content);
            if (!record(script) || !Object.hasOwn(script, 'findRegex')) return false;
            script.id = host.uuidv4();
            script.scriptName = name;
            validate(script);
            const scripts = [...(batch?.baseScripts ?? value.scripts), ...(batch?.scripts ?? []), script];
            const document = { enabled: value.enabled, scripts, characterAllowed: value.characterAllowed, presetAllowed: value.presetAllowed };
            if (scripts.length > 512 || encoder.encode(JSON.stringify(document)).length > 1_048_576) throw invalid();
            if (!batch) {
                // The serialized runtime targets ES2023, before Promise.withResolvers is available.
                let reject!: (reason: unknown) => void;
                const promise = new Promise<void>((_done, failed) => { reject = failed; });
                // The source returns a boolean, so failures may occur without a caller awaiting flush.
                void promise.catch(() => {});
                batch = { expectedRevision: value.revision, scripts: [], baseScripts: value.scripts, dispatched: false, promise, reject };
                void Promise.resolve().then(dispatch).catch(() => retire(inactive()));
            }
            batch.scripts.push(script);
            value.scripts = [...value.scripts, project(script)];
            return true;
        };
        const flushImports = (): Promise<void> => {
            dispatch();
            return batch?.promise ?? (retired ? Promise.reject(inactive()) : Promise.resolve());
        };
        Object.defineProperty(regexModule, 'flushRawImports', { value: (): Promise<void> => {
            const imports = flushImports();
            // Observe both barriers if retirement rejected an import and a revocation together.
            return revocation ? Promise.all([imports, revocation.promise]).then(() => {}) : imports;
        } });
        const install = (value: unknown) => {
            if (!value || (typeof value !== 'object' && typeof value !== 'function') || Array.isArray(value)) return value;
            const read = Object.getOwnPropertyDescriptor(value, 'getTavernRegexes');
            if (read && 'value' in read && typeof read.value === 'function' && read.value !== getTavernRegexes) sourceGetter = { read: read.value, owner: value };
            for (const [name, method] of Object.entries({ importRawTavernRegex, getTavernRegexes, replaceTavernRegexes, updateTavernRegexesWith })) {
                const descriptor = Object.getOwnPropertyDescriptor(value, name);
                if (descriptor && !descriptor.configurable) {
                    if (!('value' in descriptor) || !descriptor.writable) throw new TypeError(`TavernHelper.${name} cannot be replaced by the managed browser facade.`);
                    Object.defineProperty(value, name, { value: method });
                } else Object.defineProperty(value, name, { configurable: true, enumerable: descriptor?.enumerable ?? true, writable: true, value: method });
            }
            return value;
        };
        const previous = Object.getOwnPropertyDescriptor(_w, 'TavernHelper');
        let helper = install(_w.TavernHelper);
        Object.defineProperty(_w, 'TavernHelper', {
            configurable: true,
            enumerable: previous?.enumerable ?? true,
            get: () => helper,
            set: (value: unknown) => {
                previous?.set?.call(_w, value);
                helper = install(previous?.get ? previous.get.call(_w) : value);
            },
        });
        _w.addEventListener('pagehide', dispose, { once: true });
        _w.addEventListener('freeze', dispose, { once: true });
    }
    return { '/scripts/extensions/regex/engine.js': regexModule };
}
