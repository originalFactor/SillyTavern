import { textProviderModel } from './provider-text-settings.js';
import { ApiError } from './contract.js';

const families: Record<number, string> = {
    0: 'none', 1: 'gpt2', 3: 'llama', 4: 'nerdstash', 5: 'nerdstash_v2', 6: 'api',
    7: 'mistral', 8: 'yi', 9: 'api', 10: 'api', 11: 'claude', 12: 'llama3',
    13: 'gemma', 14: 'jamba', 15: 'qwen2', 16: 'command-r', 17: 'nemo', 18: 'deepseek', 19: 'command-a',
};

/** Best-match uses source's offline branch unless a remote tokenizer is explicitly selected. */
export function sourceTextTokenizer(settings: Record<string, any>): string {
    if (!['kobold', 'koboldhorde', 'novel', 'textgenerationwebui'].includes(settings.main_api)) throw new ApiError(422, 'unsupported', 'Unsupported text-completion main_api.');
    const selected = settings.power_user?.tokenizer ?? 99;
    if (selected !== 99) {
        const family = families[selected];
        if (!family) throw new ApiError(422, 'unsupported', 'Unsupported text-completion tokenizer selection.');
        return family;
    }
    if (settings.main_api === 'novel') {
        const model = textProviderModel(settings);
        if (model.includes('clio')) return 'nerdstash';
        if (model.includes('kayra')) return 'nerdstash_v2';
        if (model.includes('erato')) return 'llama3';
        return 'none';
    }
    if (settings.main_api === 'textgenerationwebui') {
        const model = textProviderModel(settings).toLowerCase();
        if (/llama3|llama-3/.test(model)) return 'llama3';
        if (/mistral|mixtral/.test(model)) return 'mistral';
        if (model.includes('gemma')) return 'gemma';
        if (/nemo|pixtral/.test(model)) return 'nemo';
        if (model.includes('deepseek')) return 'deepseek';
        if (model.includes('yi')) return 'yi';
        if (model.includes('jamba')) return 'jamba';
        if (model.includes('command-r')) return 'command-r';
        if (model.includes('command-a')) return 'command-a';
        if (model.includes('qwen2')) return 'qwen2';
    }
    return ['kobold', 'koboldhorde', 'textgenerationwebui'].includes(settings.main_api) ? 'llama' : 'none';
}
