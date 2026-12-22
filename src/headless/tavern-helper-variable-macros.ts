import _ from 'lodash';
import { stringify } from 'yaml';

import { ApiError } from './contract.js';

type Data = Record<string, unknown>;
type Scope = 'message' | 'chat' | 'character' | 'preset' | 'global';
type VariableReader = (option: { type: Scope; message_id?: number }) => Data;
const SCOPES = new Set(['message', 'chat', 'character', 'preset', 'global']);
const PROBE = /\{\{(?:get|format)_(?:message|chat|character|preset|global)_variable(?:::|_quoted::)/i;
const GET = /\{\{get_(message|chat|character|preset|global)_variable::(.*?)\}\}/gi;
const FORMAT = /^(.*)\{\{format_(message|chat|character|preset|global)_variable::(.*?)\}\}/gim;
const QUOTED = /^(.*)\{\{format_(message|chat|character|preset|global)_variable_quoted::(.*?)\}\}/gim;
const PREFIX = /^(.*)\{\{format_(message|chat|character|preset|global)_variable::(.*?)\}\}/im;
const QUOTED_PREFIX = /^(.*)\{\{format_(message|chat|character|preset|global)_variable_quoted::(.*?)\}\}/im;
const MAX_EXPANSIONS = 4096;
const MAX_EXPANDED_CHARACTERS = 8 * 1024 * 1024;

/** Remove source-internal $ keys without changing the stored variable document. */
function withoutDollar(value: unknown, budget: { nodes: number }, depth = 0): unknown {
    if (++budget.nodes > 65536 || depth > 128) throw new ApiError(413, 'validation', 'Variable macro value exceeds its structural limit.');
    if (!value || typeof value !== 'object') return value;
    const source = value as Data;
    let result = source;
    for (const key of Object.keys(source)) {
        if (key.startsWith('$')) {
            if (result === source) result = Array.isArray(value) ? [...value] as unknown as Data : { ...source };
            delete result[key];
        } else {
            const next = withoutDollar(source[key], budget, depth + 1);
            if (next === source[key]) continue;
            if (result === source) result = Array.isArray(value) ? [...value] as unknown as Data : { ...source };
            result[key] = next;
        }
    }
    return result;
}

/** Source macro_like.ts ordering, used by Tavern Regex formatting, not substitudeMacros. */
export function applyNativeVariableMacros(text: string, context: { message_id?: number }, lastMessageWithVariables: () => number, read?: VariableReader): string {
    if (!PROBE.test(text)) return text;
    const snapshots = new Map<string, Data>();
    const values = new Map<string, unknown>();
    let latest: number | undefined;
    let expansions = 0;
    let expandedCharacters = 0;
    function reserve(length: number): void {
        if (++expansions > MAX_EXPANSIONS || (expandedCharacters += length) > MAX_EXPANDED_CHARACTERS) {
            throw new ApiError(413, 'validation', 'Variable macro expansion exceeds its bounded budget; no output was truncated.');
        }
    }
    function value(type: string, path: string): unknown {
        // Source regexes ignore case, but its scope switch itself does not.
        if (!SCOPES.has(type)) return null;
        let messageId = context.message_id;
        if (type === 'message' && messageId === undefined) {
            latest ??= lastMessageWithVariables();
            messageId = latest;
        }
        const scopeKey = `${type}\0${type === 'message' ? messageId : ''}`;
        path = _.unescape(path);
        const key = `${scopeKey}\0${path}`;
        if (values.has(key)) return values.get(key);
        let snapshot = snapshots.get(scopeKey);
        if (!snapshot) {
            if (!read) throw new ApiError(422, 'unsupported', 'Native variable macro reads require a bound variable owner.');
            snapshot = read({ type: type as Scope, ...(type === 'message' ? { message_id: messageId } : {}) });
            snapshots.set(scopeKey, snapshot);
        }
        const result = withoutDollar(_.get(snapshot, path, null), { nodes: 0 });
        values.set(key, result);
        return result;
    }
    function formatted(prefix: string, type: string, path: string, quoted: boolean): string {
        const pending = [{ type, path, suffix: '' }];
        const regex = quoted ? QUOTED_PREFIX : PREFIX;
        let match: RegExpMatchArray | null;
        while ((match = prefix.match(regex))) {
            if (pending.length >= MAX_EXPANSIONS) throw new ApiError(413, 'validation', 'Variable macro nesting exceeds its bounded budget.');
            pending[pending.length - 1].suffix = prefix.slice(match[0].length);
            pending.push({ type: match[2], path: match[3], suffix: '' });
            prefix = match[1];
        }
        for (let index = pending.length - 1; index >= 0; index--) {
            const item = pending[index];
            prefix += item.suffix;
            const data = value(item.type, item.path);
            const output = typeof data === 'string' ? data : stringify(data, quoted
                ? { blockQuote: 'literal', defaultKeyType: 'PLAIN', defaultStringType: 'QUOTE_DOUBLE' }
                : { blockQuote: 'literal' }).trimEnd();
            let lines = 0;
            for (let offset = 0; offset < output.length; offset++) if (output.charCodeAt(offset) === 10) lines++;
            reserve(prefix.length + output.length + lines * prefix.length);
            prefix += lines ? output.replaceAll('\n', '\n' + ' '.repeat(prefix.length)) : output;
        }
        return prefix;
    }
    let result = text.replace(GET, (_substring, type: string, path: string) => {
        const data = value(type, path);
        const output = typeof data === 'string' ? data : String(JSON.stringify(data));
        reserve(output.length);
        return output;
    });
    result = result.replace(QUOTED, (_substring, prefix: string, type: string, path: string) => formatted(prefix, type, path, true));
    return result.replace(FORMAT, (_substring, prefix: string, type: string, path: string) => formatted(prefix, type, path, false));
}
