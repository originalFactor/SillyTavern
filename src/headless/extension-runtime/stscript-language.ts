// Source: SlashCommandParser.registerLanguage. Serialized into each offline
// highlighter realm; keep grammar dependencies and recursive modes local.
export function registerStscriptLanguage(hljs: any) {
    const decimalDigits = '[0-9](_?[0-9])*';
    const frac = `\\.(${decimalDigits})`;
    const decimalInteger = '0|[1-9](_?[0-9])*|0[0-7]*[89][0-9]*';
    const number = { className: 'number', variants: [
        { begin: `(\\b(${decimalInteger})((${frac})|\\.)?|(${frac}))` + `[eE][+-]?(${decimalDigits})\\b` },
        { begin: `\\b(${decimalInteger})\\b((${frac})\\b|\\.)?|(${frac})\\b` },
        { begin: '\\b(0|[1-9](_?[0-9])*)n\\b' },
        { begin: '\\b0[xX][0-9a-fA-F](_?[0-9a-fA-F])*n?\\b' },
        { begin: '\\b0[bB][0-1](_?[0-1])*n?\\b' },
        { begin: '\\b0[oO][0-7](_?[0-7])*n?\\b' },
        { begin: '\\b0[0-7]+n?\\b' },
    ], relevance: 0 };
    let quotedRun: RegExp;
    try { quotedRun = new RegExp('(".+?(?<!\\\\)")|((?:[^\\s\\|"]|"[^"]*")*)(\\||$|\\s)'); }
    catch { quotedRun = /(".+?")|(\S+?)(\||$|\s)/; }
    const blockComment: any = { scope: 'comment', begin: /\/\*/, end: /\*\|/, contains: [] };
    const comment = { scope: 'comment', begin: /\/[/#]/, end: /\||$|:}/, contains: [] };
    const abort: any = { begin: /\/(abort|breakpoint)/, beginScope: 'abort', end: /\||$|(?=:})/, excludeEnd: false, returnEnd: true, contains: [] };
    const importCommand: any = { scope: 'command', begin: /\/(import)/, beginScope: 'keyword', end: /\||$|(?=:})/, excludeEnd: false, returnEnd: true, contains: [] };
    const breakCommand: any = { scope: 'command', begin: /\/(break)/, beginScope: 'keyword', end: /\||$|(?=:})/, excludeEnd: false, returnEnd: true, contains: [] };
    const letCommand: any = { begin: [/\/(let|var)\s+/], beginScope: { 1: 'variable' }, end: /\||$|:}/, excludeEnd: false, returnEnd: true, contains: [] };
    const setvar: any = { begin: /\/(setvar|setglobalvar)\s+/, beginScope: 'variable', end: /\||$|:}/, excludeEnd: false, returnEnd: true, contains: [] };
    const getvar: any = { begin: /\/(getvar|getglobalvar)\s+/, beginScope: 'variable', end: /\||$|:}/, excludeEnd: false, returnEnd: true, contains: [] };
    const run: any = { match: [/\/:/, quotedRun, /\||$|(?=:})/], className: { 1: 'variable.language', 2: 'title.function.invoke' }, contains: [] };
    const command: any = { scope: 'command', begin: /\/\S+/, beginScope: 'title.function', end: /\||$|(?=:})/, excludeEnd: false, returnEnd: true, contains: [] };
    const closure: any = { scope: 'closure', begin: /{:/, end: /:}(\(\))?/, beginScope: 'punctuation', endScope: 'punctuation', contains: [] };
    const namedArg = { scope: 'property', begin: /\w+=/, end: '' };
    const macro = { scope: 'variable', begin: /{{/, end: /}}/ };
    const pipebreak = { beginScope: 'pipebreak', begin: /\|\|/, end: '' };
    const pipe = { beginScope: 'pipe', begin: /\|/, end: '' };
    blockComment.contains.push(blockComment);
    run.contains.push(hljs.BACKSLASH_ESCAPE, namedArg, hljs.QUOTE_STRING_MODE, number, macro, closure);
    for (const mode of [importCommand, breakCommand, letCommand, setvar, abort, command]) {
        mode.contains.push(hljs.BACKSLASH_ESCAPE, namedArg, number, macro, closure, hljs.QUOTE_STRING_MODE);
    }
    getvar.contains.push(hljs.BACKSLASH_ESCAPE, namedArg, hljs.QUOTE_STRING_MODE, number, macro, closure);
    closure.contains.push(hljs.BACKSLASH_ESCAPE, blockComment, comment, abort, importCommand, breakCommand,
        namedArg, number, macro, run, letCommand, getvar, setvar, command, 'self', hljs.QUOTE_STRING_MODE, pipebreak, pipe);
    hljs.registerLanguage('stscript', () => ({ case_insensitive: false, keywords: [], contains: [
        hljs.BACKSLASH_ESCAPE, blockComment, comment, abort, importCommand, breakCommand, run,
        letCommand, getvar, setvar, command, closure, pipebreak, pipe,
    ] }));
}
