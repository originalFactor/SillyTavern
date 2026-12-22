import { describe, expect, jest, test } from '@jest/globals';
import {
    SlashCommand, SlashCommandAbortController, SlashCommandBreakController,
    SlashCommandDebugController, SlashCommandExecutionError, SlashCommandRegistry,
    SlashCommandScope, executeNativeSlash,
} from '../dist/src/headless/slash-runtime/index.js';

const deferred = () => {
    let resolve;
    const promise = new Promise(done => { resolve = done; });
    return { promise, resolve };
};
function fixture() {
    const registry = new SlashCommandRegistry(), effects = [];
    for (const command of [
        { name: 'pass', callback: (args, value) => { effects.push([value, args._debugController]); return value; } },
        { name: 'run', callback: async (_args, closure) => {
            closure.breakController = new SlashCommandBreakController();
            return (await closure.execute()).pipe;
        } },
        { name: 'sub', callback: async args => (await args._executeSubcommand('/pass subcommand')).pipe },
        { name: 'parse', callback: async args => (await args._parseClosure('/pass parsed').execute()).pipe },
        { name: 'fail', callback: () => { throw Error('command failed'); } },
    ]) registry.addCommandObject(SlashCommand.fromProps(command));
    const debug = new SlashCommandDebugController();
    const run = (command, options = {}) => executeNativeSlash(command, { registry, debugController: debug, handleParserErrors: false, ...options });
    return { debug, run, effects };
}
function automatic(debug, actions, breaks) {
    debug.onBreakPoint = async (closure, executor) => {
        breaks.push({ name: executor.name, depth: debug.stack.length, value: debug.unnamedArguments,
            args: debug.namedArguments, source: closure.source, closure, executor });
        const pending = debug.awaitContinue();
        debug[actions.shift() ?? 'resume']();
        return pending;
    };
}
const frames = breaks => breaks.map(({ name, depth, value }) => [name, depth, value]);

