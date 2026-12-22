import { types } from 'node:util';
import { ApiError } from './contract.js';
import { PRESET_SETTING_CONTROLS, PRESET_CONNECTION_FIELDS } from './preset-mapping.js';

export type TavernHelperPresetControlTable = Record<string, [string, string, boolean, boolean]>;

const identityFields: Record<string, true> = { prompts: true, prompt_order: true, extensions: true };
const safeAliases: Record<string, true> = {};
for (const [key, [, alias]] of Object.entries(PRESET_SETTING_CONTROLS)) {
    if (!PRESET_CONNECTION_FIELDS.has(key) && !Object.hasOwn(identityFields, key)) safeAliases[alias] = true;
}

function invalid(): never {
    throw new ApiError(422, 'unsupported', 'Unsupported preset control table mutation. Use known public aliases with an empty selector; connection and private field identities cannot be redirected.');
}

function validated(value: unknown, publicOnly = false): TavernHelperPresetControlTable {
    if (!value || typeof value !== 'object' || Array.isArray(value) || types.isProxy(value) || !Object.isExtensible(value)) return invalid();
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) return invalid();
    const result: TavernHelperPresetControlTable = {};
    for (const key of Reflect.ownKeys(value)) {
        if (typeof key !== 'string' || !Object.hasOwn(PRESET_SETTING_CONTROLS, key) || publicOnly && PRESET_CONNECTION_FIELDS.has(key)) return invalid();
        const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
        if (!('value' in descriptor) || !descriptor.enumerable || !descriptor.configurable || !descriptor.writable) return invalid();
        const row: unknown = descriptor.value;
        if (!Array.isArray(row) || types.isProxy(row) || row.length !== 4 || Reflect.ownKeys(row).length !== 5) return invalid();
        const items: unknown[] = [];
        for (let index = 0; index < 4; index++) {
            const item = Object.getOwnPropertyDescriptor(row, String(index));
            if (!item || !('value' in item)) return invalid();
            items.push(item.value);
        }
        const [selector, alias, checkbox, connection] = items;
        if (typeof selector !== 'string' || typeof alias !== 'string' || typeof checkbox !== 'boolean' || typeof connection !== 'boolean') return invalid();
        const baseline = PRESET_SETTING_CONTROLS[key as keyof typeof PRESET_SETTING_CONTROLS];
        if (selector !== '' && (selector !== baseline[0] || alias !== baseline[1] || checkbox !== baseline[2])) return invalid();
        if (PRESET_CONNECTION_FIELDS.has(key) || Object.hasOwn(identityFields, key)) {
            if (alias !== baseline[1]) return invalid();
        } else if (!Object.hasOwn(safeAliases, alias)) return invalid();
        result[key] = [selector, alias, checkbox, connection];
    }
    return result;
}

/** Mutable source controls belong to one execution world, never account settings. */
export class TavernHelperPresetControls {
    public readonly table: TavernHelperPresetControlTable = Object.fromEntries(Object.entries(PRESET_SETTING_CONTROLS).map(([key, row]) => [key, [...row]]));

    snapshot(): TavernHelperPresetControlTable {
        return validated(this.table);
    }

    publicSnapshot(): TavernHelperPresetControlTable {
        return Object.fromEntries(Object.entries(this.snapshot()).filter(([key]) => !PRESET_CONNECTION_FIELDS.has(key)));
    }

    reconcilePublic(value: unknown): void {
        const incoming = Object.entries(validated(value, true));
        const current = this.snapshot();
        // Retain hidden connection slots while replacing the public subsequence,
        // including deletions and delete/reinsert ordering from the sender.
        const next: TavernHelperPresetControlTable = {};
        let index = 0;
        for (const [key, row] of Object.entries(current)) {
            if (PRESET_CONNECTION_FIELDS.has(key)) next[key] = row;
            else if (index < incoming.length) {
                const [publicKey, publicRow] = incoming[index++]!;
                next[publicKey] = publicRow;
            }
        }
        for (; index < incoming.length; index++) {
            const [key, row] = incoming[index]!;
            next[key] = row;
        }
        for (const key of Object.keys(this.table)) delete this.table[key];
        Object.assign(this.table, next);
    }
}
