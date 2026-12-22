import { ApiError } from './contract.js';

const MAX_HELPER_HISTORY_FILES = 512;
const MAX_HELPER_HISTORY_BYTES = 32 * 1024 * 1024;

export function helperHistoryDetailEntries(data: unknown): unknown[] {
    const entries = data == null ? [] : Array.isArray(data) ? data : typeof data === 'object' ? Object.values(data) : [];
    if (entries.length > MAX_HELPER_HISTORY_FILES) throw new ApiError(413, 'validation', 'Helper history detail exceeds 512 files.');
    return entries;
}

export function createHelperHistoryReadBudget() {
    let totalBytes = 0;
    return (bytes: number) => {
        totalBytes += bytes;
        if (totalBytes > MAX_HELPER_HISTORY_BYTES) throw new ApiError(413, 'validation', 'Helper history detail exceeds 32 MiB.');
    };
}
