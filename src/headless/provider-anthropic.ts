import { ApiError } from './contract.js';
import { providerArguments, providerMessageParts, providerText } from './provider-messages.js';
import { ProviderEventStream, providerSchema, wireError, type ProviderPacketSink, type ProviderWireDecoder, type ProviderWireOptions } from './provider-wire.js';

export function buildAnthropicBody(body: Record<string, any>, options: ProviderWireOptions = {}): Record<string, any> {
    const messages: Array<{ role: string; content: Record<string, any>[] }> = [];
    const system: Array<{ type: 'text'; text: string }> = [];
    let leading = true;
    const useTools = Array.isArray(body.tools) && body.tools.length > 0;
    for (const message of body.messages ?? []) {
        if (!message || !['system', 'user', 'assistant', 'tool'].includes(message.role)) throw new ApiError(422, 'validation', 'Invalid Anthropic conversation role.');
        const provided = message.role === 'tool' ? [] : providerMessageParts(message, image => ({ type: 'image', source: { type: 'base64', media_type: image.mimeType, data: image.base64 } }), options.userName, options.charName, options.groupNames);
        // Native system fields are text-only; keep a multimodal system turn together as user input.
        if (leading && message.role === 'system' && options.useSystemPrompt && provided.every(part => part.type === 'text')) { system.push(...provided as Array<{ type: 'text'; text: string }>); continue; }
        leading = false;
        const role = message.role === 'assistant' ? 'assistant' : 'user';
        const content: Record<string, any>[] = [];
        if (message.role === 'tool') content.push(useTools ? { type: 'tool_result', tool_use_id: message.tool_call_id, content: providerText(message.content) } : { type: 'text', text: providerText(message.content) });
        else {
            if (!message.tool_calls?.length || provided.some(part => part.type === 'image')) content.push(...provided.map(part => part.type === 'text' && !part.text ? { type: 'text', text: '\u200b' } : part));
            for (const call of message.tool_calls ?? []) { const input = providerArguments(call.function.arguments); content.push(useTools ? { type: 'tool_use', id: call.id, name: call.function.name, input } : { type: 'text', text: JSON.stringify(input) }); }
        }
        messages.push({ role, content });
    }
    // Source Claude conversion moves assistant images to the next user turn.
    for (let index = 0; index < messages.length; index++) {
        const message = messages[index];
        if (message.role !== 'assistant' || !message.content.some(part => part.type === 'image')) continue;
        let next = index + 1;
        while (next < messages.length && messages[next].role !== 'user') next++;
        if (next === messages.length) { messages.splice(index + 1, 0, { role: 'user', content: [] }); next = index + 1; }
        messages[next].content.push(...message.content.filter(part => part.type === 'image'));
        message.content = message.content.filter(part => part.type !== 'image');
        if (!message.content.length) message.content.push({ type: 'text', text: '\u200b' });
    }
    for (let index = 1; index < messages.length;) {
        if (messages[index - 1].role === messages[index].role) { messages[index - 1].content.push(...messages[index].content); messages.splice(index, 1); }
        else index++;
    }
    if (!messages.length) messages.push({ role: 'user', content: [{ type: 'text', text: "Let's get started." }] });
    if (options.assistantPrefill) messages.push({ role: 'assistant', content: [{ type: 'text', text: options.assistantPrefill.trimEnd() }] });
    const result: Record<string, any> = { model: body.model, messages, max_tokens: body.max_tokens ?? body.max_completion_tokens, stream: body.stream, temperature: body.temperature, top_p: body.top_p, top_k: body.top_k, stop_sequences: body.stop ?? [] };
    if (options.useSystemPrompt) result.system = system;
    let tools = body.tools ?? [];
    const choice = body.tool_choice;
    if (choice?.function?.name && tools.some((tool: any) => tool.function?.name === choice.function.name)) tools = tools.filter((tool: any) => tool.function?.name === choice.function.name);
    if (tools.length) {
        result.tools = tools.map((tool: any) => ({ name: tool.function.name, description: tool.function.description, input_schema: providerSchema(tool.function.parameters ?? { type: 'object', properties: {} }) }));
        result.tool_choice = { type: choice === 'required' || choice === 'any' || choice?.function?.name ? 'any' : typeof choice === 'string' ? choice : 'auto' };
    }
    const fable = /claude-fable/.test(body.model), claude5 = /claude-(opus-5|sonnet-5)/.test(body.model);
    if (options.jsonSchema) {
        if (/claude-fable-5-1/.test(body.model)) result.output_config = { format: { type: 'json_schema', schema: options.jsonSchema.value } };
        else {
            result.tools = [...(result.tools ?? []), { name: options.jsonSchema.name, description: options.jsonSchema.description || 'Well-formed JSON object', input_schema: options.jsonSchema.value }];
            result.tool_choice = { type: 'tool', name: options.jsonSchema.name };
        }
    }
    const webSearchModels = /^claude-(3-5|3-7|opus-4|sonnet-4|haiku-4-5|opus-4-5|opus-4-6|sonnet-4-6|opus-4-7)/.test(body.model) || fable || claude5;
    if (webSearchModels && options.enableWebSearch) result.tools = [{ type: 'web_search_20250305', name: 'web_search' }, ...(result.tools ?? [])];
    if (/^claude-(opus-4-1|sonnet-4-5|haiku-4-5|opus-4-5|opus-4-6|sonnet-4-6)/.test(body.model)) {
        if (result.top_p < 1) delete result.temperature;
        else delete result.top_p;
    }
    const noSampling = /^claude-(opus-4-7|opus-4-8)/.test(body.model) || fable || claude5;
    if (noSampling) { delete result.temperature; delete result.top_p; delete result.top_k; }
    const thinking = /^claude-(3-7|opus-4|sonnet-4|haiku-4-5)/.test(body.model) || fable || claude5;
    const adaptive = noSampling;
    const effort = options.reasoningEffort ?? 'auto';
    let thinkingPrefill = false;
    if (thinking && adaptive && effort !== 'auto') {
        result.thinking = { type: 'adaptive', ...(options.showThoughts ? { display: 'summarized' } : {}) };
        result.output_config = { ...result.output_config, effort: effort === 'min' ? 'low' : effort };
        delete result.top_k;
        thinkingPrefill = true;
    } else if (thinking && (fable || claude5) && effort === 'auto' && options.showThoughts) {
        result.thinking = { type: 'adaptive', display: 'summarized' }; thinkingPrefill = true;
    } else if (thinking && effort !== 'auto') {
        const fractions: Record<string, number> = { min: 0, low: 0.1, medium: 0.25, high: 0.5, max: 0.95 };
        let budget = Math.max(1024, Math.floor(result.max_tokens * (fractions[effort] ?? 0)));
        if (!body.stream) budget = Math.min(budget, 21333);
        if (result.max_tokens <= 1024) result.max_tokens += 1024;
        result.thinking = { type: 'enabled', budget_tokens: budget };
        delete result.temperature; delete result.top_p; delete result.top_k; thinkingPrefill = true;
    }
    if ((thinkingPrefill || /^claude-(opus-4-6|sonnet-4-6|opus-4-7|opus-4-8)/.test(body.model) || fable || claude5) && messages.at(-1)?.role === 'assistant') messages[messages.length - 1].role = 'user';
    if ((/^claude-(opus-4-5|opus-4-6|sonnet-4-6|opus-4-7|opus-4-8)/.test(body.model) || fable || claude5) && options.verbosity && !result.output_config?.effort) result.output_config = { ...result.output_config, effort: options.verbosity };
    return result;
}

