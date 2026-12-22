import { ApiError, requireObject } from './contract.js';
import { clientToolRecursionLimit, validateClientTools } from './client-tools.js';
import { providerModel } from './provider-connections.js';
import type { HeadlessSession } from './session.js';

export type SourceFunctionTools = { tools: Record<string, any>[]; metadata: Record<string, { displayName: string; stealth: boolean }> };

/** Source ToolManager gates, restricted to the provider formats implemented here. */
export function canUseSourceFunctionTools(session: HeadlessSession, type: string, depth: number): boolean {
    const settings = session.settings.oai_settings ?? {};
    if (session.settings.main_api !== 'openai' || !settings.function_calling || type === 'impersonate' || type === 'continue' || type === 'quiet' || depth >= clientToolRecursionLimit(session.settings)
        || Number(settings.n ?? 1) > 1 || !['', 'merge_tools', 'semi_tools', 'strict_tools'].includes(String(settings.custom_prompt_post_processing ?? ''))) return false;
    const source = settings.chat_completion_source ?? 'openai';
    if (!['openai', 'custom', 'claude', 'makersuite', 'vertexai', 'azure_openai', 'openrouter', 'deepseek', 'xai'].includes(source)) return false;
    const model = providerModel(settings);
    if (['openai', 'azure_openai'].includes(source) && /^gpt-6-astra/.test(model)) return false;
    const current = Array.isArray(settings.model_list) ? settings.model_list.find((item: any) => item.id === model) : undefined;
    return !(source === 'openrouter' && current && !current.supported_parameters?.includes('tools'));
}

// Source removes automatic definitions after registration but before Helper overrides.
export function omitsRegisteredTools(session: HeadlessSession): boolean {
    const settings = session.settings.oai_settings;
    const source = settings.chat_completion_source ?? 'openai';
    if (source !== 'openai' && source !== 'azure_openai' && source !== 'openrouter') return false;
    const model = providerModel(settings);
    return model.includes('gpt-5-chat-latest') || model.startsWith(source === 'openrouter' ? 'openai/o1' : 'o1');
}

/** The source owner supplies definitions, never actions or execution authorization. */
export function validateSourceFunctionTools(value: unknown): SourceFunctionTools {
    const body = requireObject(value, 'Source function tools');
    if (Object.keys(body).some(key => !['tools', 'metadata'].includes(key))) throw new ApiError(400, 'validation', 'Invalid source function tool snapshot.');
    const tools = validateClientTools(body.tools);
    const metadata = requireObject(body.metadata, 'Source tool metadata');
    const names = new Set(tools.map((tool: any) => tool.function.name));
    if (Object.keys(metadata).length !== names.size || Object.keys(metadata).some(name => !names.has(name))) throw new ApiError(400, 'validation', 'Source metadata must match the exact tool catalog.');
    const result: SourceFunctionTools['metadata'] = Object.create(null);
    for (const [name, value] of Object.entries(metadata)) {
        const item = requireObject(value, 'Source tool presentation');
        if (Object.keys(item).some(key => !['displayName', 'stealth'].includes(key)) || typeof item.displayName !== 'string' || !item.displayName.trim() || item.displayName.length > 200 || typeof item.stealth !== 'boolean') throw new ApiError(400, 'validation', 'Invalid source tool presentation.');
        result[name] = { displayName: item.displayName, stealth: item.stealth };
    }
    return { tools, metadata: result };
}
