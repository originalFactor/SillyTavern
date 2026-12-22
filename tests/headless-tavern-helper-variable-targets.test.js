import { describe, expect, test } from '@jest/globals';
import { createNativeVariableApi } from '../dist/src/headless/tavern-helper-variables.js';

function target(id, data) {
    return { script: { id, data }, identity: {}, writes: 0, persist() { this.writes++; } };
}
function fixture() {
    const caller = target('caller', { caller: true }), other = target('other', { nested: { value: 1 } });
    const targets = new Map([['caller', caller], ['other', other]]);
    let active = true;
    const host = {
        assertActive() { if (!active) throw Error('Owner stopped'); },
        script: () => caller.script,
        persistScript: () => caller.persist(),
        resolveScript: id => targets.get(id),
    };
    return { caller, other, targets, current: createNativeVariableApi(host), explicit: createNativeVariableApi(host, 'explicit'), stop: () => { active = false; } };
}
function gate() {
    let release;
    const promise = new Promise(resolve => { release = resolve; });
    return { promise, release };
}
const otherOption = () => ({ type: 'script', script_id: 'other' });

describe('native script-variable target identity', () => {
    test('reads detached variables and writes only the explicitly selected script', () => {
        const { explicit, caller, other } = fixture();
        const read = explicit.get(otherOption());
        read.nested.value = 9;
        expect(other.script.data).toEqual({ nested: { value: 1 } });
        expect(explicit.replace({ saved: true }, otherOption())).toBeUndefined();
        expect(other.script.data).toEqual({ saved: true });
        expect(other.writes).toBe(1);
        expect(caller.script.data).toEqual({ caller: true });
        expect(caller.writes).toBe(0);
    });

    test('keeps iframe-style bindings on the caller even when a different script ID is supplied', () => {
        const { current, caller, other } = fixture();
        expect(current.get(otherOption())).toEqual({ caller: true });
        current.replace({ bound: true }, otherOption());
        expect(caller.script.data).toEqual({ bound: true });
        expect(caller.writes).toBe(1);
        expect(other.script.data).toEqual({ nested: { value: 1 } });
        expect(other.writes).toBe(0);
    });

    test.each([undefined, ''])('rejects public script variables without a usable script_id: %s', scriptId => {
        const { explicit, caller, other } = fixture();
        const option = { type: 'script', script_id: scriptId };
        expect(() => explicit.get(option)).toThrow('script_id');
        expect(() => explicit.replace({ forbidden: true }, option)).toThrow('script_id');
        expect(caller.script.data).toEqual({ caller: true });
        expect(other.script.data).toEqual({ nested: { value: 1 } });
        expect(caller.writes + other.writes).toBe(0);
    });

    test('treats a missing explicit script as an empty read and no-op write, never a caller fallback', () => {
        const { explicit, caller, other, targets } = fixture();
        const option = { type: 'script', script_id: 'missing' };
        expect(explicit.get(option)).toEqual({});
        expect(explicit.replace({ forbidden: true }, option)).toBeUndefined();
        expect(explicit.insertOrAssign({ derived: true }, option)).toEqual({ derived: true });
        expect(explicit.get(option)).toEqual({});
        expect(targets.has('missing')).toBe(false);
        expect(caller.script.data).toEqual({ caller: true });
        expect(other.script.data).toEqual({ nested: { value: 1 } });
        expect(caller.writes + other.writes).toBe(0);
    });

    test.each(['replaced', 'removed', 'created'])('rejects a pending updater after its target is %s, including identical variables', async change => {
        const { explicit, caller, other, targets } = fixture();
        if (change === 'created') targets.delete('other');
        const wait = gate();
        const pending = explicit.update(async variables => { await wait.promise; return { ...variables, late: true }; }, otherOption());
        const replacement = target('other', change === 'created' ? {} : structuredClone(other.script.data));
        if (change === 'removed') targets.delete('other'); else targets.set('other', replacement);
        wait.release();
        await expect(pending).rejects.toThrow('Script target changed');
        expect(other.script.data).toEqual({ nested: { value: 1 } });
        expect(replacement.script.data).toEqual(change === 'created' ? {} : { nested: { value: 1 } });
        expect(caller.script.data).toEqual({ caller: true });
        expect(other.writes + replacement.writes + caller.writes).toBe(0);
    });

    test.each([false, true])('freezes the selected script when an %s updater mutates its original option', async asynchronous => {
        const { explicit, caller, other } = fixture();
        const option = otherOption(), wait = gate();
        const next = variables => { option.type = 'global'; option.script_id = 'caller'; return { ...variables, saved: true }; };
        const pending = explicit.update(asynchronous ? async variables => { await wait.promise; return next(variables); } : next, option);
        wait.release();
        expect(await pending).toEqual({ nested: { value: 1 }, saved: true });
        expect(other.script.data).toEqual({ nested: { value: 1 }, saved: true });
        expect(other.writes).toBe(1);
        expect(caller.script.data).toEqual({ caller: true });
        expect(caller.writes).toBe(0);
    });

    test('does not let a same-owner concurrent write pass the existing variable comparison', async () => {
        const { explicit, other } = fixture(), wait = gate();
        const pending = explicit.update(async variables => { await wait.promise; return { ...variables, late: true }; }, otherOption());
        other.script.data = { newer: true };
        wait.release();
        await expect(pending).rejects.toThrow('Variables changed');
        expect(other.script.data).toEqual({ newer: true });
        expect(other.writes).toBe(0);
    });

    test.each(['current', 'explicit'])('fences a pending %s updater when its requesting owner stops', async binding => {
        const context = fixture(), wait = gate(), api = context[binding];
        const pending = api.update(async variables => { await wait.promise; return { ...variables, late: true }; }, otherOption());
        context.stop();
        wait.release();
        await expect(pending).rejects.toThrow('Owner stopped');
        expect(context.caller.script.data).toEqual({ caller: true });
        expect(context.other.script.data).toEqual({ nested: { value: 1 } });
        expect(context.caller.writes + context.other.writes).toBe(0);
    });
    test.each(['current', 'explicit'].flatMap(binding => ['sync', 'promise', 'callable-thenable'].map(mode => [binding, mode])))('preserves the %s %s updater result identity without aliasing stored variables', async (binding, mode) => {
        const f = fixture(), api = f[binding], selected = otherOption();
        let returned;
        const result = api.update(before => {
            returned = { ...before, nested: { value: 2 }, omitted: undefined };
            if (mode === 'sync') return returned;
            if (mode === 'promise') return Promise.resolve(returned);
            const thenable = () => {};
            thenable.then = resolve => resolve(returned);
            return thenable;
        }, selected);
        const resolved = mode === 'sync' ? result : await result;
        expect(resolved).toBe(returned);
        expect(Object.hasOwn(resolved, 'omitted')).toBe(true);
        const saved = api.get(selected);
        expect(saved).toEqual(binding === 'current' ? { caller: true, nested: { value: 2 } } : { nested: { value: 2 } });
        returned.nested.value = 99;
        expect(api.get(selected)).toEqual(saved);
        expect((binding === 'current' ? f.caller : f.other).writes).toBe(1);
    });
});
