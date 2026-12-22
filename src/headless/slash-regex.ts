export interface SlashRegexRequest {
    action: 'replace' | 'test' | 'match';
    text: string;
    pattern: string;
    mode?: 'literal' | 'regex';
    replacement?: string;
}

const maximumLength = 1_048_576;

/** The pinned Slash callbacks use this permissive source regex-string parser. */
function sourceRegex(input: string): RegExp {
    try {
        const match = input.match(/(\/?)(.+)\1([a-z]*)/i);
        if (!match) throw Error('Invalid regular expression.');
        if (match[3] && !/^(?!.*?(.).*?\1)[gmixXsuUAJ]+$/.test(match[3])) return new RegExp(input);
        return new RegExp(match[2], match[3]);
    } catch { throw Error("The value of 'pattern' argument is not a valid regular expression."); }
}

/** Worker-only: untrusted regex CPU and allocation must never run on the server thread. */
export function evaluateSlashRegex(input: SlashRegexRequest): string {
    if (!input || !['replace', 'test', 'match'].includes(input.action)
        || typeof input.text !== 'string' || input.text.length > maximumLength
        || typeof input.pattern !== 'string' || input.pattern.length > maximumLength
        || (input.replacement !== undefined && (typeof input.replacement !== 'string' || input.replacement.length > maximumLength))) {
        throw Error('Slash regex input exceeds its native bounds.');
    }
    if (!input.pattern) throw Error("Argument of 'pattern=' cannot be empty");
    let result: string;
    if (input.action === 'replace') {
        if ((input.mode ?? 'literal') === 'literal') result = input.text.replaceAll(input.pattern, input.replacement ?? '');
        else if (input.mode === 'regex') result = input.text.replace(sourceRegex(input.pattern), input.replacement ?? '');
        else throw Error('Invalid /replace mode.');
    } else {
        const regex = sourceRegex(input.pattern);
        if (input.action === 'test') result = String(regex.test(input.text));
        else if (!regex.global) {
            const match = input.text.match(regex);
            result = match ? JSON.stringify(match) : '';
        } else {
            result = '[';
            let separator = '';
            for (const match of input.text.matchAll(regex)) {
                const encoded = JSON.stringify(match);
                if (result.length + separator.length + encoded.length + 1 > maximumLength) throw Error('Slash regex output exceeds its native bounds.');
                result += separator + encoded;
                separator = ',';
            }
            result += ']';
        }
    }
    if (result.length > maximumLength) throw Error('Slash regex output exceeds its native bounds.');
    return result;
}
