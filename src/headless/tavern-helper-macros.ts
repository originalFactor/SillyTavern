import { MacroCategory, MacroRegistry, MacroValueType } from './macro-runtime/compat/engine/MacroRegistry.js';

type Owner = { assertActive(): void; isActive(): boolean; slash?: { assertInvocation(): void } };
type Definition = ReturnType<typeof MacroRegistry.buildMacroDefFromOptions>;
type Entry = { owner: Owner; definition: Definition };

function key(name: unknown) {
    return typeof name === 'string' ? name.trim().toLowerCase() : '';
}

function validName(name: string) {
    return name.length <= 128 && !['constructor', '__proto__', 'prototype'].includes(key(name));
}

/** Definitions belong to a single Helper runtime, never the shared parser registry. */
export class NativeScriptMacros {
    private readonly entries = new Map<string, Entry>();

    clear(owner: Owner) {
        for (const [name, entry] of this.entries) if (entry.owner === owner) this.entries.delete(name);
    }

    resolve(name: string) {
        const entry = this.entries.get(key(name));
        return entry?.owner.isActive() ? entry.definition : undefined;
    }

    bind(owner: Owner) {
        const check = () => { owner.assertActive(); owner.slash?.assertInvocation(); };
        const lookup = (name: string) => {
            check();
            return this.entries.get(key(name));
        };
        const register = (name: string, options: Record<string, unknown>) => {
            check();
            if (typeof name !== 'string' || !validName(name) || !options || typeof options !== 'object') return null;
            const { handler, ...metadata } = options;
            if (typeof handler !== 'function') return null;
            let definition: Definition;
            try {
                const input = structuredClone(metadata);
                const count = Array.isArray(input.unnamedArgs) ? input.unnamedArgs.length : input.unnamedArgs;
                if ((typeof count === 'number' && count > 128) || (Array.isArray(input.aliases) && input.aliases.length > 128)
                    || JSON.stringify(input).length > 65_536) return null;
                definition = MacroRegistry.buildMacroDefFromOptions(name, { ...input, handler: handler as Definition['handler'] });
            } catch { return null; }
            const names = [definition.name, ...definition.aliases.map(({ alias }: { alias: string }) => alias)];
            if (names.some(name => !validName(name)) || new Set([...this.entries.keys(), ...names.map(key)]).size > 256) return null;
            check();
            definition = {
                ...definition,
                handler: (context: Record<string, unknown>) => {
                    owner.assertActive();
                    // Never give another script the caller's dynamic handlers or a persistent macro environment.
                    const { env, cstNode, resolve, warn, ...call } = context;
                    let active = true;
                    const duringCall = (fn: unknown) => (...args: unknown[]) => {
                        if (!active || typeof fn !== 'function') throw new Error('Macro evaluation has finished.');
                        owner.assertActive();
                        return fn(...args);
                    };
                    try { return handler({ ...call, resolve: duringCall(resolve), warn: duringCall(warn) }); }
                    finally { active = false; }
                },
            };
            this.entries.set(key(name), { owner, definition });
            for (const { alias, visible } of definition.aliases) {
                const aliasDef = { ...definition, name: alias, aliasOf: definition.name, aliasVisible: visible };
                this.entries.set(key(alias), { owner, definition: aliasDef });
            }
            return this.describe(definition);
        };
        const registerAlias = (target: string, alias: string, { visible = true } = {}) => {
            const entry = lookup(target);
            if (!entry || entry.owner !== owner || typeof alias !== 'string' || !validName(alias)
                || !/^[a-z][\w-]*$/i.test(alias.trim()) || key(target) === key(alias)
                || (!this.entries.has(key(alias)) && this.entries.size >= 256)) return false;
            const primary = entry.definition.aliasOf ? lookup(entry.definition.aliasOf) : entry;
            if (!primary || primary.owner !== owner) return false;
            const definition = { ...primary.definition, name: alias.trim(), aliasOf: primary.definition.name, aliasVisible: visible !== false };
            this.entries.set(key(alias), { ...primary, definition });
            return true;
        };
        const find = (name: string) => lookup(name)?.definition ?? MacroRegistry.getMacro(name);
        const registry = Object.freeze({
            registerMacro: register, registerMacroAlias: registerAlias,
            unregisterMacro: (name: string) => lookup(name)?.owner === owner && this.entries.delete(key(name)),
            hasMacro: (name: string) => !!lookup(name) || MacroRegistry.hasMacro(name),
            getMacro: (name: string) => {
                const definition = find(name);
                return definition ? this.describe(definition) : undefined;
            },
            getPrimaryMacro: (name: string) => {
                const entry = find(name);
                const primary = entry?.aliasOf ? find(entry.aliasOf) : entry;
                return primary ? this.describe(primary) : undefined;
            },
            getAllMacros: ({ excludeAliases = false, excludeHiddenAliases = false } = {}) => {
                check();
                const definitions = new Map<string, Definition>();
                for (const definition of MacroRegistry.getAllMacros()) definitions.set(key(definition.name), definition);
                for (const [name, entry] of this.entries) definitions.set(name, entry.definition);
                const result = [];
                for (const definition of definitions.values()) {
                    if (definition.aliasOf && (excludeAliases || (excludeHiddenAliases && definition.aliasVisible === false))) continue;
                    result.push(this.describe(definition));
                }
                return result;
            },
        });
        return Object.freeze({ category: MacroCategory, valueType: MacroValueType, register, registerAlias, registry });
    }

    private describe({ handler, ...metadata }: Definition) {
        return structuredClone(metadata);
    }
}
