import { AsyncLocalStorage } from 'node:async_hooks';
import { serialize } from 'node:v8';
import { ApiError } from './contract.js';

type Owner = { assertActive(): void; own(dispose: () => void): unknown };
type Entry = { value: any; owner?: Owner; bytes: number };
type Claim = Map<string, Entry>;
type Scope = { closed: boolean; assertActive(): void; external?: Map<string, any>; claim: Claim };
const MAX_ENTRIES = 20000;
const MAX_BYTES = 32 * 1024 * 1024;

/** Execution-local source force queue; only an acknowledged scanner reset consumes claims. */
export class NativeWorldInfoForceQueue {
    private readonly entries = new Map<string, Entry>();
    private readonly scope = new AsyncLocalStorage<Scope>();
    private readonly owners = new WeakSet<Owner>();
    private bytes = 0;

    clear(): void { this.entries.clear(); this.bytes = 0; }
    remove(owner: Owner): void {
        for (const [key, entry] of this.entries) if (entry.owner === owner) {
            this.entries.delete(key);
            this.bytes -= entry.bytes;
        }
    }
    private size(key: string, value: unknown): number {
        try { return serialize(value).byteLength + Buffer.byteLength(key); }
        catch { throw new ApiError(422, 'validation', 'Forced World Info entries must be bounded transferable data.'); }
    }
    emit(value: unknown, owner?: Owner): void {
        const scope = this.scope.getStore();
        if (scope) {
            if (scope.closed) throw new ApiError(409, 'conflict', 'The World Info callback has ended; late force activations are not admitted.');
            scope.assertActive();
        }
        owner?.assertActive();
        if (!Array.isArray(value) || value.length > MAX_ENTRIES) throw new ApiError(422, 'validation', 'Forced World Info entries require an array of at most 20000 entries.');
        const additions = new Map<string, Entry>();
        let bytes = this.bytes, count = this.entries.size;
        for (const entry of value) {
            if (!entry || typeof entry !== 'object') throw new ApiError(422, 'validation', 'Forced World Info entries must be objects.');
            if (!Object.hasOwn(entry, 'world') || !Object.hasOwn(entry, 'uid')) continue;
            let key: string;
            try { key = `${entry.world}.${entry.uid}`; }
            catch { throw new ApiError(422, 'validation', 'Forced World Info world and uid must form a source entry key.'); }
            const next = { value: entry, owner, bytes: this.size(key, entry) };
            const previous = additions.get(key) ?? this.entries.get(key);
            bytes += next.bytes - (previous?.bytes ?? 0);
            if (!previous) count++;
            if (bytes > MAX_BYTES || count > MAX_ENTRIES) throw new ApiError(422, 'validation', 'Forced World Info queue exceeds its 20000-entry or 32 MiB limit.');
            additions.set(key, next);
        }
        if (owner && additions.size && !this.owners.has(owner)) {
            owner.own(() => this.remove(owner));
            this.owners.add(owner);
        }
        for (const [key, entry] of additions) {
            this.entries.set(key, entry);
            if (scope?.external) {
                scope.external.set(key, entry.value);
                scope.claim.set(key, entry);
            }
        }
        this.bytes = bytes;
    }
    claim(external?: Map<string, any>): Claim {
        const claim: Claim = new Map();
        if (!external) return claim;
        let bytes = 0;
        for (const [key, entry] of this.entries) {
            entry.owner?.assertActive();
            bytes += this.size(key, entry.value);
            if (bytes > MAX_BYTES) throw new ApiError(422, 'validation', 'Forced World Info queue exceeds its 32 MiB limit.');
        }
        for (const [key, entry] of this.entries) { external.set(key, entry.value); claim.set(key, entry); }
        return claim;
    }
    assert(claim: Claim): void { for (const entry of claim.values()) entry.owner?.assertActive(); }
    consume(claim: Claim): void {
        for (const [key, entry] of claim) if (this.entries.get(key) === entry) {
            this.entries.delete(key);
            this.bytes -= entry.bytes;
        }
        claim.clear();
    }
    async run<T>(claim: Claim, external: Map<string, any> | undefined, assertActive: () => void, callback: () => Promise<T>): Promise<T> {
        const scope: Scope = { closed: false, assertActive, external, claim };
        return this.scope.run(scope, async () => {
            try { assertActive(); return await callback(); }
            finally { scope.closed = true; }
        });
    }
}
