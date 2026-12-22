import { describe, expect, jest, test } from '@jest/globals';
import {
    ARGUMENT_TYPE, PARSER_FLAG, SlashCommand, SlashCommandArgument, SlashCommandEnumValue,
    SlashCommandNamedArgument, SlashCommandRegistry, SlashCommandClosure, SlashCommandClosureResult,
    SlashCommandScope, SlashCommandAbortController, SlashCommandBreakController,
    SlashCommandLimitError, SlashCommandParserError, SlashCommandExecutionError, executeNativeSlash,
} from '../dist/src/headless/slash-runtime/index.js';


function registryWith(...commands) {
    const registry = new SlashCommandRegistry();
    for (const command of commands) registry.addCommandObject(SlashCommand.fromProps(command));
    return registry;
}
const passthrough = { name: 'pass', callback: (_args, value) => value };
const splitArgs = [SlashCommandArgument.fromProps({ typeList: [ARGUMENT_TYPE.STRING] })];
function run(registry, text, options = {}) {
    return executeNativeSlash(text, { registry, handleParserErrors: false, ...options });
}
function variableCommands() {
    return [
        { name: 'let', splitUnnamedArgument: true, splitUnnamedArgumentCount: 1, unnamedArgumentList: splitArgs,
            callback: (args, values) => { args._scope.letVariable(values[0], values[1]); return args._scope.pipe ?? ''; } },
        { name: 'var', splitUnnamedArgument: true, splitUnnamedArgumentCount: 1, unnamedArgumentList: splitArgs,
            callback: (args, values) => values.length > 1 ? args._scope.setVariable(values[0], values[1]) : args._scope.getVariable(values[0]) },
        { name: 'return', callback: (_args, value) => value },
        { name: 'run', callback: async (args, value) => {
            const closure = value instanceof SlashCommandClosure ? value : args._scope.getVariable(String(value));
            if (!(closure instanceof SlashCommandClosure)) throw new Error('Not a closure');
            const copy = closure.getCopy();
            copy.scope.parent = args._scope;
            copy.breakController = new SlashCommandBreakController();
            copy.providedArgumentList = Object.entries(args).filter(([key]) => !key.startsWith('_')).map(([name, value]) => ({ name, value }));
            return (await copy.execute()).pipe;
        } },
    ];
}

describe('Source closure result values', () => {
    test('an untouched constructor preserves unassigned fields on the object and omits them from JSON', () => {
        const result = new SlashCommandClosureResult();
        expect(Object.keys(result)).toEqual(['interrupt', 'pipe', 'isBreak', 'isAborted', 'isQuietlyAborted', 'abortReason', 'isError', 'errorMessage']);
        expect(result.pipe).toBeUndefined();
        expect(result.abortReason).toBeUndefined();
        expect(result.errorMessage).toBeUndefined();
        expect(JSON.parse(JSON.stringify(result))).toEqual({ interrupt: false, isBreak: false, isAborted: false, isQuietlyAborted: false, isError: false });
    });

    test('normal success publishes its actual string pipe without inventing error or abort text', async () => {
        const result = await run(registryWith(passthrough), '/pass actual');
        expect(result).toBeInstanceOf(SlashCommandClosureResult);
        expect(result.pipe).toBe('actual');
        expect(result.isError).toBe(false);
        expect(result.isAborted).toBe(false);
        expect(result.errorMessage).toBeUndefined();
        expect(result.abortReason).toBeUndefined();
    });
});

