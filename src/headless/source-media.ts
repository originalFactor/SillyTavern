// Source authorities: compat-source/upstream/scripts/openai.js media probes and
// inlineMediaAttachment; compat-source/upstream/script.js legacy media migration.
// Feature/consumption probes, not authorization to fetch or dispatch media.
const visionModels = [
    'chatgpt-4o-latest', 'gpt-4-turbo', 'gpt-4-vision', 'gpt-4.1', 'gpt-4.5-preview', 'gpt-4o', 'gpt-6-astra', 'gpt-5', 'o1', 'o3', 'o4-mini',
    'claude-3', 'claude-fable', 'claude-opus-4', 'claude-opus-5', 'claude-sonnet-4', 'claude-sonnet-5', 'claude-haiku-4',
    'c4ai-aya-vision', 'command-a-vision', 'gemini-2.0', 'gemini-2.5', 'gemini-3', 'gemini-exp-1206', 'learnlm', 'gemini-robotics',
    'gemma-3-27b', 'gemma-3-12b', 'gemma-3-4b', 'gemma-4', 'mistral-small-2503', 'mistral-small-2506', 'mistral-small-latest',
    'mistral-medium-latest', 'mistral-medium-2505', 'mistral-medium-2508', 'pixtral', 'grok-4', 'grok-2-vision',
    'moonshot-v1-8k-vision-preview', 'moonshot-v1-32k-vision-preview', 'moonshot-v1-128k-vision-preview', 'kimi-k2.5', 'kimi-latest',
    'deepseek-v4-flash-vision-exp', 'glm-4.5v', 'glm-4.6v', 'glm-5v-turbo', 'autoglm-phone',
    'Qwen/Qwen3-VL-32B-Instruct', 'Qwen/Qwen3-VL-8B-Instruct', 'Qwen/Qwen3-VL-235B-A22B-Instruct', 'Qwen/Qwen3-VL-30B-A3B-Instruct', 'zai-org/GLM-4.5V',
];

type SourceImageSettings = { media_inlining?: boolean; chat_completion_source?: string; function_calling?: boolean } & Record<`${string}_model`, string>;
export type SourceVisionModel = {
    id: string;
    architecture?: { input_modalities?: string[] };
    capabilities?: { vision?: boolean };
    features?: string[];
    input_modalities?: string[];
    metadata?: { vision?: boolean };
    supports_image_in?: boolean;
    supports_image_input?: boolean;
    properties?: { property_id: string; value: string }[];
};

export function sourceImageInliningSupported(settings: SourceImageSettings, models: readonly SourceVisionModel[], mainApi = 'openai'): boolean {
    if (mainApi !== 'openai' || !settings.media_inlining) return false;
    const source = settings.chat_completion_source;
    switch (source) {
        case 'openai':
        case 'azure_openai': {
            const model = source === 'azure_openai' ? settings.azure_openai_model : settings.openai_model;
            // Preserve the authority's some(), including its preview/mini behavior.
            return visionModels.some(candidate => model.includes(candidate) && ['gpt-4-turbo-preview', 'o1-mini', 'o3-mini'].some(value => !model.includes(value)));
        }
        case 'makersuite': return visionModels.some(model => settings.google_model.includes(model));
        case 'vertexai': return visionModels.some(model => settings.vertexai_model.includes(model));
        case 'claude': return visionModels.some(model => settings.claude_model.includes(model));
        case 'cohere': return visionModels.some(model => settings.cohere_model.includes(model));
        case 'xai': return visionModels.some(model => settings.xai_model.includes(model));
        case 'zai': return visionModels.some(model => settings.zai_model.includes(model));
        case 'siliconflow': return visionModels.some(model => settings.siliconflow_model.includes(model));
        case 'deepseek': return visionModels.some(model => settings.deepseek_model.includes(model));
        case 'custom':
        case 'cometapi': return true;
        case 'openrouter': return !!models.find(model => model.id === settings.openrouter_model)?.architecture?.input_modalities?.includes('image');
        case 'mistralai': return !!models.find(model => model.id === settings.mistralai_model)?.capabilities?.vision;
        case 'aimlapi': return !!models.find(model => model.id === settings.aimlapi_model)?.features?.includes('openai/chat-completion.vision');
        case 'chutes': return !!models.find(model => model.id === settings.chutes_model)?.input_modalities?.includes('image');
        case 'electronhub': return !!models.find(model => model.id === settings.electronhub_model)?.metadata?.vision;
        case 'pollinations': return !!models.find(model => model.id === settings.pollinations_model)?.input_modalities?.includes('image');
        case 'moonshot': return !!models.find(model => model.id === settings.moonshot_model)?.supports_image_in;
        case 'nanogpt': return !!models.find(model => model.id === settings.nanogpt_model)?.capabilities?.vision;
        case 'workers_ai': {
            const model = models.find(model => model.id === settings.workers_ai_model);
            return !!model && Array.isArray(model.properties) && model.properties.some(property => property.property_id === 'vision' && property.value === 'true');
        }
        case 'fireworks': return !!models.find(model => model.id === settings.fireworks_model)?.supports_image_input;
        default: return false;
    }
}

