import { isMap, isSet } from 'node:util/types';
import { ApiError } from '../contract.js';
import { z } from 'zod';

export type WorldInfoLoadedLores = {
    globalLore: any[];
    characterLore: any[];
    chatLore: any[];
    personaLore: any[];
};
export type WorldInfoLoadedPacket = { value: WorldInfoLoadedLores; references: object[]; externalActivations?: Map<string, any> };
export type WorldInfoScanData = {
    state: { current: number; next: number; loopCount: number };
    new: { all: any[]; successful: any[] };
    activated: { entries: Map<string, any>; text: string };
    sortedEntries: any[];
    recursionDelay: { availableLevels: number[]; currentLevel: number };
    budget: { current: number; overflowed: boolean };
    timedEffects: any;
};
export type WorldInfoMacroChanges = {
    chat?: Map<string, unknown[]>;
    global?: Map<string, unknown[]>;
    globalsBaseline?: Record<string, unknown>;
    globalsOriginalDigest?: string;
    ignoredMessages?: number[];
};
export const worldInfoMacroEffectsSchema = z.object({
    localDirty: z.boolean(), globalDirty: z.boolean(), metadata: z.record(z.string(), z.unknown()),
    globals: z.record(z.string(), z.unknown()), originalGlobalDigest: z.string(),
});
export type WorldInfoMacroEffects = z.infer<typeof worldInfoMacroEffectsSchema>;
export const worldInfoMacroChangesSchema = z.object({
    chat: z.map(z.string(), z.array(z.unknown()).max(1)).optional(),
    global: z.map(z.string(), z.array(z.unknown()).max(1)).optional(),
    globalsBaseline: z.record(z.string(), z.unknown()).optional(),
    globalsOriginalDigest: z.string().optional(),
    ignoredMessages: z.array(z.number().int().nonnegative().safe()).optional(),
});
export type WorldInfoMacroPacket = { macroEffects?: WorldInfoMacroEffects; macroEffectsPublished?: boolean; macroChanges?: WorldInfoMacroChanges };
export type WorldInfoListeners = {
    onWorldInfoEntriesLoaded?: (lores: WorldInfoLoadedLores, external?: Map<string, WorldInfoLoadedLores['globalLore'][number]>) => Promise<WorldInfoMacroChanges | void>;
    onWorldInfoScanDone?: (data: WorldInfoScanData, external?: Map<string, WorldInfoLoadedLores['globalLore'][number]>) => Promise<WorldInfoMacroChanges | void>;
    onWorldInfoActivated?: (entries: WorldInfoLoadedLores['globalLore'], external?: Map<string, WorldInfoLoadedLores['globalLore'][number]>) => Promise<WorldInfoMacroChanges | void>;
    onWorldInfoExternalReset?: () => Promise<WorldInfoMacroChanges | void>;
};
export type WorldInfoScanPacket = { value: WorldInfoScanData; references: object[]; externalActivations?: Map<string, any> };
export type WorldInfoActivatedPacket = { value: any[]; references: object[]; externalActivations?: Map<string, any> };
export type WorldInfoExternalResetPacket = { value: null; references: object[] };
type ActivatedCallback = (packet: WorldInfoActivatedPacket) => Promise<WorldInfoActivatedPacket>;
type ScanCallback = (packet: WorldInfoScanPacket) => Promise<WorldInfoScanPacket>;
type LoadedCallback = (packet: WorldInfoLoadedPacket) => Promise<WorldInfoLoadedPacket>;
let callback: LoadedCallback | undefined;
let scanCallback: ScanCallback | undefined;
let activatedCallback: ActivatedCallback | undefined;
let externalActivationsGetter: (() => Map<string, any>) | undefined;
let externalResetCallback: (() => Promise<void>) | undefined;
let macroContext: { effects(): WorldInfoMacroEffects; acknowledgeWorldInfoMacros(published: boolean, changes?: WorldInfoMacroChanges): void } | undefined;
export function configureWorldInfoMacroContext(value?: typeof macroContext): void { macroContext = value; }
export function worldInfoMacroEffects(): WorldInfoMacroEffects | undefined { return macroContext?.effects(); }
export function acknowledgeWorldInfoMacros(packet: WorldInfoMacroPacket): void { macroContext?.acknowledgeWorldInfoMacros(packet.macroEffectsPublished === true, packet.macroChanges); }
const MAX_REFERENCES = 262144;