describe('source-derived STScript parser and executor', () => {
    test('strict escaping preserves literal pipes, escaped backslashes, quotes and closure delimiters', async () => {
        const seen = [];
        const registry = registryWith({ ...passthrough, callback: (_args, value) => { seen.push(value); return value; } });
        const flags = { [PARSER_FLAG.STRICT_ESCAPING]: true };
        // Root has no :} delimiter; upstream therefore preserves its backslash.
        expect((await run(registry, String.raw`/pass a\|b | /pass c\\| /pass "d\"e|f" | /pass \{: \:}`, { parserFlags: flags })).pipe).toBe('{: \\:}');
        expect(seen).toEqual(['a|b', 'c\\', 'd"e|f', '{: \\:}']);
        expect((await run(registry, String.raw`/pass x\\\|y`, { parserFlags: flags })).pipe).toBe('x\\|y');
        expect((await run(registry, String.raw`/pass {: /pass \:} :}()`, { parserFlags: flags })).pipe).toBe(':}');
        await expect(run(registry, '/pass "not|closed"')).rejects.toThrow('quoted value');
    });

    test.each([false, true])('preserves multiline named and unnamed arguments with strict escaping=%s', async strict => {
        const value = '\n'.repeat(4096) + '\t\r\u00a0\ufeff';
        const capture = jest.fn((_args, text) => text);
        const registry = registryWith({ name: 'capture', callback: capture });
        const result = await run(registry, `/capture content="${value}" "${value}" \t\r\n`, { parserFlags: { [PARSER_FLAG.STRICT_ESCAPING]: strict } });
        expect(result.pipe).toBe(value);
        expect(capture.mock.calls[0][0].content).toBe(value);
    });

    test.each(['', ' ', '\t', '\r\n', '\n\n', '\u00a0', '\u2028\u2029', '\ufeff'])('preserves whitespace EOF and quoted error positions (%j)', async suffix => {
        const registry = registryWith(passthrough);
        expect((await run(registry, suffix)).pipe).toBe('');
        expect((await run(registry, `/pass "kept"${suffix}`)).pipe).toBe('kept');
        const unterminated = '/pass "kept';
        // The source requires at least one character after the cursor to
        // recognize whitespace EOF, so a lone final character is consumed.
        const position = unterminated.length + (suffix.length === 1 ? 1 : 0);
        await expect(run(registry, unterminated + suffix)).rejects.toThrow(`Unexpected end of quoted value at position ${position}`);
    });

    test('parser-flag affects later parsing, not registered global defaults', async () => {
        const registry = registryWith(passthrough);
        expect((await run(registry, '/parser-flag STRICT_ESCAPING on | /pass "a|b"')).pipe).toBe('a|b');
        await expect(run(registry, '/pass "a|b"')).rejects.toThrow('quoted value');
        expect((await run(registry, '/parser-flag STRICT_ESCAPING off | /pass a\\|b')).pipe).toBe('a|b');
    });

    test('named arguments accept quoted/list values and collect only explicitly repeated definitions', async () => {
        const capture = jest.fn(() => 'ok');
        const registry = registryWith({ name: 'capture', callback: capture,
            namedArgumentList: [SlashCommandNamedArgument.fromProps({ name: 'many', acceptsMultiple: true })] });
        await run(registry, '/capture many="a b" many=[1, 2] one=old one=new __proto__=safe rest=a later=literal');
        const [args, value] = capture.mock.calls[0];
        expect(args.many).toEqual(['a b', '[1, 2]']);
        expect(args.one).toBe('new');
        expect(args.__proto__).toBe('safe');
        expect(Object.getPrototypeOf(args)).toBeNull();
        // Named assignments are parsed only before the first unnamed token.
        expect(value).toBe('');
        expect(args.rest).toBe('a');
        expect(args.later).toBe('literal');
        await run(registry, '/capture first a=literal');
        expect(capture.mock.calls[1][1]).toBe('first a=literal');
    });

    test('split unnamed values and split count retain source quoting behavior', async () => {
        const capture = jest.fn((_args, values) => JSON.stringify(values));
        const registry = registryWith({ name: 'split', callback: capture, splitUnnamedArgument: true, unnamedArgumentList: splitArgs },
            { name: 'rest', callback: capture, splitUnnamedArgument: true, splitUnnamedArgumentCount: 1, unnamedArgumentList: splitArgs });
        expect((await run(registry, '/split "one two" [3, 4] five')).pipe).toBe('["one two","[3, 4]","five"]');
        expect((await run(registry, '/rest one "two three" four')).pipe).toBe('["one","\\"two three\\" four"]');
        expect((await run(registry, '/rest one two three')).pipe).toBe('["one","two three"]');
    });

    test('does not consume EOF, a pipeline delimiter or a closure end after a quoted split-count remainder', async () => {
        const registry = registryWith(passthrough, ...variableCommands(), {
            name: 'rest', callback: (_args, values) => JSON.stringify(values), splitUnnamedArgument: true, splitUnnamedArgumentCount: 1, unnamedArgumentList: splitArgs,
        });
        for (const suffix of ['', ' ', '|/pass {{pipe}}', ' | /pass {{pipe}}']) {
            expect((await run(registry, '/rest 3 "/pass hello"' + suffix)).pipe).toBe('["3","/pass hello"]');
        }
        expect((await run(registry, '/let f {: /rest 3 "/pass nested":} | /:f')).pipe).toBe('["3","/pass nested"]');
    });

    test('source argument metadata wraps enum values and supplies Boolean choices', () => {
        const choice = new SlashCommandEnumValue('choice', 'Choice label', 'enum', '◇', input => input === 'c', input => input, true);
        const argument = SlashCommandArgument.fromProps({ enumList: ['plain', choice] });
        const booleanArgument = SlashCommandArgument.fromProps({ typeList: [ARGUMENT_TYPE.BOOLEAN] });
        const namedArgument = SlashCommandNamedArgument.fromProps({ name: 'mode', aliasList: 'm', enumList: 'single' });

        expect(choice.toString()).toBe('choice');
        expect(argument.enumList.map(item => item.value)).toEqual(['plain', 'choice']);
        expect(argument.enumList[1]).toBe(choice);
        expect(new SlashCommandEnumValue('foo', null, null).type).toBe('enum');
        expect(SlashCommandArgument.fromProps({ typeList: ARGUMENT_TYPE.BOOLEAN, enumList: 'on' }).enumList.map(item => item.value)).toEqual(['on']);
        expect(booleanArgument.enumList.map(({ value, type, typeIcon }) => [value, type, typeIcon])).toEqual([
            ['true', 'macro', '✔️'], ['false', 'macro', '❌'],
        ]);
        expect(namedArgument).toMatchObject({ name: 'mode', aliasList: ['m'], enumList: [{ value: 'single' }] });
    });

    test('argument required/type/enum/default metadata is advisory, as in source execution', async () => {
        const capture = jest.fn((_args, value) => value);
        const registry = registryWith({ name: 'meta', callback: capture, namedArgumentList: [SlashCommandNamedArgument.fromProps({
            name: 'required', isRequired: true, defaultValue: 'default', typeList: [ARGUMENT_TYPE.NUMBER], forceEnum: true, enumList: ['1'],
        })], unnamedArgumentList: [SlashCommandArgument.fromProps({ isRequired: true, defaultValue: 'unused' })] });
        await run(registry, '/meta');
        expect(capture.mock.calls[0][0].required).toBeUndefined();
        expect(capture.mock.calls[0][1]).toBe('');
        await run(registry, '/meta required=not-a-number text');
        expect(capture.mock.calls[1][0].required).toBe('not-a-number');
    });

    test('nested closures, immediate closures, /: shorthand and closure arguments execute real callbacks', async () => {
        const registry = registryWith(passthrough, ...variableCommands());
        expect((await run(registry, '/let outer {: who=default /let inner {: /pass {{var::who}} :} | /:inner :} | /:outer who="bound value"')).pipe).toBe('bound value');
        expect((await run(registry, '/pass before {: /pass inner {: /pass deepest :}() :}() after')).pipe).toBe('before inner deepest after');
        expect((await run(registry, '/let "spaced name" {: /pass called :} | /:"spaced name"')).pipe).toBe('called');
        const capture = jest.fn((_args, value) => value);
        const named = registryWith(passthrough, { name: 'capture', callback: capture });
        await run(named, '/capture key={: /pass value :}() result');
        expect(capture.mock.calls[0][0].key).toBe('value');
    });

    test('closure scope is copied per execution, inherits caller scope and supports lexical shadowing', async () => {
        const registry = registryWith(passthrough, ...variableCommands());
        const source = '/let x outer | /let f {: /let x inner | /pass {{var::x}} :} | /:f | /:f | /pass {{var::x}}';
        expect((await run(registry, source)).pipe).toBe('outer');
        const scope = new SlashCommandScope();
        scope.letVariable('x', 'before');
        expect((await run(registry, '/var x after', { scope })).pipe).toBe('after');
        expect(scope.getVariable('x')).toBe('after');
        await run(registry, '/let local scoped', { scope });
        expect(scope.existsVariable('local')).toBe(false);
    });

    test('pipe injection and pipebreak || differ from explicit {{pipe}}', async () => {
        const capture = jest.fn((_args, value) => value);
        const registry = registryWith({ name: 'pass', callback: capture });
        expect((await run(registry, '/pass first | /pass || /pass | /pass {{pipe}}')).pipe).toBe('');
        expect(capture.mock.calls.map(call => [call[0]._hasUnnamedArgument, call[1]])).toEqual([[true, 'first'], [true, 'first'], [false, ''], [true, '']]);
        expect((await run(registry, '/pass first || /pass {{pipe}}')).pipe).toBe('first');
    });

    test('comments, nested block comments and non-command text are parsed, not split blindly', async () => {
        const registry = registryWith(passthrough);
        expect((await run(registry, 'ignored text | // comment with /pass ignored | /* outer | /* inner *| tail *| /# another | /pass actual')).pipe).toBe('actual');
        await expect(run(registry, '/* unclosed')).rejects.toThrow('Unclosed block comment');
        await expect(run(registry, '// source requires terminator')).rejects.toThrow('Unclosed comment');
    });

    test('macros keep pipe delimiters inside braces and do not substitute inserted values twice', async () => {
        const registry = registryWith(passthrough, ...variableCommands());
        const substitute = jest.fn(text => text.replace('{{outside}}', 'external'));
        expect((await run(registry, '/pass {{unknown::a|b}}', { substitute })).pipe).toBe('{{unknown::a|b}}');
        const scope = new SlashCommandScope();
        scope.letVariable('name', '{{outside}}');
        expect((await run(registry, '/pass {{var::name}} {{outside}}', { scope, substitute })).pipe).toBe('{{outside}} external');
        expect((await run(registry, String.raw`/pass \{literal\}`)).pipe).toBe('{literal}');
        expect((await run(registry, String.raw`/pass \{\{pipe\}\}`)).pipe).toBe('{{pipe}}');
        scope.letVariable('data', '{"a":"indexed"}');
        expect((await run(registry, '/pass {{var::data::a}}', { scope })).pipe).toBe('indexed');
    });

    test('scope macros can be closures and wildcard macros prefer exact matches', async () => {
        const registry = registryWith(passthrough, ...variableCommands(), { name: 'macro', callback: (args, value) => {
            args._scope.setMacro('fn', value);
            args._scope.setMacro('pick::*', 'wild');
            args._scope.setMacro('pick::exact', 'exact');
            return '';
        } });
        expect((await run(registry, '/macro {: /pass invoked :} | /run {{fn}}')).pipe).toBe('invoked');
        expect((await run(registry, '/macro {: /pass unused :} | /pass {{pick::exact}}/{{pick::other}}')).pipe).toBe('exact/wild');
    });

    test('REPLACE_GETVAR injects source-style scoped captures and restores the incoming pipe', async () => {
        const registry = registryWith(passthrough, ...variableCommands(), { name: 'getvar', callback: () => '{{outside}}' }, { name: 'getglobalvar', callback: () => 'global' });
        const substitute = text => text.replace('{{outside}}', 'external');
        const result = await run(registry, '/pass incoming | /pass {{getvar::local}}/{{getglobalvar::remote}}/{{pipe}}', {
            parserFlags: { [PARSER_FLAG.REPLACE_GETVAR]: true }, substitute,
        });
        expect(result.pipe).toBe('{{outside}}/global/incoming');
    });

    test('prototype-safe scopes preserve own special names and never traverse inherited indexed properties', () => {
        const parent = new SlashCommandScope();
        parent.letVariable('__proto__', 'parent');
        parent.letVariable('obj', '{}');
        parent.setVariable('obj', 'own', '__proto__');
        expect(parent.getVariable('__proto__')).toBe('parent');
        expect(parent.getVariable('obj', '__proto__')).toBe('own');
        expect(parent.getVariable('obj', 'toString')).toBe('');
        expect(Object.getPrototypeOf(parent.variables)).toBeNull();
        const child = new SlashCommandScope(parent);
        child.letVariable('__proto__', 'child');
        expect(child.getVariable('__proto__')).toBe('child');
        expect(child.getCopy().getVariable('__proto__')).toBe('child');
        expect(parent.getVariable('__proto__')).toBe('parent');
    });

    test('indexed scope writes retain array length and existing own-property attributes', () => {
        const scope = new SlashCommandScope();
        scope.letVariable('items', '[1,2,3]');
        scope.setVariable('items', '1', 'length', 'number');
        expect(scope.getVariable('items')).toBe('[1]');
        scope.setVariable('items', '3', 'length', 'number');
        scope.setVariable('items', '9', 2, 'number');
        expect(scope.getVariable('items')).toBe('[1,null,9]');
        const record = {};
        Object.defineProperty(record, 'hidden', { value: 'before', writable: true, enumerable: false, configurable: false });
        Object.defineProperty(record, 'locked', { value: 'fixed', writable: false, enumerable: false, configurable: false });
        scope.letVariable('record', record);
        scope.setVariable('record', 'after', 'hidden');
        expect(Object.getOwnPropertyDescriptor(record, 'hidden')).toEqual({ value: 'after', writable: true, enumerable: false, configurable: false });
        expect(() => scope.setVariable('record', 'changed', 'locked')).toThrow(TypeError);
        expect(scope.getVariable('record', 'locked')).toBe('fixed');
    });

    test('callback failures propagate by default and explicit handling returns an error result', async () => {
        const next = jest.fn(() => 'never');
        const registry = registryWith({ name: 'fail', callback: () => { throw new Error('callback failure'); } }, { name: 'next', callback: next });
        await expect(run(registry, '/fail | /next')).rejects.toThrow('callback failure');
        expect(next).not.toHaveBeenCalled();
        const handled = await run(registry, '/fail', { handleExecutionErrors: true });
        expect(handled).toMatchObject({ isError: true, errorMessage: 'callback failure', pipe: undefined, abortReason: undefined });
        expect(JSON.parse(JSON.stringify(handled))).not.toHaveProperty('pipe');
        expect(await executeNativeSlash('/missing', { registry })).toEqual(new SlashCommandClosureResult());
        await expect(run(registry, '/missing')).rejects.toThrow('Unknown command');
    });
    test('a newly admitted retained closure gets a fresh deadline while preserving its captured scope', async () => {
        let retained;
        const registry = registryWith(...variableCommands(), { name: 'hold', callback: (_args, value) => { retained = value; return 'shown'; } });
        const clock = jest.spyOn(Date, 'now');
        const started = Date.now();
        try {
            clock.mockReturnValue(started);
            expect((await run(registry, '/let name captured | /hold {: /return {{var::name}} :}', { limits: { timeoutMs: 1000 } })).pipe).toBe('shown');
            clock.mockReturnValue(started + 60000);
            expect(await retained.executeFresh()).toMatchObject({ pipe: 'captured', isAborted: false });
        } finally { clock.mockRestore(); }
    });

    test('abort after awaited callback fences every later command', async () => {
        const controller = new AbortController();
        const next = jest.fn(() => 'never');
        const registry = registryWith({ name: 'await', callback: async () => { await Promise.resolve(); controller.abort('stopped'); return 'late'; } }, { name: 'next', callback: next });
        expect(await run(registry, '/await | /next', { signal: controller.signal })).toMatchObject({ isAborted: true, abortReason: 'stopped', pipe: undefined });
        expect(next).not.toHaveBeenCalled();
    });

    test('abort after awaited substitution prevents even the first callback', async () => {
        const controller = new AbortController();
        const callback = jest.fn(() => 'never');
        const registry = registryWith({ name: 'pass', callback });
        expect(await run(registry, '/pass input | /pass later', {
            signal: controller.signal,
            substitute: async text => { await Promise.resolve(); controller.abort('during substitution'); return text; },
        })).toMatchObject({ isAborted: true, abortReason: 'during substitution' });
        expect(callback).not.toHaveBeenCalled();
    });

    test('assertActive is rechecked after an awaited substitute and callback', async () => {
        let active = true;
        const callback = jest.fn(() => 'never');
        const registry = registryWith({ name: 'pass', callback }, { name: 'expire', callback: async () => { await Promise.resolve(); active = false; return 'late'; } });
        const assertActive = () => { if (!active) throw new Error('no longer active'); };
        await expect(run(registry, '/pass input', { assertActive, substitute: async text => { await Promise.resolve(); active = false; return text; } })).rejects.toThrow('no longer active');
        expect(callback).not.toHaveBeenCalled();
        active = true;
        await expect(run(registry, '/expire | /pass', { assertActive })).rejects.toThrow('no longer active');
        expect(callback).not.toHaveBeenCalled();
    });

    test('pause/continue and quiet abort use source-compatible controllers', async () => {
        const controller = new SlashCommandAbortController();
        const callback = jest.fn(() => 'resumed');
        const registry = registryWith({ name: 'pass', callback });
        controller.pause('waiting');
        const pending = run(registry, '/pass', { abortController: controller });
        await Promise.resolve();
        expect(callback).not.toHaveBeenCalled();
        controller.continue();
        expect((await pending).pipe).toBe('resumed');
        controller.abort('quiet', true);
        expect(await run(registry, '/pass', { abortController: controller })).toMatchObject({ isAborted: true, isQuietlyAborted: true, abortReason: 'quiet' });
    });

    test('break controllers stop a closure and preserve the break pipe without executing later commands', async () => {
        const next = jest.fn(() => 'never');
        const registry = registryWith(passthrough, ...variableCommands(), { name: 'next', callback: next });
        expect((await run(registry, '/run {: /pass before | /break result | /next :} | /pass {{pipe}}')).pipe).toBe('result');
        expect(next).not.toHaveBeenCalled();
    });

    test('input, output, parse depth, closure execution depth and operations are bounded, never truncated', async () => {
        const registry = registryWith(passthrough, ...variableCommands(), { name: 'large', callback: () => 'x'.repeat(40) });
        await expect(run(registry, '/pass too long', { limits: { maxInputLength: 5 } })).rejects.toBeInstanceOf(SlashCommandLimitError);
        await expect(run(registry, '/large', { limits: { maxOutputLength: 20 } })).rejects.toThrow('output limit');
        await expect(run(registry, '/pass {: /pass {: /pass nested :} :}', { limits: { maxDepth: 2 } })).rejects.toThrow('depth');
        await expect(run(registry, '/let f {: /:f :} | /:f', { limits: { maxDepth: 4 } })).rejects.toThrow('depth');
        await expect(run(registry, '/pass a | /pass b | /pass c', { limits: { maxOperations: 3 } })).rejects.toThrow('operation limit');
        await expect(run(registry, '/pass {{pipe}}{{pipe}}', { scope: Object.assign(new SlashCommandScope(), { pipe: '123456' }), limits: { maxOutputLength: 10 } })).rejects.toThrow('output limit');
        const scope = new SlashCommandScope();
        scope.letVariable('large', '12345678901234');
        await expect(run(registry, '/pass a={{var::large}} b={{var::large}}', { scope, limits: { maxOutputLength: 20 } })).rejects.toThrow('argument expansion limit');
    });

    test('rawQuotes and headless breakpoints preserve source command text without debugger UI', async () => {
        const registry = registryWith({ ...passthrough, rawQuotes: true });
        expect((await run(registry, '/pass "kept quotes"')).pipe).toBe('"kept quotes"');
        expect((await run(registry, '/pass raw=false "removed quotes"')).pipe).toBe('removed quotes');
        expect((await run(registry, '/breakpoint | /pass output | /breakpoint')).pipe).toBe('output');
    });

    test('nested subcommands reuse one operation budget and cannot reset it', async () => {
        const registry = registryWith(passthrough, { name: 'loop', callback: async args => {
            for (let index = 0; index < 100; index++) await args._executeSubcommand('/pass child');
            return 'unreachable';
        } });
        await expect(run(registry, '/loop', { limits: { maxOperations: 15 } })).rejects.toThrow('operation limit');
    });

    test('deadline interrupts an awaited callback and aborts its shared controller', async () => {
        const controller = new SlashCommandAbortController();
        const next = jest.fn(() => 'never');
        const registry = registryWith({ name: 'blocked', callback: () => new Promise(() => {}) }, { name: 'next', callback: next });
        await expect(run(registry, '/blocked | /next', { abortController: controller, limits: { timeoutMs: 20 } })).rejects.toThrow('deadline');
        expect(controller.signal.aborted).toBe(true);
        expect(next).not.toHaveBeenCalled();
    });

    test('trusted external waits retain cancellation and restore the remaining execution budget', async () => {
        jest.useFakeTimers();
        try {
            const controller = new SlashCommandAbortController();
            const registry = registryWith({ name: 'external', callback: () => new Promise(resolve => setTimeout(() => resolve('approved'), 100)) }, passthrough);
            const work = run(registry, '/external | /pass {{pipe}}', { abortController: controller, limits: { timeoutMs: 20 }, callbackTimeoutMs: command => command.name === 'external' ? 200 : undefined });
            await jest.advanceTimersByTimeAsync(100); expect((await work).pipe).toBe('approved');
            const tail = registryWith({ name: 'external', callback: () => new Promise(resolve => setTimeout(() => resolve('approved'), 100)) }, { name: 'blocked', callback: () => new Promise(() => {}) });
            const restored = run(tail, '/external | /blocked', { limits: { timeoutMs: 20 }, callbackTimeoutMs: command => command.name === 'external' ? 200 : undefined });
            const tailRejected = expect(restored).rejects.toThrow('deadline');
            await jest.advanceTimersByTimeAsync(121); await tailRejected;
            const cancelled = new SlashCommandAbortController();
            const pending = run(registry, '/external | /pass never', { abortController: cancelled, limits: { timeoutMs: 20 }, callbackTimeoutMs: () => 200 });
            await jest.advanceTimersByTimeAsync(5); cancelled.abort('User cancelled');
            expect(await pending).toMatchObject({ isAborted: true, abortReason: 'User cancelled' });
            const blocked = registryWith({ name: 'external', callback: () => new Promise(() => {}) });
            const deadline = run(blocked, '/external', { limits: { timeoutMs: 20 }, callbackTimeoutMs: () => 100 });
            const rejected = expect(deadline).rejects.toThrow('deadline'); await jest.advanceTimersByTimeAsync(120); await rejected;
        } finally { jest.useRealTimers(); }
    });

    test('all returned strings share one output budget, including abort reasons and handled errors', async () => {
        const registry = registryWith({ name: 'fail', callback: () => { throw new Error('x'.repeat(100)); } });
        await expect(run(registry, '/fail', { handleExecutionErrors: true, limits: { maxOutputLength: 20 } })).rejects.toThrow('result limit');
        const controller = new SlashCommandAbortController();
        controller.abort('x'.repeat(100));
        await expect(run(registry, '/fail', { abortController: controller, limits: { maxOutputLength: 20 } })).rejects.toThrow('result limit');
    });

    test('registries are per-instance and final closure pipes are serializable strings', async () => {
        const first = registryWith(passthrough, ...variableCommands());
        const second = registryWith();
        expect((await run(first, '/pass {: /pass inner :}')).pipe).toBe('[Closure]');
        await expect(run(second, '/pass text')).rejects.toThrow('Unknown command');
    });
});

