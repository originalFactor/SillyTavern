import crypto from 'node:crypto';
import { GEMINI_SAFETY } from '../constants.js';
import { ApiError } from './contract.js';
import { providerArguments, providerGoogleMediaMappers, providerMessageParts, providerText } from './provider-messages.js';
import { ProviderEventStream, providerSchema, wireError, type ProviderPacketSink, type ProviderWireDecoder, type ProviderWireOptions } from './provider-wire.js';
import { GOOGLE_IMAGE_EVENT_LIMIT, googleImageGeneration, googleImagePart } from './provider-google-images.js';

const GOOGLE_NO_SEARCH_MODELS: Record<string, true> = {
    'gemini-2.0-flash-lite': true,
    'gemini-2.0-flash-lite-001': true,
    'gemini-2.0-flash-lite-preview-02-05': true,
    'gemini-robotics-er-1.5-preview': true,
};

function googleThinking(maxTokens: number, effort: string, model: string): number | string | undefined {
    if (/gemini-3[.\d]*-pro/.test(model)) return effort === 'auto' ? undefined : effort === 'high' || effort === 'max' ? 'high' : 'low';
    if (/gemini-3[.\d]*-flash/.test(model)) return effort === 'auto' ? undefined : effort === 'min' ? /gemini-3\.7-flash/.test(model) ? 'low' : 'minimal' : effort === 'max' ? 'high' : effort;
    if (effort === 'auto') return -1;
    const fractions: Record<string, number> = { min: 0, low: 0.1, medium: 0.25, high: 0.5, max: 1 };
    const value = Math.floor(maxTokens * (fractions[effort] ?? 0));
    return /pro/.test(model) ? Math.max(128, Math.min(value, 32768)) : effort === 'min' && /flash-lite/.test(model) ? 0 : Math.max(/flash-lite/.test(model) ? 512 : 0, Math.min(value, 24576));
}
export function buildGoogleBody(body: Record<string, any>, options: ProviderWireOptions = {}): Record<string, any> {
    const imageConfig = googleImageGeneration(body);
    const contents: Array<{ role: string; parts: Record<string, any>[] }> = [];
    const system: Array<{ text: string }> = [];
    const names = new Map<string, string>();
    const source = body.messages ?? [];
    let leading = true;
    const useSystem = options.useSystemPrompt && !imageConfig && !/gemma-3/.test(body.model);
    source.forEach((message: Record<string, any>, index: number) => {
        if (!message || !['system', 'user', 'assistant', 'tool'].includes(message.role)) throw new ApiError(422, 'validation', 'Invalid Google conversation role.');
        const provided = message.role === 'tool' ? [] : providerMessageParts(message, (image, part) => ({ inlineData: { mimeType: image.mimeType, data: image.base64 }, ...(/gemini-3/.test(body.model) && (part.image_url.detail === 'low' || part.image_url.detail === 'high') ? { mediaResolution: { level: `media_resolution_${part.image_url.detail}` } } : {}) }), options.userName, options.charName, options.groupNames, providerGoogleMediaMappers(body.model));
        if (leading && useSystem && message.role === 'system' && index < source.length - 1 && provided.every(part => part.type === 'text')) { system.push(...provided.map(part => ({ text: part.text }))); return; }
        leading = false;
        const role = message.role === 'assistant' && !(/gemini-3\.[67]-flash|gemini-3\.5-flash-lite/.test(body.model) && index === source.length - 1) ? 'model' : 'user';
        const parts: Record<string, any>[] = [];
        if (message.role !== 'tool') {
            const signature = message.reasoning_signature ?? message.signature;
            if (!message.tool_calls?.length || provided.some(part => part.inlineData)) for (const part of provided) {
                const converted = part.type === 'text' ? { text: part.text, ...(signature ? { thoughtSignature: signature } : {}) } : part;
                if (/gemini-3/.test(body.model) && /-image/.test(body.model) && role === 'model' && !converted.thoughtSignature) converted.thoughtSignature = 'skip_thought_signature_validator';
                parts.push(converted);
            }
        }
        if (message.tool_calls?.length) {
            for (const call of message.tool_calls) {
                names.set(call.id, call.function.name);
                const signature = call.thought_signature ?? call.thoughtSignature ?? call.signature;
                parts.push({ functionCall: { name: call.function.name, args: providerArguments(call.function.arguments) }, ...(signature ? { thoughtSignature: signature } : /gemini-3/.test(body.model) ? { thoughtSignature: 'skip_thought_signature_validator' } : {}) });
            }
        } else if (message.role === 'tool') {
            const name = names.get(message.tool_call_id);
            if (!name) throw new ApiError(422, 'validation', 'Stored Google tool result has no preceding invocation. No provider request was sent.');
            parts.push({ functionResponse: { name, response: { name, content: providerText(message.content) } } });
        }
        const previous = contents.at(-1);
        if (previous?.role === role) {
            const textOnly = previous.parts.every(part => typeof part.text === 'string') && parts.every(part => typeof part.text === 'string');
            for (const part of parts) {
                const text = textOnly && typeof part.text === 'string' ? previous.parts.find(item => typeof item.text === 'string') : undefined;
                if (text && !part.thoughtSignature) text.text += '\n\n' + part.text;
                else previous.parts.push(part);
            }
        } else contents.push({ role, parts });
    });
    const generationConfig: Record<string, any> = { candidateCount: 1, maxOutputTokens: body.max_tokens ?? body.max_completion_tokens, temperature: body.temperature, topP: body.top_p, topK: body.top_k || undefined, seed: body.seed };
    Object.assign(generationConfig, imageConfig);
    if (body.stop?.length) generationConfig.stopSequences = body.stop;
    if (options.jsonSchema) { generationConfig.responseMimeType = 'application/json'; generationConfig.responseSchema = providerSchema(options.jsonSchema.value, true); }
    if (/gemini-3\.[67]-flash|gemini-3\.5-flash-lite/.test(body.model)) { delete generationConfig.temperature; delete generationConfig.topP; delete generationConfig.topK; delete generationConfig.candidateCount; }
    if ((/^gemini-2.5-(flash|pro)/.test(body.model) && !/-image(-preview)?$/.test(body.model)) || /^gemini-3[.\d]*-(flash|pro)/.test(body.model)) {
        const budget = googleThinking(generationConfig.maxOutputTokens, options.reasoningEffort ?? 'auto', body.model);
        generationConfig.thinkingConfig = { includeThoughts: options.showThoughts === true, ...(typeof budget === 'number' ? { thinkingBudget: budget } : typeof budget === 'string' ? { thinkingLevel: budget } : {}) };
    }
    const result: Record<string, any> = { contents, generationConfig, safetySettings: GEMINI_SAFETY };
    if (system.length) result.systemInstruction = { parts: system };
    let tools = body.tool_choice === 'none' ? [] : body.tools ?? [];
    if (body.tool_choice?.function?.name && tools.some((tool: any) => tool.function?.name === body.tool_choice.function.name)) tools = tools.filter((tool: any) => tool.function?.name === body.tool_choice.function.name);
    if (!imageConfig && tools.length && !/gemma-3/.test(body.model)) result.tools = [{ function_declarations: tools.map((tool: any) => {
        const definition = tool.function;
        const schema = providerSchema(definition.parameters ?? {}, true);
        return { name: definition.name, description: definition.description, ...(Object.keys(schema).length && (!schema.properties || Object.keys(schema.properties as object).length) ? { parameters: schema } : {}) };
    }) }];
    // Source excludes declarations before applying tool_choice; response schemas do not exclude hosted search.
    if (!imageConfig && options.enableWebSearch && !/gemma-3|learnlm/.test(body.model) && !Object.hasOwn(GOOGLE_NO_SEARCH_MODELS, body.model) && !body.tools?.some((tool: { type: string }) => tool.type === 'function')) result.tools = [{ google_search: {} }];
    return result;
}

