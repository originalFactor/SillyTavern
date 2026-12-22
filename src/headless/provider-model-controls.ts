/** Source frontend controls are converted before Helper custom model overrides. */
export function applyProviderModelControls(request: Record<string, any>, settings: Record<string, any>): void {
    const source = request.chat_completion_source, model = request.model;
    const nativeThinking = ['claude', 'makersuite', 'vertexai'].includes(source);
    const effort = settings.reasoning_effort;
    if (typeof effort === 'string' && effort && (nativeThinking || effort !== 'auto')) {
        const isKobold = source === 'custom' && /^koboldcpp\/(.+)$/.test(model);
        const isGptSource = source === 'openai' || source === 'azure_openai';
        let resolved = effort;
        if (!nativeThinking) {
            if (source === 'deepseek') resolved = effort === 'min' || effort === 'low' ? 'low' : effort === 'max' ? 'max' : 'high';
            else if (effort === 'min') resolved = isKobold ? 'minimal'
                : source === 'openrouter' && !settings.show_thoughts || isGptSource && /^gpt-5\.(4|5|6)/.test(model) ? 'none'
                    : isGptSource && /^gpt-5/.test(model) ? 'min' : 'low';
            else if (effort === 'max') resolved = isKobold || isGptSource && /^gpt-5\.6/.test(model) ? 'xhigh'
                : isGptSource && /^gpt-6-astra/.test(model) ? 'max' : 'high';
        }
        request.reasoning_effort = resolved;
    }
    if (typeof settings.verbosity === 'string' && settings.verbosity && settings.verbosity !== 'auto') request.verbosity = settings.verbosity;
    request.include_reasoning = Boolean(settings.show_thoughts);
}
