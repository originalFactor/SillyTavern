import { ApiError } from './contract.js';
import { AZURE_OPENAI_KEYS, OPENAI_FIXED_REASONING_EFFORT, OPENAI_REASONING_EFFORT_MAP, OPENAI_REASONING_EFFORT_MODELS } from '../constants.js';
import { postProcessPrompt } from './prompt-postprocessing.js';
import { providerParts, providerText } from './provider-messages.js';
import type { ProviderWireOptions } from './provider-wire.js';

const scalarFields = ['model', 'temperature', 'max_tokens', 'stream', 'presence_penalty', 'frequency_penalty', 'top_p', 'stop', 'seed', 'logprobs', 'top_logprobs', 'tools', 'tool_choice'];
function fields(body: Record<string, any>, keys: string[]): Record<string, any> { return Object.fromEntries(keys.filter(key => body[key] !== undefined).map(key => [key, body[key]])); }
function textMessages(body: Record<string, any>): void { for (const message of body.messages ?? []) { if (Array.isArray(message.content)) message.content = providerText(message.content); else providerText(message.content); } }
function imageMessages(body: Record<string, any>, userOnly = false): void {
    for (const message of body.messages ?? []) {
        const parts = providerParts(message.content);
        const hasImage = parts.some(part => part.type === 'image_url');
        if (hasImage && userOnly && message.role !== 'user') throw new ApiError(422, 'unsupported', 'DeepSeek vision accepts image input only in user messages. No provider request was sent.');
        if (Array.isArray(message.content)) message.content = hasImage ? parts : providerText(parts);
    }
}
function schemaBody(options: ProviderWireOptions): Record<string, unknown> | undefined {
    const schema = options.jsonSchema;
    return schema ? { type: 'json_schema', json_schema: { name: schema.name, strict: schema.strict ?? true, schema: schema.value } } : undefined;
}

export function buildPerplexityBody(body: Record<string, any>, options: ProviderWireOptions = {}, postProcessingType?: unknown): Record<string, any> {
    if (['tools', 'tool_choice', 'functions', 'function_call'].some(field => body[field] !== undefined)) throw new ApiError(422, 'unsupported', 'Perplexity tool input is not supported. No provider request was sent.');
    if (!Array.isArray(body.messages)) throw new ApiError(422, 'validation', 'Perplexity requires a text message array. No provider request was sent.');
    for (const message of body.messages) {
        if (!message || typeof message !== 'object' || Array.isArray(message)) throw new ApiError(422, 'validation', 'Invalid Perplexity message. No provider request was sent.');
        if (message.role === 'tool' || ['tool_calls', 'tool_call_id', 'function_call'].some(field => message[field] !== undefined)) throw new ApiError(422, 'unsupported', 'Perplexity tool history is not supported. No provider request was sent.');
        if (!['system', 'user', 'assistant'].includes(message.role) || message.name !== undefined && typeof message.name !== 'string') throw new ApiError(422, 'validation', 'Invalid Perplexity message role or name. No provider request was sent.');
        const content = message.content;
        if (content !== null && typeof content !== 'string' && !(Array.isArray(content) && content.every(part => part && typeof part === 'object' && !Array.isArray(part) && part.type === 'text' && typeof part.text === 'string' && Object.keys(part).every(key => key === 'type' || key === 'text')))) throw new ApiError(422, 'unsupported', 'Perplexity accepts text input only. No provider request was sent.');
    }
    const names = { user_name: options.userName, char_name: options.charName, group_names: options.groupNames };
    const messages = postProcessPrompt(body.messages, postProcessingType, names);
    const result = fields(body, ['model', 'temperature', 'max_tokens', 'max_completion_tokens', 'stream', 'presence_penalty', 'frequency_penalty', 'top_p', 'top_k', 'seed']);
    result.messages = postProcessPrompt(messages, 'strict', names);
    if (options.reasoningEffort !== undefined) result.reasoning_effort = options.reasoningEffort;
    if (options.jsonSchema) result.response_format = { type: 'json_schema', json_schema: { schema: options.jsonSchema.value } };
    return result;
}