describe('source-weighted literal closure progress', () => {
    test('counts named and unnamed bodies recursively even when they are not executed', async () => {
        const progress = [], counts = [];
        const registry = registryWith(passthrough, { name: 'hold', callback: (args, value) => {
            counts.push(args.named.commandCount, value.commandCount);
            return 'held';
        } });
        const result = await run(registry, '/hold named={: /pass a | /pass b :} {: /pass c | /pass {: /pass d :} :} | /pass end', { onProgress: (done, total) => progress.push([done, total]) });
        expect(result.pipe).toBe('end');
        expect(counts).toEqual([2, 3]);
        expect(progress).toEqual([[0, 7], [6, 7], [6, 7], [7, 7]]);
    });

    test('relays named and unnamed nested execution with the source offsets', async () => {
        const progress = [], seen = [];
        const registry = registryWith({ ...passthrough, callback: (_args, value) => { seen.push(value); return value; } }, {
            name: 'invoke', callback: async (args, value) => {
                if (args.branch instanceof SlashCommandClosure) await args.branch.execute();
                return (await value.execute()).pipe;
            },
        });
        const result = await run(registry, '/invoke branch={: /pass named :} {: /invoke {: /pass inner | /pass deep :} | /pass outer :} | /pass final', { onProgress: (done, total) => progress.push([done, total]) });
        expect(result.pipe).toBe('final');
        expect(seen).toEqual(['named', 'inner', 'deep', 'outer', 'final']);
        expect(progress).toEqual([0, 0, 1, 0, 0, 1, 1, 2, 3, 3, 4, 6, 6, 7].map(done => [done, 7]));
    });

    test('immediate arguments execute before the parent installs their progress relay', async () => {
        const progress = [], seen = [];
        const registry = registryWith({ ...passthrough, callback: (_args, value) => { seen.push(value); return value; } });
        const result = await run(registry, '/pass {: /pass inner | /pass ready :}() | /pass final', { onProgress: (done, total) => progress.push([done, total]) });
        expect(result.pipe).toBe('final');
        expect(seen).toEqual(['inner', 'ready', 'ready', 'final']);
        expect(progress).toEqual([0, 3, 3, 4].map(done => [done, 4]));
    });

    test('repeated closure calls repeat source offsets without counting new syntax', async () => {
        const progress = [], seen = [];
        const registry = registryWith({ ...passthrough, callback: (_args, value) => { seen.push(value); return value; } }, {
            name: 'repeat', callback: async (_args, value) => { await value.execute(); return (await value.execute()).pipe; },
        });
        const result = await run(registry, '/repeat {: /pass one | /pass two :} | /pass final', { onProgress: (done, total) => progress.push([done, total]) });
        expect(result.pipe).toBe('final');
        expect(seen).toEqual(['one', 'two', 'one', 'two', 'final']);
        expect(progress).toEqual([0, 0, 1, 1, 2, 0, 1, 1, 2, 3, 3, 4].map(done => [done, 4]));
    });

    test('a later macro closure retains its defining relay without being counted again', async () => {
        const progress = [];
        const registry = registryWith(passthrough, ...variableCommands());
        expect((await run(registry, '/let f {: /pass child :} | /run {{var::f}} | /pass final', { onProgress: (done, total) => progress.push([done, total]) })).pipe).toBe('final');
        expect(progress).toEqual([0, 2, 2, 2, 3, 3, 3, 4].map(done => [done, 4]));
    });

    test('abort from nested progress fences every later child and parent command', async () => {
        const progress = [], controller = new SlashCommandAbortController(), next = jest.fn(() => 'forbidden');
        const registry = registryWith(passthrough, ...variableCommands(), { name: 'next', callback: next });
        const result = await run(registry, '/run {: /pass first | /next :} | /next', {
            abortController: controller, onProgress: (done, total) => { progress.push([done, total]); if (done === 1) controller.abort('source progress stopped'); },
        });
        expect(result).toMatchObject({ isAborted: true, abortReason: 'source progress stopped', pipe: undefined });
        expect(next).not.toHaveBeenCalled();
        expect(progress).toEqual([0, 0, 1].map(done => [done, 4]));
    });

    test('a root break preserves the source remaining-command offset rather than clamping raw progress', async () => {
        const progress = [], registry = registryWith(passthrough);
        expect((await run(registry, '/pass first | /break middle | /pass last', { onProgress: (done, total) => progress.push([done, total]) })).pipe).toBe('last');
        expect(progress).toEqual([0, 1, 1, 3, 4].map(done => [done, 3]));
    });

    test('a closure break skips its later command while the parent advances by the literal body size', async () => {
        const progress = [], next = jest.fn(() => 'forbidden');
        const registry = registryWith(passthrough, ...variableCommands(), { name: 'next', callback: next });
        expect((await run(registry, '/run {: /pass first | /break stopped | /next :} | /pass final', { onProgress: (done, total) => progress.push([done, total]) })).pipe).toBe('final');
        expect(next).not.toHaveBeenCalled();
        expect(progress).toEqual([0, 0, 1, 1, 4, 4, 5].map(done => [done, 5]));
    });
});

