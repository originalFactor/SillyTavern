// Serialized into the opaque settings frame. Authorities: STOriginal/public/
// script.js:cleanUpMessage/baseChatReplace/parseMesExamples,
// scripts/power-user.js and scripts/utils.js.
export function installExtensionCleanup(_w: any, host: any) {
    let snapshot: Record<string, any> | undefined;
    let initialization: Promise<void> | undefined;
    const unavailable = (name: string, api = 'cleanUpMessage') => host.unsupported(`${api} (${name})`);
    const setting = (name: string, api = 'cleanUpMessage') => {
        if (!snapshot) return unavailable('settings snapshot is not loaded', api);
        if (!Object.hasOwn(snapshot, name)) return unavailable(`${name} setting is unavailable`, api);
        return snapshot[name];
    };
    const literal = (text: string, api: string) => {
    // Legacy substitution recognizes angle-bracket aliases too. Do not silently
    // pass these through, even when a caller supplies explicit name overrides.
        if (text.includes('{{') || /<(?:USER|BOT|CHAR|CHARIFNOTGROUP|GROUP)>/i.test(text)) return unavailable('macro evaluation context is not bound', api);
        return text;
    };
    function baseChatReplace(value: any, name1Override: any = null, name2Override: any = null) {
    // Source returns empty strings and non-string card fields unchanged before
    // consulting macro/settings state. The names only affect macro expansion.
        if (typeof value !== 'string' || !value.length) return value;
        value = host.browserMacros ? host.browserMacros.substituteParams(value, { name1Override, name2Override, replaceCharacterCard: false }) : literal(value, 'baseChatReplace');
        if (setting('collapse_newlines', 'baseChatReplace')) value = collapseNewlines(value);
        return value.replace(/\r/g, '');
    }
    function parseMesExamples(examplesStr: any, isInstruct: any) {
        if (!examplesStr || examplesStr.length === 0 || examplesStr === '<START>') return [];
        if (!examplesStr.startsWith('<START>')) examplesStr = '<START>\n' + examplesStr.trim();
        // The source evaluates the separator even for OpenAI/Instruct, where the
        // eventual block heading ignores it. Keep that dependency and its failures.
        const separator = setting('exampleSeparator', 'parseMesExamples');
        const exampleSeparator = separator ? `${host.browserMacros ? host.browserMacros.substituteParams(separator) : literal(separator, 'parseMesExamples')}\n` : '';
        const mainApi = host.reasoning.getMainApi();
        if (mainApi !== snapshot!.mainApi) return unavailable('API settings changed; reload the extension', 'parseMesExamples');
        const blockHeading = mainApi === 'openai' || isInstruct ? '<START>\n' : exampleSeparator;
        return examplesStr.split(/<START>/gi).slice(1).map((block: string) => `${blockHeading}${block.trim()}\n`);
    }
    function collapseNewlines(text: string) { return text.replace(/\n+/g, '\n'); }
    function fixMarkdown(text: string, forDisplay: boolean) {
        const format = /([*_]{1,2})([\s\S]*?)\1/gm;
        const matches: RegExpExecArray[] = [];
        let match: RegExpExecArray | null;
        while ((match = format.exec(text)) !== null) matches.push(match);
        let result = text;
        for (let i = matches.length - 1; i >= 0; i--) {
            const value = matches[i];
            const replacement = value[0].replace(/(\*|_)([\t \u00a0\u1680\u2000-\u200a\u202f\u205f\u3000\ufeff]+)|([\t \u00a0\u1680\u2000-\u200a\u202f\u205f\u3000\ufeff]+)(\*|_)/g, '$1$4');
            result = result.slice(0, value.index) + replacement + result.slice(value.index + value[0].length);
        }
        if (!forDisplay) return result;
        return result.split('\n').map(line => {
            let result = line;
            for (const char of ['*', '"']) {
                let count = 0;
                for (const value of line) if (value === char) count++;
                if (line.includes(char) && count % 2 !== 0) result = line.trimEnd() + char;
            }
            return result;
        }).join('\n');
    }
    function trimToEndSentence(input?: string) {
        if (!input) return '';
        const punctuation = new Set(['.', '!', '?', '*', '"', ')', '}', '`', ']', '$', '。', '！', '？', '”', '）', '】', '’', '」', '_']);
        const characters = Array.from(input);
        let last = -1;
        for (let i = characters.length - 1; i >= 0; i--) {
            const char = characters[i];
            const emoji = /(\p{Emoji_Presentation}|\p{Extended_Pictographic})/gu.test(char);
            if (punctuation.has(char) || emoji) {
                last = !emoji && i > 0 && /[\s\n]/.test(characters[i - 1]) ? i - 1 : i;
                break;
            }
        }
        return last === -1 ? input.trimEnd() : characters.slice(0, last + 1).join('').trimEnd();
    }
    const ephemeralStops: string[] = [];
    let ephemeralBytes = 0;
    function requireBrowserStops(api: string) {
        if (!host.browserMacros) return unavailable('browser generation stopping state is not bound', api);
        // Check the existing fail-closed macro fence without evaluating macros.
        host.browserMacros.getUserPromptBias();
    }
    function addEphemeralStoppingString(value: string) {
        requireBrowserStops('addEphemeralStoppingString');
        if (typeof value !== 'string') throw new TypeError('Ephemeral stopping strings must be strings.');
        if (ephemeralStops.includes(value)) return;
        if (value.length > 65_536) throw new RangeError('Ephemeral stopping strings exceed 128 entries or 64 KiB UTF-8.');
        const bytes = new TextEncoder().encode(value).length;
        if (ephemeralStops.length >= 128 || ephemeralBytes + bytes > 65_536) throw new RangeError('Ephemeral stopping strings exceed 128 entries or 64 KiB UTF-8.');
        ephemeralStops.push(value); ephemeralBytes += bytes;
    }
    function flushEphemeralStoppingStrings() {
        ephemeralStops.length = 0; ephemeralBytes = 0;
    }
    function getEphemeralStoppingStrings() {
        requireBrowserStops('getEphemeralStoppingStrings');
        return ephemeralStops.slice();
    }
    function configuredStoppingStrings() {
        requireBrowserStops('getCustomStoppingStrings');
        const encoded = setting('customStoppingStrings');
        let parsed: unknown;
        try { parsed = encoded ? JSON.parse(encoded) : []; } catch { return []; }
        if (!Array.isArray(parsed)) return [];
        const strings = parsed.filter((value): value is string => typeof value === 'string' && value.length > 0);
        if (!strings.length || !setting('customStoppingStringsMacro')) return strings;
        // A failed macro/CAS binding must stay failed, not become an empty list
        // that appears to have successfully processed generated text.
        return strings.map(value => host.browserMacros.substituteParams(value));
    }
    function getCustomStoppingStrings(limit: any = undefined) {
        const strings = configuredStoppingStrings().concat(ephemeralStops);
        return limit > 0 ? strings.slice(0, limit) : strings;
    }
    function getStoppingStrings(isImpersonate?: boolean, isContinue?: boolean, api = host.reasoning.getMainApi()) {
        if (api === 'openai') return getCustomStoppingStrings();
        if (!['kobold', 'koboldhorde', 'novel', 'textgenerationwebui'].includes(api)) return unavailable('unknown source API', 'getStoppingStrings');
        requireBrowserStops('getStoppingStrings');
        if (host.getTextStoppingStrings) {
            const stops = host.getTextStoppingStrings(isImpersonate, isContinue, api);
            if (!Array.isArray(stops) || stops.some(value => typeof value !== 'string')) throw new TypeError('Text stopping strings must be an array of strings.');
            return [...new Set<string>(stops.concat(ephemeralStops).filter(Boolean))];
        }
        const context = host.getContext?.();
        const layout = snapshot?.context ?? context?.powerUserSettings?.context;
        const instruct = snapshot?.instruct ?? context?.powerUserSettings?.instruct;
        if (!layout || !instruct) return unavailable('text generation context settings are not bound', 'getStoppingStrings');
        const result: string[] = [];
        if (layout.names_as_stop_strings) {
            if (typeof context.name1 !== 'string' || typeof context.name2 !== 'string') return unavailable('text generation names are not bound', 'getStoppingStrings');
            const user = `\n${context.name1}:`, character = `\n${context.name2}:`;
            result.push(isImpersonate ? character : user, user);
            if (isContinue && context.chat?.at(-1)?.is_user) result.push(character);
            if (context.groupId && (context.name2 || isImpersonate)) {
                if (!Array.isArray(context.groups) || !Array.isArray(context.characters)) return unavailable('text group member context is not bound', 'getStoppingStrings');
                const group = context.groups.find((value: { id: string | number }) => value.id === context.groupId);
                for (const avatar of group?.members ?? []) {
                    const member = context.characters.find((value: { avatar: string; name?: string }) => value.avatar === avatar);
                    if (member?.name && member.name !== context.name2) result.push(`\n${member.name}:`);
                }
            }
        }
        if (instruct.enabled) {
            const sequences = [instruct.stop_sequence || ''];
            if (instruct.sequences_as_stop_strings) {
                for (const [key, name] of [['input_sequence', context.name1], ['output_sequence', context.name2], ['first_output_sequence', context.name2], ['last_output_sequence', context.name2], ['system_sequence', 'System'], ['last_system_sequence', 'System']]) {
                    const sequence = instruct[key] ?? '';
                    if (typeof sequence !== 'string') throw new TypeError('Instruct stopping sequences must be strings.');
                    if (/\{\{name\}\}/i.test(sequence) && typeof name !== 'string') return unavailable('instruct stopping names are not bound', 'getStoppingStrings');
                    sequences.push(sequence.replace(/\{\{name\}\}/gi, () => name));
                }
            }
            for (const line of new Set<string>(sequences.join('\n').split('\n'))) {
                if (!line.trim()) continue;
                const value = `${instruct.wrap ? '\n' : ''}${line}`;
                result.push(instruct.macro ? host.browserMacros.substituteParams(value) : value);
            }
        }
        if (layout.use_stop_strings) for (const value of [layout.chat_start, layout.example_separator]) if (value) result.push(`\n${host.browserMacros.substituteParams(value)}`);
        result.push(...getCustomStoppingStrings());
        if (snapshot?.single_line) result.unshift('\n');
        return [...new Set(result.filter(Boolean))];
    }
    function cleanUpMessage({ getMessage, isImpersonate, isContinue, displayIncompleteSentences = false, stoppingStrings = null, includeUserPromptBias = true, trimNames = true, trimWrongNames = true }: any = {}, ..._legacy: any[]) {
        if (arguments.length > 0 && typeof arguments[0] !== 'object') {
            // Preserve legacy positional semantics, including omitted arguments becoming
            // undefined rather than receiving the object signature's defaults.
            [getMessage, isImpersonate, isContinue, displayIncompleteSentences, stoppingStrings, includeUserPromptBias, trimNames, trimWrongNames] = arguments;
        }
        if (!getMessage) return '';
        if (typeof getMessage !== 'string') throw new TypeError('cleanUpMessage requires a string message.');
        const context = host.getContext?.();
        if (!host.browserMacros && (host.hasNativeChat ? host.hasNativeChat() : context?.characterId !== undefined || context?.groupId !== undefined || context?.chat !== undefined)) return unavailable('native character/group/chat cleanup is not bound');
        const mainApi = host.reasoning.getMainApi();
        if (!snapshot) return unavailable('settings snapshot is not loaded');
        if (mainApi !== snapshot.mainApi) return unavailable('API settings changed; reload the extension');
        if (!['openai', 'kobold', 'koboldhorde', 'novel', 'textgenerationwebui'].includes(mainApi)) return unavailable('unknown source API');
        const instruct = mainApi === 'openai' ? undefined : snapshot.instruct ?? context?.powerUserSettings?.instruct;
        if (mainApi !== 'openai' && (!instruct || typeof instruct !== 'object' || Array.isArray(instruct))) return unavailable('text instruct settings are not bound');
        if (mainApi !== 'openai' && host.browserMacros) requireBrowserStops('cleanUpMessage');
        const allowCharacterName = setting('allow_name2_display');
        const needsUserName = (isImpersonate ? trimNames : trimWrongNames) && !setting('allow_name1_display');
        if ((!allowCharacterName || needsUserName) && !host.browserMacros) return unavailable('name stripping requires a native character/user name context');
        const characterName = !allowCharacterName ? context?.name2 : '';
        const userName = needsUserName ? context?.name1 : '';
        if (typeof characterName !== 'string' || typeof userName !== 'string') return unavailable('native character/user names are not bound');
        if (includeUserPromptBias && !isImpersonate && !isContinue) {
            if (host.browserMacros) {
                const bias = host.browserMacros.getUserPromptBias();
                if (bias) getMessage = host.browserMacros.substituteParams(bias) + getMessage;
            } else if (setting('hasUserPromptBias')) return unavailable('prompt bias requires a native macro context');
        }
        if (!stoppingStrings) {
            if (!host.browserMacros) return unavailable('native stopping strings are not bound; pass stoppingStrings explicitly');
            stoppingStrings = getStoppingStrings(isImpersonate, isContinue, mainApi);
        }
        if (!Array.isArray(stoppingStrings) || stoppingStrings.some(value => typeof value !== 'string')) throw new TypeError('cleanUpMessage stoppingStrings must be an array of strings.');
        for (const stop of stoppingStrings) {
            if (!stop.length) continue;
            for (let j = stop.length; j > 0; j--) {
                if (getMessage.slice(-j) === stop.slice(0, j)) { getMessage = getMessage.slice(0, -j); break; }
            }
        }
        getMessage = host.regex.getRegexedString(getMessage, isImpersonate ? host.regex.regex_placement.USER_INPUT : host.regex.regex_placement.AI_OUTPUT);
        if (setting('collapse_newlines')) getMessage = collapseNewlines(getMessage);
        getMessage = getMessage.replace(/[^\S\r\n]+$/gm, '');
        if (trimWrongNames) {
            const wrongName = isImpersonate ? characterName : userName;
            if (wrongName) {
                if (getMessage.indexOf(`${wrongName}:`) === 0) getMessage = '';
                const start = getMessage.indexOf(`\n${wrongName}:`);
                if (start >= 0) getMessage = getMessage.substring(0, start);
            }
        }
        const endOfText = getMessage.indexOf('<|endoftext|>');
        if (endOfText !== -1) getMessage = getMessage.substring(0, endOfText);
        if (instruct?.enabled) {
            for (const sequence of [instruct.stop_sequence, instruct.input_sequence]) {
                if (sequence && (sequence === instruct.stop_sequence || sequence.trim())) {
                    const start = getMessage.indexOf(sequence);
                    if (start !== -1) getMessage = getMessage.substring(0, start);
                }
            }
            if (instruct.sequences_as_stop_strings) {
                const sequences = isImpersonate ? [instruct.input_sequence] : [instruct.output_sequence, instruct.last_output_sequence];
                for (const sequence of sequences) {
                    if (!sequence?.trim()) continue;
                    for (const line of sequence.split('\n')) if (line.trim()) getMessage = getMessage.replaceAll(line, '');
                }
            }
        }
        if (!allowCharacterName) {
            const escapedName = characterName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            getMessage = getMessage.replace(new RegExp(`(^|\n)${escapedName}:\\s*`, 'g'), '$1');
        }
        if (isImpersonate) getMessage = getMessage.trim();
        if (setting('auto_fix_generated_markdown')) getMessage = fixMarkdown(getMessage, false);
        if (trimNames) {
            const name = isImpersonate ? userName : characterName;
            if (name && getMessage.startsWith(`${name}:`)) getMessage = getMessage.replace(`${name}:`, '').trimStart();
        }
        if (isImpersonate) getMessage = getMessage.trim();
        if (!displayIncompleteSentences && setting('trim_sentences')) getMessage = trimToEndSentence(getMessage);
        // No PromptReasoning instance can be created in this settings frame. This is
        // the upstream no-instance branch, not access to a native generation prefix.
        if (setting('trim_spaces')) getMessage = getMessage.trim();
        return getMessage;
    }
    const result = { cleanUpMessage, baseChatReplace, parseMesExamples, collapseNewlines, fixMarkdown, trimToEndSentence, getCustomStoppingStrings, getStoppingStrings, addEphemeralStoppingString, flushEphemeralStoppingStrings, getEphemeralStoppingStrings };
    Object.defineProperty(result, 'initialize', { value: () => initialization ??= (async () => {
        const settings = await host.request('script.cleanupSettings', {});
        snapshot = {
            collapse_newlines: false, trim_sentences: false, auto_fix_generated_markdown: true,
            allow_name1_display: false, allow_name2_display: false, trim_spaces: true,
            hasUserPromptBias: false, customStoppingStrings: '', customStoppingStringsMacro: true,
            ...settings,
        };
    })() });
    return result;
}