export function buildDeepSeekBody(body: Record<string, any>, options: ProviderWireOptions = {}): Record<string, any> {
    if (typeof body.model === 'string' && body.model.toLowerCase().includes('deepseek-v4-flash-vision-exp')) imageMessages(body, true);
    else textMessages(body);
    const result = fields(body, scalarFields);
    if (result.tools?.some((tool: any) => Array.isArray(tool.function?.parameters?.required) && !tool.function.parameters.required.length)) {
        result.tools = result.tools.map((tool: any) => {
            if (!Array.isArray(tool.function?.parameters?.required) || tool.function.parameters.required.length) return tool;
            const parameters = { ...tool.function.parameters }; delete parameters.required;
            return { ...tool, function: { ...tool.function, parameters } };
        });
    }
    if (options.jsonSchema) {
        result.response_format = { type: 'json_object' };
        body.messages.push({ role: 'user', content: `JSON schema for the response:\n${JSON.stringify(options.jsonSchema.value, null, 4)}` });
    }
    result.messages = postProcessPrompt(body.messages, 'semi_tools', { user_name: options.userName, char_name: options.charName, group_names: options.groupNames });
    if (!result.tools?.length && !result.messages.some((message: any) => message.role === 'tool') && result.messages.at(-1)?.role === 'assistant') result.messages.at(-1).prefix = true;
    for (const message of result.messages) if (Array.isArray(message.tool_calls) && !Object.hasOwn(message, 'reasoning_content')) message.reasoning_content = '';
    result.thinking = { type: options.showThoughts ? 'enabled' : 'disabled' };
    if (options.showThoughts && options.reasoningEffort) result.reasoning_effort = options.reasoningEffort;
    return result;
}
export function buildXaiBody(body: Record<string, any>, options: ProviderWireOptions = {}): Record<string, any> {
    imageMessages(body);
    for (const message of body.messages ?? []) {
        if (!message.name || message.role === 'user') continue;
        const prefixText = (text: string) => {
            const groupPrefix = options.groupNames?.some(name => text.startsWith(`${name}: `));
            let prefix: string | undefined;
            if ((message.role === 'assistant' || message.role === 'system' && message.name === 'example_assistant') && options.charName && !groupPrefix) prefix = options.charName;
            if (message.role === 'system' && message.name === 'example_user') prefix = options.userName;
            return prefix && !text.startsWith(`${prefix}: `) ? `${prefix}: ${text}` : text;
        };
        if (Array.isArray(message.content)) message.content = message.content.map((part: Record<string, any>) => part.type === 'text' ? { type: 'text', text: prefixText(part.text) } : part);
        else if (typeof message.content === 'string') message.content = prefixText(message.content);
        delete message.name;
    }
    const result = fields(body, [...scalarFields, 'max_completion_tokens', 'n']); result.messages = body.messages;
    if (options.reasoningEffort) result.reasoning_effort = options.reasoningEffort === 'high' ? 'high' : 'low';
    const schema = schemaBody(options); if (schema) result.response_format = schema;
    return result;
}
export function buildAzureBody(body: Record<string, any>, options: ProviderWireOptions = {}): Record<string, any> {
    imageMessages(body);
    const result = fields(body, [...AZURE_OPENAI_KEYS, 'top_logprobs']);
    delete result.reasoning_effort;
    if (OPENAI_REASONING_EFFORT_MODELS.includes(body.model)) {
        const effort = OPENAI_FIXED_REASONING_EFFORT[body.model] ?? (OPENAI_REASONING_EFFORT_MAP as Record<string, string>)[options.reasoningEffort ?? ''] ?? options.reasoningEffort;
        if (effort !== undefined) result.reasoning_effort = effort;
    }
    const schema = schemaBody(options); if (schema) result.response_format = schema;
    return result;
}
