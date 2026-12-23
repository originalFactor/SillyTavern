export type NativeFunctionTool = {
    name: string;
    displayName?: string;
    description: string;
    parameters: Record<string, unknown>;
    action(args: Record<string, unknown>): unknown;
    formatMessage?(args: Record<string, unknown>): string | null | void | Promise<string | null | void>;
    shouldRegister?(): unknown;
    stealth?: boolean;
};

export type RegisteredFunctionTool = {
    definition: { type: 'function'; function: { name: string; description: string; parameters: Record<string, unknown> } };
    displayName: string;
    stealth: boolean;
    action: NativeFunctionTool['action'];
    formatMessage?: NativeFunctionTool['formatMessage'];
};

/** Serialized into the approved extension realm; no Node or module state. */
export function createNativeFunctionToolRegistry(recurseLimit = 5, getToolSettings?: () => { mainApi: unknown; settings: Record<string, any>; model: string }, isError: (value: unknown) => value is Error = (value): value is Error => value instanceof Error, getRecurseLimit?: () => number) {
    // Source ToolManager.RECURSE_LIMIT is assigned from oai_settings.tool_call_recurse_limit
    // (openai.js:4399,7060). This adapter keeps that write process-local and owner-fenced:
    // it never persists settings and resets when the facade cleans up.
    let recurseLimitOverride: number | undefined;
    const readRecurseLimit = () => {
        if (recurseLimitOverride !== undefined) return recurseLimitOverride;
        const value = getRecurseLimit ? getRecurseLimit() : recurseLimit;
        if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > 50) throw new TypeError('Function tool recursion limit must be an integer within 1..50.');
        return value;
    };
    const writeRecurseLimit = (value: unknown) => {
        if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > 50) throw new TypeError('Function tool recursion limit must be an integer within 1..50.');
        recurseLimitOverride = value;
        return value;
    };
    const resetRecurseLimit = () => { recurseLimitOverride = undefined; };
    readRecurseLimit();
    const MAX_TOOLS = 32;
    const MAX_CATALOG_BYTES = 262_144;
    const TOOL_NAME = /^[A-Za-z0-9_-]{1,64}$/;
    const TOOL_FIELDS = new Set(['name', 'displayName', 'description', 'parameters', 'action', 'formatMessage', 'shouldRegister', 'stealth']);
    const byteLength = (value: string) => new TextEncoder().encode(value).byteLength;
    function cloneJson(value: unknown, requireObject = true): unknown {
        if (value === undefined && !requireObject) return undefined;
        let nodes = 0;
        function clone(current: unknown, depth: number): unknown {
            if (++nodes > 50_000 || depth > 32) throw new TypeError('Function tool parameters exceed their structural bound.');
            if (current === null || typeof current === 'string' || typeof current === 'boolean') return current;
            if (typeof current === 'number' && Number.isFinite(current)) return current;
            if (current && typeof current === 'object') {
                const array = Array.isArray(current);
                const prototype = Object.getPrototypeOf(current);
                if (!array && prototype !== null && Object.getPrototypeOf(prototype) !== null) throw new TypeError('Function tool parameters must be plain JSON.');
                const result: Record<string, unknown> = array ? [] as unknown as Record<string, unknown> : Object.create(null);
                for (const key of Reflect.ownKeys(current)) {
                    if (array && key === 'length') continue;
                    const descriptor = Object.getOwnPropertyDescriptor(current, key);
                    if (typeof key !== 'string' || !descriptor?.enumerable || !('value' in descriptor)) throw new TypeError('Function tool parameters must not contain accessors or non-JSON properties.');
                    if (array && (!/^(0|[1-9][0-9]*)$/.test(key) || Number(key) >= (current as unknown[]).length)) throw new TypeError('Function tool arrays must contain JSON elements only.');
                    result[key] = clone(descriptor.value, depth + 1);
                }
                return result;
            }
            throw new TypeError('Function tool parameters must be plain JSON.');
        }
        const copy = clone(value, 0);
        if (requireObject && (!copy || typeof copy !== 'object' || Array.isArray(copy))) throw new TypeError('Function tool parameters must be a JSON schema object.');
        if (byteLength(JSON.stringify(copy)) > MAX_CATALOG_BYTES) throw new TypeError('Function tool parameters exceed 256 KiB.');
        return copy;
    }

    const registered = new Map<string, NativeFunctionTool>();
    const definition = (tool: NativeFunctionTool) => ({ type: 'function' as const, function: { name: tool.name, description: tool.description, parameters: cloneJson(tool.parameters) as Record<string, unknown> } });
    const sourceDefinition = (input: ReturnType<typeof definition>, assertActive = () => {}) => {
        const result = { ...input };
        Object.defineProperty(result, 'toString', { enumerable: true, configurable: true, writable: true, value(this: typeof result) {
            assertActive();
            const escape = (value: string) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
            return `<div><b>${escape(this.function.name)}</b></div><div><small>${escape(this.function.description)}</small></div><pre class="justifyLeft wordBreakAll"><code class="flex padding5">${escape(JSON.stringify(this.function.parameters, null, 2))}</code></pre><hr>`;
        } });
        return result;
    };
    const output = (value: unknown): string | undefined => {
        const result = typeof value === 'string' ? value : JSON.stringify(value);
        if (result !== undefined && byteLength(result) > 1_000_000) throw new TypeError('Function tool action must return JSON or text within 1000000 bytes.');
        return result;
    };
    async function invoke(name: unknown, parameters: unknown): Promise<string> {
        if (typeof name !== 'string' || !registered.has(name)) throw new Error(`No tool with the name "${String(name)}" has been registered.`);
        const tool = registered.get(name)!;
        const parsed: unknown = typeof parameters === 'string' ? parameters === '' ? {} : JSON.parse(parameters) : parameters;
        const args = cloneJson(parsed) as Record<string, unknown>;
        // Strict Slash/managed executors require text for their pipe or durable receipt.
        // Source ToolManager methods instead preserve JSON.stringify's undefined result.
        const result = output(await tool.action(args));
        if (result === undefined) throw new TypeError('Function tool action must return JSON or text within 1000000 bytes.');
        return result;
    }
    // Keep this list aligned with the source ToolManager capability surface. It
    // describes provider-side function-call support; the Headless feature flag
    // still remains disabled until every managed execution flow is complete.
    const toolSources = [
        'openai', 'custom', 'claude', 'makersuite', 'vertexai', 'azure_openai', 'openrouter', 'deepseek', 'xai',
        'mistralai', 'aimlapi', 'groq', 'cohere', 'ai21', 'pollinations', 'moonshot', 'fireworks', 'cometapi',
        'chutes', 'electronhub', 'zai', 'siliconflow', 'nanogpt', 'workers_ai', 'minimax',
    ];
    const toolModelFields: Record<string, string> = Object.fromEntries(toolSources.map(source => [source, `${source}_model`]));
    const supportedSources = new Set(Object.keys(toolModelFields));
    function catalogSupportsTools(source: string, model: Record<string, any>): boolean {
        switch (source) {
            case 'pollinations': return model.tools === true;
            case 'fireworks': return model.supports_tools === true;
            case 'openrouter': return Array.isArray(model.supported_parameters) && model.supported_parameters.includes('tools');
            case 'mistralai': return model.capabilities?.function_calling === true;
            case 'aimlapi': return Array.isArray(model.features) && model.features.includes('openai/chat-completion.function');
            case 'chutes': return Array.isArray(model.supported_features) && model.supported_features.includes('tools');
            case 'electronhub': return model.metadata?.function_call === true;
            case 'workers_ai': return Array.isArray(model.properties) && model.properties.some((property: any) => property?.property_id === 'function_calling' && property.value === 'true');
            default: return true;
        }
    }
    function isToolCallingSupported(settings: Record<string, any> | null = null, model: string | null = null): boolean {
        if (!getToolSettings) throw Error('Function tool settings are not bound.');
        const current = getToolSettings();
        settings = settings ?? current.settings;
        if (current.mainApi !== 'openai' || !settings.function_calling) return false;
        const source = settings.chat_completion_source ?? 'openai';
        if (!supportedSources.has(source)) return false;
        model = model ?? settings[toolModelFields[source]] ?? (settings === current.settings ? current.model : undefined);
        if (source === 'openrouter' && model === 'OR_Website') model = null;
        if (['openai', 'azure_openai'].includes(source) && /^gpt-6-astra/.test(model ?? '')) return false;
        if (!['', 'merge_tools', 'semi_tools', 'strict_tools'].includes(settings.custom_prompt_post_processing ?? '')) return false;
        if (model !== null && model !== undefined && Array.isArray(current.settings.model_list)) {
            const selected = current.settings.model_list.find((item: any) => item.id === model);
            // An unlisted model has no catalog assertion to contradict the
            // provider capability. A listed model must satisfy its source's
            // explicit tool metadata.
            if (selected && !catalogSupportsTools(source, selected)) return false;
        }
        return true;
    }
    // Array deltas replace rather than merge. Copy their children too: another projection can reuse this chunk.
    function copyDeltaValue(value: any, depth: number): any {
        if (!value || typeof value !== 'object') return value;
        if (depth > 64) throw new TypeError('Tool call delta nesting exceeds 64 levels.');
        if (Array.isArray(value)) return value.map(item => copyDeltaValue(item, depth + 1));
        const copy = {};
        applyToolCallDelta(copy, value, depth);
        return copy;
    }
    function applyToolCallDelta(target: Record<string, any>, delta: Record<string, any>, depth = 0): void {
        if (depth > 64) throw new TypeError('Tool call delta nesting exceeds 64 levels.');
        for (const key in delta) {
            if (!Object.hasOwn(delta, key) || key === '__proto__' || key === 'constructor') continue;
            const value = delta[key], previous = target[key];
            if (value == null) {
                if (!previous) target[key] = value;
            } else if (typeof value === 'string') {
                if (key === 'id' || key === 'name' || key === 'type') {
                    if (!previous) target[key] = value;
                } else target[key] = typeof previous === 'string' ? previous + value : value;
            } else if (typeof value === 'object' && !Array.isArray(value)) {
                if (typeof previous !== 'object' || previous === null || Array.isArray(previous)) target[key] = {};
                applyToolCallDelta(target[key], value, depth + 1);
            } else target[key] = copyDeltaValue(value, depth + 1);
        }
    }
    function parseToolCalls(toolCalls: any[][], parsed: any, toolSignatures: Record<string, unknown> = {}): void {
        if (!isToolCallingSupported()) return;
        const indexOf = (index: unknown): number => {
            if (!Number.isSafeInteger(index) || (index as number) < 0 || (index as number) >= 4096) throw new TypeError('Tool call indices must be integers within 0..4095.');
            return index as number;
        };
        const slot = (choice: number, index: number) => {
            indexOf(choice); indexOf(index);
            if (!Array.isArray(toolCalls[choice])) toolCalls[choice] = [];
            return toolCalls[choice][index] ??= {};
        };
        if (Array.isArray(parsed?.choices)) {
            for (const choice of parsed.choices) {
                if (typeof choice.index !== 'number' || !choice.delta || !Array.isArray(choice.delta.tool_calls)) continue;
                const choiceIndex = indexOf(choice.index);
                if (!Array.isArray(toolCalls[choiceIndex])) toolCalls[choiceIndex] = [];
                const deltas = choice.delta.tool_calls;
                for (const delta of deltas) {
                    const index = delta?.index >= 0 ? delta.index : deltas.indexOf(delta);
                    const target = slot(choiceIndex, indexOf(index));
                    applyToolCallDelta(target, delta);
                    if (Object.hasOwn(toolSignatures, target.id)) target.signature = copyDeltaValue(toolSignatures[target.id], 0);
                }
            }
        }
        if (['message-start', 'tool-call-start', 'tool-call-delta', 'tool-call-end'].includes(parsed?.type) && typeof parsed?.delta?.message === 'object') {
            applyToolCallDelta(slot(0, parsed.index ?? 0), parsed.delta.message);
        }
        if (parsed?.content_block?.type === 'tool_use') applyToolCallDelta(slot(0, parsed.index ?? 0), parsed.content_block);
        if (typeof parsed?.delta === 'object') {
            const target = toolCalls[0]?.[indexOf(parsed.index ?? 0)];
            if (target && parsed.delta?.type === 'input_json_delta') target.__input_json_delta = (target.__input_json_delta || '') + parsed.delta.partial_json;
        }
        if (parsed?.type === 'content_block_stop') {
            const target = toolCalls[0]?.[indexOf(parsed.index ?? 0)];
            if (target?.__input_json_delta) {
                let input;
                try { input = JSON.parse(target.__input_json_delta); } catch { /* Retain malformed fragments. */ }
                if (input !== undefined) {
                    delete target.__input_json_delta;
                    applyToolCallDelta(target, { input });
                }
            }
        }
        if (Array.isArray(parsed?.candidates)) {
            for (let choice = 0; choice < parsed.candidates.length; choice++) {
                const parts = parsed.candidates[choice]?.content?.parts;
                if (!Array.isArray(parts)) continue;
                for (const part of parts) {
                    if (!part.functionCall) continue;
                    const target = slot(choice, Array.isArray(toolCalls[choice]) ? toolCalls[choice].length : 0);
                    if (part.thoughtSignature) target.thoughtSignature = copyDeltaValue(part.thoughtSignature, 0);
                    applyToolCallDelta(target, part.functionCall);
                }
            }
        }
    }
    function getToolCalls(data: any): any[] | undefined {
        const claude = (call: any): any => Array.isArray(call) ? call.filter(Boolean).every(claude) : call?.input && call?.name && call?.id;
        const google = (call: any): any => Array.isArray(call) ? call.filter(Boolean).every(google) : call?.name && call?.args;
        const fromClaude = (call: any) => ({ id: call.id, function: { name: call.name, arguments: call.input } });
        const fromGoogle = (call: any, signature: unknown = null) => ({ id: Math.random().toString(36).substring(2), function: { name: call.name, arguments: call.args }, signature });
        if (Array.isArray(data) && data.length && Array.isArray(data[0])) {
            const calls = data[0];
            if (claude(calls)) return calls.filter(Boolean).map(fromClaude);
            if (google(calls)) return calls.filter(Boolean).map((call: any) => fromGoogle(call, call.thoughtSignature));
            if (typeof calls[0]?.tool_calls === 'object') return Array.isArray(calls[0].tool_calls) ? calls[0].tool_calls : [calls[0].tool_calls];
            return calls;
        }
        if (Array.isArray(data?.responseContent?.parts)) return data.responseContent.parts.filter((part: any) => part.functionCall).map((part: any) => fromGoogle(part.functionCall, part.thoughtSignature));
        if (Array.isArray(data?.choices)) {
            const choice = data.choices.find((choice: any) => choice.index === 0);
            if (Array.isArray(choice?.message?.tool_calls)) return choice.message.tool_calls.map((call: any) => {
                const detail = choice.message.reasoning_details?.find?.((entry: any) => entry.id === call?.id);
                return detail?.type === 'reasoning.encrypted' && detail.data && call ? { ...call, signature: detail.data } : call;
            });
        }
        if (Array.isArray(data?.content)) return data.content.filter((call: any) => call.type === 'tool_use').map(fromClaude);
        if (typeof data?.message?.tool_calls === 'object') return Array.isArray(data.message.tool_calls) ? data.message.tool_calls : [data.message.tool_calls];
    }
    return {
        get RECURSE_LIMIT() { return readRecurseLimit(); },
        setRecurseLimit(value: unknown) { return writeRecurseLimit(value); },
        resetRecurseLimit,
        isToolCallingSupported,
        parseToolCalls,
        async registerFunctionToolsOpenAI(data: { tools?: unknown; tool_choice?: unknown }, lifecycle?: { assertActive(): void }): Promise<void> {
            const catalog = await this.snapshot(lifecycle);
            lifecycle?.assertActive();
            if (catalog.length) {
                data.tools = catalog.map(entry => sourceDefinition(entry.definition));
                data.tool_choice = 'auto';
            }
        },
        canPerformToolCalls(type: string, settings: Record<string, any> | null = null, model: string | null = null): boolean {
            return isToolCallingSupported(settings, model) && !['impersonate', 'quiet', 'continue'].includes(type);
        },
        register(value: unknown, legacyDescription?: unknown, legacyParameters?: unknown, legacyAction?: unknown): void {
            // Source ToolManager also accepts the original four positional arguments.
            if (typeof value !== 'object') value = { name: value, description: legacyDescription, parameters: legacyParameters, action: legacyAction };
            if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('A function tool must be a plain object.');
            const prototype = Object.getPrototypeOf(value);
            if (prototype !== null && Object.getPrototypeOf(prototype) !== null) throw new TypeError('A function tool must be a plain object.');
            const input = value as Record<string, unknown>;
            if (Reflect.ownKeys(input).some(key => typeof key !== 'string' || !TOOL_FIELDS.has(key) || !Object.hasOwn(Object.getOwnPropertyDescriptor(input, key)!, 'value'))) throw new TypeError('A function tool contains an unsupported field or accessor.');
            const { name, displayName, description, action, formatMessage, shouldRegister } = input;
            if (typeof name !== 'string' || !TOOL_NAME.test(name) || (displayName !== undefined && (typeof displayName !== 'string' || displayName.length > 200))
                || typeof description !== 'string' || description.length > 4096 || typeof action !== 'function'
                || (input.stealth !== undefined && typeof input.stealth !== 'boolean')) {
                throw new TypeError('A function tool needs a valid name, display name, description, schema and action.');
            }
            if (!registered.has(name) && registered.size >= MAX_TOOLS) throw new TypeError(`At most ${MAX_TOOLS} function tools can be registered.`);
            const parameters = cloneJson(input.parameters) as Record<string, unknown>;
            registered.set(name, { name, ...(typeof displayName === 'string' ? { displayName } : {}), description, parameters, action: action as NativeFunctionTool['action'],
                ...(typeof formatMessage === 'function' ? { formatMessage: formatMessage as NativeFunctionTool['formatMessage'] } : {}),
                ...(typeof shouldRegister === 'function' ? { shouldRegister: shouldRegister as NativeFunctionTool['shouldRegister'] } : {}), ...(typeof input.stealth === 'boolean' ? { stealth: input.stealth } : {}) });
        },
        unregister(name: unknown): void {
            if (typeof name !== 'string' || !registered.has(name)) return;
            registered.delete(name);
        },
        list() {
            return [...registered.values()].map(definition);
        },
        toolDefinitions(lifecycle: { assertActive(): void; run<T>(operation: () => Promise<T>): Promise<T> }) {
            lifecycle.assertActive();
            return [...registered.values()].map(tool => {
                const call = async <T>(operation: () => T | Promise<T>): Promise<T> => {
                    lifecycle.assertActive();
                    try {
                        return await lifecycle.run(async () => operation());
                    } finally {
                        lifecycle.assertActive();
                    }
                };
                return Object.freeze({
                    get displayName() { lifecycle.assertActive(); return tool.displayName; },
                    get stealth() { lifecycle.assertActive(); return tool.stealth; },
                    toFunctionOpenAI() {
                        lifecycle.assertActive();
                        return sourceDefinition(definition(tool), lifecycle.assertActive);
                    },
                    invoke: (parameters: Record<string, unknown>) => call(() => tool.action(parameters)),
                    formatMessage: (parameters: Record<string, unknown>) => call(() => tool.formatMessage ? tool.formatMessage(parameters) : `Invoking tool: ${tool.displayName || tool.name}`),
                    shouldRegister: () => call(() => tool.shouldRegister ? tool.shouldRegister() : true),
                });
            });
        },
        hasToolCalls(data: any): boolean {
            // Source precedence matters: an empty earlier format masks later ones.
            if (Array.isArray(data) && data.length > 0 && Array.isArray(data[0])) {
                const calls = data[0];
                if (calls.every((call: any) => !call || (call.input && call.name && call.id))
                    || calls.every((call: any) => !call || (call.name && call.args))) return calls.some(Boolean);
                if (typeof calls[0]?.tool_calls === 'object') return !Array.isArray(calls[0].tool_calls) || calls[0].tool_calls.length > 0;
                return calls.length > 0;
            }
            if (Array.isArray(data?.responseContent?.parts)) return data.responseContent.parts.some((part: any) => part.functionCall);
            if (Array.isArray(data?.choices)) {
                const choice = data.choices.find((choice: any) => choice.index === 0);
                if (choice && typeof choice.message === 'object' && Array.isArray(choice.message?.tool_calls)) return choice.message.tool_calls.length > 0;
            }
            if (Array.isArray(data?.content)) return data.content.some((part: any) => part.type === 'tool_use');
            if (typeof data?.message?.tool_calls === 'object') return !Array.isArray(data.message.tool_calls) || data.message.tool_calls.length > 0;
            return false;
        },
        getDisplayName(name: string): string {
            return registered.get(name)?.displayName || name;
        },
        isStealthTool(name: string): boolean {
            return registered.get(name)?.stealth === true;
        },
        async formatToolCallMessage(name: string, parameters: unknown): Promise<string | null | void> {
            const tool = registered.get(name);
            if (!tool) return `Invoked unknown tool: ${name}`;
            try {
                const parsed = typeof parameters === 'string' ? parameters === '' ? {} : JSON.parse(parameters) : parameters;
                const args = cloneJson(parsed, false) as Record<string, unknown>;
                const message = tool.formatMessage ? await tool.formatMessage(args) : `Invoking tool: ${tool.displayName || tool.name}`;
                if (message == null) return message;
                if (typeof message !== 'string' || byteLength(message) > 4096) throw new TypeError('Function tool formatMessage must return text within 4096 bytes.');
                return message;
            } catch {
                return `Invoking tool: ${name}`;
            }
        },
        invoke,
        async invokeFunctionTool(name: string, parameters: unknown): Promise<string | Error | undefined> {
            try {
                if (typeof name !== 'string' || !registered.has(name)) throw new Error(`No tool with the name "${String(name)}" has been registered.`);
                const parsed = typeof parameters === 'string' ? parameters === '' ? {} : JSON.parse(parameters) : parameters;
                const args = cloneJson(parsed, false) as Record<string, unknown>;
                return output(await registered.get(name)!.action(args));
            } catch (error) {
                if (isError(error)) {
                    error.cause = name;
                    return error;
                }
                return new Error('Unknown error occurred while invoking the tool.', { cause: name });
            }
        },
        async invokeFunctionTools(data: unknown, { reasoningText = null }: { reasoningText?: string | null } = {}, lifecycle?: { assertActive(): void; begin?(message: string): (() => void) | Promise<() => void> }) {
            const result: { invocations: { id: unknown; displayName: string; name: string; parameters: string | undefined; result: string | undefined; error: boolean; signature: unknown; reasoning: string | null }[]; errors: Error[]; stealthCalls: string[] } = { invocations: [], errors: [], stealthCalls: [] };
            lifecycle?.assertActive();
            const calls = getToolCalls(data);
            if (!Array.isArray(calls)) return result;
            for (const call of calls) {
                lifecycle?.assertActive();
                if (!call || !call.function || typeof call.function !== 'object') continue;
                const { id, signature } = call, { name, arguments: parameters } = call.function;
                const displayName = this.getDisplayName(name), stealth = this.isStealthTool(name);
                const message = await this.formatToolCallMessage(name, parameters);
                lifecycle?.assertActive();
                const close = message ? await lifecycle?.begin?.(message) : undefined;
                let value: string | Error | undefined;
                try {
                    lifecycle?.assertActive();
                    value = await this.invokeFunctionTool(name, parameters);
                } finally {
                    close?.();
                }
                lifecycle?.assertActive();
                let error = false;
                if (isError(value)) {
                    result.errors.push(value);
                    value = value.toString();
                    error = true;
                }
                if (stealth) result.stealthCalls.push(name);
                else result.invocations.push({ id, displayName, name, parameters: typeof parameters === 'string' ? parameters : JSON.stringify(parameters), result: value, error, signature: signature || null, reasoning: reasoningText || null });
            }
            return result;
        },
        async snapshot(lifecycle?: { assertActive(): void }): Promise<RegisteredFunctionTool[]> {
            lifecycle?.assertActive();
            const result: RegisteredFunctionTool[] = [];
            for (const tool of [...registered.values()]) {
                lifecycle?.assertActive();
                if (tool.shouldRegister) {
                    const enabled = await tool.shouldRegister();
                    lifecycle?.assertActive();
                    if (!enabled) continue;
                }
                result.push({
                    definition: definition(tool),
                    displayName: tool.displayName || tool.name, stealth: tool.stealth === true, action: tool.action, ...(tool.formatMessage ? { formatMessage: tool.formatMessage } : {}),
                });
            }
            if (byteLength(JSON.stringify(result.map(({ definition }) => definition))) > MAX_CATALOG_BYTES) throw new TypeError('The registered function tool catalog exceeds 256 KiB.');
            return result;
        },
    };
}