describe('bounded native Source Slash stepping', () => {
    test('suspends before command effects with live resolved arguments and resumes the same invocation', async () => {
        const { debug, run, effects } = fixture(), entered = deferred();
        const parent = new SlashCommandScope(); parent.letVariable('value', 'before');
        let frame;
        debug.onBreakPoint = async (closure, executor) => {
            frame = { closure, executor };
            entered.resolve();
            return debug.awaitContinue();
        };
        const pending = run('/breakpoint | /pass key={{var::value}} first | /pass after', { scope: parent, source: 'inspected script' });
        await entered.promise;
        let result;
        try {
            expect(effects).toEqual([]);
            expect(debug.namedArguments.key).toBe('before');
            expect(debug.namedArguments._scope).toBe(frame.closure.scope);
            expect(debug.namedArguments._debugController).toBe(debug);
            expect(debug.unnamedArguments).toBe('first');
            expect(debug.cmdStack).toEqual([frame.executor]);
            expect(frame.closure.source).toBe('inspected script');
            expect(frame.executor.source).toBe('inspected script');
            expect(frame.closure.fullText.slice(frame.executor.start, frame.executor.end)).toBe('pass key={{var::value}} first ');
            debug.namedArguments._scope.setVariable('value', 'changed');
        } finally {
            debug.resume();
            result = await pending;
        }
        expect(result.pipe).toBe('after');
        expect(parent.getVariable('value')).toBe('changed');
        expect(effects).toEqual([['first', debug], ['after', debug]]);
        expect(debug.stack).toEqual([]); expect(debug.cmdStack).toEqual([]); expect(debug.stepStack).toEqual([]);
        expect(debug.namedArguments).toBeUndefined(); expect(debug.unnamedArguments).toBeUndefined();
    });

    test('step skips a literal closure while retaining the next parent stop', async () => {
        const { debug, run, effects } = fixture(), breaks = [];
        automatic(debug, ['step', 'resume'], breaks);
        expect((await run('/breakpoint | /run {: /pass inner :} | /pass after')).pipe).toBe('after');
        expect(frames(breaks)).toEqual([['run', 1, expect.any(Object)], ['pass', 1, 'after']]);
        expect(effects).toEqual([['inner', debug], ['after', debug]]);
    });

    test('stepInto enters a literal closure and stepOut skips its remaining commands', async () => {
        const { debug, run, effects } = fixture(), breaks = [];
        automatic(debug, ['stepInto', 'stepOut', 'resume'], breaks);
        expect((await run('/breakpoint | /run {: /pass first | /pass second :} | /pass after')).pipe).toBe('after');
        expect(frames(breaks)).toEqual([['run', 1, expect.any(Object)], ['pass', 2, 'first'], ['pass', 1, 'after']]);
        expect(effects).toEqual([['first', debug], ['second', debug], ['after', debug]]);
    });

    test('immediate closures stop before argument effects, inside the child and again after resolution', async () => {
        const { debug, run, effects } = fixture(), breaks = [];
        automatic(debug, ['stepInto', 'stepOut', 'resume'], breaks);
        expect((await run('/breakpoint | /pass {: /pass immediate :}() | /pass after')).pipe).toBe('after');
        expect(frames(breaks)).toEqual([['pass', 1, undefined], ['pass', 2, 'immediate'], ['pass', 1, 'immediate']]);
        expect(breaks[0].args).toBeUndefined();
        expect(effects).toEqual([['immediate', debug], ['immediate', debug], ['after', debug]]);
    });

    test('step over an immediate closure does not enter it, but preserves the resolved parent stop', async () => {
        const { debug, run } = fixture(), breaks = [];
        automatic(debug, ['step', 'step', 'resume'], breaks);
        await run('/breakpoint | /pass {: /pass immediate :}() | /pass after');
        expect(frames(breaks)).toEqual([['pass', 1, undefined], ['pass', 1, 'immediate'], ['pass', 1, 'after']]);
    });

    test.each(['sub', 'parse'])('%s-created commands inherit the same debugger and execution tree', async command => {
        const { debug, run, effects } = fixture(), breaks = [];
        automatic(debug, ['stepInto', 'stepOut', 'resume'], breaks);
        await run(`/breakpoint | /${command} | /pass after`);
        const value = command === 'sub' ? 'subcommand' : 'parsed';
        expect(frames(breaks)).toEqual([[command, 1, ''], ['pass', 2, value], ['pass', 1, 'after']]);
        expect(effects).toEqual([[value, debug], ['after', debug]]);
    });

    test('break unwinds a stepped closure without running its tail', async () => {
        const { debug, run, effects } = fixture(), breaks = [];
        automatic(debug, ['stepInto', 'step', 'resume'], breaks);
        expect((await run('/breakpoint | /run {: /pass first | /break stopped | /pass forbidden :} | /pass after')).pipe).toBe('after');
        expect(frames(breaks)).toEqual([['run', 1, expect.any(Object)], ['pass', 2, 'first'], ['pass', 1, 'after']]);
        expect(effects).toEqual([['first', debug], ['after', debug]]);
        expect(debug.stack).toEqual([]);
    });

    test('a command failure releases frames and arguments, and a later execution can use the controller', async () => {
        const { debug, run, effects } = fixture(), breaks = [];
        automatic(debug, ['step'], breaks);
        await expect(run('/breakpoint | /fail | /pass forbidden')).rejects.toBeInstanceOf(SlashCommandExecutionError);
        expect(debug.stack).toEqual([]); expect(debug.cmdStack).toEqual([]); expect(debug.stepStack).toEqual([]);
        expect(debug.namedArguments).toBeUndefined(); expect(debug.unnamedArguments).toBeUndefined();
        expect(effects).toEqual([]);
        expect((await run('/pass fresh')).pipe).toBe('fresh');
        expect(effects).toEqual([['fresh', debug]]);
    });

    test('a rejected breakpoint callback is not treated as successful permission to execute', async () => {
        const { debug, run, effects } = fixture();
        const failure = Error('inspector failed');
        debug.onBreakPoint = async () => { throw failure; };
        await expect(run('/breakpoint | /pass forbidden')).rejects.toBe(failure);
        expect(effects).toEqual([]); expect(debug.stack).toEqual([]);
        expect(debug.namedArguments).toBeUndefined();
    });

    test('abort interrupts a suspended debugger and late resume cannot publish command effects', async () => {
        const { debug, run, effects } = fixture(), entered = deferred();
        const controller = new SlashCommandAbortController();
        debug.onBreakPoint = async () => { entered.resolve(); return debug.awaitContinue(); };
        const pending = run('/breakpoint | /pass forbidden', { abortController: controller });
        await entered.promise;
        controller.abort('cancelled by caller', true);
        expect(await pending).toMatchObject({ isAborted: true, isQuietlyAborted: true, abortReason: 'cancelled by caller' });
        debug.resume(); await Promise.resolve();
        expect(effects).toEqual([]); expect(debug.stack).toEqual([]); expect(debug.cmdStack).toEqual([]);
        expect(debug.namedArguments).toBeUndefined(); expect(debug.unnamedArguments).toBeUndefined();
    });

    test('owner loss after awaited inspection fences the command before publishing effects', async () => {
        const { debug, run, effects } = fixture();
        let active = true;
        debug.onBreakPoint = async () => { active = false; return false; };
        await expect(run('/breakpoint | /pass forbidden', { assertActive() { if (!active) throw Error('owner lost'); } })).rejects.toThrow('owner lost');
        expect(effects).toEqual([]); expect(debug.stack).toEqual([]);
    });

    test('the original deadline bounds a breakpoint wait instead of creating a fresh budget', async () => {
        const { debug, run, effects } = fixture();
        debug.onBreakPoint = () => new Promise(() => {});
        await expect(run('/breakpoint | /pass forbidden', { limits: { timeoutMs: 25 } })).rejects.toThrow('deadline');
        expect(effects).toEqual([]); expect(debug.stack).toEqual([]);
        expect(debug.namedArguments).toBeUndefined();
    });
});
