import { ApiError } from './contract.js';
import { GoogleWireDecoder } from './provider-google.js';
import { googleImagePart } from './provider-google-images.js';

/** The source proxy's text boundary is distinct from native wire normalization. */
export function sourceCompletionText(response: Record<string, any>, source: string, decodedText: string): string {
    let text: unknown = decodedText;
    if (source === 'claude') text = response.content?.filter((part: Record<string, any>) => part.type === 'text').map((part: Record<string, any>) => part.text).join('\n\n') ?? '';
    else if (source === 'makersuite' || source === 'vertexai') {
        // The native decoder validates index 0. The source proxy may select a
        // different first entry; validate that entry too before exposing it.
        const candidate = response.candidates?.[0];
        if (candidate?.index !== undefined && candidate.index !== 0) {
            new GoogleWireDecoder(packet => {
                if (packet.choices?.[0]?.delta?.tool_calls) throw new ApiError(502, 'unknown', 'The source Google candidate requested unsupported tools. No request was replayed.');
            }).oneShot({ candidates: [{ ...candidate, index: 0 }] });
        }
        const content = response.candidates?.[0]?.content ?? response.candidates?.[0]?.output;
        if (typeof content === 'string') {
            text = content;
            if (!text) throw new ApiError(502, 'unknown', 'The provider returned no visible source Google output. No request was replayed.');
        }
        else {
            if (!Array.isArray(content?.parts)) throw new ApiError(502, 'unknown', 'The provider returned no source Google content. No request was replayed.');
            const visible = content.parts.filter((part: Record<string, any>) => !part?.thought);
            if (visible.some((part: Record<string, any>) => !part || part.text !== undefined && typeof part.text !== 'string')) throw new ApiError(502, 'unknown', 'The provider returned non-text source Google content. No request was replayed.');
            const hasImages = visible.some((part: Record<string, any>) => typeof googleImagePart(part) === 'string');
            text = visible.map((part: Record<string, any>) => part.text).join('\n\n');
            if (!text && !hasImages) throw new ApiError(502, 'unknown', 'The provider returned no visible source Google output. No request was replayed.');
        }
    }
    if (typeof text !== 'string') throw new ApiError(502, 'unknown', 'The provider returned non-text source output. No request was replayed.');
    return text;
}

/** Mirror the source backend proxy without changing the retained native envelope. */
export function sourceCompletionResponse(response: Record<string, any>, source: string, text: string): Record<string, any> {
    if (source === 'claude') return { choices: [{ message: { content: response.content?.[0]?.text || '' } }], content: response.content };
    if (source === 'makersuite' || source === 'vertexai') return { choices: [{ message: { content: text } }], responseContent: response.candidates?.[0]?.content ?? response.candidates?.[0]?.output };
    return response;
}

type SourceJsonPowerUser = { reasoning?: { auto_parse?: boolean; prefix?: string; suffix?: string }; trim_spaces?: boolean };

/** Remove only the source's first complete, strictly leading literal block. */
function removeSourceJsonReasoning(text: string, powerUser: SourceJsonPowerUser | undefined): string {
    const template = powerUser?.reasoning;
    if (!template?.auto_parse || !template.prefix || !template.suffix) return text;
    const { prefix, suffix } = template;
    const start = text.indexOf(prefix);
    if (start < 0) return text;
    const firstNonWhitespace = text.search(/\S/);
    if (firstNonWhitespace >= 0 && start > firstNonWhitespace) return text;
    const end = text.indexOf(suffix, start + prefix.length);
    if (end < 0) return text;
    const content = text.slice(end + suffix.length);
    return powerUser?.trim_spaces ? content.trim() : content;
}

/** Source schema extraction uses source-visible text and Perplexity's admitted reasoning template. */
export function sourceCompletionJson(response: Record<string, any>, source: string, decodedText: string, returnInvalid: boolean, powerUser?: SourceJsonPowerUser): string {
    if (source === 'claude') return JSON.stringify(response.content?.find((part: Record<string, any>) => part.type === 'tool_use')?.input ?? {});
    const text = sourceCompletionText(response, source, decodedText);
    const candidate = source === 'perplexity' ? removeSourceJsonReasoning(text, powerUser) : text;
    let value: unknown;
    try { value = JSON.parse(candidate); } catch { /* Source invalid-JSON policy; never retry. */ }
    return !value && returnInvalid ? text : JSON.stringify(value ?? {});
}

/** Source extractReasoningFromData over a validated, credential-redacted one-shot envelope. */
export function extractSourceQuietReasoning(response: Record<string, any>, source: string, showThoughts: boolean): string {
    if (!showThoughts) return '';
    let reasoning: unknown = '';
    switch (source) {
        case 'deepseek':
        case 'xai':
            reasoning = response.choices?.[0]?.message?.reasoning_content ?? '';
            break;
        case 'openrouter':
            reasoning = response.choices?.[0]?.message?.reasoning ?? response.choices?.[0]?.message?.reasoning_content ?? '';
            break;
        case 'custom':
            reasoning = response.choices?.[0]?.message?.reasoning_content ?? response.choices?.[0]?.message?.reasoning ?? '';
            break;
        case 'claude':
            reasoning = response.content?.filter((part: Record<string, any>) => part.type === 'thinking').map((part: Record<string, any>) => part.thinking).join('\n\n') ?? '';
            break;
        case 'makersuite':
        case 'vertexai': {
            // The source proxy selects the first array entry, irrespective of index.
            const content = response.candidates?.[0]?.content ?? response.candidates?.[0]?.output;
            reasoning = content?.parts?.filter((part: Record<string, any>) => part.thought).map((part: Record<string, any>) => part.text).join('\n\n') ?? '';
            break;
        }
    }
    if (typeof reasoning !== 'string') throw new ApiError(502, 'unknown', 'The provider did not return text-only source quiet reasoning. No request was replayed.');
    return reasoning;
}
