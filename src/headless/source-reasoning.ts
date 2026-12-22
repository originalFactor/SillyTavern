/** Source parseReasoningFromString: first complete literal block, no macros or storage rules. */
export function splitSourceReasoning(text: string, prefix: string, suffix: string, strict: boolean, trim: boolean) {
    const start = text.indexOf(prefix);
    if (start === -1) return { reasoning: '', content: text };
    if (strict && start > 0) {
        const first = text.search(/\S/);
        if (first !== -1 && first < start) return { reasoning: '', content: text };
    }
    const body = start + prefix.length;
    const end = text.indexOf(suffix, body);
    if (end === -1) return { reasoning: '', content: text };
    const reasoning = text.slice(body, end);
    const tail = text.slice(end + suffix.length);
    const content = strict || !start ? tail : text.slice(0, start) + tail;
    return { reasoning: trim ? reasoning.trim() : reasoning, content: trim ? content.trim() : content };
}