describe('source execution labels', () => {
    test.each([
        ['omitted', {}, null],
        ['undefined', { source: undefined }, undefined],
        ['null', { source: null }, null],
        ['empty', { source: '' }, ''],
        ['named', { source: 'QuickReply.Main' }, 'QuickReply.Main'],
    ])('propagates %s labels through literals and preserves independent copy labels', async (_name, options, expected) => {
        const labels = [], copies = [];
        const registry = registryWith(passthrough, { name: 'hold', callback: (args, value) => {
            const nested = value.executorList[0].unnamedArgumentList[0].value;
            labels.push(args.named.source, value.source, nested.source, value.executorList[0].source);
            value.source = 'retagged';
            const copy = value.getCopy();
            copies.push(copy.source, nested.source);
            copy.source = 'copied';
            copies.push(value.source, copy.source, nested.source, value.executorList[0].source);
            return 'observed';
        } });
        expect((await run(registry, '/hold named={: /pass named :} {: /pass {: /pass nested :} :}', options)).pipe).toBe('observed');
        expect(labels).toEqual([expected, expected, expected, expected]);
        expect(copies).toEqual(['retagged', 'retagged', 'retagged', 'copied', 'copied', 'copied']);
    });
});

describe('native handled error notifications', () => {
    test('preserves source parser and execution results without a presentation consumer', async () => {
        const registry = registryWith({ name: 'fail', callback: () => { throw Error('native failure'); } });
        expect(await executeNativeSlash('/missing', { registry })).toEqual(new SlashCommandClosureResult());
        expect(await executeNativeSlash('/fail', { registry, handleExecutionErrors: true })).toMatchObject({ isError: true, errorMessage: 'native failure', pipe: undefined });
    });

    test.each(['parser', 'execution'])('awaits exactly one %s notification before preserving the native result', async type => {
        const events = [];
        let release, notify;
        const gate = new Promise(resolve => { release = resolve; });
        const started = new Promise(resolve => { notify = resolve; });
        const registry = registryWith(
            { name: 'pass', callback: () => { events.push('preceding'); return 'retained'; } },
            { name: 'fail', callback: () => { events.push('failure'); throw Error('native failure'); } },
            { name: 'next', callback: () => { events.push('forbidden'); return ''; } },
        );
        const command = type === 'parser' ? '/missing' : '/pass | /fail | /next';
        const onHandledError = jest.fn(async (kind, error) => {
            events.push(`hook:${kind}`);
            expect(kind).toBe(type);
            expect(error).toBeInstanceOf(type === 'parser' ? SlashCommandParserError : SlashCommandExecutionError);
            expect(error.text).toBe(command);
            expect(error.name).toBe('Error');
            if (type === 'execution') {
                expect(error.index).toBe(error.start);
                expect(error.commandName).toBe('fail');
                expect(error.commandText).toBe(command.slice(error.start, error.end));
                expect(error.cause.message).toBe('native failure');
            }
            notify();
            await gate;
            events.push('presented');
        });
        let settled = false;
        const result = executeNativeSlash(command, { registry, handleExecutionErrors: true, onHandledError }).then(value => { settled = true; return value; });
        await started;
        expect(settled).toBe(false);
        expect(events).toEqual(type === 'parser' ? ['hook:parser'] : ['preceding', 'failure', 'hook:execution']);
        release();
        const outcome = await result;
        if (type === 'parser') expect(outcome).toEqual(new SlashCommandClosureResult());
        else expect(outcome).toMatchObject({ isError: true, isAborted: false, pipe: undefined, errorMessage: 'native failure' });
        expect(events.at(-1)).toBe('presented');
        expect(onHandledError).toHaveBeenCalledTimes(1);
    });

    test('notifies for a handled plain execution error without inventing a positioned error', async () => {
        const error = Error('substitution failure'), onHandledError = jest.fn();
        const result = await executeNativeSlash('/pass value', { registry: registryWith(passthrough), handleExecutionErrors: true, substitute: () => { throw error; }, onHandledError });
        expect(onHandledError).toHaveBeenCalledWith('execution', error);
        expect(result).toMatchObject({ isError: true, errorMessage: 'substitution failure' });
    });

    test('never notifies for unhandled parser, execution, parse-limit or ordinary abort outcomes', async () => {
        const onHandledError = jest.fn();
        const registry = registryWith(passthrough, { name: 'fail', callback: () => { throw Error('unhandled failure'); } });
        await expect(executeNativeSlash('/missing', { registry, handleParserErrors: false, onHandledError })).rejects.toBeInstanceOf(SlashCommandParserError);
        await expect(executeNativeSlash('/fail', { registry, onHandledError })).rejects.toBeInstanceOf(SlashCommandExecutionError);
        await expect(executeNativeSlash('/pass value', { registry, limits: { maxInputLength: 2 }, onHandledError })).rejects.toBeInstanceOf(SlashCommandLimitError);
        const controller = new SlashCommandAbortController();
        controller.abort('cancelled before parse', true);
        expect(await executeNativeSlash('/pass value', { registry, abortController: controller, handleExecutionErrors: true, onHandledError })).toMatchObject({ isAborted: true, isQuietlyAborted: true, abortReason: 'cancelled before parse' });
        expect(onHandledError).not.toHaveBeenCalled();
    });

    test.each(['parser', 'execution'])('propagates %s presentation rejection without retry or generic handling', async type => {
        const rejection = Error('presentation rejected');
        const onHandledError = jest.fn(() => { throw rejection; });
        const registry = registryWith({ name: 'fail', callback: () => { throw Error('native failure'); } });
        await expect(executeNativeSlash(type === 'parser' ? '/missing' : '/fail', { registry, handleExecutionErrors: true, onHandledError })).rejects.toBe(rejection);
        expect(onHandledError).toHaveBeenCalledTimes(1);
        expect(onHandledError.mock.calls[0][0]).toBe(type);
    });

    test.each(['parser', 'execution'].flatMap(type => ['signal', 'controller'].map(via => [type, via])))('cancels a pending %s notification via %s without awaiting late presentation', async (type, via) => {
        let release, notify;
        const gate = new Promise(resolve => { release = resolve; });
        const started = new Promise(resolve => { notify = resolve; });
        const signal = new AbortController(), controller = new SlashCommandAbortController(), next = jest.fn();
        const registry = registryWith({ name: 'fail', callback: () => { throw Error('native failure'); } }, { name: 'next', callback: next });
        const onHandledError = jest.fn(() => { notify(); return gate; });
        const result = executeNativeSlash(type === 'parser' ? '/missing' : '/fail | /next', { registry, signal: signal.signal, abortController: controller, handleExecutionErrors: true, onHandledError });
        await started;
        if (via === 'signal') signal.abort('cancel presentation');
        else controller.abort('cancel presentation', true);
        expect(await result).toMatchObject({ isError: false, isAborted: true, isQuietlyAborted: via === 'controller', abortReason: 'cancel presentation', pipe: undefined });
        release();
        await gate;
        expect(next).not.toHaveBeenCalled();
        expect(onHandledError).toHaveBeenCalledTimes(1);
    });

    test('retains original nested parser and execution frames through outer command wrappers', async () => {
        const registry = registryWith({ name: 'fail', callback: () => { throw Error('inner failure'); } }, { name: 'nested', callback: args => args._executeSubcommand('/fail') });
        const errors = [];
        await executeNativeSlash('/nested', { registry, handleExecutionErrors: true, onHandledError: (_type, error) => { errors.push(error); } });
        expect(errors[0]).toBeInstanceOf(SlashCommandExecutionError);
        expect(errors[0].text).toBe('/nested');
        expect(errors[0].cause).toBeInstanceOf(SlashCommandExecutionError);
        expect(errors[0].cause.text).toBe('/fail');
        expect(errors[0].commandText).toBe('nested');
        expect(errors[0].cause.commandText).toBe('fail');
        expect(errors[0].cause).toMatchObject({ line: 0, column: 1, index: 1, hint: '0:  /fail\n    ^^^^^' });
        registry.commands.nested.callback = args => args._executeSubcommand('/missing');
        await executeNativeSlash('/nested', { registry, handleExecutionErrors: true, onHandledError: (_type, error) => { errors.push(error); } });
        expect(errors[1].cause).toBeInstanceOf(SlashCommandParserError);
        expect(errors[1].cause.text).toBe('/missing');
    });
});