/** The serialized prompt worker has exactly one scanner frame at a time. */
export function configureWorldInfoLoadedCallback(value?: LoadedCallback): void { callback = value; }
export function configureWorldInfoScanCallback(value?: ScanCallback): void { scanCallback = value; }
export function configureWorldInfoActivatedCallback(value?: ActivatedCallback): void { activatedCallback = value; }
export function configureWorldInfoExternalActivationsGetter(value?: () => Map<string, any>): void { externalActivationsGetter = value; }
export function configureWorldInfoExternalResetCallback(value?: () => Promise<void>): void { externalResetCallback = value; }

/** Source reset acknowledgement is private and precedes the final public event. */
export async function emitWorldInfoExternalReset(): Promise<void> { await externalResetCallback?.(); }

/** The source scanner owns the manager; only its state crosses the worker. */
export async function emitWorldInfoScanDone(value: WorldInfoScanData): Promise<void> {
    if (!scanCallback) return;
    const manager = value.timedEffects;
    value.timedEffects = manager.callbackState();
    try { await roundTrip(value, scanCallback); }
    finally { value.timedEffects = manager; }
}

/** Retain the scanner's arrays and shared entry identities across the worker round trip. */
export async function emitWorldInfoEntriesLoaded(value: WorldInfoLoadedLores): Promise<void> {
    if (!callback) return;
    await roundTrip(value, callback);
}

/** The event array is independent of the activated Set, but its entries remain shared. */
export async function emitWorldInfoActivated(value: any[]): Promise<void> {
    if (!activatedCallback) return;
    await roundTrip(value, activatedCallback);
}

async function roundTrip<T extends object>(value: T, handler: (packet: { value: T; references: object[]; externalActivations?: Map<string, any> }) => Promise<{ value: T; references: object[]; externalActivations?: Map<string, any> }>): Promise<void> {
    const externalActivations = externalActivationsGetter?.();
    const references: object[] = [value];
    const seen = new Set<object>(references);
    if (externalActivations && !seen.has(externalActivations)) {
        references.push(externalActivations);
        seen.add(externalActivations);
    }
    for (let index = 0; index < references.length; index++) {
        const object = references[index];
        const retain = (child: unknown) => {
            if (child === null || typeof child !== 'object' || seen.has(child)) return;
            if (references.length >= MAX_REFERENCES) throw new ApiError(422, 'validation', 'World Info callback object graph exceeds its limit.');
            seen.add(child); references.push(child);
        };
        if (isMap(object)) for (const [key, child] of object) { retain(key); retain(child); }
        else if (isSet(object)) for (const child of object) retain(child);
        for (const key of Object.keys(object)) retain((object as Record<string, unknown>)[key]);
    }
    const reply = await handler({ value, references, ...(externalActivations ? { externalActivations } : {}) });
    if (!reply || !Array.isArray(reply.references) || reply.references.length !== references.length) throw new ApiError(422, 'validation', 'World Info callback returned an invalid object graph.');
    const retained = new Map<object, object>();
    for (let index = 0; index < references.length; index++) {
        const source = reply.references[index];
        if (!source || typeof source !== 'object' || Array.isArray(source) !== Array.isArray(references[index]) || isMap(source) !== isMap(references[index]) || isSet(source) !== isSet(references[index]) || retained.has(source)) throw new ApiError(422, 'validation', 'World Info callback changed a retained object identity.');
        retained.set(source, references[index]);
    }
    const additions = new Map<object, any>();
    // Iterative traversal keeps opaque entry metadata from consuming the JS stack.
    const pending: Array<[any, any]> = [];
    const resolve = (item: any): any => {
        if (item === null || typeof item !== 'object') return item;
        const original = retained.get(item);
        if (original) return original;
        if (additions.has(item)) return additions.get(item);
        if (references.length + additions.size >= MAX_REFERENCES) throw new ApiError(422, 'validation', 'World Info callback object graph exceeds its limit.');
        const target = Array.isArray(item) ? [] : isMap(item) ? new Map() : isSet(item) ? new Set() : Object.prototype.toString.call(item) === '[object Object]' ? {} : item;
        additions.set(item, target);
        if (target !== item) pending.push([item, target]);
        return target;
    };
    const assign = (source: any, target: any) => {
        if (isMap(source)) { target.clear(); for (const [key, item] of source) target.set(resolve(key), resolve(item)); return; }
        if (isSet(source)) { target.clear(); for (const item of source) target.add(resolve(item)); return; }
        for (const key of Object.keys(target)) delete target[key];
        if (Array.isArray(target)) target.length = source.length;
        for (const key of Object.keys(source)) Object.defineProperty(target, key, { value: resolve(source[key]), writable: true, enumerable: true, configurable: true });
    };
    for (let index = 0; index < references.length; index++) assign(reply.references[index], references[index]);
    for (let index = 0; index < pending.length; index++) assign(...pending[index]);
}