type Block = { type: string; stopped: boolean; input?: Record<string, unknown>; json: string; signature: string; toolIndex?: number; schema: boolean };
const object = (value: unknown): value is Record<string, any> => value !== null && typeof value === 'object' && !Array.isArray(value);

export class AnthropicWireDecoder implements ProviderWireDecoder {
    private readonly events: ProviderEventStream;
    private started = false;
    private stopped = false;
    private reason: string | undefined;
    private blocks: Block[] = [];
    private toolCount = 0;
    private schemaCount = 0;
    private pendingSearchId: string | undefined;
    private bytes = 0;
    constructor(private readonly sink: ProviderPacketSink, private readonly options: ProviderWireOptions = {}) { this.events = new ProviderEventStream(packet => this.receive(packet)); }
    private emit(delta: Record<string, any>): void { this.sink({ choices: [{ index: 0, delta }] }); }
    private emitCitations(citations: unknown): void { this.sink({ citations: Array.isArray(citations) ? citations : [citations] }); }
    private usage(value: unknown): void {
        if (value === undefined) return;
        if (!object(value)) wireError('returned malformed Anthropic usage');
        const usage: Record<string, number> = {};
        for (const [key, count] of Object.entries(value)) if (typeof count === 'number' && Number.isFinite(count) && count >= 0) usage[key] = count;
        if (usage.input_tokens !== undefined) usage.prompt_tokens = usage.input_tokens;
        if (usage.output_tokens !== undefined) usage.completion_tokens = usage.output_tokens;
        this.sink({ usage });
    }
    private receive(packet: Record<string, any>): void {
        if (this.stopped) wireError('sent Anthropic data after message_stop');
        if (packet.type === 'error') wireError('returned an Anthropic stream error');
        if (packet.type === 'ping') return;
        if (packet.type === 'message_start') {
            if (this.started || !object(packet.message) || packet.message.type !== 'message' || packet.message.role !== 'assistant' || !Array.isArray(packet.message.content) || packet.message.content.length || packet.message.stop_reason != null) wireError('returned an invalid Anthropic message_start');
            this.started = true; this.usage(packet.message.usage); return;
        }
        if (!this.started) wireError('sent Anthropic output before message_start');
        if (packet.type === 'message_delta') {
            if (!object(packet.delta) || typeof packet.delta.stop_reason !== 'string' || this.reason && this.reason !== packet.delta.stop_reason || this.blocks.at(-1)?.stopped === false) wireError('returned an invalid Anthropic stop reason');
            this.reason = packet.delta.stop_reason; this.usage(packet.usage); return;
        }
        if (packet.type === 'message_stop') {
            if (!this.reason || this.blocks.at(-1)?.stopped === false) wireError('stopped an incomplete Anthropic message');
            const reasons: Record<string, string> = { end_turn: 'stop', stop_sequence: 'stop', max_tokens: 'length', refusal: 'content_filter', tool_use: 'tool_calls' };
            let finish = Object.hasOwn(reasons, this.reason) ? reasons[this.reason] : undefined;
            if (!finish) wireError('returned an unrecognized Anthropic stop reason');
            if (this.schemaCount) {
                if (this.schemaCount !== 1 || this.toolCount || this.reason !== 'tool_use') wireError('returned an incomplete Anthropic structured reply');
                finish = 'stop';
            }
            if (finish === 'tool_calls' && !this.toolCount) wireError('returned an empty Anthropic tool completion');
            if (this.pendingSearchId) wireError('returned an incomplete Anthropic hosted search');
            this.stopped = true; this.sink({ choices: [{ index: 0, delta: {}, finish_reason: finish }] }); return;
        }
        if (this.reason || !Number.isInteger(packet.index) || packet.index < 0 || packet.index >= 4096) wireError('returned an invalid Anthropic block index or late block');
        const index: number = packet.index;
        if (packet.type === 'content_block_start') {
            if (index !== this.blocks.length || this.blocks.at(-1)?.stopped === false || !object(packet.content_block)) wireError('returned a duplicate, sparse or overlapping Anthropic block');
            const value = packet.content_block;
            const block: Block = { type: value.type, stopped: false, json: '', signature: '', schema: false };
            if (value.type === 'text' || value.type === 'thinking') {
                if (value.type === 'text' && value.citations !== undefined) {
                    if (!this.options.enableWebSearch || !Array.isArray(value.citations)) wireError('returned malformed Anthropic citations');
                    if (value.citations.length) this.emitCitations(value.citations);
                }
                const text = value.type === 'text' ? value.text : value.thinking;
                if (typeof text !== 'string') wireError('returned an invalid Anthropic text block');
                if (text) this.emit(value.type === 'text' ? { content: text } : { reasoning_content: text });
                if (value.signature !== undefined) { if (typeof value.signature !== 'string' || !value.signature || Buffer.byteLength(value.signature) > 65_536) wireError('returned an invalid Anthropic signature'); block.signature = value.signature; }
            } else if (value.type === 'tool_use') {
                if (typeof value.id !== 'string' || !value.id || typeof value.name !== 'string' || !value.name || !object(value.input)) wireError('returned an invalid Anthropic tool block');
                block.input = value.input;
                block.schema = this.options.schemaViaTool !== false && value.name === this.options.jsonSchema?.name;
                if (block.schema) this.schemaCount++;
                else { if (this.toolCount >= 128) wireError('returned too many Anthropic tools'); block.toolIndex = this.toolCount++; this.emit({ tool_calls: [{ index: block.toolIndex, id: value.id, type: 'function', function: { name: value.name } }] }); }
            } else if (value.type === 'server_tool_use') {
                if (!this.options.enableWebSearch || value.name !== 'web_search' || typeof value.id !== 'string' || !value.id || !object(value.input) || (Object.keys(value.input).length > 0 && (typeof value.input.query !== 'string' || !value.input.query))) wireError('returned an invalid Anthropic hosted search request');
                if (this.pendingSearchId) wireError('returned an overlapping Anthropic hosted search');
                block.input = value.input;
                this.pendingSearchId = value.id;
            } else if (value.type === 'web_search_tool_result') {
                const content = value.content;
                const valid = Array.isArray(content) ? content.every((item: unknown) => object(item) && item.type === 'web_search_result' && typeof item.title === 'string' && typeof item.url === 'string' && typeof item.encrypted_content === 'string' && (item.page_age === undefined || typeof item.page_age === 'string'))
                    : object(content) && content.type === 'web_search_tool_result_error' && typeof content.error_code === 'string' && content.error_code.length > 0;
                if (!this.options.enableWebSearch || !this.pendingSearchId || value.tool_use_id !== this.pendingSearchId || !valid) wireError('returned an invalid Anthropic hosted search result');
                this.pendingSearchId = undefined;
            } else wireError('returned an unsupported Anthropic output block');
            this.blocks.push(block); return;
        }
        const block = this.blocks[index];
        if (!block || block.stopped) wireError('returned a delta for a missing or closed Anthropic block');
        if (packet.type === 'content_block_delta') {
            const delta = packet.delta;
            if (!object(delta)) wireError('returned an invalid Anthropic block delta');
            if (delta.type === 'text_delta' && block.type === 'text' && typeof delta.text === 'string') this.emit({ content: delta.text });
            else if (delta.type === 'citations_delta' && block.type === 'text' && this.options.enableWebSearch && object(delta.citation) && delta.citation.type === 'web_search_result_location') this.emitCitations(delta.citation);
            else if (delta.type === 'thinking_delta' && block.type === 'thinking' && typeof delta.thinking === 'string') this.emit({ reasoning_content: delta.thinking });
            else if (delta.type === 'signature_delta' && block.type === 'thinking' && typeof delta.signature === 'string') { block.signature += delta.signature; if (Buffer.byteLength(block.signature) > 65_536) wireError('reasoning signature exceeded its size limit'); }
            else if (delta.type === 'input_json_delta' && (block.type === 'tool_use' || block.type === 'server_tool_use') && typeof delta.partial_json === 'string') { block.json += delta.partial_json; this.bytes += Buffer.byteLength(delta.partial_json); if (this.bytes > 1_048_576) wireError('tool arguments exceeded their size limit'); }
            else wireError('returned a mismatched Anthropic block delta');
            return;
        }
        if (packet.type === 'content_block_stop') {
            block.stopped = true;
            if (block.type === 'thinking' && block.signature) this.emit({ reasoning_signature: block.signature });
            if (block.type === 'tool_use') {
                let input: unknown = block.input;
                if (block.json) { if (Object.keys(block.input ?? {}).length) wireError('returned conflicting Anthropic tool input'); try { input = JSON.parse(block.json); } catch { wireError('returned malformed Anthropic tool JSON'); } }
                if (!object(input)) wireError('returned non-object Anthropic tool arguments');
                const args = JSON.stringify(input);
                if (Buffer.byteLength(args) > 1_048_576) wireError('tool arguments exceeded their size limit');
                this.emit(block.schema ? { content: args } : { tool_calls: [{ index: block.toolIndex, function: { arguments: args } }] });
            }
            if (block.type === 'server_tool_use') {
                let input: unknown = block.input;
                if (block.json) { if (Object.keys(block.input ?? {}).length) wireError('returned conflicting Anthropic hosted search input'); try { input = JSON.parse(block.json); } catch { wireError('returned malformed Anthropic hosted search JSON'); } }
                if (!object(input) || typeof input.query !== 'string' || !input.query || Object.keys(input).some(key => key !== 'query') || Buffer.byteLength(JSON.stringify(input)) > 1_048_576) wireError('returned malformed Anthropic hosted search query');
            }
            return;
        }
        wireError('returned an unknown Anthropic event');
    }
    push(text: string, flush = false): void { this.events.push(text, flush); if (flush && !this.stopped) wireError('stream ended before Anthropic message_stop'); }
    oneShot(value: unknown): void {
        if (!object(value) || value.type !== 'message' || value.role !== 'assistant' || !Array.isArray(value.content)) wireError('returned an invalid Anthropic message');
        this.receive({ type: 'message_start', message: { ...value, content: [], stop_reason: null } });
        value.content.forEach((content_block: unknown, index: number) => { this.receive({ type: 'content_block_start', index, content_block }); this.receive({ type: 'content_block_stop', index }); });
        this.receive({ type: 'message_delta', delta: { stop_reason: value.stop_reason }, usage: value.usage });
        this.receive({ type: 'message_stop' });
    }
}
