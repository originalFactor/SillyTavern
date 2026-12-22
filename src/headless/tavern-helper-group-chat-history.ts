import { readReferencedGroupChatSnapshot } from './group-management.js';
import { createHelperHistoryReadBudget, helperHistoryDetailEntries } from './tavern-helper-history-bounds.js';

type HistoryEntry = Record<string, unknown> & { file_name: string };
type HistoryRow = Record<string, unknown>;

function isHistoryEntry(value: unknown): value is HistoryEntry {
    return !!value && typeof value === 'object' && !Array.isArray(value)
        && typeof (value as Record<string, unknown>).file_name === 'string'
        && (value as Record<string, unknown>).file_name !== '';
}

export async function getNativeGroupChatHistoryDetail(session: any, data: unknown, afterAwait: () => void) {
    const entries = helperHistoryDetailEntries(data).filter(isHistoryEntry).sort((a, b) => b.file_name.localeCompare(a.file_name));
    const readBudget = createHelperHistoryReadBudget();
    const output: Record<string, HistoryRow[]> = {};
    for (const entry of entries) {
        const snapshot = await readReferencedGroupChatSnapshot(session, entry.file_name, readBudget);
        afterAwait();
        const rows = snapshot.headerPresent ? [snapshot.header, ...snapshot.messages] : snapshot.messages;
        Object.defineProperty(output, entry.file_name, { configurable: true, enumerable: true, value: rows, writable: true });
    }
    return output;
}
