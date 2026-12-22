import crypto from 'node:crypto';
import { getConfigValue } from '../util.js';

// Source-derived from SillyTavern src/prompt-converters.js: postProcessPrompt,
// getPromptNames and mergeMessages. Mutates only the provider's private clone.
type PromptNames = { charName: string; userName: string; groupNames: string[] };
type MergeOptions = { strict?: boolean; placeholders?: boolean; single?: boolean; tools?: boolean };
const placeholder = () => getConfigValue('promptPlaceholder', "Let's get started.");

export function postProcessPrompt(messages: Record<string, any>[], type: unknown, request: Record<string, any>): Record<string, any>[] {
    let options: MergeOptions;
    switch (type) {
        case 'merge':
        case 'claude': options = {}; break;
        case 'merge_tools': options = { tools: true }; break;
        case 'semi': options = { strict: true }; break;
        case 'semi_tools': options = { strict: true, tools: true }; break;
        case 'strict': options = { strict: true, placeholders: true }; break;
        case 'strict_tools': options = { strict: true, placeholders: true, tools: true }; break;
        case 'single': options = { strict: true, single: true }; break;
        default: return messages;
    }
    return mergeMessages(messages, {
        charName: String(request.char_name || ''),
        userName: String(request.user_name || ''),
        groupNames: Array.isArray(request.group_names) ? request.group_names.map(String) : [],
    }, options);
}

function mergeMessages(messages: Record<string, any>[], names: PromptNames, { strict = false, placeholders = false, single = false, tools = false }: MergeOptions): Record<string, any>[] {
    const mergedMessages: Record<string, any>[] = [];
    let contentTokens: Map<string, Record<string, any>> | undefined;
    for (const message of messages) {
        if (!message.content) message.content = '';
        if (Array.isArray(message.content)) {
            message.content = message.content.map((content: any) => {
                if (content.type === 'text') return content.text;
                if (['image_url', 'video_url', 'audio_url'].includes(content.type)) {
                    const token = crypto.randomBytes(32).toString('base64');
                    (contentTokens ??= new Map()).set(token, content);
                    return token;
                }
                return '';
            }).join('\n\n');
        }
        if (message.role === 'system' && message.name === 'example_assistant') {
            if (names.charName && !message.content.startsWith(`${names.charName}: `) && !names.groupNames.some(name => message.content.startsWith(`${name}: `))) message.content = `${names.charName}: ${message.content}`;
        }
        if (message.role === 'system' && message.name === 'example_user') {
            if (names.userName && !message.content.startsWith(`${names.userName}: `)) message.content = `${names.userName}: ${message.content}`;
        }
        if (message.name && message.role !== 'system') {
            if (!message.content.startsWith(`${message.name}: `)) message.content = `${message.name}: ${message.content}`;
        }
        if (message.role === 'tool' && !tools) message.role = 'user';
        if (single) {
            if (message.role === 'assistant' && names.charName && !message.content.startsWith(`${names.charName}: `) && !names.groupNames.some(name => message.content.startsWith(`${name}: `))) message.content = `${names.charName}: ${message.content}`;
            if (message.role === 'user' && names.userName && !message.content.startsWith(`${names.userName}: `)) message.content = `${names.userName}: ${message.content}`;
            message.role = 'user';
        }
        delete message.name;
        if (!tools) {
            delete message.tool_calls;
            delete message.tool_call_id;
        }
    }
    for (const message of messages) {
        const previous = mergedMessages.at(-1);
        if (previous && previous.role === message.role && message.content && message.role !== 'tool') previous.content += '\n\n' + message.content;
        else mergedMessages.push(message);
    }
    if (!mergedMessages.length) mergedMessages.push({ role: 'user', content: placeholder() });
    if (contentTokens) {
        for (const message of mergedMessages) {
            let hasToken = false;
            for (const token of contentTokens.keys()) if (message.content.includes(token)) { hasToken = true; break; }
            if (!hasToken) continue;
            const mergedContent: Record<string, any>[] = [];
            for (const content of message.content.split('\n\n')) {
                const retained = contentTokens.get(content);
                if (retained) mergedContent.push(retained);
                else {
                    const previous = mergedContent.at(-1);
                    if (previous?.type === 'text') previous.text += `\n\n${content}`;
                    else mergedContent.push({ type: 'text', text: content });
                }
            }
            message.content = mergedContent;
        }
    }
    if (strict) {
        for (let index = 1; index < mergedMessages.length; index++) if (mergedMessages[index].role === 'system') mergedMessages[index].role = 'user';
        if (placeholders) {
            if (mergedMessages[0].role === 'system' && (mergedMessages.length === 1 || mergedMessages[1].role !== 'user')) mergedMessages.splice(1, 0, { role: 'user', content: placeholder() });
            else if (mergedMessages[0].role !== 'system' && mergedMessages[0].role !== 'user') mergedMessages.unshift({ role: 'user', content: placeholder() });
        }
        return mergeMessages(mergedMessages, names, { placeholders, tools });
    }
    return mergedMessages;
}