const object = (value: unknown): value is Record<string, any> => value !== null && typeof value === 'object' && !Array.isArray(value);
export class GoogleWireDecoder implements ProviderWireDecoder {
    private readonly events: ProviderEventStream;
    private finish: string | undefined;
    private tools = 0;
    private ids = new Set<string>();
    private toolBytes = 0;
    private reasoningSignature: string | undefined;
    private readonly citationKeys = new Set<string>();
    constructor(private readonly sink: ProviderPacketSink, private readonly options: ProviderWireOptions = {}) { this.events = new ProviderEventStream(packet => this.receive(packet), GOOGLE_IMAGE_EVENT_LIMIT); }
    private emit(delta: Record<string, any>, finish_reason?: string): void { this.sink({ choices: [{ index: 0, delta, ...(finish_reason ? { finish_reason } : {}) }] }); }
    private receive(packet: Record<string, any>): void {
        if (packet.error || packet.promptFeedback?.blockReason) wireError('returned a Google error or blocked prompt');
        if (packet.usageMetadata !== undefined) {
            if (!object(packet.usageMetadata)) wireError('returned malformed Google usage');
            const usage: Record<string, number> = {};
            for (const [key, count] of Object.entries(packet.usageMetadata)) if (typeof count === 'number' && Number.isFinite(count) && count >= 0) usage[key] = count;
            if (usage.promptTokenCount !== undefined) usage.prompt_tokens = usage.promptTokenCount;
            if (usage.candidatesTokenCount !== undefined) usage.completion_tokens = usage.candidatesTokenCount;
            if (usage.totalTokenCount !== undefined) usage.total_tokens = usage.totalTokenCount;
            this.sink({ usage });
        }
        if (packet.candidates === undefined || Array.isArray(packet.candidates) && !packet.candidates.length) {
            if (packet.usageMetadata !== undefined) return;
            wireError('returned no Google candidate');
        }
        if (!Array.isArray(packet.candidates)) wireError('returned malformed Google candidates');
        const primary = packet.candidates.filter((candidate: any, index: number) => candidate?.index === 0 || index === 0 && candidate?.index === undefined);
        if (primary.length > 1) wireError('returned duplicate Google primary candidates');
        const candidate = primary[0];
        if (!candidate) return;
        if (!object(candidate) || candidate.content !== undefined && (!object(candidate.content) || !Array.isArray(candidate.content.parts))) wireError('returned malformed Google content');
        const parts = candidate.content?.parts ?? [];
        if (this.options.enableWebSearch && candidate.groundingMetadata !== undefined) {
            const grounding = candidate.groundingMetadata;
            if (!object(grounding) || grounding.groundingChunks !== undefined && !Array.isArray(grounding.groundingChunks) || grounding.groundingSupports !== undefined && !Array.isArray(grounding.groundingSupports)) wireError('returned malformed Google grounding metadata');
            const chunks = grounding.groundingChunks ?? [], supports = grounding.groundingSupports ?? [];
            if (chunks.length > 128 || supports.length > 512) wireError('returned excessive Google grounding metadata');
            const citations: Record<string, unknown>[] = [];
            for (const support of supports) {
                if (!object(support) || !Array.isArray(support.groundingChunkIndices) || support.groundingChunkIndices.length > 128 || support.segment !== undefined && !object(support.segment)) wireError('returned malformed Google grounding support');
                const segment = support.segment;
                const hasStart = segment?.startIndex !== undefined, hasEnd = segment?.endIndex !== undefined;
                if (hasStart !== hasEnd || hasStart && (!Number.isSafeInteger(segment.startIndex) || segment.startIndex < 0 || segment.startIndex > 8_388_608 || !Number.isSafeInteger(segment.endIndex) || segment.endIndex < segment.startIndex || segment.endIndex > 8_388_608) || segment?.text !== undefined && (typeof segment.text !== 'string' || Buffer.byteLength(segment.text) > 8192)) wireError('returned invalid Google grounding offsets or text');
                for (const index of support.groundingChunkIndices) {
                    if (!Number.isSafeInteger(index) || index < 0 || index >= chunks.length) wireError('returned an invalid Google grounding chunk index');
                    const web = chunks[index]?.web;
                    if (!object(web) || typeof web.uri !== 'string' || Buffer.byteLength(web.uri) > 4096 || web.title !== undefined && (typeof web.title !== 'string' || Buffer.byteLength(web.title) > 1024)) wireError('returned malformed Google grounding source');
                    const citation = { type: 'web_search_result_location', url: web.uri, ...(web.title !== undefined ? { title: web.title } : {}), ...(segment?.text !== undefined ? { cited_text: segment.text } : {}), ...(hasStart ? { start_char_index: segment.startIndex, end_char_index: segment.endIndex } : {}) };
                    const key = JSON.stringify(citation);
                    if (!this.citationKeys.has(key)) { this.citationKeys.add(key); citations.push(citation); }
                    if (this.citationKeys.size > 128) wireError('returned excessive Google citations');
                }
            }
            if (citations.length) this.sink({ citations });
        }
        if (this.finish && parts.length) wireError('sent Google output after its finish reason');
        for (const part of parts) {
            if (!object(part)) wireError('returned a malformed Google part');
            const signature = part.thoughtSignature ?? part.thought_signature;
            if (signature !== undefined && (typeof signature !== 'string' || !signature || Buffer.byteLength(signature) > 65_536)) wireError('returned an invalid Google thought signature');
            const image = googleImagePart(part);
            if (image !== undefined) {
                if (image) {
                    this.emit({ images: [{ type: 'image_url', image_url: { url: image } }] });
                    if (signature) this.reasoningSignature = signature;
                }
                continue;
            }
            if (part.functionCall !== undefined) {
                const call = part.functionCall;
                if (!object(call) || typeof call.name !== 'string' || !call.name || !object(call.args) || call.id !== undefined && (typeof call.id !== 'string' || !call.id)) wireError('returned a malformed Google function call');
                const id = call.id ?? crypto.randomUUID(), args = JSON.stringify(call.args);
                this.toolBytes += Buffer.byteLength(id) + Buffer.byteLength(call.name) + Buffer.byteLength(args) + (signature ? Buffer.byteLength(signature) : 0);
                if (this.tools >= 128 || this.toolBytes > 1_048_576 || this.ids.has(id)) wireError('returned duplicate or oversized Google function calls');
                this.ids.add(id);
                this.emit({ tool_calls: [{ index: this.tools++, id, type: 'function', function: { name: call.name, arguments: args }, ...(signature ? { thought_signature: signature } : {}) }] });
            } else if (typeof part.text === 'string') {
                if (part.thought !== undefined && typeof part.thought !== 'boolean') wireError('returned an invalid Google thought flag');
                this.emit(part.thought ? { reasoning_content: part.text } : { content: part.text });
                if (signature) this.reasoningSignature = signature;
            } else if (signature && Object.keys(part).every(key => key === 'thoughtSignature' || key === 'thought_signature')) this.reasoningSignature = signature;
            else wireError('returned unsupported Google non-text output');
        }
        if (candidate.finishReason !== undefined) {
            const reasons: Record<string, string> = { STOP: this.tools ? 'tool_calls' : 'stop', MAX_TOKENS: 'length', SAFETY: 'content_filter', RECITATION: 'content_filter', BLOCKLIST: 'content_filter', PROHIBITED_CONTENT: 'content_filter', SPII: 'content_filter' };
            const reason = candidate.finishReason;
            if (typeof reason !== 'string' || !Object.hasOwn(reasons, reason) || this.finish && this.finish !== reason) wireError('returned an unknown or conflicting Google finish reason');
            if (!this.finish) {
                if (this.reasoningSignature) this.emit({ reasoning_signature: this.reasoningSignature });
                this.emit({}, reasons[reason]); this.finish = reason;
            }
        }
    }
    push(text: string, flush = false): void { this.events.push(text, flush); if (flush && !this.finish) wireError('stream ended without a Google finish reason'); }
    oneShot(value: unknown): void { if (!object(value)) wireError('returned invalid Google JSON'); this.receive(value); if (!this.finish) wireError('returned no Google finish reason'); }
}
