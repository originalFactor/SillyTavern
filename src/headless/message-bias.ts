import Handlebars from 'handlebars';
import type { ChatMessage } from './session.js';

/** Source extractMessageBias: malformed Handlebars contributes no message bias. */
export function extractMessageBias(input: string): string {
    if (!input) return '';
    try {
        const handlebars = Handlebars.create(), matches: unknown[] = [];
        handlebars.registerHelper('bias', (text: unknown) => { matches.push(text); return ''; });
        handlebars.compile(input)({});
        if (matches.length) return ` ${matches.join(' ')}`;
    } catch { /* Source bias extraction treats malformed templates as no bias. */ }
    return '';
}

/** Source getBiasStrings; Helper preparation uses the default normal type. */
export function resolveMessageBias(input: string, chat: ChatMessage[], powerUser: { user_prompt_bias?: string }, expand: (text: string) => string, type = 'normal'): { messageBias: string; promptBias: string; isUserPromptBias: boolean } {
    if (type === 'continue' || type === 'impersonate') return { messageBias: '', promptBias: '', isUserPromptBias: false };
    let messageBias = extractMessageBias(input), promptBias = '';
    if (!input) {
        for (let index = chat.length - 1; index >= 0; index--) {
            if (type === 'swipe' && index === chat.length - 1) continue;
            const message = chat[index];
            if (message.is_user || message.is_system || message.extra?.type === 'narrator') {
                if (message.extra?.bias?.trim()?.length > 0) promptBias = message.extra.bias;
                break;
            }
        }
    }
    promptBias = messageBias || promptBias || powerUser.user_prompt_bias || '';
    const isUserPromptBias = promptBias === powerUser.user_prompt_bias;
    // These are two source substitutions even when both select the same text.
    messageBias = expand(messageBias);
    promptBias = expand(promptBias);
    return { messageBias, promptBias, isUserPromptBias };
}
