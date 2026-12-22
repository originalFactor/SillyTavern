import Fuse from 'fuse.js';

export interface SlashEntrySearchRequest {
    entries: Array<Record<string, unknown>>;
    field: string;
    query: string;
}

/** Worker-only: source Fuse search must not monopolize the HTTP event loop. */
export function evaluateSlashEntrySearch(input: SlashEntrySearchRequest): unknown {
    if (!input || !Array.isArray(input.entries) || input.entries.length > 20000
        || typeof input.field !== 'string' || input.field.length > 262144
        || typeof input.query !== 'string' || input.query.length > 262144) {
        throw Error('Slash entry search input exceeds its native bounds.');
    }
    const results = new Fuse(input.entries, {
        keys: [{ name: input.field, weight: 1 }], includeScore: true, threshold: 0.3,
    }).search(input.query);
    return results[0]?.item.uid ?? '';
}
