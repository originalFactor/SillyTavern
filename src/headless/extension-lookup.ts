const fold = (value: string) => value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

/** Catalog order is system, local, global. Public source names do not include the storage scope. */
export function findSourceExtension<T extends Record<string, any>>(entries: Iterable<T>, name: string): T | null {
    const key = fold(name);
    const thirdParty = 'third-party/' + key;
    for (const entry of entries) {
        const id = fold(entry.id).replace(/^(local|global)\//, 'third-party/');
        if (id === key || id === thirdParty) return entry;
    }
    return null;
}