export function sourceVideoInliningSupported(settings: SourceImageSettings, models: readonly SourceVisionModel[], mainApi = 'openai'): boolean {
    if (mainApi !== 'openai' || !settings.media_inlining) return false;
    const supported = ['gemini-2.0', 'gemini-2.5', 'gemini-exp-1206', 'gemini-3', 'gemma-4', 'glm-4.5v', 'glm-4.6v', 'glm-5v-turbo'];
    switch (settings.chat_completion_source) {
        case 'makersuite': return supported.some(model => settings.google_model.includes(model));
        case 'vertexai': return supported.some(model => settings.vertexai_model.includes(model));
        case 'zai': return supported.some(model => settings.zai_model.includes(model));
        case 'openrouter': return !!models.find(model => model.id === settings.openrouter_model)?.architecture?.input_modalities?.includes('video');
        default: return false;
    }
}

export function sourceAudioInliningSupported(settings: SourceImageSettings, models: readonly SourceVisionModel[], mainApi = 'openai'): boolean {
    if (mainApi !== 'openai' || !settings.media_inlining) return false;
    const supported = ['gemini-2.0', 'gemini-2.5', 'gemini-3', 'gemini-exp-1206', 'gpt-4o-audio', 'gpt-4o-realtime', 'gpt-4o-mini-audio', 'gpt-4o-mini-realtime', 'gpt-audio', 'gpt-realtime'];
    switch (settings.chat_completion_source) {
        case 'openai': return supported.some(model => settings.openai_model.includes(model));
        case 'makersuite': return supported.some(model => settings.google_model.includes(model));
        case 'vertexai': return supported.some(model => settings.vertexai_model.includes(model));
        case 'openrouter': return !!models.find(model => model.id === settings.openrouter_model)?.architecture?.input_modalities?.includes('audio');
        case 'custom': return true;
        default: return false;
    }
}

/** Source load-time migration projected onto a copy, never a persisted message. */
export function migrateSourceMessageMedia(extra: Record<string, any>): Record<string, any> {
    if (!Array.isArray(extra.image_swipes) && !Object.hasOwn(extra, 'image') && !Object.hasOwn(extra, 'video')) return extra;
    let media = Array.isArray(extra.media) ? extra.media.slice() : [], display = extra.media_display, index = extra.media_index;
    if (Array.isArray(extra.image_swipes)) for (const swipe of extra.image_swipes) {
        if (swipe && typeof swipe === 'string') { display = 'gallery'; media.push({ type: 'image', url: swipe }); }
    }
    if (Object.hasOwn(extra, 'image')) {
        if (extra.image && typeof extra.image === 'string') media.push({ type: 'image', url: extra.image });
        if (display === 'gallery') {
            const selected = media.findIndex((entry: any) => entry.url === extra.image);
            if (selected > -1) index = selected;
        }
        media = media.filter((entry: any, position: number, entries: any[]) => position === entries.findIndex(candidate => candidate.url === entry.url));
    }
    if (extra.video && typeof extra.video === 'string') media.push({ type: 'video', url: extra.video });
    return { ...extra, media, media_display: display, media_index: index };
}

type SourceMediaRow = { mes?: unknown; is_system?: boolean; extra?: Record<string, any> };

/** Checks the source's selected attachments without mutating persisted rows. */
export function sourceHistoryHasConsumedMedia(chat: readonly SourceMediaRow[], settings: SourceImageSettings, powerUserDisplay: unknown, models: readonly SourceVisionModel[] = [], mainApi = 'openai', types: readonly string[] = ['image', 'video', 'audio']): boolean {
    if (mainApi !== 'openai' || !settings.media_inlining) return false;
    const image = types.includes('image') && sourceImageInliningSupported(settings, models, mainApi);
    const video = types.includes('video') && sourceVideoInliningSupported(settings, models, mainApi);
    const audio = types.includes('audio') && sourceAudioInliningSupported(settings, models, mainApi);
    if (!image && !video && !audio) return false;
    const consumes = (media: any) => !!media?.url && ((!media.type || media.type === 'image') && image || media.type === 'video' && video || media.type === 'audio' && audio);
    for (const row of chat) {
        if (typeof row.mes !== 'string' || row.is_system && !(settings.function_calling === true && Array.isArray(row.extra?.tool_invocations))) continue;
        const extra = row.extra;
        if (!extra) continue;
        let { media, media_display: display, media_index: index } = migrateSourceMessageMedia(extra);
        if (!Array.isArray(media) || !media.length) continue;
        display = display || powerUserDisplay || 'list';
        if (display !== 'list' && display !== 'gallery') display = 'list';
        if (display === 'list') {
            if (media.some(consumes)) return true;
        } else {
            if (isNaN(index) || index < 0 || index >= media.length) index = 0;
            if (consumes(media[index])) return true;
        }
    }
    return false;
}
